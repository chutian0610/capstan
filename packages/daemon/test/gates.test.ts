import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { artifactsGate, retryDecision } from "../src/gates.ts";

const entrySchema = Type.Object({ title: Type.String(), source: Type.String() });

// ---- artifactsGate: existence ----

test("empty artifacts → retryable-fail", () => {
  const verdict = artifactsGate([], {});
  assert.equal(verdict.decision, "retryable-fail");
});

test("requireNonEmpty:false passes on empty", () => {
  const verdict = artifactsGate([], { requireNonEmpty: false });
  assert.equal(verdict.decision, "pass");
});

// ---- artifactsGate: expected dirs ----

test("artifact inside expected dir passes", () => {
  const verdict = artifactsGate([{ path: "wiki/entry.md", content: "{}" }], { expectedDirs: ["wiki"] });
  assert.equal(verdict.decision, "pass");
});

test("artifact outside expected dirs → retryable-fail with paths", () => {
  const verdict = artifactsGate([{ path: "inbox/stray.md", content: "{}" }], { expectedDirs: ["wiki"] });
  assert.equal(verdict.decision, "retryable-fail");
  assert.match((verdict as { reason: string }).reason, /inbox\/stray\.md/);
});

// ---- artifactsGate: schema ----

test("valid schema-conformant artifact passes", () => {
  const verdict = artifactsGate(
    [{ path: "wiki/a.json", content: JSON.stringify({ title: "t", source: "s" }) }],
    { schema: entrySchema },
  );
  assert.equal(verdict.decision, "pass");
});

test("schema violation → retryable-fail with first error", () => {
  const verdict = artifactsGate([{ path: "wiki/bad.json", content: JSON.stringify({ title: "t" }) }], {
    schema: entrySchema,
  });
  assert.equal(verdict.decision, "retryable-fail");
  assert.match((verdict as { reason: string }).reason, /source/);
});

test("non-JSON artifact → retryable-fail", () => {
  const verdict = artifactsGate([{ path: "wiki/x.json", content: "not json" }], { schema: entrySchema });
  assert.equal(verdict.decision, "retryable-fail");
  assert.match((verdict as { reason: string }).reason, /not valid JSON/);
});

test("no schema config skips content validation", () => {
  const verdict = artifactsGate([{ path: "wiki/free.md", content: "any text" }], {});
  assert.equal(verdict.decision, "pass");
});

// ---- retryDecision ----

test("retry policy: attempts within limit retryable, beyond limit parked", () => {
  const table: Array<{ attempt: number; max: number; expect: string }> = [
    { attempt: 1, max: 2, expect: "retryable-fail" },
    { attempt: 2, max: 2, expect: "retryable-fail" },
    { attempt: 3, max: 2, expect: "parked-fail" },
    { attempt: 4, max: 2, expect: "parked-fail" },
    { attempt: 1, max: 0, expect: "parked-fail" },
  ];
  for (const row of table) {
    const verdict = retryDecision(row.attempt, row.max);
    assert.equal(verdict.decision, row.expect, `attempt=${row.attempt} max=${row.max}`);
  }
});
