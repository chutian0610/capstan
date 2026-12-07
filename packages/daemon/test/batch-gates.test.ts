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
  const root = mkdtempSync(join(tmpdir(), "capstan-t13-"));
  tempRoots.push(root);
  return root;
}

const SOURCE_FILES = ["inbox/a.md", "inbox/b.md", "inbox/c.md"];

function sourceContent(rel: string): string {
  return `content of ${rel}`;
}

function stageJsonl(rel: string, stage: "distill" | "review" | "commit"): string {
  const h = createHash("sha256").update(`${rel}\u0000${sourceContent(rel)}`).digest("hex");
  const entry = `---\ntitle: entry\nsource: ${rel}\nsource_hash: ${h}\n---\n\n提炼 ${rel}`;
  if (stage === "distill" || stage === "commit") {
    return [
      JSON.stringify({ type: "artifact", path: `wiki/${rel.split("/").pop()}`, content: entry }),
      JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
      JSON.stringify({ type: "session_end", reason: "completed" }),
    ].join("\n");
  }
  // review: re-emit entry + structured ask (parks once aggregated)
  return [
    JSON.stringify({ type: "artifact", path: `wiki/${rel.split("/").pop()}`, content: entry }),
    JSON.stringify({ type: "ask", question: `出处可靠吗(${rel})?`, recommended: "approve" }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

async function startBatchDaemon() {
  const stateRoot = freshTempRoot();
  const repoRoot = join(new URL("../../..", import.meta.url).pathname);
  // Scenarios: 3 files × 3 stages = 9 sessions, in the engine's call order:
  // each file walks its chain (distill → review → park), and the commit
  // stages run only after the batch's answers are in.
  const runner = new FakePiRunner([
    { jsonl: stageJsonl("inbox/a.md", "distill") },
    { jsonl: stageJsonl("inbox/a.md", "review") },
    { jsonl: stageJsonl("inbox/b.md", "distill") },
    { jsonl: stageJsonl("inbox/b.md", "review") },
    { jsonl: stageJsonl("inbox/c.md", "distill") },
    { jsonl: stageJsonl("inbox/c.md", "review") },
    { jsonl: stageJsonl("inbox/a.md", "commit") },
    { jsonl: stageJsonl("inbox/b.md", "commit") },
    { jsonl: stageJsonl("inbox/c.md", "commit") },
  ]);
  const daemon = await serve({
    stateRoot,
    packsRoot: join(repoRoot, "packages", "packs"),
    runner,
    watchDebounceMs: 300,
  });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace;
  for (const rel of SOURCE_FILES) {
    mkdirSync(join(ws.root, rel, ".."), { recursive: true });
    writeFileSync(join(ws.root, rel), sourceContent(rel));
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

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("batch ask gates: all collected, ONE park, inbox answers, batch completes", async () => {
  const { daemon, workspaceRoot } = await startBatchDaemon();
  // All three files inside one debounce window → one Run.
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 1);
  // Run advances through distills and reviews, parks once with ALL 3 gates open.
  await waitFor(async () => {
    const run = await httpJson(daemon, "GET", "/runs/1");
    return run.json.status === "parked";
  });
  const detail = await httpJson(daemon, "GET", "/runs/1");
  const openGates = detail.json.askGates.filter((g: { status: string }) => g.status === "open");
  assert.equal(openGates.length, 3, `expected all 3 gates open in ONE park, got ${openGates.length}`);
  const pending = await httpJson(daemon, "GET", "/pending");
  assert.equal(pending.json.pending.length, 3, "console inbox shows all three questions");
  // Answer a (approve), b (reject), c (approve) — mixed outcomes.
  await httpJson(daemon, "POST", "/runs/1/ask", { decision: "approve", note: "a ok" });
  await httpJson(daemon, "POST", "/runs/1/ask", { decision: "reject", note: "b 出处存疑" });
  await httpJson(daemon, "POST", "/runs/1/ask", { decision: "approve", note: "c ok" });
  // Batch resumes after last answer → completed (not all rejected).
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs/1")).json.status === "completed");
  const run = await httpJson(daemon, "GET", "/runs/1");
  assert.equal(run.json.status, "completed");
  const files = run.json.inputs.files as string[];
  assert.equal(files.length, 3);
  // a and c archived to processed; b stays in inbox (rejected).
  assert.ok(!existsSync(join(workspaceRoot, "inbox", "a.md")), "a archived");
  assert.ok(existsSync(join(workspaceRoot, "processed", "a.md")));
  assert.ok(!existsSync(join(workspaceRoot, "inbox", "c.md")), "c archived");
  assert.ok(existsSync(join(workspaceRoot, "inbox", "b.md")), "b rejected → stays in inbox");
  void workspaceRoot;
});

test("all-rejected batch → rejected terminal", async () => {
  const { daemon } = await startBatchDaemon();
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 1);
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs/1")).json.status === "parked");
  for (const _ of SOURCE_FILES) {
    void _;
    await httpJson(daemon, "POST", "/runs/1/ask", { decision: "reject", note: "不可信" });
  }
  await waitFor(async () => (await httpJson(daemon, "GET", "/runs/1")).json.status === "rejected");
  const run = await httpJson(daemon, "GET", "/runs/1");
  assert.equal(run.json.status, "rejected", "all files rejected → run rejected");
});


test("batch commit gates judge each file's OWN entry — not another file's", async () => {
  // The bug this locks down: with a workspace holding several files, one
  // file's commit gate used to receive every uncommitted file as candidate,
  // so it judged another file's entry (and the source document itself).
  const { daemon, workspaceId } = await startBatchDaemon();
  const packs = await httpJson(daemon, "GET", "/packs");
  const wsRoot = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.root;
  // Another file's entry, already on disk and unrelated to this batch.
  mkdirSync(join(wsRoot, "wiki"), { recursive: true });
  writeFileSync(
    join(wsRoot, "wiki", "other.md"),
    "---\ntitle: other\nsource: inbox/other.md\nsource_hash: deadbeef\n---\n\n别人的条目",
  );

  await waitFor(async () => (await httpJson(daemon, "GET", "/runs")).json.runs.length >= 1);
  await waitFor(async () => {
    const run = await httpJson(daemon, "GET", "/runs/1");
    return run.json.status === "parked";
  });
  const detail = await httpJson(daemon, "GET", "/runs/1");
  // The parked reason must not mention a file this batch never touched.
  assert.doesNotMatch(detail.json.parkedReason ?? "", /other\.md/);
});
