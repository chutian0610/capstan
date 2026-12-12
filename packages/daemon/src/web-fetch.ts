import { createHash } from "node:crypto";

/**
 * Web source support (user story 42 + spec 来源范围 v1): a whitelisted fetch
 * tool registered physically into the Stage's Pi session (only stages that
 * declare it can use it), and the web provenance fingerprint — URL + fetched
 * snapshot hash (recorded at fetch time; the commit gate verifies entries
 * against it).
 */

export interface FetchResult {
  url: string;
  /** Text content extracted from the response body. */
  content: string;
  /** SHA-256 of the raw snapshot (provenance source_hash). */
  snapshotHash: string;
  /**
   * The raw body the snapshot hash was computed over. The fetch tool PERSISTS
   * it in the workspace (.snapshots/<hash>) so the commit gate can verify a
   * web entry's declared hash against the captured bytes — without the
   * snapshot on disk, "URL + hash" is just the model's word (ticket #18).
   */
  raw: string;
  fetchedAt: string;
}

export async function fetchWeb(url: string): Promise<FetchResult> {
  // HTTPS only — local daemon, arbitrary URLs would be an SSRF hazard for the LAN.
  if (!/^https:\/\//.test(url)) throw new Error("only https:// URLs are fetchable");
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`fetch failed: ${response.status} ${url}`);
  const raw = await response.text();
  const content = stripHtml(raw);
  return {
    url,
    content,
    snapshotHash: createHash("sha256").update(raw).digest("hex"),
    raw,
    fetchedAt: new Date().toISOString(),
  };
}

/** Crude HTML→text (tags stripped, whitespace collapsed); fine for provenance + prompt context. */
function stripHtml(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/** Web provenance fingerprint for a fetched snapshot (glossary: 出处指纹). */
export function webFingerprint(url: string, snapshotHash: string): string {
  return `web:${url}@${snapshotHash.slice(0, 12)}`;
}

/** frontmatter block for a web-sourced entry. */
export function webEntryFrontmatter(url: string, snapshotHash: string): string {
  return `---
source: ${url}
source_hash: ${snapshotHash}
---`;
}
