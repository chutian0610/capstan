import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createServer, request } from "node:http";
import { serve } from "../src/serve.ts";
import { RealPiRunner } from "../src/pi-runner-real.ts";
import type { StartedDaemon } from "../src/server.ts";

const repoRoot = join(new URL("../../..", import.meta.url).pathname);

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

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

async function waitForRunStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("manual run through the REAL vendored-pi runner (faux model)", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-t3-real-"));
  tempRoots.push(stateRoot);
  // Real-runner session plumbing test: use a dedicated ungated single-stage
  // pack so the test isn't coupled to the learning ingest flow's gates.
  const packsRoot = mkdtempSync(join(tmpdir(), "capstan-real-pack-"));
  tempRoots.push(packsRoot);
  const packDir = join(packsRoot, "bare");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: bare\ntitle: Bare\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    ["name: one", "title: One", "triggers:", "  manual:", "    inputs:", "stages:", "  - name: solo", "    skill: solo skill", "    tools: []"].join("\n"),
  );
  const runner = new RealPiRunner({ fauxResponses: ["vendor smoke ok", "second stage ok"] });
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/bare/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "bare").workspace.id;

  const started = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", {
    workspaceId,
    inputs: {},
  });
  assert.equal(started.status, 202);
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.status, "completed");
  assert.equal(run.stages[0].status, "completed");
  // Faux model produced real usage accounting through the session event stream.
  assert.ok(run.outputTokens > 0, `expected output tokens, got ${run.outputTokens}`);
});

test("a session that never answers is aborted by the wall-clock limit, not left running", async () => {
  // A provider that accepts the connection but never answers must not leave
  // the Stage running forever: cancellation only takes effect at stage
  // boundaries, and a hung session never reaches one.
  const blackhole = createServer(() => {
    /* accept the request, never answer */
  });
  await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
  const port = (blackhole.address() as { port: number }).port;
  try {
    const runner = new RealPiRunner({
      providerKeys: { keys: new Map([["magpie", "key"]]), for: () => "key" },
      customGateways: { magpie: `http://127.0.0.1:${port}/v1` },
      sessionTimeoutMs: 2000,
    });
    const started = Date.now();
    await assert.rejects(
      () =>
        runner.runSession({
          systemPrompt: "you will never answer",
          userMessage: "hello",
          allowedTools: [],
          maxOutputTokens: 16,
          provider: "magpie",
          model: "never",
        }),
      /exceeded/,
    );
    assert.ok(Date.now() - started < 30_000, "the timeout fires promptly");
    // The aborted prompt's rejection must not escape as an unhandled
    // rejection — that used to take the whole daemon down.
    await new Promise((r) => setTimeout(r, 200));
  } finally {
    await new Promise<void>((resolve) => blackhole.close(() => resolve()));
  }
});

test("an aborted session leaves no unhandled rejection behind", async () => {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const blackhole = createServer(() => {
    /* never answers */
  });
  await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
  const port = (blackhole.address() as { port: number }).port;
  try {
    const runner = new RealPiRunner({
      providerKeys: { keys: new Map([["magpie", "key"]]), for: () => "key" },
      customGateways: { magpie: `http://127.0.0.1:${port}/v1` },
      sessionTimeoutMs: 300,
    });
    await assert.rejects(() =>
      runner.runSession({
        systemPrompt: "no answer",
        userMessage: "hello",
        allowedTools: [],
        maxOutputTokens: 16,
        provider: "magpie",
        model: "never",
      }),
    );
    // Give the aborted session a moment to settle.
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(seen, [], "the aborted session left no unhandled rejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await new Promise<void>((resolve) => blackhole.close(() => resolve()));
  }
});
