import test from "node:test";
import assert from "node:assert/strict";

const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");

type Msg = Record<string, unknown>;

function translate(input: Msg[]): Msg[] {
  const result = openaiResponsesToOpenAIRequest(
    "gpt-4o",
    { model: "gpt-4o", input },
    false,
    null
  ) as { messages: Msg[] };
  return result.messages;
}

test("#23329: standalone send_message_to_thread handoff without call_id is preserved as user context", () => {
  const messages = translate([
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply BLUE" }] },
    {
      type: "function_call_output",
      name: "send_message_to_thread",
      call_id: "",
      output: "Correction: reply RED instead.",
    },
  ]);

  assert.equal(
    messages.some((m) => m.role === "tool"),
    false
  );
  const handoffMsg = messages.find(
    (m) =>
      m.role === "user" &&
      typeof m.content === "string" &&
      m.content.includes("send_message_to_thread") &&
      m.content.includes("Correction: reply RED instead.")
  );
  assert.ok(handoffMsg, "Expected send_message_to_thread handoff to be preserved as user context");
});

test("#23329: arbitrary empty-call_id function_call_output without a matching call remains dropped (#2893)", () => {
  const messages = translate([
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply BLUE" }] },
    {
      type: "function_call_output",
      name: "some_other_tool",
      call_id: "",
      output: "should still be dropped",
    },
  ]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "user");
  assert.equal(JSON.stringify(messages).includes("should still be dropped"), false);
});

test("#23329: paired send_message_to_thread with valid call_id stays a normal tool message", () => {
  const messages = translate([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    {
      type: "function_call",
      call_id: "call_handoff_1",
      name: "send_message_to_thread",
      arguments: "{}",
    },
    {
      type: "function_call_output",
      name: "send_message_to_thread",
      call_id: "call_handoff_1",
      output: "delivered",
    },
  ]);

  const toolMsg = messages.find((m) => m.role === "tool");
  assert.deepEqual(toolMsg, {
    role: "tool",
    tool_call_id: "call_handoff_1",
    content: "delivered",
  });
});

test("#23329: standalone handoff without output is dropped instead of throwing", () => {
  const messages = translate([
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply BLUE" }] },
    { type: "function_call_output", name: "send_message_to_thread", call_id: "" },
  ]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "user");
  assert.equal(JSON.stringify(messages).includes("send_message_to_thread"), false);
});

test("#23329: a blank-id handoff still pairs with an unrelated pending call (pre-existing claim order)", () => {
  const messages = translate([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "function_call", call_id: "call_other", name: "lookup", arguments: "{}" },
    {
      type: "function_call_output",
      name: "send_message_to_thread",
      call_id: "",
      output: "handoff text",
    },
  ]);

  // #2893 pairing claims the oldest pending call for a blank call_id before the #23329
  // handoff branch runs, so this stays that call's tool result rather than labelled user
  // context. Pinned here so the pre-existing intent is explicit and not mistaken for a
  // regression of this fix.
  assert.deepEqual(
    messages.map((m) => [m.role, m.tool_call_id ?? null, m.content]),
    [
      ["user", null, [{ type: "text", text: "go" }]],
      ["assistant", null, null],
      ["tool", "call_other", "handoff text"],
    ]
  );
  assert.equal(
    messages.some((m) => m.role === "user" && String(m.content).includes("[Cross-thread handoff")),
    false
  );
});
