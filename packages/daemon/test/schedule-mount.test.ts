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
  const root = mkdtempSync(join(tmpdir(), "capstan-sched-"));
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

/**
 * Ticket #16 acceptance: a schedule declared in the PACK'S flow.yml must
 * actually mount a trigger in the real daemon — the T9 tests constructed
 * ScheduleTrigger components directly and never exercised the flow-parsing
 * seam, so the feature shipped dead (parseFlow dropped triggers.schedule).
 *
 * The cron `* * * * *` matches every minute, so with a short poll the first
 * tick fires — no waiting for wall-clock alignment.
 */
test("a flow.yml schedule mounts a real trigger: daemon fires the Run itself", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "dawn");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: dawn\ntitle: Dawn\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "tick.flow.yml"),
    [
      "name: tick",
      "title: Tick",
      "triggers:",
      "  manual:",
      "    inputs:",
      "  schedule:",
      "    cron: \"* * * * *\"",
      "stages:",
      "  - name: solo",
      "    skill: solo",
      "    tools: []",
    ].join("\n"),
  );
  const empty = [
    JSON.stringify({ type: "message_delta", role: "assistant", text: "ok" }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const daemon = await serve({
    stateRoot: freshTempRoot(),
    packsRoot,
    runner: new FakePiRunner([{}, {}, {}].map(() => ({ jsonl: empty }))),
    schedulePollMs: 150,
  });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/dawn/install");

  // Nobody calls the API — the DAEMON must start the run on its own.
  const deadline = Date.now() + 8000;
  let scheduled: any = undefined;
  while (Date.now() < deadline) {
    const runs = await httpJson(daemon, "GET", "/runs");
    scheduled = runs.json.runs.find((r: { trigger: string }) => r.trigger === "schedule");
    if (scheduled) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(scheduled, "the daemon started a run from the schedule trigger, with no human involved");
  assert.equal(scheduled.trigger, "schedule");
});

test("editing the flow's cron takes effect for later fires without a restart", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "dawn2");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: dawn2\ntitle: Dawn2\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  const flowPath = join(packDir, "workflows", "tick.flow.yml");
  const flowBody = (stageName: string) =>
    [
      "name: tick",
      "title: Tick",
      "triggers:",
      "  manual:",
      "    inputs:",
      "  schedule:",
      '    cron: "* * * * *"',
      "stages:",
      `  - name: ${stageName}`,
      "    skill: solo",
      "    tools: []",
    ].join("\n");
  writeFileSync(flowPath, flowBody("before-edit"));
  const empty = [
    JSON.stringify({ type: "message_delta", role: "assistant", text: "ok" }),
    JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const daemon = await serve({
    stateRoot: freshTempRoot(),
    packsRoot,
    runner: new FakePiRunner([{}, {}, {}].map(() => ({ jsonl: empty }))),
    schedulePollMs: 150,
  });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/dawn2/install");

  const waitForScheduled = async (): Promise<any> => {
    const deadline = Date.now() + 8000;
    for (;;) {
      const runs = await httpJson(daemon, "GET", "/runs");
      const found = runs.json.runs.find((r: { trigger: string }) => r.trigger === "schedule");
      if (found) return found;
      if (Date.now() > deadline) throw new Error("no scheduled run arrived");
      await new Promise((r) => setTimeout(r, 150));
    }
  };

  const first = await waitForScheduled();
  assert.equal(first.flowName, "tick");

  // Edit the declaration: a NEW fire must run the NEW stage name (ADR-0004
  // governs each run's snapshot; new runs run the new declaration). The
  // trigger dedups per minute, so the next fire may be up to a minute away.
  writeFileSync(flowPath, flowBody("after-edit"));
  const deadline = Date.now() + 70_000;
  let sawNew = false;
  while (Date.now() < deadline) {
    const runs = await httpJson(daemon, "GET", "/runs");
    const scheduled = runs.json.runs.filter((r: { trigger: string }) => r.trigger === "schedule");
    // The next fire (a later minute, or after the dedup window) uses the new stage.
    // listRuns is ordered newest-first: the newest scheduled run is [0].
    const detail = await httpJson(daemon, "GET", `/runs/${scheduled[0]!.id}`);
    if (detail.json.flowSnapshot?.stages?.[0]?.name === "after-edit") {
      sawNew = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(sawNew, "a schedule fire after the edit runs the edited declaration");
});
