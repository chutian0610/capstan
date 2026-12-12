import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { discoverPacks } from "../src/packs.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-writer-"));
  tempRoots.push(root);
  return root;
}

/** The writer pack lives in the monorepo; its manifests must parse generically. */
const repoRoot = join(new URL("../../..", import.meta.url).pathname);
const vendoredPacksRoot = join(repoRoot, "packages", "packs");

const ARTICLE = `---
title: capstan 与严格工作流
theme: agent 工作台
---

围绕 capstan 的文章草稿正文。`;

function draftJsonl(): string {
  return [
    JSON.stringify({ type: "artifact", path: "drafts/capstan-essay.md", content: ARTICLE }),
    JSON.stringify({ type: "usage", inputTokens: 10, outputTokens: 20 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

function editJsonl(): string {
  return [
    JSON.stringify({ type: "artifact", path: "drafts/capstan-essay.md", content: ARTICLE }),
    JSON.stringify({ type: "ask", question: "这篇文章可以发布吗?", recommended: "approve" }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

function publishJsonl(): string {
  return [
    JSON.stringify({ type: "artifact", path: "drafts/capstan-essay.md", content: ARTICLE }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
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

async function waitForRunStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("writer pack manifests parse generically (entryFlow + watchDir)", () => {
  const packs = discoverPacks(vendoredPacksRoot);
  const writer = packs.find((p) => p.manifest.name === "writer");
  assert.ok(writer, "writer pack discovered");
  assert.equal(writer.manifest.entryFlow, "write");
  assert.equal(writer.manifest.watchDir, "drafts");
  assert.deepEqual(writer.manifest.assetDirs, ["drafts", "published"]);
});

test("writer pack installs, form schema renders, gated path lands via writer/publish", async () => {
  const stateRoot = freshTempRoot();
  const runner = new FakePiRunner([
    { jsonl: draftJsonl() },
    { jsonl: editJsonl() },
    { jsonl: publishJsonl() },
  ]);
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot, runner });
  daemons.push(daemon);
  // Install the WRITER pack — the engine must treat it like any other.
  const install = await httpJson(daemon, "POST", "/packs/writer/install");
  assert.equal(install.status, 201);
  const ws = install.json.workspace;
  assert.equal(ws.root.includes("writer"), true);
  // Asset dirs from the writer manifest.
  assert.ok(existsSync(join(ws.root, "drafts")));
  assert.ok(existsSync(join(ws.root, "published")));

  // Manual inputs schema for the form.
  const flows = await httpJson(daemon, "GET", "/packs/writer/flows");
  const writeFlow = flows.json.flows.find((f: { name: string }) => f.name === "write");
  assert.ok(writeFlow);
  assert.deepEqual(writeFlow.manualInputs, [{ name: "topic", type: "text", label: "文章主题" }]);

  // Full gated path: draft → edit ask → approve → writer/publish commit.
  const started = await httpJson(daemon, "POST", "/packs/writer/flows/write/runs", {
    workspaceId: ws.id,
    inputs: { topic: "capstan 与严格工作流" },
  });
  assert.equal(started.status, 202);
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /可以发布吗/);
  await httpJson(daemon, "POST", `/runs/${started.json.runId}/ask`, { decision: "approve", note: "结构成立" });
  const done = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(done.status, "completed");
  // Article landed and is indexed.
  const assets = await httpJson(daemon, "GET", `/workspaces/${ws.id}/assets`);
  assert.equal(assets.json.assets.length, 1);
  // Own writing: fingerprint is the entry's own content hash (self:…),
  // real and verifiable — the fabricated local:…@no-provenance is gone (#18).
  assert.match(assets.json.assets[0].fingerprint, /^self:drafts\//);
});

