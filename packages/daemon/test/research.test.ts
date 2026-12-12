import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { webFingerprint, webEntryFrontmatter } from "../src/web-fetch.ts";
import { hashLocalFile } from "../src/provenance.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t11-"));
  tempRoots.push(root);
  return root;
}

// ---- web provenance fingerprints ----

test("webFingerprint: url + snapshot hash, frontmatter block well-formed", () => {
  const fp = webFingerprint("https://example.com/a", "abc123def4567890");
  assert.equal(fp, "web:https://example.com/a@abc123def456");
  const fm = webEntryFrontmatter("https://example.com/a", "abc123def4567890");
  assert.match(fm, /^---\nsource: https:\/\/example\.com\/a\nsource_hash: abc123def4567890\n---$/);
});

// ---- research flow through the daemon ----

const RESEARCH_BODY = "抓取到的页面原文:SM-2 间隔复习算法的来源内容。";
// Hash over (url\u0000 body) — the same algorithm the commit gate verifies with.
const RESEARCH_SNAPSHOT = hashLocalFile("https://example.com/research", RESEARCH_BODY);
const researchEntry = `---
title: 研究草稿
source: https://example.com/research
source_hash: ${RESEARCH_SNAPSHOT}
---

围绕主题的研究草稿正文`;

function researchStageJsonl(kind: "explore" | "draft" | "review" | "commit"): string {
  if (kind === "explore" || kind === "draft") {
    const payload =
      kind === "draft"
        ? JSON.stringify({ type: "artifact", path: "wiki/research-draft.md", content: researchEntry })
        : JSON.stringify({ type: "message_delta", role: "assistant", text: "collected sources" });
    return [
      payload,
      JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
      JSON.stringify({ type: "session_end", reason: "completed" }),
    ].join("\n");
  }
  if (kind === "review") {
    return [
      JSON.stringify({
        type: "artifact",
        path: "wiki/research-draft.md",
        content: researchEntry,
      }),
      JSON.stringify({ type: "ask", question: "研究草稿的出处是否真实?", recommended: "approve" }),
      JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
      JSON.stringify({ type: "session_end", reason: "completed" }),
    ].join("\n");
  }
  return [
    JSON.stringify({
      type: "artifact",
      path: "wiki/research-draft.md",
      content: researchEntry,
    }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

async function startResearchDaemon() {
  const stateRoot = freshTempRoot();
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "learning");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: learning\ntitle: L\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  // Mirrors the vendored research flow shape (4 stages, fetch whitelisted on explore).
  writeFileSync(
    join(packDir, "workflows", "research.flow.yml"),
    [
      "name: research",
      "title: 主题研究",
      "triggers:",
      "  manual:",
      "    inputs:",
      "      - name: topic",
      "        type: text",
      "        label: 研究主题",
      "stages:",
      "  - name: explore",
      "    skill: explore",
      "    tools:",
      "      - fetch",
      "    provider: zai",
      "    model: glm-5.2",
      "  - name: draft",
      "    skill: draft",
      "    tools:",
      "      - write",
      "  - name: review",
      "    skill: review",
      "    tools: []",
      "    gate:",
      "      artifacts:",
      "        expectedDirs:",
      "          - wiki",
      "      ask:",
      "        question: 出处可靠?",
      "  - name: commit",
      "    skill: commit",
      "    tools: []",
      "    gate:",
      "      command:",
      "        name: commit",
      "        requireProvenance: true",
    ].join("\n"),
  );
  // The commit gate verifies a web entry against the SNAPSHOT the fetch tool
  // persisted (ticket #18): seed .snapshots/<hash> with the body the hash
  // was computed over. Same algorithm as hashLocalFile(path-prefixed).
  const runner = new FakePiRunner([
    { jsonl: researchStageJsonl("explore") },
    { jsonl: researchStageJsonl("draft") },
    { jsonl: researchStageJsonl("review") },
    { jsonl: researchStageJsonl("commit") },
  ]);
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const wsRoot = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.root;
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.id;
  // The snapshot the entry's declared hash was computed over (fetch tool
  // persists these at fetch time; the gate verifies against them).
  const snapshotHash = hashLocalFile("https://example.com/research", RESEARCH_BODY);
  mkdirSync(join(wsRoot, ".snapshots"), { recursive: true });
  writeFileSync(join(wsRoot, ".snapshots", snapshotHash), RESEARCH_BODY);
  // And the entry's frontmatter must declare THAT hash (the fixture's fake
  // one would now be rejected as unverifiable — by design).
  return { daemon, workspaceId, snapshotHash };
}

function httpJson(daemon: StartedDaemon, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          authorization: `Bearer ${daemon.authToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }),
        );
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForRunStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("research flow: topic form input → full gated path → web-sourced entry lands", async () => {
  const { daemon, workspaceId } = await startResearchDaemon();
  // Manual inputs schema exposes the topic text box.
  const flows = await httpJson(daemon, "GET", "/packs/learning/flows");
  const research = flows.json.flows.find((f: { name: string }) => f.name === "research");
  assert.ok(research, "research flow listed");
  assert.deepEqual(research.manualInputs, [{ name: "topic", type: "text", label: "研究主题" }]);
  // Per-Stage provider/model visible in the snapshot.
  const started = await httpJson(daemon, "POST", "/packs/learning/flows/research/runs", {
    workspaceId,
    inputs: { topic: "SM-2 间隔复习算法" },
  });
  assert.equal(started.status, 202);
  // Parks at the review ask gate.
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /出处/);
  // Approve → commit stage lands the web-sourced entry.
  await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, { decision: "approve", note: "来源可信" });
  const done = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(done.status, "completed");
  // Asset indexed with a web fingerprint.
  const assets = await httpJson(daemon, "GET", `/workspaces/${workspaceId}/assets`);
  assert.equal(assets.json.assets.length, 1);
  assert.match(assets.json.assets[0].fingerprint, /^web:https:\/\/example\.com\/research@/);
});

test("research flow: reject path leaves the draft uncommitted", async () => {
  const { daemon, workspaceId } = await startResearchDaemon();
  const started = await httpJson(daemon, "POST", "/packs/learning/flows/research/runs", {
    workspaceId,
    inputs: { topic: "另一个主题" },
  });
  await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  const answered = await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, { decision: "reject", note: "出处存疑" });
  assert.equal(answered.status, 202);
  const run = await waitForRunStatus(daemon, started.json.runId, ["rejected"]);
  assert.equal(run.status, "rejected");
  const assets = await httpJson(daemon, "GET", `/workspaces/${workspaceId}/assets`);
  assert.equal(assets.json.assets.length, 0, "rejected draft never lands");
});
