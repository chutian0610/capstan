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

test("commitGate: web provenance without URL → reject; unverifiable snapshot → reject (ticket #18)", () => {
  const noUrl = commitGate(
    { path: "wiki/w.md", content: entry("x", "h"), provenance: { kind: "web", sourceHash: "h" } },
    null,
  );
  assert.equal(noUrl.decision, "reject");
  // Ticket #18: a declared URL+hash without the captured snapshot is just
  // the model's word — unverifiable entries are rejected, not waved through.
  const unverifiable = commitGate(
    { path: "wiki/w.md", content: entry("u", "h"), provenance: { kind: "web", url: "u", sourceHash: "h" } },
    null,
  );
  assert.equal(unverifiable.decision, "reject");
  assert.match((unverifiable as any).reason, /unverifiable/);
  // A snapshot that hashes to something else proves the entry wrong.
  const withBadSnapshot = commitGate(
    { path: "wiki/w.md", content: entry("u", "h"), provenance: { kind: "web", url: "u", sourceHash: "h" } },
    "different snapshot content",
  );
  assert.equal(withBadSnapshot.decision, "reject");
  assert.match((withBadSnapshot as any).reason, /mismatch/);
  const body = "captured page body";
  // Same algorithm the gate uses (path-prefixed hash).
  const matching = hashLocalFile("u", body);
  const withSnapshot = commitGate(
    { path: "wiki/w.md", content: entry("u", matching), provenance: { kind: "web", url: "u", sourceHash: matching } },
    body,
  );
  assert.equal(withSnapshot.decision, "pass");
  assert.match((withSnapshot as any).fingerprint, /^web:u@/);
});

test("externalEditConflict: produced vs on-disk divergence detected", () => {
  assert.equal(externalEditConflict("same", "same"), false);
  assert.equal(externalEditConflict("produced", "user edited"), true);
});
