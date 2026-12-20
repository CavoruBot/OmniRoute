import assert from "node:assert/strict";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("global-fallback-no-replay");
const { buildClaudeResponse, buildRequest, combosDb, handleChat, seedConnection, settingsDb } =
  harness;
const originalFetch = globalThis.fetch;

test.beforeEach(async () => {
  await harness.resetStorage();
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
});
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});
test.after(async () => {
  await harness.cleanup();
});

for (const status of [502, 503]) {
  for (const marked of [true, false]) {
    test(`global fallback ${marked ? "stops on a no-replay" : "accepts an ordinary"} ${status}`, async () => {
      // Exercise the handler's real response marker, not a client-supplied header.
      await seedConnection("openai", {
        providerSpecificData: marked ? { apiType: "custom-json" } : {},
      });
      await seedConnection("claude");
      const model = `fallback-policy-${status}-${marked}`;
      await combosDb.createCombo({
        name: model,
        strategy: "priority",
        models: ["openai/gpt-4.1"],
        config: { maxRetries: 0, retryDelayMs: 0 },
      });
      await settingsDb.updateSettings({ globalFallbackModel: "claude/claude-sonnet-4.6" });
      const attempts: string[] = [];
      globalThis.fetch = async (_url, init) => {
        const target = JSON.parse(String(init?.body)).model;
        attempts.push(target);
        if (target === "claude-sonnet-4.6") return buildClaudeResponse("Fallback answered");
        return Response.json(
          { error: { message: "Endpoint unavailable", type: "server_error" } },
          { status }
        );
      };
      const response = await handleChat(
        buildRequest({
          body: { model, stream: false, messages: [{ role: "user", content: model }] },
        })
      );
      assert.deepEqual(attempts, marked ? ["gpt-4.1"] : ["gpt-4.1", "claude-sonnet-4.6"]);
      assert.equal(response.status, marked ? status : 200);
    });
  }
}

test("global fallback custom JSON node answering 502 is called only once", async () => {
  // The fallback connection carries the custom-json apiType that markCustomJsonNoReplay
  // reads, so its 502 is marked no-replay: the bounded transient retry around the
  // fallback must not resend it.
  await seedConnection("openai");
  await seedConnection("groq", { providerSpecificData: { apiType: "custom-json" } });
  const model = "fallback-custom-json-502";
  await combosDb.createCombo({
    name: model,
    strategy: "priority",
    models: ["openai/gpt-4.1"],
    config: { maxRetries: 0, retryDelayMs: 0 },
  });
  await settingsDb.updateSettings({ globalFallbackModel: "groq/openai/gpt-oss-120b" });
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const target = JSON.parse(String(init?.body)).model;
    attempts.push(target);
    return Response.json(
      { error: { message: "Endpoint unavailable", type: "server_error" } },
      { status: 502 }
    );
  };
  const response = await handleChat(
    buildRequest({
      body: { model, stream: false, messages: [{ role: "user", content: model }] },
    })
  );
  assert.deepEqual(
    attempts,
    ["gpt-4.1", "openai/gpt-oss-120b"],
    "the business node must receive one copy"
  );
  assert.equal(response.status, 502);
});
