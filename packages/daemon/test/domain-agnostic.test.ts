import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { after } from "node:test";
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
  const root = mkdtempSync(join(tmpdir(), "capstan-thirdpack-"));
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
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} stuck at ${res.json.status}; reason=${res.json.parkedReason}; stages=${JSON.stringify((res.json.stages ?? []).map((x: any) => ({ n: x.name, s: x.status, r: x.lastGateReason })))}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * Ticket #15 acceptance: the engine is domain-agnostic (GLOSSARY「Pack」).
 * A THIRD pack — a name the engine has never seen — must walk the command
 * gate with zero engine changes, using nothing but declarations.
 */
test("a third pack with an unseen name walks the command gate (engine untouched)", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "recipes");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(
    join(packDir, "pack.yml"),
    ["name: recipes", "title: 食谱包", "version: 0.1.0", "assetDirs:", "  - dishes"].join("\n"),
  );
  writeFileSync(
    join(packDir, "workflows", "save.flow.yml"),
    [
      "name: save",
      "title: 收录",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: land",
      "    skill: land the recipe",
      "    tools: []",
      "    gate:",
      "      command:",
      "        name: 收录食谱",
      "        requireProvenance: true",
    ].join("\n"),
  );
  const sourceRel = "inbox/recipe.md";
  const sourceContent = "番茄炒蛋";
  const hash = createHash("sha256").update(`${sourceRel}\u0000${sourceContent}`).digest("hex");
  const entry = `---\ntitle: 番茄炒蛋\nsource: ${sourceRel}\nsource_hash: ${hash}\n---\n\n步骤`;
  const runner = new FakePiRunner([
    {
      jsonl: [
        JSON.stringify({ type: "artifact", path: "dishes/recipe.md", content: entry }),
        JSON.stringify({ type: "usage", inputTokens: 2, outputTokens: 2 }),
        JSON.stringify({ type: "session_end", reason: "completed" }),
      ].join("\n"),
    },
  ]);
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);

  await httpJson(daemon, "POST", "/packs/recipes/install");
  // The source document the entry claims provenance from must exist on disk.
  const packs0 = await httpJson(daemon, "GET", "/packs");
  const wsRoot0 = packs0.json.packs.find((p: { name: string }) => p.name === "recipes").workspace.root;
  mkdirSync(join(wsRoot0, "inbox"), { recursive: true });
  writeFileSync(join(wsRoot0, sourceRel), sourceContent);
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "recipes").workspace;
  const started = await httpJson(daemon, "POST", "/packs/recipes/flows/save/runs", { workspaceId: ws.id, inputs: {} });
  const run = await waitForStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(run.status, "completed", "a pack the engine has never heard of lands its entry");
  const assets = await httpJson(daemon, "GET", `/workspaces/${ws.id}/assets`);
  assert.equal(assets.json.assets.length, 1);
});

test("an undeclared command-gate semantics parks instead of guessing", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "halfdeclared");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: halfdeclared\ntitle: H\nversion: 0.1.0\nassetDirs:\n  - wiki\n");
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    [
      "name: one",
      "title: One",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: land",
      "    skill: land",
      "    tools: []",
      "    gate:",
      "      command:",
      "        name: 说不清的命令",
    ].join("\n"),
  );
  const runner = new FakePiRunner([
    {
      jsonl: [
        // The session must produce something, or the default non-empty
        // artifacts check retries before the declaration check is reached.
        JSON.stringify({ type: "artifact", path: "wiki/x.md", content: "---\ntitle: x\nsource: inbox/x.md\nsource_hash: abc\n---\n\n内容" }),
        JSON.stringify({ type: "usage", inputTokens: 1, outputTokens: 1 }),
        JSON.stringify({ type: "session_end", reason: "completed" }),
      ].join("\n"),
    },
  ]);
  const daemon = await serve({ stateRoot: freshTempRoot(), packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/halfdeclared/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "halfdeclared").workspace;
  const started = await httpJson(daemon, "POST", "/packs/halfdeclared/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  const parked = await waitForStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason ?? "", /requireProvenance/);
});

/**
 * Architecture test: the engine must not know any pack's name. This is the
 * executable form of GLOSSARY「Pack」: 引擎与领域无关，换包不改引擎。
 */
test("the engine source never mentions a pack's name", () => {
  const engine = readFileSync(join(new URL("..", import.meta.url).pathname, "src", "run-engine.ts"), "utf8");
  for (const forbidden of ['"learning"', '"writer"', "learning/", "writer/", "learning\\", "writer\\"]) {
    assert.ok(!engine.includes(forbidden), `run-engine.ts must not reference pack name: ${forbidden}`);
  }
});

test("no fabricated provenance fingerprints anywhere in the daemon (#18)", async () => {
  // GLOSSARY「出处指纹」: 无指纹的条目物理进不了库 — the old code wrote a
  // made-up `local:<path>@no-provenance` into the assets table instead of
  // refusing. The daemon source must never fabricate one again.
  const srcDir = join(new URL("..", import.meta.url).pathname, "src");
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) {
        const text = readFileSync(p, "utf8");
        if (text.includes("no-provenance")) offenders.push(p);
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, []);
});
