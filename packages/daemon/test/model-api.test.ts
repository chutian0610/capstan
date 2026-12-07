import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { builtinModelProviders, gatewayModelProviders } from "../src/model-catalog.ts";
import { serve } from "../src/serve.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-modelapi-"));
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

test("the built-in catalog lists pi's providers and their models (offline)", () => {
  const providers = builtinModelProviders();
  assert.ok(providers.length > 10, "pi ships many built-in providers");
  const zai = providers.find((p) => p.name === "zai");
  assert.ok(zai, "zai is in the catalog");
  assert.ok(zai.models.includes("glm-5.2"), `zai models: ${zai.models.join(",")}`);
  assert.equal(zai.source, "builtin");
});

test("a gateway without a key is listed as unavailable rather than missing", async () => {
  const providers = await gatewayModelProviders({ magpie: "http://127.0.0.1:1/v1" }, () => null);
  assert.equal(providers.length, 1);
  assert.equal(providers[0]!.name, "magpie");
  assert.match(providers[0]!.unavailable ?? "", /no API key/);
});

test("GET /models lists providers, per-pack settings and the thinking levels", async () => {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, runner: new FakePiRunner([]), token: "model-api-token" });
  daemons.push(daemon);
  const res = await httpJson(daemon, "GET", "/models");
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.providers));
  assert.ok(res.json.providers.length > 10, "the built-in catalog reaches the console");
  assert.deepEqual(res.json.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  // Every pack appears with its current choice and the pack's own declaration.
  assert.ok(res.json.packs.learning, "the learning pack is listed");
  assert.ok("declared" in res.json.packs.learning);
});

test("POST /packs/:name/model saves this machine's choice and applies it at once", async () => {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, runner: new FakePiRunner([]), token: "model-api-token" });
  daemons.push(daemon);

  const saved = await httpJson(daemon, "POST", "/packs/learning/model", {
    provider: "magpie",
    model: "minimax-code/MiniMax-M3.1-Flash",
    thinkingLevel: "high",
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.saved, true);

  // Persisted where the machine's business belongs.
  const path = join(stateRoot, "pack-models.json");
  assert.ok(existsSync(path), "the choice is written to pack-models.json");
  const written = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(written.learning.provider, "magpie");
  assert.equal(written.learning.model, "minimax-code/MiniMax-M3.1-Flash");
  assert.equal(written.learning.thinkingLevel, "high");

  // And it takes effect immediately (no restart).
  const listed = await httpJson(daemon, "GET", "/models");
  assert.equal(listed.json.packs.learning.provider, "magpie");
  assert.equal(listed.json.packs.learning.thinkingLevel, "high");

  // A bad thinking level is refused.
  const bad = await httpJson(daemon, "POST", "/packs/learning/model", {
    provider: "magpie",
    model: "x",
    thinkingLevel: "extremely-high",
  });
  assert.equal(bad.status, 400);
  // An unknown pack is refused.
  const missing = await httpJson(daemon, "POST", "/packs/nope/model", { provider: "a", model: "b" });
  assert.equal(missing.status, 404);
});
