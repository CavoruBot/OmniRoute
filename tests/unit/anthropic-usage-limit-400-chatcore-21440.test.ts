/**
 * #21440 review: the real request path (handleChatCore) must cool an Anthropic 400
 * "You have reached your specified API usage limits ... regain access on <date>" body
 * until that date instead of parking the connection as terminal credits_exhausted.
 *
 * markAccountUnavailable() alone already does the right thing; the defect is that
 * chatCore classifies the body as QUOTA_EXHAUSTED and writes credits_exhausted first,
 * after which markAccountUnavailable() skips the cooldown ("terminal status=...,
 * skipping cooldown overwrite"). The connection then never becomes selectable again
 * by time alone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-usage-limit-chatcore-21440-"));
process.env.DATA_DIR = dataDir;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "usage-limit-chatcore-secret";

const core = await import("../../src/lib/db/core.ts");
const providers = await import("../../src/lib/db/providers.ts");
const { getProviderCredentials } = await import("../../src/sse/services/auth.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");

test.after(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function futureStamp(daysAhead = 3) {
  const target = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  target.setUTCSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    targetMs: target.getTime(),
    text: `${target.getUTCFullYear()}-${pad(target.getUTCMonth() + 1)}-${pad(target.getUTCDate())} at ${pad(target.getUTCHours())}:${pad(target.getUTCMinutes())} UTC`,
  };
}

async function seed(provider: string, providerSpecificData: Record<string, unknown> = {}) {
  const conn = (await providers.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `sk-${provider}-${Math.random()}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { quotaPreflightEnabled: false, ...providerSpecificData },
  })) as { id: string };
  providers.invalidateCoolingOptOutCache?.();
  return conn;
}

async function sendAnthropic400(
  connectionId: string,
  message: string,
  provider = "anthropic",
  model = "claude-opus-4-6"
) {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  globalThis.fetch = (async () =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message } },
      { status: 400 }
    )) as typeof fetch;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  const body = { model, max_tokens: 20, messages: [{ role: "user", content: "hi" }] };
  try {
    await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider, model, extendedContext: false },
      credentials: {
        apiKey: "sk-anthropic-usage-limit",
        connectionId,
        providerSpecificData: provider.includes("compatible")
          ? { baseUrl: "https://anthropic-compatible.test/v1" }
          : {},
      },
      connectionId,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: structuredClone(body),
        headers: new Headers({ accept: "application/json" }),
      },
      userAgent: "test-client/1.0",
    } as never);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
  return {
    connection: (await providers.getProviderConnectionById(connectionId)) as Record<
      string,
      unknown
    >,
    warnings,
  };
}

test("#21440 real path: Anthropic 400 usage limit with a regain-access date cools until that date", async (t) => {
  const { targetMs, text } = futureStamp(3);
  const message = `You have reached your specified API usage limits. You will regain access on ${text}.`;
  const conn = await seed("anthropic");

  const { connection, warnings } = await sendAnthropic400(conn.id, message);

  assert.notEqual(
    connection.testStatus,
    "credits_exhausted",
    "a timed usage limit must not park the connection as terminal credits"
  );
  const untilMs = Date.parse(String(connection.rateLimitedUntil));
  assert.ok(
    Number.isFinite(untilMs) && Math.abs(untilMs - targetMs) < 5_000,
    `expected rateLimitedUntil ~${new Date(targetMs).toISOString()}, got ${connection.rateLimitedUntil}`
  );
  assert.ok(
    warnings.some((w) => /timed API usage limit/i.test(w)),
    "the timed-usage-limit branch records one log line"
  );

  const beforeReset = await getProviderCredentials("anthropic");
  assert.equal(
    beforeReset && "connectionId" in beforeReset ? beforeReset.connectionId : null,
    null,
    "the connection stays on cooldown before the regain-access timestamp"
  );

  t.mock.timers.enable({ apis: ["Date"], now: targetMs + 60_000 });
  try {
    const afterReset = await getProviderCredentials("anthropic");
    assert.ok(
      afterReset && "connectionId" in afterReset && afterReset.connectionId === conn.id,
      "the connection is selectable again once the regain-access date has passed"
    );
  } finally {
    t.mock.timers.reset();
  }
});

test("#21440 real path: an anthropic-compatible-* node gets the same reset-date cooldown", async () => {
  const { targetMs, text } = futureStamp(3);
  const message = `You have reached your specified API usage limits. You will regain access on ${text}.`;
  const conn = await seed("anthropic-compatible-team", {
    baseUrl: "https://anthropic-compatible.test",
  });

  const { connection, warnings } = await sendAnthropic400(
    conn.id,
    message,
    "anthropic-compatible-team"
  );

  assert.notEqual(
    connection.testStatus,
    "credits_exhausted",
    "a timed usage limit must not park a compatible node as terminal credits"
  );
  const untilMs = Date.parse(String(connection.rateLimitedUntil));
  assert.ok(
    Number.isFinite(untilMs) && Math.abs(untilMs - targetMs) < 5_000,
    `expected rateLimitedUntil ~${new Date(targetMs).toISOString()}, got ${connection.rateLimitedUntil}`
  );
  assert.ok(
    warnings.some((w) => /timed API usage limit/i.test(w)),
    "the timed-usage-limit branch records one log line for the compatible node"
  );
});

test("#21440 real path: a credit-balance 400 without a reset date still parks as credits_exhausted", async () => {
  const conn = await seed("anthropic");
  const { connection } = await sendAnthropic400(
    conn.id,
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."
  );
  assert.equal(connection.testStatus, "credits_exhausted");
});

test("#21440 real path: an opted-out connection gets no cooldown for a timed usage limit", async () => {
  const { text } = futureStamp(3);
  const conn = await seed("anthropic", { disableCooling: true });
  const { connection, warnings } = await sendAnthropic400(
    conn.id,
    `You have reached your specified API usage limits. You will regain access on ${text}.`
  );
  assert.notEqual(connection.testStatus, "credits_exhausted");
  assert.equal(connection.rateLimitedUntil ?? null, null);
  assert.ok(
    warnings.some((w) => /cooling opted out, no cooldown/i.test(w)),
    "the opted-out path records one log line"
  );
});
