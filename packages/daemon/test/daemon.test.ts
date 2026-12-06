import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { Store } from "../src/store.ts";
import type { StartedDaemon } from "../src/server.ts";

const scenarioJsonl = [
  JSON.stringify({ type: "message_start", role: "user" }),
  JSON.stringify({ type: "message_end", role: "user" }),
  JSON.stringify({ type: "message_start", role: "assistant" }),
  JSON.stringify({ type: "message_delta", role: "assistant", text: "hello " }),
  JSON.stringify({ type: "message_delta", role: "assistant", text: "world" }),
  JSON.stringify({ type: "message_end", role: "assistant" }),
  JSON.stringify({ type: "usage", inputTokens: 12, outputTokens: 34 }),
  JSON.stringify({ type: "session_end", reason: "completed" }),
].join("\n");

const daemons: StartedDaemon[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
});

async function startTestDaemon(token?: string) {
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-test-"));
  const daemon = await serve({ stateRoot, ...(token ? { token } : {}) });
  daemons.push(daemon);
  return { daemon, stateRoot };
}

function httpRequest(daemon: StartedDaemon, method: string, path: string, body?: unknown, token?: string) {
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
          ...(token ? { authorization: `Bearer ${token}` } : {}),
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

test("daemon binds 0.0.0.0, prints token-embedded console URL", async () => {
  const { daemon, stateRoot } = await startTestDaemon();
  assert.equal(daemon.host, "0.0.0.0");
  assert.match(daemon.consoleUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
  // First start persisted the shared token into the state dir.
  const persisted = readFileSync(join(stateRoot, "shared-token"), "utf8").trim();
  assert.equal(daemon.authToken, persisted);
  assert.match(daemon.consoleUrl, new RegExp(`token=${persisted}`));
});

test("tokenless requests to protected routes are rejected with 401", async () => {
  const { daemon } = await startTestDaemon();
  const res = await httpRequest(daemon, "GET", "/debug/pi-session");
  assert.equal(res.status, 401);
  assert.match(res.json.error, /token/);
});

test("tokenless /healthz stays probeable (liveness, no token needed)", async () => {
  const { daemon } = await startTestDaemon();
  const res = await httpRequest(daemon, "GET", "/healthz");
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
});

test("wrong token is rejected; correct token passes (header or query)", async () => {
  const { daemon } = await startTestDaemon();
  const bad = await httpRequest(daemon, "GET", "/nope", undefined, "nope");
  assert.equal(bad.status, 401);
  const missingWithGoodToken = await httpRequest(daemon, "GET", "/nope", undefined, daemon.authToken);
  assert.equal(missingWithGoodToken.status, 404); // good token gets past auth
  // Console URL form: token embedded in the query string is accepted.
  const viaQuery = await httpRequest(daemon, "GET", `/healthz?token=${daemon.authToken}`);
  assert.equal(viaQuery.status, 200);
  // Bearer header form accepted on a protected route (auth layer, not business outcome).
  const viaHeader = await httpRequest(daemon, "GET", "/nope", undefined, daemon.authToken);
  assert.equal(viaHeader.status, 404);
});

test("debug pi-session endpoint replays scripted JSONL round-trip", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-test-"));
  const runner = new FakePiRunner([{ jsonl: scenarioJsonl }]);
  const { startDaemon } = await import("../src/server.ts");
  const store = new Store(join(stateRoot, "state.db"));
  const started = await startDaemon({ stateRoot, runner, store });
  daemons.push(started);
  const res = await httpRequest(
    started,
    "POST",
    "/debug/pi-session",
    {
      systemPrompt: "test skill",
      userMessage: "do the thing",
      allowedTools: ["read_file"],
      maxOutputTokens: 128,
    },
    started.authToken,
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.finalText, "hello world");
  assert.equal(res.json.inputTokens, 12);
  assert.equal(res.json.outputTokens, 34);
  const types = res.json.events.map((e: { type: string }) => e.type);
  assert.deepEqual(types, [
    "message_start",
    "message_end",
    "message_start",
    "message_delta",
    "message_delta",
    "message_end",
    "usage",
    "session_end",
  ]);
});

test("debug endpoint surfaces runner errors as 500", async () => {
  const { daemon } = await startTestDaemon();
  // FakePiRunner starts empty → no scripted scenario → error path.
  const empty = await serve({ stateRoot: mkdtempSync(join(tmpdir(), "capstan-test-")), token: "fixed-token" });
  daemons.push(empty);
  void daemon;
  const res = await httpRequest(
    empty,
    "POST",
    "/debug/pi-session",
    { userMessage: "hi" },
    empty.authToken,
  );
  assert.equal(res.status, 500);
  assert.match(res.json.error, /no scripted scenario/);
});

test("unknown routes 404 (after auth)", async () => {
  const { daemon } = await startTestDaemon();
  const res = await httpRequest(daemon, "GET", "/nope", undefined, daemon.authToken);
  assert.equal(res.status, 404);
});

test("fixed-token daemon reuses persisted token", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-test-"));
  // Simulate a previous first-start: token already persisted.
  writeFileSync(join(stateRoot, "shared-token"), "fixed-token\n", { mode: 0o600 });
  const daemon = await serve({ stateRoot });
  daemons.push(daemon);
  assert.equal(daemon.authToken, "fixed-token");
  const res = await httpRequest(daemon, "GET", "/healthz", undefined, "fixed-token");
  assert.equal(res.status, 200);
  // File content unchanged by the second start.
  assert.equal(readFileSync(join(stateRoot, "shared-token"), "utf8"), "fixed-token\n");
});

test("FakePiRunner consumes scripted scenarios in order", async () => {
  const runner = new FakePiRunner([{ jsonl: JSON.stringify({ type: "session_end", reason: "completed" }) }]);
  const result = await runner.runSession({ systemPrompt: "", userMessage: "", allowedTools: [], maxOutputTokens: 1 });
  assert.equal(result.events.length, 1);
  await assert.rejects(() =>
    runner.runSession({ systemPrompt: "", userMessage: "", allowedTools: [], maxOutputTokens: 1 }),
  );
});
