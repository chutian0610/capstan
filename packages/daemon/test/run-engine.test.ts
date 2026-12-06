import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { parseFlow, FlowParseError } from "../src/flow.ts";
import { serve } from "../src/serve.ts";
import { Store } from "../src/store.ts";
import type { StartedDaemon } from "../src/server.ts";

const repoRoot = join(new URL("../../..", import.meta.url).pathname);
const vendoredPacksRoot = join(repoRoot, "packages", "packs");

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t3-"));
  tempRoots.push(root);
  return root;
}

function okJsonl(text: string, outputTokens = 20): string {
  return [
    JSON.stringify({ type: "message_start", role: "assistant" }),
    JSON.stringify({ type: "message_delta", role: "assistant", text }),
    JSON.stringify({ type: "message_end", role: "assistant" }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

async function startDaemonWithRunner(runner: FakePiRunner) {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot, runner });
  daemons.push(daemon);
  // Install the learning pack to get a workspace.
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const learning = packs.json.packs.find((p: { name: string }) => p.name === "learning");
  return { daemon, workspaceId: learning.workspace.id as number, stateRoot };
}

/**
 * Bare single-stage flow pack: engine-semantics tests (T3) shouldn't ride the
 * learning ingest flow, which grew gates in T4-T7. This pack stays ungated.
 */
async function startDaemonWithBareFlow(runner: FakePiRunner) {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "bare");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: bare\ntitle: Bare\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    ["name: one", "title: One", "triggers:", "  manual:", "    inputs:", "stages:", "  - name: solo", "    skill: solo skill", "    tools: []"].join("\n"),
  );
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/bare/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const bare = packs.json.packs.find((p: { name: string }) => p.name === "bare");
  return { daemon, workspaceId: bare.workspace.id as number };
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

// ---- flow parser ----

test("parseFlow reads the ingest flow shape", () => {
  const flow = parseFlow(
    [
      "name: ingest",
      "title: 知识录入",
      "triggers:",
      "  manual:",
      "    inputs:",
      "      - name: files",
      "        type: multi-file",
      "        label: 选择要录入的文档",
      "stages:",
      "  - name: distill",
      "    skill: 提炼",
      "    tools: []",
    ].join("\n"),
  );
  assert.equal(flow.name, "ingest");
  assert.equal(flow.triggers.manual.inputs[0]?.name, "files");
  assert.equal(flow.triggers.manual.inputs[0]?.type, "multi-file");
  assert.equal(flow.stages[0]?.name, "distill");
  assert.deepEqual(flow.stages[0]?.tools, []);
});

test("parseFlow rejects missing required fields and unknown input types", () => {
  assert.throws(() => parseFlow("title: x\n"), FlowParseError);
  assert.throws(
    () =>
      parseFlow(
        ["name: f", "title: t", "triggers:", "  manual:", "    inputs:", "      - name: a", "        type: bogus", "        label: l"].join(
          "\n",
        ),
      ),
    FlowParseError,
  );
});

test("parseFlow reads multiple stages with tools and gate passthrough", () => {
  const flow = parseFlow(
    [
      "name: f",
      "title: t",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: s1",
      "    skill: skill-a",
      "    tools:",
      "      - read",
      "      - write_file",
      "  - name: s2",
      "    skill: skill-b",
      "    gate:",
      "      artifacts:",
      "        schema: knowledge-entry",
    ].join("\n"),
  );
  assert.equal(flow.stages.length, 2);
  assert.deepEqual(flow.stages[0]?.tools, ["read", "write_file"]);
  assert.deepEqual(flow.stages[1]?.gate, { artifacts: { schema: "knowledge-entry" } });
});

// ---- manual trigger → bare run ----

test("manual trigger runs a bare flow end-to-end (queued→running→completed)", async () => {
  const runner = new FakePiRunner([{ jsonl: okJsonl("distilled output") }]);
  const { daemon, workspaceId } = await startDaemonWithBareFlow(runner);
  const res = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", {
    workspaceId,
    inputs: {},
  });
  assert.equal(res.status, 202);
  assert.equal(res.json.snapshotFrozen, true);
  const run = await waitForRunStatus(daemon, res.json.runId, ["completed"]);
  assert.equal(run.flowName, "one");
  assert.equal(run.inputTokens, 10);
  assert.equal(run.outputTokens, 20);
  assert.ok(run.startedAt);
  assert.ok(run.finishedAt);
  // Stage record completed with its token share.
  assert.equal(run.stages.length, 1);
  assert.equal(run.stages[0].name, "solo");
  assert.equal(run.stages[0].status, "completed");
  assert.equal(run.stages[0].outputTokens, 20);
});

test("run detail exposes the frozen flow snapshot (ADR-0004)", async () => {
  const runner = new FakePiRunner([{ jsonl: okJsonl("x") }]);
  const { daemon, workspaceId } = await startDaemonWithBareFlow(runner);
  const started = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  const detail = await httpJson(daemon, "GET", `/runs/${started.json.runId}`);
  assert.equal(detail.json.flowSnapshot.name, "one");
  assert.equal(detail.json.flowSnapshot.stages[0].skill, "solo skill");
});

test("run with unknown workspace or flow fails cleanly", async () => {
  const runner = new FakePiRunner();
  const { daemon, workspaceId } = await startDaemonWithBareFlow(runner);
  const badWs = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId: 999, inputs: {} });
  assert.equal(badWs.status, 404);
  const missingWs = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { inputs: {} });
  assert.equal(missingWs.status, 400);
  const badFlow = await httpJson(daemon, "POST", "/packs/bare/flows/nope/runs", { workspaceId, inputs: {} });
  assert.equal(badFlow.status, 404);
});

test("flows endpoint exposes manual input schemas for the form", async () => {
  const runner = new FakePiRunner();
  const { daemon } = await startDaemonWithRunner(runner);
  const res = await httpJson(daemon, "GET", "/packs/learning/flows");
  assert.equal(res.status, 200);
  const ingest = res.json.flows.find((f: { name: string }) => f.name === "ingest");
  assert.ok(ingest);
  assert.deepEqual(ingest.manualInputs, [{ name: "files", type: "multi-file", label: "选择要录入的文档" }]);
});

test("failed stage session → run failed (no retry in T3; retries land T4)", async () => {
  // One scenario for install's none; engine's first session throws (empty queue).
  const runner = new FakePiRunner();
  const { daemon, workspaceId } = await startDaemonWithBareFlow(runner);
  const started = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId, inputs: {} });
  const run = await waitForRunStatus(daemon, started.json.runId, ["failed"]);
  assert.equal(run.stages[0].status, "failed");
});

test("runs list shows newest first", async () => {
  const runner = new FakePiRunner([
    { jsonl: okJsonl("one") },
    { jsonl: okJsonl("two") },
  ]);
  const { daemon, workspaceId } = await startDaemonWithBareFlow(runner);
  const first = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, first.json.runId, ["completed"]);
  const second = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, second.json.runId, ["completed"]);
  const list = await httpJson(daemon, "GET", "/runs");
  assert.equal(list.json.runs.length, 2);
  assert.equal(list.json.runs[0].id, second.json.runId);
});
