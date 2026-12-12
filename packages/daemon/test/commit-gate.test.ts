import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { hashLocalFile } from "../src/provenance.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t6-"));
  tempRoots.push(root);
  return root;
}

const SOURCE_REL = "inbox/a.md";
const SOURCE_CONTENT = "原始文档:capstan 出处测试";

function entryWithProvenance(sourceHash: string): string {
  return `---\ntitle: 提炼条目\nsource: ${SOURCE_REL}\nsource_hash: ${sourceHash}\n---\n\n提炼后的知识条目`;
}

/** Session producing one well-formed entry with correct provenance. */
function goodCommitJsonl(sourceHash: string): string {
  return [
    JSON.stringify({ type: "artifact", path: "wiki/entry.md", content: entryWithProvenance(sourceHash) }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

const commitFlowYml = [
  "name: ingest",
  "title: Ingest",
  "triggers:",
  "  manual:",
  "    inputs:",
  "stages:",
  "  - name: distill",
  "    skill: distill",
  "    tools: []",
  "    gate:",
  "      command:",
  "        name: commit",
  "        requireProvenance: true",
].join("\n");

async function startCommitDaemon(runner: FakePiRunner, seedSource = true) {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "gated");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: gated\ntitle: Gated Pack\nversion: 0.0.1\nassetDirs:\n  - inbox\n  - wiki\n");
  writeFileSync(join(packDir, "workflows", "ingest.flow.yml"), commitFlowYml);
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/gated/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "gated").workspace;
  if (seedSource) {
    // Seed the source document into the workspace inbox.
    writeFileSync(join(ws.root, SOURCE_REL), SOURCE_CONTENT);
  }
  return { daemon, workspaceId: ws.id as number, workspaceRoot: ws.root as string };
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
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}; reason=${res.json.parkedReason}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("commit gate: valid provenance → file written, asset indexed, git commit", async () => {
  const sourceHash = hashLocalFile(SOURCE_REL, SOURCE_CONTENT);
  const runner = new FakePiRunner([{ jsonl: goodCommitJsonl(sourceHash) }]);
  const { daemon, workspaceId, workspaceRoot } = await startCommitDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.status, "completed");

  // File on disk.
  const entryPath = join(workspaceRoot, "wiki", "entry.md");
  assert.ok(existsSync(entryPath), "entry written to workspace");
  assert.match(readFileSync(entryPath, "utf8"), /提炼后的知识条目/);

  // Asset index in DB (workspace assets API).
  const assets = await httpJson(daemon, "GET", `/workspaces/${workspaceId}/assets`);
  assert.equal(assets.status, 200);
  assert.equal(assets.json.assets.length, 1);
  assert.equal(assets.json.assets[0].path, "wiki/entry.md");
  assert.match(assets.json.assets[0].fingerprint, /^local:inbox\/a\.md@/);

  // Git history records the commit.
  const log = git(workspaceRoot, "log", "--oneline");
  assert.match(log, /run #\d+ committed 1 entry/);
});

test("commit gate: bad provenance hash → entry never lands (physical rejection)", async () => {
  const runner = new FakePiRunner([
    { jsonl: goodCommitJsonl("deadbeefdead") },
    { jsonl: goodCommitJsonl("deadbeefdead") },
    { jsonl: goodCommitJsonl("deadbeefdead") },
    { jsonl: goodCommitJsonl("deadbeefdead") },
  ]);
  const { daemon, workspaceId, workspaceRoot } = await startCommitDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /mismatch/);
  // 拒收即不存在: no file, no asset, no commit.
  assert.ok(!existsSync(join(workspaceRoot, "wiki", "entry.md")), "rejected entry must not exist");
  const assets = await httpJson(daemon, "GET", `/workspaces/${workspaceId}/assets`);
  assert.equal(assets.json.assets.length, 0);
  const log = git(workspaceRoot, "log", "--oneline");
  assert.equal(log.split("\n").length, 1, "only the init commit exists");
});

test("commit gate: entry without provenance frontmatter → reject", async () => {
  const noProv = [
    JSON.stringify({ type: "artifact", path: "wiki/bad.md", content: "---\ntitle: no source\n---\nbody" }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const runner = new FakePiRunner([{ jsonl: noProv }, { jsonl: noProv }, { jsonl: noProv }, { jsonl: noProv }]);
  const { daemon, workspaceId } = await startCommitDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /lacks source\/source_hash|lacks source/);
});

test("external edit during run → parked, engine never overwrites", async () => {
  const sourceHash = hashLocalFile(SOURCE_REL, SOURCE_CONTENT);
  const runner = new FakePiRunner([{ jsonl: goodCommitJsonl(sourceHash) }]);
  const { daemon, workspaceId, workspaceRoot } = await startCommitDaemon(runner);
  // User creates a conflicting file at the target path BEFORE the run reads it.
  const target = join(workspaceRoot, "wiki", "entry.md");
  writeFileSync(target, "用户手工编辑的内容");
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /changed on disk during the run/);
  // The user's content survives untouched.
  assert.equal(readFileSync(target, "utf8"), "用户手工编辑的内容");
});

test("a rejected entry is not swept into git by a LATER successful commit (#18)", async () => {
  // The old bug: gitCommitAll used `git add -A`, so a candidate rejected in
  // run 1 (its file already written by the session) got committed by run 2's
  // success — "拒收即不存在" broken at the git layer.
  const bad = goodCommitJsonl("deadbeefdead");
  const good = goodCommitJsonl(hashLocalFile(SOURCE_REL, SOURCE_CONTENT));
  const runner = new FakePiRunner([
    { jsonl: bad }, { jsonl: bad }, { jsonl: bad }, // run 1: rejected ×3 → parked
    { jsonl: good }, // run 2: same flow, a VALID entry → commit succeeds
  ]);
  const { daemon, workspaceId, workspaceRoot } = await startCommitDaemon(runner);
  const started1 = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, started1.json.runId, ["parked"]);

  // Run 2 (same stage, now with valid provenance) commits successfully.
  const started2 = await httpJson(daemon, "POST", "/packs/gated/flows/ingest/runs", { workspaceId, inputs: {} });
  const run2 = await waitForRunStatus(daemon, started2.json.runId, ["completed"]);
  assert.equal(run2.status, "completed");

  // Run 2's commit exists — but run 1's REJECTED entry was never on disk,
  // so it cannot be in the history at all.
  const names = git(workspaceRoot, "log", "--all", "--diff-filter=A", "--name-only", "--pretty=format:");
  assert.match(names, /wiki\/entry\.md/, "the valid entry landed");
  const assets = await httpJson(daemon, "GET", `/workspaces/${workspaceId}/assets`);
  assert.equal(assets.json.assets.length, 1, "only the valid entry is in the store");
});
