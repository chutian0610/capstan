import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { serve } from "../src/serve.ts";
import { RealPiRunner } from "../src/pi-runner-real.ts";
import type { StartedDaemon } from "../src/server.ts";

const repoRoot = join(new URL("../../..", import.meta.url).pathname);
const vendoredPacksRoot = join(repoRoot, "packages", "packs");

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
  const runner = new RealPiRunner({ fauxResponses: ["vendor smoke ok", "second stage ok"] });
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const workspaceId = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace.id;

  const started = await httpJson(daemon, "POST", "/packs/learning/flows/ingest/runs", {
    workspaceId,
    inputs: { files: ["inbox/a.md"] },
  });
  assert.equal(started.status, 202);
  const run = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.status, "completed");
  assert.equal(run.stages[0].status, "completed");
  // Faux model produced real usage accounting through the session event stream.
  assert.ok(run.outputTokens > 0, `expected output tokens, got ${run.outputTokens}`);
});
