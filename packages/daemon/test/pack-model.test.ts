import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { applyModelOverrides, discoverPacks, parsePackYml } from "../src/packs.ts";
import { serve } from "../src/serve.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-packmodel-"));
  tempRoots.push(root);
  return root;
}

test("pack.yml declares the pack's provider/model (package-level model choice)", () => {
  const manifest = parsePackYml(
    ["name: demo", "title: Demo", "version: 0.1.0", "provider: magpie", "model: glm-5.3-flash", "assetDirs:", "  - wiki"].join("\n"),
  );
  assert.ok(manifest);
  assert.equal(manifest.provider, "magpie");
  assert.equal(manifest.model, "glm-5.3-flash");

  // Optional: a pack without a model still parses (runner falls back to faux).
  const plain = parsePackYml(["name: plain", "title: Plain", "version: 0.1.0"].join("\n"));
  assert.ok(plain);
  assert.equal(plain.provider, undefined);
  assert.equal(plain.model, undefined);
});

test("Stages inherit the pack's model; a Stage that names its own wins", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "demo");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(
    join(packDir, "pack.yml"),
    [
      "name: demo",
      "title: Demo",
      "version: 0.1.0",
      "provider: magpie",
      "model: glm-5.3-flash",
      "assetDirs:",
      "  - wiki",
    ].join("\n"),
  );
  // Stage 1 inherits; stage 2 overrides with its own provider/model.
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    [
      "name: one",
      "title: One",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: inherited",
      "    skill: use the pack default",
      "    tools: []",
      "  - name: overridden",
      "    skill: use its own",
      "    tools: []",
      "    provider: zai",
      "    model: glm-5.2",
    ].join("\n"),
  );
  const runner = new FakePiRunner([
    { jsonl: [JSON.stringify({ type: "session_end", reason: "completed" })].join("\n") },
    { jsonl: [JSON.stringify({ type: "session_end", reason: "completed" })].join("\n") },
  ]);
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);

  const httpJson = (method: string, path: string, body?: unknown) =>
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

  await httpJson("POST", "/packs/demo/install");
  const packs = await httpJson("GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "demo").workspace;
  const started = await httpJson("POST", "/packs/demo/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  assert.equal(started.status, 202);

  // The run's flow snapshot is the authoritative record of what it will run on.
  const deadline = Date.now() + 8000;
  let run: any;
  for (;;) {
    const res = await httpJson("GET", `/runs/${started.json.runId}`);
    run = res.json;
    if (["completed", "failed", "parked"].includes(run.status)) break;
    if (Date.now() > deadline) throw new Error(`run stuck: ${run.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const stages = run.flowSnapshot.stages;
  assert.equal(stages[0].provider, "magpie", "stage without its own model inherits the pack's");
  assert.equal(stages[0].model, "glm-5.3-flash");
  assert.equal(stages[1].provider, "zai", "a stage that names its own wins");
  assert.equal(stages[1].model, "glm-5.2");
});

test("applyModelOverrides: this machine's model wins over the pack's declaration", () => {
  const packs = [
    { dir: "/p/a", manifest: { name: "a", title: "A", version: "1", assetDirs: [], provider: "zai", model: "glm-5.2" } },
    { dir: "/p/b", manifest: { name: "b", title: "B", version: "1", assetDirs: [] } },
  ];
  const overridden = applyModelOverrides(packs, { a: { provider: "magpie", model: "zcode/GLM-5.3-Flash" } });
  assert.equal(overridden[0]!.manifest.provider, "magpie");
  assert.equal(overridden[0]!.manifest.model, "zcode/GLM-5.3-Flash");
  // A pack without an override keeps its declaration; untouched packs stay put.
  assert.equal(overridden[1]!.manifest.provider, undefined);
  // A partial override only replaces what it names.
  const partial = applyModelOverrides(packs, { a: { model: "other-model" } });
  assert.equal(partial[0]!.manifest.provider, "zai");
  assert.equal(partial[0]!.manifest.model, "other-model");
  // No overrides → same packs, untouched.
  assert.equal(applyModelOverrides(packs, {}).length, 2);
});

test("pack-models.json on the machine overrides the pack's declared model end to end", async () => {
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "demo");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(
    join(packDir, "pack.yml"),
    ["name: demo", "title: Demo", "version: 0.1.0", "provider: zai", "model: glm-5.2"].join("\n"),
  );
  writeFileSync(
    join(packDir, "workflows", "one.flow.yml"),
    ["name: one", "title: One", "triggers:", "  manual:", "    inputs:", "stages:", "  - name: solo", "    skill: solo", "    tools: []"].join("\n"),
  );
  const stateRoot = freshTempRoot();
  // This machine runs the pack elsewhere.
  writeFileSync(
    join(stateRoot, "pack-models.json"),
    JSON.stringify({ demo: { provider: "magpie", model: "zcode/GLM-5.3-Flash" } }),
  );
  const runner = new FakePiRunner([{ jsonl: [JSON.stringify({ type: "session_end", reason: "completed" })].join("\n") }]);
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);

  const httpJson = (method: string, path: string, body?: unknown) =>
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

  await httpJson("POST", "/packs/demo/install");
  const packs = await httpJson("GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "demo").workspace;
  const started = await httpJson("POST", "/packs/demo/flows/one/runs", { workspaceId: ws.id, inputs: {} });
  const deadline = Date.now() + 8000;
  let run: any;
  for (;;) {
    const res = await httpJson("GET", `/runs/${started.json.runId}`);
    run = res.json;
    if (["completed", "failed", "parked"].includes(run.status)) break;
    if (Date.now() > deadline) throw new Error(`run stuck: ${run.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(run.flowSnapshot.stages[0].provider, "magpie");
  assert.equal(run.flowSnapshot.stages[0].model, "zcode/GLM-5.3-Flash");
});
