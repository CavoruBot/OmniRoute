/**
 * #18668: converting the set-retry `for` loop into a `while` loop removed the
 * compensating increment behind the account-queue grant's `setTry--`. The
 * counter went negative on the eligibility recheck, so the bottom
 * `setTry < maxSetRetries` check let a `maxSetRetries: 0` combo dispatch an
 * extra full set retry after a granted queued attempt failed.
 *
 * The grant recheck is the same undelivered attempt, not a retry: it must not
 * spend or create set-retry budget.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const oldDir = process.env.DATA_DIR;
const dir = mkdtempSync(join(tmpdir(), "omniroute-combo-queue-set-retry-"));
process.env.DATA_DIR = dir;

const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { acquire, buildAccountSemaphoreKey, getStats, resetAll } =
  await import("../../open-sse/services/accountSemaphore.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

test.after(() => {
  resetAll();
  resetDbInstance();
  if (oldDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = oldDir;
  rmSync(dir, { recursive: true, force: true });
});

const provider = "kimi-coding";
const model = "kimi-coding/kimi-for-coding";
const log = { info() {}, warn() {}, error() {}, debug() {} };
const scenarioName = "fixture-queue-set-retry";

function seed(id: string) {
  getDbInstance()
    .prepare(
      "INSERT INTO provider_connections (id, provider, auth_type, is_active, max_concurrent, created_at, updated_at) VALUES (?, ?, 'oauth', 1, 1, datetime('now'), datetime('now'))"
    )
    .run(id, provider);
}

function occupy(id: string) {
  return acquire(buildAccountSemaphoreKey({ provider, accountKey: id }), { maxConcurrency: 1 });
}

function serverError() {
  return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 2200;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "expected queue state was never reached");
}

test("a granted account-queue recheck must not run an extra set retry with maxSetRetries: 0", async () => {
  const id = "queue-grant-set-retry";
  seed(id);
  const release = await occupy(id);
  let calls = 0;
  const pending = handleComboChat({
    body: { messages: [] },
    log,
    allCombos: null,
    combo: {
      name: scenarioName,
      strategy: "priority",
      models: [{ id, kind: "model", providerId: provider, model, connectionId: id }],
      config: {
        maxRetries: 0,
        retryDelayMs: 0,
        fallbackDelayMs: 0,
        maxSetRetries: 0,
        setRetryDelayMs: 0,
      },
    },
    handleSingleModel: async () => {
      calls += 1;
      return serverError();
    },
    isModelAvailable: async () => true,
  });
  try {
    await waitUntil(() => getStats()[provider + ":" + id]?.queued === 1);
    assert.equal(calls, 0, "the occupied account must not be dispatched before the queue grant");
    release();
    const res = await pending;
    assert.equal(
      calls,
      1,
      "the granted recheck is the same attempt; maxSetRetries: 0 must not allow another set retry"
    );
    assert.equal(res.status, 500);
  } finally {
    release();
    await pending.catch(() => {});
  }
});
