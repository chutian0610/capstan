import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t7-"));
  tempRoots.push(root);
  return root;
}

/** Distill session that emits a valid commit-gate entry for the given source. */
function distillJsonl(sourceRel: string): string {
  const sourceContent = `content of ${sourceRel}`;
  const hash = createHash("sha256").update(`${sourceRel}\u0000${sourceContent}`).digest("hex");
  return [
    JSON.stringify({
      type: "artifact",
      path: `wiki/${sourceRel.split("/").pop()}`,
      content: `---\ntitle: entry\nsource: ${sourceRel}\nsource_hash: ${hash}\n---\n\n提炼`,
    }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

/** Review session: re-emits the entry and raises the structured ask (parks once). */
function reviewJsonl(sourceRel: string): string {
  const sourceContent = `content of ${sourceRel}`;
  const hash = createHash("sha256").update(`${sourceRel}\u0000${sourceContent}`).digest("hex");
  return [
    JSON.stringify({
      type: "artifact",
      path: `wiki/${sourceRel.split("/").pop()}`,
      content: `---\ntitle: entry\nsource: ${sourceRel}\nsource_hash: ${hash}\n---\n\n提炼`,
    }),
    JSON.stringify({ type: "ask", question: `出处可靠吗(${sourceRel})?`, recommended: "approve" }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

/** Commit stage session: the entry re-emitted so the commit gate can land it. */
function commitJsonl(sourceRel: string): string {
  const sourceContent = `content of ${sourceRel}`;
  const hash = createHash("sha256").update(`${sourceRel}\u0000${sourceContent}`).digest("hex");
  return [
    JSON.stringify({
      type: "artifact",
      path: `wiki/${sourceRel.split("/").pop()}`,
      content: `---\ntitle: entry\nsource: ${sourceRel}\nsource_hash: ${hash}\n---\n\n提炼`,
    }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

const SOURCE_FILES = ["inbox/a.md", "inbox/b.md"];

async function startWatchDaemon(runner: FakePiRunner, seedFiles: string[]) {
  const stateRoot = freshTempRoot();
  const repoRoot = join(new URL("../../..", import.meta.url).pathname);
  const packsRoot = join(repoRoot, "packages", "packs");
  // Pre-create the workspace root with seeded inbox files BEFORE install:
  // install is idempotent over existing dirs, and the watcher attaches at
  // install time — files already present then are never "new" (user story 22:
  // no startup sweep).
  const workspaceRoot = join(stateRoot, "workspaces", "learning");
  if (seedFiles.length > 0) {
    for (const rel of seedFiles) {
      mkdirSync(join(workspaceRoot, rel, ".."), { recursive: true });
      writeFileSync(join(workspaceRoot, rel), `content of ${rel}`);
    }
  }
  const daemon = await serve({ stateRoot, packsRoot, runner, watchDebounceMs: 300 });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace;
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

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 6000, stepMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error("condition not met within timeout");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** review/commit stages: successful session without artifacts. */
function plainOkJsonl(): string {
  return [
    JSON.stringify({ type: "message_delta", role: "assistant", text: "ok" }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

test("watch: files within the debounce window aggregate into ONE run", async () => {
  // Consumption map: a: distill, review(park→approve), commit; then b: same.
  const runner = new FakePiRunner([
    // Scenario order follows the engine's call order, not a per-file group:
    // each file walks its chain (distill → review → park), and the commit
    // stages only run after the batch's answers are in.
    { jsonl: distillJsonl("inbox/a.md") },
    { jsonl: reviewJsonl("inbox/a.md") }, // a review → ask park
    { jsonl: distillJsonl("inbox/b.md") },
    { jsonl: reviewJsonl("inbox/b.md") }, // b review → ask park
    { jsonl: commitJsonl("inbox/a.md") }, // a commit (after the answers)
    { jsonl: commitJsonl("inbox/b.md") }, // b commit
  ]);
  const { daemon } = await startWatchDaemon(runner, []);
  // Drop two files quickly (inside the 300ms window).
  const ws = (await httpJson(daemon, "GET", "/workspaces")).json.workspaces[0];
  writeFileSync(join(ws.root, "inbox", "a.md"), "content of inbox/a.md");
  writeFileSync(join(ws.root, "inbox", "b.md"), "content of inbox/b.md");
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 1);
  // The review ask gate parks the batch (needs-human without recommendation).
  // Approve file A, then the batch parks again on file B; approve again.
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs/1")).json.status === "parked");
  await httpJson(daemon, "POST", "/runs/1/ask", { decision: "approve", note: "ok a" });
  await waitFor(async () => {
    const run = await httpJson(daemon, "GET", "/runs/1");
    return run.json.status === "parked" || run.json.status === "completed";
  });
  const mid = await httpJson(daemon, "GET", "/runs/1");
  if (mid.json.status === "parked") {
    await httpJson(daemon, "POST", "/runs/1/ask", { decision: "approve", note: "ok b" });
  }
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs/1")).json.status === "completed");
  await new Promise((r) => setTimeout(r, 500)); // let the window close; no second run should appear
  const runs = (await httpJson(daemon, "GET", "/runs")).json.runs;
  assert.equal(runs.length, 1, `expected ONE aggregated run, got ${runs.length}`);
  const detail = await httpJson(daemon, "GET", `/runs/${runs[0].id}`);
  assert.equal(detail.json.trigger, "watch");
  assert.deepEqual([...detail.json.inputs.files].sort(), ["a.md", "b.md"]);
  // Both sources committed → moved to processed/.
  await waitFor(async () => existsSync(join(ws.root, "processed", "a.md")));
  assert.ok(existsSync(join(ws.root, "processed", "b.md")), "b.md archived too");
  assert.ok(!existsSync(join(ws.root, "inbox", "a.md")), "inbox cleared after commit");
  await daemon.close();
});

test("watch: pre-existing files never trigger; edits to seen files don't re-trigger", async () => {
  // Seed files BEFORE daemon start (they exist when the watcher attaches).
  const runner = new FakePiRunner();
  const { daemon } = await startWatchDaemon(runner, ["inbox/a.md", "inbox/b.md"]);
  await new Promise((r) => setTimeout(r, 700));
  let runs = (await httpJson(daemon, "GET", "/runs")).json.runs;
  assert.equal(runs.length, 0, "startup sweep must not create runs");
  // Edit an already-seen file.
  const ws = (await httpJson(daemon, "GET", "/workspaces")).json.workspaces[0];
  writeFileSync(join(ws.root, "inbox", "a.md"), "edited content");
  await new Promise((r) => setTimeout(r, 700));
  runs = (await httpJson(daemon, "GET", "/runs")).json.runs;
  assert.equal(runs.length, 0, "edits must not trigger runs");
  await daemon.close();
});

test("files landing outside the window trigger separate runs", async () => {
  // Each watch run parks at the review ask gate (needs-human) — that's fine,
  // this test only counts distinct runs. distill scenario per run.
  const runner = new FakePiRunner([
    // Each run walks distill→review then parks at the ask (2 sessions).
    { jsonl: distillJsonl("inbox/a.md") },
    { jsonl: reviewJsonl("inbox/a.md") },
    { jsonl: distillJsonl("inbox/b.md") },
    { jsonl: reviewJsonl("inbox/b.md") },
  ]);
  const { daemon, workspaceRoot } = await startWatchDaemon(runner, []);
  writeFileSync(join(workspaceRoot, "inbox", "a.md"), "content of inbox/a.md");
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 1);
  // Wait well past the debounce window before the second drop.
  await new Promise((r) => setTimeout(r, 500));
  writeFileSync(join(workspaceRoot, "inbox", "b.md"), "content of inbox/b.md");
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 2);
  const runs = (await httpJson(daemon, "GET", "/runs")).json.runs;
  assert.equal(runs.length, 2, "separate windows → separate runs");
  await daemon.close();
});
