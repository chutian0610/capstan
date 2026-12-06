import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { loadNotifyConfig, dispatchNotify } from "../src/notifier.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
const servers: Server[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
  await Promise.all(
    servers.map(
      (s) =>
        new Promise<void>((resolve) => {
          if (!s.listening) return resolve();
          s.close(() => resolve());
        }),
    ),
  );
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-notify-"));
  tempRoots.push(root);
  return root;
}

/** Local HTTP sink: records POST bodies, replies 200. */
async function startSink(): Promise<{ port: number; bodies: string[] }> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { port: (server.address() as { port: number }).port, bodies };
}

test("loadNotifyConfig: file parse + malformed fallback", () => {
  const root = freshTempRoot();
  writeFileSync(join(root, "notify.json"), JSON.stringify({ ntfy: ["https://ntfy.sh/topic-a"], webhook: ["http://127.0.0.1:1/x"] }));
  const config = loadNotifyConfig(root);
  assert.deepEqual(config.ntfy, ["https://ntfy.sh/topic-a"]);
  assert.equal(config.webhook?.length, 1);

  writeFileSync(join(root, "notify.json"), "{not json");
  assert.deepEqual(loadNotifyConfig(root), {});

  assert.deepEqual(loadNotifyConfig(freshTempRoot()), {}, "missing file → empty config");
});

test("dispatchNotify: event filter + payload shape + delivery to both channels", async () => {
  const sink = await startSink();
  const config: import("../src/notifier.ts").NotifyConfig = {
    ntfy: [`http://127.0.0.1:${sink.port}/ntfy-topic`],
    webhook: [`http://127.0.0.1:${sink.port}/hook`],
    // running must NOT notify; queued neither.
    events: ["parked", "completed"],
  };
  assert.equal(await dispatchNotify(config, { runId: 1, flowName: "write", status: "running", reason: null }), 0);
  assert.equal(sink.bodies.length, 0, "no delivery for non-notifying status");

  const delivered = await dispatchNotify(config, { runId: 7, flowName: "write", status: "parked", reason: "ask: 这篇文章可以发布吗?" });
  assert.equal(delivered, 2, "one attempt per target");
  // Wait for the sink to record both POSTs.
  for (let i = 0; i < 50 && sink.bodies.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(sink.bodies.length, 2);
  for (const body of sink.bodies) {
    const payload = JSON.parse(body);
    assert.equal(payload.runId, 7);
    assert.equal(payload.status, "parked");
    assert.equal(payload.flow, "write");
    assert.match(payload.body, /Run #7 · write/);
    assert.match(payload.body, /这篇文章可以发布吗/);
  }
  // Default events (no config.events): parked/failed/rejected, not completed.
  const defaultConfig = { ntfy: [`http://127.0.0.1:${sink.port}/d`] };
  assert.equal(await dispatchNotify(defaultConfig, { runId: 1, flowName: "f", status: "completed", reason: null }), 0);
  assert.equal(await dispatchNotify(defaultConfig, { runId: 1, flowName: "f", status: "failed", reason: "boom" }), 1);
});

test("daemon end-to-end: parked run pushes to the configured sink; broken sink never fails the engine", async () => {
  const sink = await startSink();
  const stateRoot = freshTempRoot();
  // One dead target + one live sink: the dead one must not block or crash.
  writeFileSync(
    join(stateRoot, "notify.json"),
    JSON.stringify({ webhook: [`http://127.0.0.1:1/dead`, `http://127.0.0.1:${sink.port}/live`] }),
  );
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "bare");
  const { mkdirSync, writeFileSync: wf } = await import("node:fs");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  wf(join(packDir, "pack.yml"), "name: bare\ntitle: Bare\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  // Empty session → artifacts gate fails ×3 → parked (default notifying event).
  wf(
    join(packDir, "workflows", "one.flow.yml"),
    [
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
    ].join("\n"),
  );
  const empty = [
    JSON.stringify({ type: "message_delta", role: "assistant", text: "done" }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const daemon = await serve({
    stateRoot,
    packsRoot,
    runner: new FakePiRunner([{}, {}, {}].map(() => ({ jsonl: empty }))),
    token: "notify-test-token",
  });
  daemons.push(daemon);

  const { request } = await import("node:http");
  const call = (method: string, path: string, body?: unknown) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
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

  await call("POST", "/packs/bare/install");
  const packs = await call("GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "bare").workspace;
  const started = await call("POST", "/packs/bare/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  assert.equal(started.status, 202);

  // Run parks (3 gate failures) → notification lands on the live sink.
  const deadline = Date.now() + 15000;
  for (;;) {
    const run = await call("GET", `/runs/${started.json.runId}`);
    if (run.json.status === "parked") break;
    if (Date.now() > deadline) throw new Error(`run never parked; last=${run.json.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const notifyDeadline = Date.now() + 8000;
  for (;;) {
    if (sink.bodies.some((b) => b.includes(`"runId":${started.json.runId}`) && b.includes("parked"))) break;
    if (Date.now() > notifyDeadline) throw new Error(`no notification arrived; bodies=${JSON.stringify(sink.bodies)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const payload = JSON.parse(sink.bodies.find((b) => b.includes("parked"))!);
  assert.equal(payload.flow, "one");
  assert.match(payload.body, /no artifacts produced/);
});
