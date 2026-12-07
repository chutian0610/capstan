import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  const root = mkdtempSync(join(tmpdir(), "capstan-console-"));
  tempRoots.push(root);
  return root;
}

function httpJson(daemon: StartedDaemon, method: string, path: string, body?: unknown, token?: string) {
  return new Promise<{ status: number; json: any; raw: string }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: raw.startsWith("{") ? JSON.parse(raw) : null, raw });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startConsoleDaemon() {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, runner: new FakePiRunner([]), token: "console-test-token" });
  daemons.push(daemon);
  return daemon;
}

test("GET / serves the console SPA shell (no auth — static shell, no data)", async () => {
  const daemon = await startConsoleDaemon();
  const res = await httpJson(daemon, "GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.raw, /<title>capstan 控制台<\/title>/);
  // Four views wired (spec: 包/Run/待审/定时).
  assert.match(res.raw, /data-view="packs"/);
  assert.match(res.raw, /data-view="runs"/);
  assert.match(res.raw, /data-view="pending"/);
  assert.match(res.raw, /data-view="schedule"/);
  // SSE hookup present.
  assert.match(res.raw, /EventSource\(`\/events/);
});

test("navigation lives in the left sidebar (desktop) with a mobile drawer fallback", async () => {
  const daemon = await startConsoleDaemon();
  const res = await httpJson(daemon, "GET", "/");
  // The nav sits inside the sidebar aside, not in a top header.
  assert.match(res.raw, /<aside class="side" id="side">[\s\S]*?<nav>[\s\S]*?data-view="pending"/);
  // Mobile: burger opens the same sidebar as a drawer.
  assert.match(res.raw, /id="burger"/);
  assert.match(res.raw, /id="scrim"/);
  assert.match(res.raw, /setDrawer/);
  // Sidebar is a fixed column on wide screens, a drawer on narrow ones.
  assert.match(res.raw, /\.shell \{ display: grid; grid-template-columns: 208px/);
  assert.match(res.raw, /@media \(max-width: 860px\)[\s\S]*?\.shell \{ display: block; \}/);
});

test("API calls stay token-protected; shell leaks no data", async () => {
  const daemon = await startConsoleDaemon();
  const noAuth = await httpJson(daemon, "GET", "/packs");
  assert.equal(noAuth.status, 401);
  const badToken = await httpJson(daemon, "GET", "/packs", undefined, "wrong-token");
  assert.equal(badToken.status, 401);
  // Shell contains no pack/run payloads — only markup + JS.
  const shell = await httpJson(daemon, "GET", "/");
  assert.doesNotMatch(shell.raw, /"packs":/);
});
