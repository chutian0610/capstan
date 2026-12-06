import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner, type ScriptedScenario } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  children.forEach((c) => c.kill("SIGKILL"));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t10-"));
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

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 6000, stepMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

test("SSE stream pushes run state transitions to subscribers", async () => {
  const stateRoot = freshTempRoot();
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "bare");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: bare\ntitle: Bare\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    ["name: one", "title: One", "triggers:", "  manual:", "    inputs:", "stages:", "  - name: solo", "    skill: solo", "    tools: []"].join("\n"),
  );
  const scenario: ScriptedScenario = {
    jsonl: [
      JSON.stringify({ type: "message_delta", role: "assistant", text: "ok" }),
      JSON.stringify({ type: "usage", inputTokens: 2, outputTokens: 3 }),
      JSON.stringify({ type: "session_end", reason: "completed" }),
    ].join("\n"),
  };
  const daemon = await serve({ stateRoot, packsRoot, runner: new FakePiRunner([scenario]) });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/bare/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "bare").workspace.id;

  // Subscribe first.
  const events: string[] = [];
  const sseReq = request(
    {
      host: "127.0.0.1",
      port: daemon.port,
      path: "/events",
      headers: { authorization: `Bearer ${daemon.authToken}` },
    },
    (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => events.push(chunk));
    },
  );
  sseReq.end();
  await new Promise((r) => setTimeout(r, 200)); // let the subscription land

  // Drive a run → transitions flow through the stream.
  const started = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", { workspaceId, inputs: {} });
  await waitFor(async () => {
    const run = await httpJson(daemon, "GET", `/runs/${started.json.runId}`);
    return run.json.status === "completed";
  });
  await new Promise((r) => setTimeout(r, 1200)); // poll interval + margin
  sseReq.destroy();

  const stream = events.join("");
  assert.match(stream, /event: run/);
  assert.match(stream, /"runId":1/);
  assert.match(stream, /"status":"completed"/);
});

test("kill + restart the real daemon process → interrupted stages park", async () => {
  // Real child process, real kill, real restart on the same state dir.
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-t10-proc-"));
  tempRoots.push(stateRoot);
  const repoRoot = join(new URL("../../..", import.meta.url).pathname);
  const cli = join(repoRoot, "packages", "daemon", "src", "cli.ts");

  function startDaemon(port: number) {
    const child = spawn(process.execPath, [cli, "serve", "--port", String(port)], {
      env: { ...process.env, HOME: stateRoot },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  }
  const child = startDaemon(17920);
  // Wait for the shared token file to appear.
  await waitFor(async () => {
    try {
      readToken(stateRoot);
      return true;
    } catch {
      return false;
    }
  });
  const authToken = readToken(stateRoot);
  await waitFor(async () => {
    try {
      await probe(17920, "/healthz");
      return true;
    } catch {
      return false;
    }
  });

  // The child serves a normal API; use it to install the pack. Fake runner is
  // serve's default in child? serve defaults to RealPiRunner faux — fine: the
  // run we orchestrate below never starts; we only need a RUNNING stage row.
  await probeJson(17920, "POST", "/packs/learning/install", undefined, authToken);
  const packs = await probeJson(17920, "GET", "/packs", undefined, authToken);
  const wsRoot = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.root;

  // Simulate a mid-run crash: write running stage/run rows straight into the
  // DB (honest simulation of "daemon died while a session was in flight").
  const { execFileSync } = await import("node:child_process");
  const daemonDir = join(repoRoot, "packages", "daemon");
  const seedScript = [
    `const Database = require("${join(daemonDir, "node_modules", "better-sqlite3")}");`,
    `const db = new Database("${join(stateRoot, ".capstan", "state.db")}");`,
    `const run = db.prepare("INSERT INTO runs (workspace_id, flow_name, status, flow_snapshot, trigger, inputs, created_at, started_at) VALUES (1, 'ingest', 'running', '{}', 'manual', '{}', datetime('now'), datetime('now'))").run();`,
    `db.prepare("INSERT INTO stage_runs (run_id, stage_index, name, status, attempts, started_at) VALUES (?, 0, 'distill', 'running', 1, datetime('now'))").run(run.lastInsertRowid);`,
  ].join("\n");
  execFileSync(process.execPath, ["-e", seedScript], { stdio: "pipe" });

  // Kill the daemon hard (SIGKILL = crash).
  child.kill("SIGKILL");
  await waitFor(async () => {
    try {
      await probe(17920, "/healthz");
      return false;
    } catch {
      return true;
    }
  });

  // Restart on the same state dir, same port.
  const child2 = startDaemon(17920);
  await waitFor(async () => {
    try {
      await probe(17920, "/healthz");
      return true;
    } catch {
      return false;
    }
  });

  // The previously-running stage is now interrupted; the run parked red.
  const runs = await probeJson(17920, "GET", "/runs", undefined, authToken);
  const parked = runs.json.runs.find((r: { status: string }) => r.status === "parked");
  assert.ok(parked, "crashed run parked after restart");
  assert.match(parked.parkedReason, /restarted/);
  const detail = await probeJson(17920, "GET", `/runs/${parked.id}`, undefined, authToken);
  assert.equal(detail.json.stages[0].status, "interrupted");
  // Resume continues from the interrupted stage (with the default faux runner).
  const resumed = await probeJson(17920, "POST", `/runs/${parked.id}/resume`, undefined, authToken);
  assert.equal(resumed.status, 202);
  await waitFor(async () => {
    const run = await probeJson(17920, "GET", `/runs/${parked.id}`, undefined, authToken);
    return ["completed", "parked", "failed"].includes(run.json.status);
  }, 30000);
  child2.kill("SIGKILL");
});

function readToken(stateRoot: string): string {
  return readFileSync(join(stateRoot, ".capstan", "shared-token"), "utf8").trim();
}

function probe(port: number, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      res.on("end", () => resolve());
    });
    req.on("error", reject);
    req.setTimeout(1000, () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.end();
  });
}

function probeJson(port: number, method: string, path: string, body: unknown, token: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          authorization: `Bearer ${token}`,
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
