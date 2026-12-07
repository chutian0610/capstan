import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import type { StartedDaemon } from "../src/server.ts";
import type { SessionOptions } from "../src/pi-runner.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-gatereason-"));
  tempRoots.push(root);
  return root;
}

/** A runner that records every prompt it was given. */
class RecordingRunner implements import("../src/pi-runner.ts").PiRunner {
  readonly prompts: SessionOptions[] = [];
  constructor(private readonly inner: FakePiRunner) {}
  async runSession(options: SessionOptions) {
    this.prompts.push({ ...options, userMessage: options.userMessage });
    return this.inner.runSession(options);
  }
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

async function waitForStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} stuck at ${res.json.status}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("a retry tells the model why the gate rejected the last attempt", async () => {
  // A stage whose artifacts gate fails twice, then succeeds. The second and
  // third sessions must carry the gate's rejection reason — otherwise the
  // model redoes the same work blindly and burns tokens for nothing.
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "gatey");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: gatey\ntitle: Gatey\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  writeFileSync(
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
  const producing = [
    JSON.stringify({ type: "artifact", path: "wiki/e.md", content: "ok" }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const inner = new FakePiRunner([{ jsonl: empty }, { jsonl: empty }, { jsonl: producing }]);
  const recorder = new RecordingRunner(inner);
  const daemon = await serve({ stateRoot: freshTempRoot(), packsRoot, runner: recorder });
  daemons.push(daemon);

  await httpJson(daemon, "POST", "/packs/gatey/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "gatey").workspace;
  const started = await httpJson(daemon, "POST", "/packs/gatey/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  const run = await waitForStatus(daemon, started.json.runId, ["completed", "parked"]);
  assert.equal(run.status, "completed");

  assert.equal(recorder.prompts.length, 3, "two rejected attempts + the successful one");
  // First attempt: nothing to report yet.
  assert.doesNotMatch(recorder.prompts[0]!.userMessage, /rejected by the gate/);
  // The retries carry the gate's reason.
  assert.match(recorder.prompts[1]!.userMessage, /rejected by the gate/);
  assert.match(recorder.prompts[1]!.userMessage, /no artifacts produced/);
  assert.match(recorder.prompts[2]!.userMessage, /rejected by the gate/);
});
