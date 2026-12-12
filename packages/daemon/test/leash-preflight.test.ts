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
  const root = mkdtempSync(join(tmpdir(), "capstan-leash2-"));
  tempRoots.push(root);
  return root;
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
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} stuck at ${res.json.status}; reason=${res.json.parkedReason}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * Ticket #19 acceptance: a run that has already spent its allowance must not
 * START another session. The post-session check only catches overspend after
 * the money is gone — the pre-flight check stops the engine before the call.
 */
test("an exhausted run parks BEFORE starting another session", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "leashed");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: leashed\ntitle: L\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    [
      "name: one",
      "title: One",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: a",
      "    skill: a",
      "    tools: []",
      "  - name: b",
      "    skill: b",
      "    tools: []",
    ].join("\n"),
  );
  const expensive = [
    JSON.stringify({ type: "usage", inputTokens: 90, outputTokens: 10 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  // Budget: 100 tokens per run. Stage a spends 100 → stage b must not start.
  // Zero scenarios left on purpose: if the engine tried to run stage b, the
  // FakePiRunner would throw "no scripted scenario left" and the run would
  // go FAILED — the test below demands PARKED instead.
  const daemon = await serve({
    stateRoot: freshTempRoot(),
    packsRoot,
    runner: new FakePiRunner([{ jsonl: expensive }]),
    budget: { runTokenBudget: 100, dailyRunCap: 10 },
  });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/leashed/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "leashed").workspace;
  const started = await httpJson(daemon, "POST", "/packs/leashed/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  const run = await waitForStatus(daemon, started.json.runId, ["parked", "failed"]);
  assert.equal(run.status, "parked", "exhausted budget parks the run instead of burning another session");
  assert.match(run.parkedReason ?? "", /budget/);
});
