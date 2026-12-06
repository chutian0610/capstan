import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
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
  const root = mkdtempSync(join(tmpdir(), "capstan-t4-"));
  tempRoots.push(root);
  return root;
}

/** Session that produces one artifact event. */
function producingJsonl(text: string, path = "wiki/entry.json", content = JSON.stringify({ title: "t", source: "s" })): string {
  return [
    JSON.stringify({ type: "message_delta", role: "assistant", text }),
    JSON.stringify({ type: "artifact", path, content }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

function emptySuccessJsonl(): string {
  return [
    JSON.stringify({ type: "message_delta", role: "assistant", text: "done" }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

async function startDaemonWithRunner(runner: FakePiRunner) {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.id;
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

test("gate pass: artifact produced → stage completes, run completes", async () => {
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: produce",
    "    skill: make an artifact",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        expectedDirs:",
    "          - wiki",
  ].join("\n");
  const runner = new FakePiRunner([{ jsonl: producingJsonl("made it") }]);
  const { daemon, workspaceId } = await startDaemonWithGatedFlow(gateYml, runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.stages[0].status, "completed");
  assert.equal(run.stages[0].attempts, 1);
});

// Gate that always rejects: give the flow a gate via a custom pack? The
// vendored learning flow has no gate in T3 shape — inject one through a flow
// snapshot by using a dedicated test flow file in a scratch pack dir.
async function startDaemonWithGatedFlow(gateYml: string, runnerOverride?: FakePiRunner) {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "gated");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: gated\ntitle: Gated Pack\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(join(packDir, "workflows", "one.flow.yml"), gateYml);
  const stateRoot = freshTempRoot();
  const runner = runnerOverride ?? new FakePiRunner();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/gated/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "gated").workspace.id;
  return { daemon, workspaceId, runner };
}

import { mkdirSync, writeFileSync } from "node:fs";

test("gate fail ×retries → run parked with reason; resume from parked stage completes", async () => {
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: produce",
    "    skill: make an artifact",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        expectedDirs:",
    "          - wiki",
  ].join("\n");
  const { daemon, workspaceId, runner } = await startDaemonWithGatedFlow(gateYml);

  // Three failing scenarios burn the initial attempt + 2 retries → parked.
  // The passing scenario is left for the resume (fresh budget, 4th attempt).
  runner.addScenarios([
    { jsonl: emptySuccessJsonl() },
    { jsonl: emptySuccessJsonl() },
    { jsonl: emptySuccessJsonl() },
    { jsonl: producingJsonl("fourth try succeeds") },
  ]);

  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  // Retries exhausted (1 initial + 2 retries), then parked.
  assert.equal(parked.parkedReason, "no artifacts produced; stage failed after 3 attempts");
  assert.equal(parked.stages[0].attempts, 3);
  assert.equal(parked.stages[0].status, "parked");
  assert.ok(parked.stages[0].lastGateReason.includes("no artifacts produced"));

  // Resume: fresh budget, starts from the parked stage (stage row preserved).
  const resumed = await httpJson(daemon, "POST", `/runs/${started.json.runId}/resume`);
  assert.equal(resumed.status, 202);
  const done = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(done.stages[0].status, "completed");
  assert.equal(done.stages[0].attempts, 4); // chain continues on the same row
  assert.equal(done.resumeCount, 1);
});

test("resume on a non-parked run 409s", async () => {
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: produce",
    "    skill: make an artifact",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        expectedDirs:",
    "          - wiki",
  ].join("\n");
  const runner = new FakePiRunner([{ jsonl: producingJsonl("ok") }]);
  const { daemon, workspaceId } = await startDaemonWithGatedFlow(gateYml, runner);
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  const res = await httpJson(daemon, "POST", `/runs/${started.json.runId}/resume`);
  assert.equal(res.status, 409);
});

test("schema gate: bad artifact retries then parks with schema reason", async () => {
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: produce",
    "    skill: make an artifact",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        schema:",
    "          type: object",
    "          properties:",
    "            title:",
    "              type: string",
    "            source:",
    "              type: string",
    "          required:",
    "            - title",
    "            - source",
  ].join("\n");
  const { daemon, workspaceId, runner } = await startDaemonWithGatedFlow(gateYml);
  // Produces an artifact missing `source` on every attempt.
  const badArtifact = [
    JSON.stringify({ type: "artifact", path: "wiki/entry.json", content: JSON.stringify({ title: "t" }) }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  runner.addScenarios([{ jsonl: badArtifact }, { jsonl: badArtifact }, { jsonl: badArtifact }]);

  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /source/);
});

test("review/commit stage with no session output audits the files on disk (real-model shape)", async () => {
  // A stage that produces nothing itself (tools: []) but gates on artifacts:
  // upstream files already in the expectedDirs stand as the candidates — the
  // real-model shape (edit in place, don't re-emit content).
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: review",
    "    skill: review what upstream wrote",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        expectedDirs:",
    "          - wiki",
  ].join("\n");
  const runner = new FakePiRunner([{ jsonl: emptySuccessJsonl() }]);
  const { daemon, workspaceId } = await startDaemonWithGatedFlow(gateYml, runner);
  // Seed the upstream artifact directly on disk (as the producing stage left it).
  const packs = await httpJson(daemon, "GET", "/packs");
  const wsRoot = packs.json.packs.find((p: { name: string }) => p.name === "gated").workspace.root;
  mkdirSync(join(wsRoot, "wiki"), { recursive: true });
  writeFileSync(join(wsRoot, "wiki", "entry.json"), JSON.stringify({ title: "t", source: "s" }));

  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.stages[0].status, "completed", "disk-backed artifacts pass the gate");
  assert.equal(run.stages[0].attempts, 1);
});

test("empty workspace + empty session still parks (backfill does not mask real absence)", async () => {
  const gateYml = [
    "name: one",
    "title: One",
    "triggers:",
    "  manual:",
    "    inputs:",
    "stages:",
    "  - name: review",
    "    skill: review what upstream wrote",
    "    tools: []",
    "    gate:",
    "      artifacts:",
    "        expectedDirs:",
    "          - wiki",
  ].join("\n");
  const { daemon, workspaceId, runner } = await startDaemonWithGatedFlow(
    gateYml,
    new FakePiRunner([{}, {}, {}].map(() => ({ jsonl: emptySuccessJsonl() }))),
  );
  void runner;
  const started = await httpJson(daemon, "POST", "/packs/gated/flows/one/runs", { workspaceId, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /no artifacts produced/);
});
