import assert from "node:assert/strict";
import { test } from "node:test";
import { commitGate, externalEditConflict, hashLocalFile } from "../src/provenance.ts";

function entry(source: string, sourceHash: string): string {
  return `---\ntitle: t\nsource: ${source}\nsource_hash: ${sourceHash}\n---\n\n正文`;
}

test("commitGate: valid local provenance passes with fingerprint", () => {
  const sourcePath = "inbox/a.md";
  const sourceContent = "原始文档内容";
  const hash = hashLocalFile(sourcePath, sourceContent);
  const verdict = commitGate(
    { path: "wiki/entry.md", content: entry(sourcePath, hash), provenance: { kind: "local", path: sourcePath, sourceHash: hash } },
    sourceContent,
  );
  assert.equal(verdict.decision, "pass");
  assert.match((verdict as any).fingerprint, /^local:inbox\/a\.md@[0-9a-f]{12}$/);
});

test("commitGate: no provenance → reject (physical, not warning)", () => {
  const verdict = commitGate(
    { path: "wiki/x.md", content: "no frontmatter", provenance: undefined as any },
    "src",
  );
  assert.equal(verdict.decision, "reject");
  assert.match((verdict as any).reason, /must declare a source/);
});

test("commitGate: frontmatter missing source fields → reject", () => {
  const verdict = commitGate(
    { path: "wiki/x.md", content: "---\ntitle: t\n---\nbody", provenance: { kind: "local", path: "inbox/a.md", sourceHash: "abc" } },
    "src",
  );
  assert.equal(verdict.decision, "reject");
  assert.match((verdict as any).reason, /lacks source\/source_hash/);
});

test("commitGate: hash mismatch → reject with both hash prefixes", () => {
  const verdict = commitGate(
    { path: "wiki/x.md", content: entry("inbox/a.md", "deadbeef0000"), provenance: { kind: "local", path: "inbox/a.md", sourceHash: "deadbeef0000" } },
    "actual content",
  );
  assert.equal(verdict.decision, "reject");
  assert.match((verdict as any).reason, /mismatch/);
});

test("commitGate: web provenance without URL → reject; with URL passes (snapshot optional)", () => {
  const noUrl = commitGate(
    { path: "wiki/w.md", content: entry("x", "h"), provenance: { kind: "web", sourceHash: "h" } },
    null,
  );
  assert.equal(noUrl.decision, "reject");
  // Web sources verify against a snapshot only when the caller captured one;
  // without it the recorded snapshot hash stands (T11 fetches and hashes).
  const withUrl = commitGate(
    { path: "wiki/w.md", content: entry("u", "h"), provenance: { kind: "web", url: "u", sourceHash: "h" } },
    null,
  );
  assert.equal(withUrl.decision, "pass");
  assert.match((withUrl as any).fingerprint, /^web:u@/);
  const withBadSnapshot = commitGate(
    { path: "wiki/w.md", content: entry("u", "h"), provenance: { kind: "web", url: "u", sourceHash: "h" } },
    "different snapshot content",
  );
  assert.equal(withBadSnapshot.decision, "reject");
  assert.match((withBadSnapshot as any).reason, /mismatch/);
});

test("externalEditConflict: produced vs on-disk divergence detected", () => {
  assert.equal(externalEditConflict("same", "same"), false);
  assert.equal(externalEditConflict("produced", "user edited"), true);
});
