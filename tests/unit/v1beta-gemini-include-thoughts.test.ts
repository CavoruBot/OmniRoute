import assert from "node:assert/strict";
import test from "node:test";

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { effortFromGeminiThinkingLevel } =
  await import("../../open-sse/translator/helpers/geminiThinkingEffort.ts");
const { openaiToGeminiRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");

const contents = [{ role: "user", parts: [{ text: "Explain gravity" }] }];

function declinedInternalBody(model: string) {
  return convertGeminiToInternal(
    {
      contents,
      generationConfig: { thinkingConfig: { thinkingLevel: "high", includeThoughts: false } },
    } as never,
    model,
    false
  );
}

test("convertGeminiToInternal preserves explicit includeThoughts: false (camelCase & snake_case)", () => {
  const camel = convertGeminiToInternal(
    {
      contents,
      generationConfig: { thinkingConfig: { thinkingLevel: "high", includeThoughts: false } },
    } as never,
    "gemini/gemini-4-neon",
    false
  );
  assert.equal(camel.reasoning_effort, "high");
  assert.equal(camel.includeThoughts, false);

  const snake = convertGeminiToInternal(
    {
      contents,
      generationConfig: { thinking_config: { thinking_level: "XHIGH", include_thoughts: false } },
    } as never,
    "gemini/gemini-4-neon",
    false
  );
  assert.equal(snake.reasoning_effort, "xhigh");
  assert.equal(snake.includeThoughts, false);

  const upstream = openaiToGeminiRequest(
    "gemini-4-neon",
    camel as unknown as Record<string, unknown>,
    false
  );
  assert.equal(upstream.generationConfig.thinkingConfig?.thinkingLevel, "high");
  assert.equal(upstream.generationConfig.thinkingConfig?.includeThoughts, undefined);
});

test("omitted or true includeThoughts does not set includeThoughts: false", () => {
  const omitted = convertGeminiToInternal(
    { contents, generationConfig: { thinkingConfig: { thinkingLevel: "medium" } } } as never,
    "gemini/gemini-4-neon",
    false
  );
  assert.equal("includeThoughts" in omitted, false);

  const enabled = convertGeminiToInternal(
    {
      contents,
      generationConfig: { thinkingConfig: { thinkingLevel: "medium", includeThoughts: true } },
    } as never,
    "gemini/gemini-4-neon",
    false
  );
  assert.equal("includeThoughts" in enabled, false);
});

test("includeThoughts is stripped for non-Gemini targets and kept for Gemini/Antigravity", () => {
  const openai = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-4o",
    { ...declinedInternalBody("openai/gpt-4o"), include_thoughts: false },
    false,
    {},
    "openai"
  ) as Record<string, unknown>;
  assert.equal("includeThoughts" in openai, false);
  assert.equal("include_thoughts" in openai, false);
  assert.ok(Array.isArray(openai.messages) && openai.messages.length === 1);

  const gemini = translateRequest(
    FORMATS.OPENAI,
    FORMATS.GEMINI,
    "gemini-4-neon",
    declinedInternalBody("gemini/gemini-4-neon"),
    false,
    {},
    "gemini"
  ) as { generationConfig?: { thinkingConfig?: Record<string, unknown> } };
  assert.equal(gemini.generationConfig?.thinkingConfig?.thinkingLevel, "high");
  assert.equal("includeThoughts" in (gemini.generationConfig?.thinkingConfig ?? {}), false);

  const antigravity = translateRequest(
    FORMATS.OPENAI,
    FORMATS.ANTIGRAVITY,
    "gemini-4-neon",
    declinedInternalBody("antigravity/gemini-4-neon"),
    false,
    { projectId: "proj-test" },
    "antigravity"
  ) as { request?: { generationConfig?: { thinkingConfig?: Record<string, unknown> } } };
  assert.equal(antigravity.request?.generationConfig?.thinkingConfig?.thinkingLevel, "high");
  assert.equal(
    "includeThoughts" in (antigravity.request?.generationConfig?.thinkingConfig ?? {}),
    false
  );
});

test("effortFromGeminiThinkingLevel handles xhigh case-insensitively", () => {
  assert.equal(effortFromGeminiThinkingLevel("xhigh"), "xhigh");
  assert.equal(effortFromGeminiThinkingLevel("XHIGH"), "xhigh");
  assert.equal(effortFromGeminiThinkingLevel(" xHigh "), "xhigh");
});

test("signature isolation invariant stays intact on convertGeminiToInternal", () => {
  const foreignSig = Buffer.from("foreign-signature").toString("base64");
  const internal = convertGeminiToInternal(
    {
      contents: [
        { role: "user", parts: [{ text: "Call tool" }] },
        {
          role: "model",
          parts: [{ functionCall: { name: "lookup", args: {} }, thoughtSignature: foreignSig }],
        },
      ],
    } as never,
    "openai/other-model",
    false
  );
  assert.equal(JSON.stringify(internal).includes(foreignSig), false);
});
