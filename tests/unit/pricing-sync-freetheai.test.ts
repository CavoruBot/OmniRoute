import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// FreeTheAi pricing sync source (#24246): per-model prices from
// https://freetheai.org/api/public/prices (USD per 1M tokens, no auth).

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pricing-sync-fta-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const pricingSync = await import("../../src/lib/pricingSync.ts");
const settings = await import("../../src/lib/db/settings/pricing.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const { resolvePricingRow } = await import("../../src/lib/usage/costCalculator.ts");
const { classifyTier, clearTierCache } = await import("../../open-sse/services/tierResolver.ts");
const { pricingSyncSourceSchema, pricingSyncRequestSchema } =
  await import("../../src/shared/validation/schemas/pricing.ts");

const originalFetch = globalThis.fetch;

function fixture() {
  return {
    basis: "cheapest_live_offer",
    updated_at: "2026-12-27T00:00:00Z",
    models: [
      {
        model: "GLM 5.3",
        slug: "glm-5.3",
        input_usd_per_mtok: 0.6,
        output_usd_per_mtok: 2.2,
        official_input_usd_per_mtok: 1,
        official_output_usd_per_mtok: 3,
        below_official_pct: 40,
        providers: 3,
      },
      { slug: "override-model", input_usd_per_mtok: 0.4, output_usd_per_mtok: 1.5 },
      { slug: "third-model", input_usd_per_mtok: 0.3, output_usd_per_mtok: 1.2 },
      // A row with both prices at 0 is not a free price: the public list has no request
      // price, and #24270 leaves per-request models unpriced.
      { slug: "free-model", input_usd_per_mtok: 0, output_usd_per_mtok: 0 },
      // Malformed rows must be skipped, never turned into invented prices.
      { slug: "negative", input_usd_per_mtok: -1, output_usd_per_mtok: 2 },
      { slug: "missing-output", input_usd_per_mtok: 1 },
      { slug: "string-price", input_usd_per_mtok: "1", output_usd_per_mtok: "2" },
      { slug: "", input_usd_per_mtok: 1, output_usd_per_mtok: 1 },
    ],
  };
}

function storedModels(prefix: string, count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`${prefix}-${i}`, { input: 1, output: 2 }])
  );
}

function litellmCustomModels(count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `customprov/m-${i}`,
      {
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        litellm_provider: "customprov",
        mode: "chat",
      },
    ])
  );
}

function serve(url: string | URL | Request, freetheai: unknown, litellm: unknown) {
  return new Response(JSON.stringify(String(url).includes("freetheai.org") ? freetheai : litellm), {
    status: 200,
  });
}

function storedSnapshot() {
  invalidateDbCache("pricing");
  return JSON.stringify(pricingSync.getSyncedPricing());
}

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("freetheai is an accepted sync source in the request schema", () => {
  assert.equal(pricingSyncSourceSchema.safeParse("freetheai").success, true);
  assert.equal(pricingSyncSourceSchema.safeParse("litellm").success, true);
  assert.equal(pricingSyncRequestSchema.safeParse({ sources: ["freetheai"] }).success, true);
});

test("transformFreeTheAiPrices keeps only valid rows under fta, USD per 1M tokens, no invented cache price", () => {
  const out = pricingSync.transformFreeTheAiPrices(fixture());
  assert.deepEqual(Object.keys(out), ["fta"]);
  assert.deepEqual(out.fta, {
    "glm-5.3": { input: 0.6, output: 2.2 },
    "override-model": { input: 0.4, output: 1.5 },
    "third-model": { input: 0.3, output: 1.2 },
  });
});

test("transformFreeTheAiPrices keeps the published precision instead of rounding to 3 decimals", () => {
  const out = pricingSync.transformFreeTheAiPrices({
    models: [
      { slug: "claude-haiku-5-5", input_usd_per_mtok: 0.00132, output_usd_per_mtok: 0.0066 },
      { slug: "deepseek-v4-1-flash", input_usd_per_mtok: 0.002508, output_usd_per_mtok: 0.010032 },
    ],
  });
  assert.deepEqual(out.fta, {
    "claude-haiku-5-5": { input: 0.00132, output: 0.0066 },
    "deepseek-v4-1-flash": { input: 0.002508, output: 0.010032 },
  });
});

test("transformFreeTheAiPrices skips only a zero/zero row, not a free input price", () => {
  const out = pricingSync.transformFreeTheAiPrices({
    models: [
      { slug: "zero-input", input_usd_per_mtok: 0, output_usd_per_mtok: 2 },
      { slug: "per-request", input_usd_per_mtok: 0, output_usd_per_mtok: 0 },
    ],
  });
  assert.deepEqual(out.fta, { "zero-input": { input: 0, output: 2 } });
});

test("transformFreeTheAiPrices rejects a payload that is not the documented shape", () => {
  assert.throws(() => pricingSync.transformFreeTheAiPrices({ nope: true }), /FreeTheAi/);
  assert.throws(() => pricingSync.transformFreeTheAiPrices(null), /FreeTheAi/);
});

test("sync from freetheai stores prices under fta, user override wins, sub-provider ids resolve", async () => {
  let requestedUrl = "";
  globalThis.fetch = (async (url: string | URL | Request) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify(fixture()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const result = await pricingSync.syncPricingFromSources({ sources: ["freetheai"] });
  assert.equal(result.success, true, result.error);
  assert.equal(requestedUrl, "https://freetheai.org/api/public/prices");
  assert.equal(result.modelCount, 3);

  const stored = pricingSync.getSyncedPricing();
  assert.equal(stored.fta?.["glm-5.3"]?.input, 0.6);
  assert.equal(stored.freetheai, undefined, "rows live under the fta alias, like #24270");

  const row = await settings.getPricingForModel("freetheai", "glm-5.3");
  assert.equal(row?.input, 0.6);
  assert.equal(row?.output, 2.2);

  // Sub-provider ids (freetheai/<sub>/<model>, fta/<sub>/<model>) resolve to the model slug price.
  const viaFull = await resolvePricingRow("freetheai", "freetheai/zai/glm-5.3");
  assert.equal(viaFull?.input, 0.6);
  const viaAlias = await resolvePricingRow("freetheai", "fta/zai/glm-5.3");
  assert.equal(viaAlias?.output, 2.2);

  // A zero/zero row (a per-request model the public list cannot price) is not stored as free.
  assert.equal(stored.fta?.["free-model"], undefined);
  assert.equal(await settings.getPricingForModel("freetheai", "free-model"), null);

  // A user-set price saved under the alias wins in both the pricing table and the tier resolver.
  await settings.updatePricing({ fta: { "glm-5.3": { input: 9, output: 9 } } });
  clearTierCache();
  const overridden = await settings.getPricingForModel("freetheai", "glm-5.3");
  assert.equal(overridden?.input, 9);
  assert.equal(overridden?.output, 9);
  assert.equal(
    classifyTier("freetheai", "glm-5.3").costPer1MInput,
    9,
    "classifyTier must use the user's price, not the synced freetheai row"
  );
  assert.equal(classifyTier("fta", "glm-5.3").costPer1MInput, 9);
});

test("litellm + freetheai in one sync keeps both sources' rows", async () => {
  globalThis.fetch = (async (url: string | URL | Request) =>
    serve(url, fixture(), {
      "openai/gpt-4o": {
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
        litellm_provider: "openai",
        mode: "chat",
      },
    })) as typeof fetch;

  const result = await pricingSync.syncPricingFromSources({
    sources: ["litellm", "freetheai"],
    dryRun: true,
  });
  assert.equal(result.success, true, result.error);
  assert.equal(result.data?.openai?.["gpt-4o"]?.input, 2.5);
  assert.equal(result.data?.fta?.["glm-5.3"]?.input, 0.6);
});

test("user price saved under the fta alias still wins over the synced freetheai row (CodeRabbit #1)", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(fixture()), { status: 200 })) as typeof fetch;
  await pricingSync.syncPricingFromSources({ sources: ["freetheai"] });
  // The dashboard stores user prices under the registry alias; use a slug no other test overrides.
  await settings.updatePricing({ fta: { "override-model": { input: 7, output: 8 } } });
  clearTierCache();
  for (const provider of ["freetheai", "fta"]) {
    const row = await settings.getPricingForModel(provider, "override-model");
    assert.equal(row?.input, 7, `${provider} lookup must return the user price`);
    assert.equal(row?.output, 8, `${provider} lookup must return the user price`);
    assert.equal(
      classifyTier(provider, "override-model").costPer1MInput,
      7,
      `${provider} tier must use the user price`
    );
  }
});

test("a freetheai-only sync keeps previously synced litellm rows and is not tripped by them (CodeRabbit #2)", async () => {
  const litellmBody = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [
      `openai/gpt-${i}`,
      {
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
        litellm_provider: "openai",
        mode: "chat",
      },
    ])
  );
  globalThis.fetch = (async (url: string | URL | Request) =>
    serve(url, fixture(), litellmBody)) as typeof fetch;

  const first = await pricingSync.syncPricingFromSources({ sources: ["litellm"] });
  assert.equal(first.success, true, first.error);
  const second = await pricingSync.syncPricingFromSources({ sources: ["freetheai"] });
  assert.equal(second.success, true, second.error);

  const stored = pricingSync.getSyncedPricing();
  assert.equal(stored.openai?.["gpt-0"]?.input, 2.5, "litellm rows must survive");
  assert.equal(stored.fta?.["glm-5.3"]?.input, 0.6);
});

test("a freetheai-only sync drops a legacy freetheai bucket and keeps other rows", async () => {
  pricingSync.saveSyncedPricing({
    freetheai: { legacy: { input: 1, output: 2 } },
    customprov: { kept: { input: 3, output: 4 } },
  });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(fixture()), { status: 200 })) as typeof fetch;

  const result = await pricingSync.syncPricingFromSources({ sources: ["freetheai"] });
  assert.equal(result.success, true, result.error);
  const stored = pricingSync.getSyncedPricing();
  assert.equal(stored.freetheai, undefined);
  assert.equal(stored.fta?.["glm-5.3"]?.input, 0.6);
  assert.equal(stored.customprov?.kept?.input, 3);
});

test("a freetheai-only sync still rejects a shrunken freetheai map", async () => {
  pricingSync.saveSyncedPricing({ fta: storedModels("keep", 3) });
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        models: [{ slug: "glm-5.3", input_usd_per_mtok: 0.6, output_usd_per_mtok: 2.2 }],
      }),
      { status: 200 }
    )) as typeof fetch;

  const before = storedSnapshot();
  const result = await pricingSync.syncPricingFromSources({ sources: ["freetheai"] });
  assert.equal(result.success, false);
  assert.match(String(result.error), /Fetched price map rejected: 1 models, stored map has 3/);
  assert.equal(storedSnapshot(), before);
});

test("a litellm-only sync compares with the rows it replaces, not the carried-over fta rows", async () => {
  pricingSync.saveSyncedPricing({
    fta: storedModels("fta", 20),
    customprov: storedModels("cp", 10),
  });

  // 4 fetched models < half of the 10 replaced LiteLLM rows: still rejected.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(litellmCustomModels(4)), { status: 200 })) as typeof fetch;
  const rejected = await pricingSync.syncPricingFromSources({ sources: ["litellm"] });
  assert.equal(rejected.success, false);
  assert.match(String(rejected.error), /Fetched price map rejected: 4 models, stored map has 10/);

  // 5 fetched models >= half of the 10 replaced rows, though < half of all 30 stored rows.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(litellmCustomModels(5)), { status: 200 })) as typeof fetch;
  const accepted = await pricingSync.syncPricingFromSources({ sources: ["litellm"] });
  assert.equal(accepted.success, true, accepted.error);
  const stored = pricingSync.getSyncedPricing();
  assert.equal(Object.keys(stored.fta ?? {}).length, 20, "fta rows must survive");
  assert.equal(Object.keys(stored.customprov ?? {}).length, 5);
});

test("a litellm-only sync is not charged against stored fta rows when nothing else is stored", async () => {
  pricingSync.saveSyncedPricing({ fta: storedModels("fta", 20) });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(litellmCustomModels(2)), { status: 200 })) as typeof fetch;

  const result = await pricingSync.syncPricingFromSources({ sources: ["litellm"] });
  assert.equal(result.success, true, result.error);
  const stored = pricingSync.getSyncedPricing();
  assert.equal(Object.keys(stored.fta ?? {}).length, 20);
  assert.equal(Object.keys(stored.customprov ?? {}).length, 2);
});

test("a both-sources sync replaces the whole stored map and guards against truncation", async () => {
  pricingSync.saveSyncedPricing({
    fta: storedModels("fta", 10),
    customprov: storedModels("cp", 10),
  });
  globalThis.fetch = (async (url: string | URL | Request) =>
    serve(url, fixture(), litellmCustomModels(3))) as typeof fetch;

  const before = storedSnapshot();
  // 3 fta + 3 litellm = 6 fetched; 6 * 2 = 12 >= half of either 10-row bucket, but < 20 stored.
  const result = await pricingSync.syncPricingFromSources({ sources: ["litellm", "freetheai"] });
  assert.equal(result.success, false);
  assert.match(String(result.error), /Fetched price map rejected: 6 models, stored map has 20/);
  assert.equal(storedSnapshot(), before);
});

test("an empty or all-invalid freetheai list is rejected and keeps stored prices (CodeRabbit #3)", async () => {
  pricingSync.saveSyncedPricing({ fta: storedModels("keep", 3) });
  globalThis.fetch = (async (url: string | URL | Request) =>
    serve(
      url,
      { models: [{ slug: "bad", input_usd_per_mtok: -1, output_usd_per_mtok: 1 }] },
      {
        "openai/gpt-4o": {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.00001,
          litellm_provider: "openai",
          mode: "chat",
        },
        "openai/gpt-4o-mini": {
          input_cost_per_token: 0.00000015,
          output_cost_per_token: 0.0000006,
          litellm_provider: "openai",
          mode: "chat",
        },
      }
    )) as typeof fetch;
  const before = storedSnapshot();
  const result = await pricingSync.syncPricingFromSources({ sources: ["litellm", "freetheai"] });
  assert.equal(result.success, false);
  assert.match(String(result.error), /FreeTheAi/);
  assert.equal(storedSnapshot(), before);
});

test("freetheai fetch failure and invalid JSON surface as a failed sync, not a partial write", async () => {
  globalThis.fetch = (async () =>
    new Response("nope", { status: 503, statusText: "Service Unavailable" })) as typeof fetch;
  const failed = await pricingSync.syncPricingFromSources({ sources: ["freetheai"], dryRun: true });
  assert.equal(failed.success, false);
  assert.match(String(failed.error), /FreeTheAi/);

  globalThis.fetch = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
  const bad = await pricingSync.syncPricingFromSources({ sources: ["freetheai"], dryRun: true });
  assert.equal(bad.success, false);
  assert.match(String(bad.error), /invalid JSON/);
});
