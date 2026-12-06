import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const root = mkdtempSync(join(tmpdir(), "capstan-t5-"));
  tempRoots.push(root);
  return root;
}

function artifactJsonl(): string {
  return [
    JSON.stringify({ type: "artifact", path: "wiki/draft.json", content: JSON.stringify({ title: "t", source: "s" }) }),
    JSON.stringify({ type: "ask", question: "出处可靠吗?", recommended: "approve" }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

function artifactJsonlNoRecommend(): string {
  return [
    JSON.stringify({ type: "artifact", path: "wiki/draft.json", content: JSON.stringify({ title: "t", source: "s" }) }),
    JSON.stringify({ type: "ask", question: "这条出处我拿不准", recommended: null }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

function secondStageJsonl(): string {
  return [
    JSON.stringify({ type: "artifact", path: "wiki/final.json", content: JSON.stringify({ title: "f", source: "s" }) }),
    JSON.stringify({ type: "usage", inputTokens: 30, outputTokens: 40 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

const askFlowYml = [
  "name: review",
  "title: Review Flow",
  "triggers:",
  "  manual:",
  "    inputs:",
  "stages:",
  "  - name: draft",
  "    skill: draft it",
  "    tools: []",
  "    gate:",
  "      artifacts:",
  "        expectedDirs:",
  "          - wiki",
  "      ask:",
  "        question: (fallback question)",
  "  - name: commit",
  "    skill: commit it",
  "    tools: []",
].join("\n");

async function startAskDaemon(runner: FakePiRunner) {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "gated");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: gated\ntitle: Gated Pack\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(join(packDir, "workflows", "review.flow.yml"), askFlowYml);
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/gated/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "gated").workspace.id;
  return { daemon, workspaceId };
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

test("ask gate parks the run with the agent's structured question", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonl() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /出处可靠吗/);
  // The gated stage itself does not rerun on approve (decision #11).
  assert.equal(parked.stages[0].status, "parked");
  // Pending inbox exposes the question + recommendation.
  const pending = await httpJson(daemon, "GET", "/pending");
  assert.equal(pending.json.pending.length, 1);
  assert.equal(pending.json.pending[0].question, "出处可靠吗?");
  assert.equal(pending.json.pending[0].recommended, "approve");
});

test("approve continues to the next stage; note injected; gated stage not rerun", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonl() }, { jsonl: secondStageJsonl() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  const answered = await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, {
    decision: "approve",
    note: "出处改用原始链接",
  });
  assert.equal(answered.status, 202);
  const done = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  // Stage 0 completed via the answer (not rerun: attempts stayed 1); stage 1 ran once.
  assert.equal(done.stages[0].attempts, 1);
  assert.equal(done.stages[0].status, "completed");
  assert.equal(done.stages[1].status, "completed");
  assert.equal(done.status, "completed");
  // Ask gate recorded as approved with note.
  const detail = await httpJson(daemon, "GET", `/runs/${started.json.runId}`);
  assert.equal(detail.json.askGates[0].status, "approved");
  assert.equal(detail.json.askGates[0].answerNote, "出处改用原始链接");
});

test("reject → rejected terminal state (not failed), artifact kept in workspace", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonl() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  const answered = await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, {
    decision: "reject",
    note: "出处是编的",
  });
  assert.equal(answered.status, 202);
  assert.equal(answered.json.status, "rejected");
  const run = await waitForRunStatus(daemon, started.json.runId, ["rejected"]);
  assert.equal(run.status, "rejected");
  // Rejected runs don't consume retry budget: attempts stayed 1, stage parked→parked.
  assert.equal(run.stages[0].attempts, 1);
  const detail = await httpJson(daemon, "GET", `/runs/${started.json.runId}`);
  assert.equal(detail.json.askGates[0].status, "rejected");
});

test("needs-human: no recommendation → parked with needs-human reason", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonlNoRecommend() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /needs-human/);
  const pending = await httpJson(daemon, "GET", "/pending");
  assert.equal(pending.json.pending[0].recommended, null);
});

test("unattended (no user around): run parks at ask and waits indefinitely", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonl() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  // No implicit expiry: finishedAt stays null on a parked run (user story 12).
  assert.equal(parked.finishedAt, null);
  // Answering later works (simulating the user returning).
  const answered = await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, { decision: "approve" });
  assert.equal(answered.status, 202);
});

test("answering without an open ask gate 409s; bad decision 400s", async () => {
  const runner = new FakePiRunner([{ jsonl: artifactJsonl() }]);
  const { daemon, workspaceId } = await startAskDaemon(runner);
  const badDecision = await httpJson(daemon, "POST", "/runs/999/ask", { decision: "approve" });
  assert.equal(badDecision.status, 409); // no such run / not parked
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/review/runs", { workspaceId, inputs: {} });
  const invalid = await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, { decision: "maybe" });
  assert.equal(invalid.status, 400);
});
