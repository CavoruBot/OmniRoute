/**
 * #23656: a live Codex catalog can advertise inline audio, and combo admission now
 * accepts that declaration. The app-server transport has no audio user-input shape,
 * so it must refuse the turn instead of answering from the text only.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CodexAppServerExecutor } from "../../open-sse/executors/codex-app-server.ts";
import { comboTargetDecision } from "../../open-sse/services/combo/statusDecisionTable.ts";
import { fakeTransport, makeExecuteInput, makeFakeSocket } from "./_helpers/codexAppServerFakes.ts";

const message = (part: unknown) => ({
  input: [{ role: "user", content: [{ type: "input_text", text: "transcribe this" }, part] }],
});

for (const [name, part] of [
  ["input_audio", { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }],
  ["audio", { type: "audio", audio: { data: "UklGRg==" } }],
  ["audio_url", { type: "audio_url", audio_url: "https://example.test/clip.wav" }],
  ["audio source", { source: { media_type: "audio/wav", data: "UklGRg==" } }],
] as const) {
  test(`CodexAppServerExecutor: refuses inline audio (${name}) instead of dropping the recording`, async () => {
    let transportCalls = 0;
    const executor = new CodexAppServerExecutor({
      websocketFn: async () => {
        transportCalls += 1;
        throw new Error("the app-server transport must not be called for audio input");
      },
    });

    const result = await executor.execute(makeExecuteInput({ body: message(part) }));
    const response = "response" in result ? result.response : result;

    assert.equal(response.status, 400);
    assert.equal(transportCalls, 0, "audio must be refused before a turn is started");
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    assert.equal(body.error?.code, "codex_app_server_audio_unsupported");
    assert.match(body.error?.message ?? "", /audio/i);
    // A combo must advance to its other models instead of holding on this refusal.
    assert.equal(comboTargetDecision(400, body.error?.message), "advance");
  });
}

/** Drive a full streaming turn against a fake transport; returns the SSE text. */
async function runTurn(body: unknown): Promise<{ calls: number; sseText: string }> {
  const ctrl = makeFakeSocket();
  const { fn, calls } = fakeTransport(ctrl);
  const executor = new CodexAppServerExecutor({ websocketFn: fn });

  const originalSend = ctrl.socket.send;
  ctrl.socket.send = (data: string) => {
    originalSend(data);
    const frame = JSON.parse(data) as Record<string, unknown>;
    if (frame.id == null || !frame.method) return;
    queueMicrotask(() => {
      if (frame.method === "thread/start") {
        ctrl.emit({ jsonrpc: "2.0", id: frame.id, result: { threadId: "thr_1" } });
      } else if (frame.method === "turn/start") {
        ctrl.emit({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { delta: "Hi" },
        });
        ctrl.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: {} } });
        ctrl.emit({ jsonrpc: "2.0", id: frame.id, result: {} });
      } else {
        ctrl.emit({ jsonrpc: "2.0", id: frame.id, result: {} });
      }
    });
  };

  const result = await executor.execute(makeExecuteInput({ body }));
  const response = "response" in result ? result.response : result;
  assert.equal(response.status, 200);
  // Drain the SSE body so the turn settles instead of leaving the stream open.
  const sseText = await response.text();
  return { calls: calls.length, sseText };
}

test("CodexAppServerExecutor: a text-only turn still reaches the transport", async () => {
  const { calls, sseText } = await runTurn({ input: "hello there" });
  assert.equal(calls, 1, "a text-only turn must still open the transport");
  assert.match(sseText, /\[DONE\]/);
});

test("CodexAppServerExecutor: string content parts are not mistaken for audio", async () => {
  const { calls, sseText } = await runTurn(message("transcribe this"));
  assert.equal(calls, 1, "a string content part must still reach the transport");
  assert.match(sseText, /\[DONE\]/);
});

test("CodexAppServerExecutor: a null content part is not mistaken for audio", async () => {
  const { calls } = await runTurn(message(null));
  assert.equal(calls, 1, "a null content part must still reach the transport");
});

test("CodexAppServerExecutor: an image turn still reaches the transport", async () => {
  const { calls } = await runTurn(
    message({ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" })
  );
  assert.equal(calls, 1, "an image part must still reach the transport");
});
