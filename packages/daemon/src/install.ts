import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredPack } from "./packs.ts";
import { Store } from "./store.ts";

export interface InstallResult {
  workspaceId: number;
  root: string;
  /** True when this call created the workspace; false when it already existed. */
  created: boolean;
}

/**
 * Instantiate a pack: workspace record in DB + asset dirs on disk + git init.
 * v1 allows exactly one workspace per pack (ADR-0002).
 */
export function installPack(store: Store, pack: DiscoveredPack, workspacesRoot: string): InstallResult {
  const existing = store.getPack(pack.manifest.name);
  if (existing) {
    const ws = store.getWorkspaceByPack(existing.id);
    if (ws) return { workspaceId: ws.id, root: ws.root, created: false };
  }
  const packRow = store.upsertPack(pack.manifest.name, pack.manifest.title, pack.manifest.version);
  const root = join(workspacesRoot, pack.manifest.name);
  mkdirSync(root, { recursive: true });
  for (const dir of pack.manifest.assetDirs) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  initGit(root);
  gitCommitAll(root, `capstan: init workspace for ${pack.manifest.name}`, { allowEmpty: true });
  const ws = store.createWorkspace(packRow.id, root);
  return { workspaceId: ws.id, root, created: true };
}

function initGit(root: string): void {
  if (!existsSync(join(root, ".git"))) {
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: root, stdio: "ignore" });
    // Workspace repos are workbench-managed: pin a repo-local identity so
    // commits never depend on the host's global git config.
    execFileSync("git", ["config", "user.name", "capstan"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "capstan@localhost"], { cwd: root, stdio: "ignore" });
  }
}

/**
 * Commit ONLY the given paths (ticket #18): the commit gate lands entries in
 * the ASSET directories the pack declared — `git add -A` would sweep rejected
 * candidates and inbox source documents into the history, breaking "commit
 * gate 拒收即不存在".
 */
export function gitCommitPaths(root: string, message: string, paths: string[]): void {
  if (paths.length === 0) return;
  execFileSync("git", ["add", "--", ...paths], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd: root, stdio: "pipe" });
}

export function gitCommitAll(root: string, message: string, options: { allowEmpty?: boolean } = {}): void {
  const args = ["add", "-A"];
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
  const commitArgs = ["commit", "-m", message];
  // Empty asset dirs are not tracked by git, so the init commit starts on an
  // empty tree — locale-independent handling via --allow-empty, not output matching.
  if (options.allowEmpty) commitArgs.push("--allow-empty");
  execFileSync("git", commitArgs, { cwd: root, stdio: "pipe" });
}
