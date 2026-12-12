import { createHash } from "node:crypto";

/**
 * Provenance fingerprints (user story 47) — pure functions (spec §10 辅助缝).
 * Local source = path + content hash. Web source (URL + snapshot hash) arrives
 * with the fetch tool in T11.
 */

export interface Provenance {
  kind: "local" | "web";
  /** Local: workspace-relative source path. */
  path?: string;
  /** Web: source URL. */
  url?: string;
  /** Hash of the source content as captured at ingest time. */
  sourceHash: string;
}

export function hashLocalFile(path: string, content: string): string {
  return createHash("sha256").update(`${path}\u0000${content}`).digest("hex");
}

/**
 * The commit command gate (user stories 18-19, 37): a candidate may only land
 * in the knowledge base when its declared provenance is complete AND the
 * recorded source hash matches the source content it claims to derive from.
 * Rejection is physical: a rejected candidate simply never reaches the store.
 */
export type CommitVerdict =
  | { decision: "pass"; fingerprint: string }
  | { decision: "reject"; reason: string };

export interface CommitCandidate {
  /** Workspace-relative target path of the knowledge entry. */
  path: string;
  /** Entry content (markdown with frontmatter). */
  content: string;
  provenance: Provenance;
}

export function commitGate(candidate: CommitCandidate, sourceContent: string | null): CommitVerdict {
  const p = candidate.provenance;
  if (!p || (p.kind !== "local" && p.kind !== "web")) {
    return { decision: "reject", reason: "missing provenance: entries must declare a source" };
  }
  if (p.kind === "local" && !p.path) {
    return { decision: "reject", reason: "local provenance requires a source path" };
  }
  if (p.kind === "web" && !p.url) {
    return { decision: "reject", reason: "web provenance requires a source URL" };
  }
  // The candidate must carry the entry's own frontmatter provenance fields
  // (checked textually to keep this function pure and storage-agnostic).
  if (!/source:\s*\S/.test(candidate.content) || !/source_hash:\s*\S/.test(candidate.content)) {
    return { decision: "reject", reason: "entry frontmatter lacks source/source_hash fields" };
  }
  // Verify against the ACTUAL source bytes: local = the file on disk, web =
  // the captured snapshot. Unavailable source = unverifiable entry = reject
  // (ticket #18: the model declaring a URL+hash is the model's word, not a
  // fact — spec's engine-decides thesis).
  if (sourceContent === null) {
    return {
      decision: "reject",
      reason:
        p.kind === "web"
          ? "web provenance unverifiable: fetch snapshot missing from the workspace"
          : "local provenance unverifiable: source file missing from the workspace",
    };
  }
  const expected = hashLocalFile(p.path ?? p.url ?? "", sourceContent);
  if (p.sourceHash !== expected) {
    return {
      decision: "reject",
      reason: `provenance hash mismatch: declared ${p.sourceHash.slice(0, 8)}…, source hashes to ${expected.slice(0, 8)}…`,
    };
  }
  const fingerprint = `${p.kind === "local" ? `local:${p.path}` : `web:${p.url}`}@${p.sourceHash.slice(0, 12)}`;
  return { decision: "pass", fingerprint };
}

/**
 * External-edit conflict check (user story 37): before the engine commits a
 * produced artifact, the on-disk content must still match what the session
 * produced. Divergence = the user edited it mid-run; the engine never
 * silently overwrites.
 */
export function externalEditConflict(produced: string, onDisk: string): boolean {
  return produced !== onDisk;
}
