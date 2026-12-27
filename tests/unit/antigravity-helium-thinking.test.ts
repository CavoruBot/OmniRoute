import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-helium-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-ag-helium-secret";

const { openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

type Envelope = {
  request: {
    contents?: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  };
};

function withEnv(key: string, value: string | undefined, fn: () => void) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("openaiToAntigravityRequest treats gemini-helium models as thinking Gemini (context mode)", () => {
  const body = {
    model: "gemini-helium-high",
    messages: [
      { role: "user", content: "Check weather" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_unsigned_helium",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_unsigned_helium", content: "sunny" },
      { role: "user", content: "Thanks" },
    ],
  };

  for (const model of ["gemini-helium", "gemini-helium-high", "antigravity/gemini-helium-medium"]) {
    withEnv("ANTIGRAVITY_ALLOW_SIGNATURE_BYPASS", undefined, () => {
      const env = openaiToAntigravityRequest(model, body, false, {
        projectId: "proj-test",
        _signatureNamespace: `ns-${model}`,
      }) as Envelope;
      const serialized = JSON.stringify(env.request.contents);
      assert.ok(
        !serialized.includes("skip_thought_signature_validator"),
        `${model} must not emit the bypass sentinel without the env opt-in: ${serialized}`
      );
      assert.ok(
        serialized.includes("previous_tool_result_context"),
        `${model} must contextualize unsigned tool calls: ${serialized}`
      );
    });
  }

  withEnv("ANTIGRAVITY_ALLOW_SIGNATURE_BYPASS", "1", () => {
    const env = openaiToAntigravityRequest("gemini-helium-high", body, false, {
      projectId: "proj-test",
      _signatureNamespace: "ns-helium-bypass",
    }) as Envelope;
    const parts = (env.request.contents ?? []).flatMap((c) => c.parts);
    const fcPart = parts.find((p) => "functionCall" in p);
    assert.equal(fcPart?.thoughtSignature, "skip_thought_signature_validator");
  });
});
