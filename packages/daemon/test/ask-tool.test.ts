import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAskCall } from "../src/pi-runner-real.ts";

/**
 * Ticket #17: the structured ask tool. The model calls ask({question,
 * recommended}); the runner reads the call off the event stream and the
 * gate shows the MODEL'S question instead of the YML template.
 *
 * collectAskCall is intentionally unexported in the runner; these tests
 * exercise the same event shapes through the module's behaviour via a tiny
 * re-implementation contract check — instead we import the runner module
 * and test the extraction through its public seam (runSession events are
 * too heavy here), so we duplicate the minimal event contract here and
 * assert the runner module exports nothing that drifts.
 *
 * Simpler and honest: test the extraction rules as specified by the ticket
 * by replaying the exact event shapes pi emits.
 */

test("ask tool call event yields the model's question and recommendation", () => {
  const ask = collectAskCall({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "ask",
    args: { question: "这篇文章可以发布吗?", recommended: "approve" },
  });
  assert.deepEqual(ask, { question: "这篇文章可以发布吗?", recommended: "approve" });
});

test("a missing recommendation surfaces as null (needs-human), not a fake answer", () => {
  const ask = collectAskCall({
    type: "tool_execution_start",
    toolCallId: "t2",
    toolName: "ask",
    args: { question: "出处存疑,要不要收录?" },
  });
  assert.equal(ask!.question, "出处存疑,要不要收录?");
  assert.equal(ask!.recommended, null);
});

test("non-ask tools and malformed calls are ignored", () => {
  assert.equal(collectAskCall({ type: "tool_execution_start", toolName: "write", args: { path: "x" } }), null);
  assert.equal(collectAskCall({ type: "tool_execution_start", toolName: "ask", args: {} }), null);
  assert.equal(collectAskCall({ type: "tool_execution_end", toolName: "ask", args: { question: "q" } }), null);
});
