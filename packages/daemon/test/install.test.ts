import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { serve } from "../src/serve.ts";
import { Store } from "../src/store.ts";
import type { StartedDaemon } from "../src/server.ts";

const repoRoot = join(new URL("../../..", import.meta.url).pathname);
const vendoredPacksRoot = join(repoRoot, "packages", "packs");

const daemons: StartedDaemon[] = [];
const stores: Store[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  stores.forEach((s) => s.close());
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t2-"));
  tempRoots.push(root);
  return root;
}

async function startDaemonWithVendoredPacks() {
  const stateRoot = freshTempRoot();
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot });
  daemons.push(daemon);
  return { daemon, stateRoot };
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("GET /packs lists the vendored learning pack, uninstalled", async () => {
  const { daemon } = await startDaemonWithVendoredPacks();
  const res = await httpJson(daemon, "GET", "/packs");
  assert.equal(res.status, 200);
  const learning = res.json.packs.find((p: { name: string }) => p.name === "learning");
  assert.ok(learning, "learning pack discovered");
  assert.equal(learning.title, "学习包");
  assert.equal(learning.installed, false);
  assert.equal(learning.workspace, null);
});

test("install creates workspace: asset dirs, git repo, DB record", async () => {
  const { daemon, stateRoot } = await startDaemonWithVendoredPacks();
  const res = await httpJson(daemon, "POST", "/packs/learning/install");
  assert.equal(res.status, 201);
  assert.equal(res.json.created, true);
  const ws = res.json.workspace;
  assert.equal(ws.root, join(stateRoot, "workspaces", "learning"));

  // Asset dirs from pack.yml exist.
  for (const dir of ["inbox", "processed", "wiki"]) {
    assert.ok(existsSync(join(ws.root, dir)), `asset dir ${dir} created`);
  }
  // Git repo initialised on main with at least one commit (initial).
  assert.ok(existsSync(join(ws.root, ".git")));
  assert.equal(git(ws.root, "rev-parse", "--abbrev-ref", "HEAD"), "main");

  // DB record via the same daemon (different Store connection reads state.db).
  const wsList = await httpJson(daemon, "GET", "/workspaces");
  assert.equal(wsList.status, 200);
  assert.equal(wsList.json.workspaces.length, 1);
  assert.equal(wsList.json.workspaces[0].root, ws.root);
});

test("installing twice is idempotent (single workspace per pack, ADR-0002)", async () => {
  const { daemon } = await startDaemonWithVendoredPacks();
  const first = await httpJson(daemon, "POST", "/packs/learning/install");
  assert.equal(first.status, 201);
  const second = await httpJson(daemon, "POST", "/packs/learning/install");
  assert.equal(second.status, 200);
  assert.equal(second.json.created, false);
  assert.equal(second.json.workspace.id, first.json.workspace.id);
  const wsList = await httpJson(daemon, "GET", "/workspaces");
  assert.equal(wsList.json.workspaces.length, 1);
});

test("install unknown pack 404s", async () => {
  const { daemon } = await startDaemonWithVendoredPacks();
  const res = await httpJson(daemon, "POST", "/packs/nonexistent/install");
  assert.equal(res.status, 404);
});

test("workspace survives daemon restart (state restored from DB)", async () => {
  const stateRoot = freshTempRoot();
  const first = await serve({ stateRoot, packsRoot: vendoredPacksRoot });
  daemons.push(first);
  const install = await httpJson(first, "POST", "/packs/learning/install");
  assert.equal(install.status, 201);
  const originalRoot = install.json.workspace.root;
  await first.close();
  daemons.pop();

  // Fresh daemon on the same state dir sees the installed workspace.
  const second = await serve({ stateRoot, packsRoot: vendoredPacksRoot });
  daemons.push(second);
  const packs = await httpJson(second, "GET", "/packs");
  const learning = packs.json.packs.find((p: { name: string }) => p.name === "learning");
  assert.equal(learning.installed, true);
  assert.equal(learning.workspace.root, originalRoot);
  const wsList = await httpJson(second, "GET", "/workspaces");
  assert.equal(wsList.json.workspaces.length, 1);
  // No duplicate on re-install after restart.
  const again = await httpJson(second, "POST", "/packs/learning/install");
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
});

test("pack.yml parser handles the learning manifest shape", async () => {
  const { parsePackYml } = await import("../src/packs.ts");
  const manifest = parsePackYml(
    ["name: learning", "title: 学习包", "version: 0.1.0", "assetDirs:", "  - inbox", "  - wiki", ""].join("\n"),
  );
  assert.deepEqual(manifest, { name: "learning", title: "学习包", version: "0.1.0", assetDirs: ["inbox", "wiki"] });
  assert.equal(parsePackYml("name: x\n"), undefined, "missing title/version rejected");
});

test("pack dir without pack.yml is ignored by discovery", async () => {
  const packsRoot = freshTempRoot();
  const subdir = join(packsRoot, "not-a-pack");
  mkdirSync(subdir, { recursive: true });
  writeFileSync(join(subdir, "readme.txt"), "nothing here");
  const started = await serve({ stateRoot: freshTempRoot(), packsRoot });
  daemons.push(started);
  const res = await httpJson(started, "GET", "/packs");
  assert.deepEqual(res.json.packs, []);
});
