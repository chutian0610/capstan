import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { serve } from "../src/serve.ts";
import { RealPiRunner } from "../src/pi-runner-real.ts";
import type { StartedDaemon } from "../src/server.ts";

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

async function waitForRunStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 20000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("RealPiRunner: real session plumbing through the daemon (write tool registered)", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "capstan-t6-real-"));
  tempRoots.push(stateRoot);
  // Dedicated ungated pack with the write tool whitelisted: exercises the
  // real session + tool plumbing without coupling to learning ingest gates.
  const packsRoot = mkdtempSync(join(tmpdir(), "capstan-t6-pack-"));
  tempRoots.push(packsRoot);
  const packDir = join(packsRoot, "bare");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: bare\ntitle: Bare\nversion: 0.0.1\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    ["name: one", "title: One", "triggers:", "  manual:", "    inputs:", "stages:", "  - name: solo", "    skill: solo skill", "    tools:", "      - write"].join("\n"),
  );
  const runner = new RealPiRunner({ fauxResponses: ["writing the entry"] });
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/bare/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "bare").workspace.id;

  const started = await httpJson(daemon, "POST", "/packs/bare/flows/one/runs", {
    workspaceId,
    inputs: {},
  });
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.status, "completed");
  assert.equal(run.stages[0].status, "completed");
});
