import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Minimal declarative pack manifest — the v1 learning pack ships one. */
export interface PackManifest {
  name: string;
  title: string;
  version: string;
  /** Asset directories created under the workspace root on install. */
  assetDirs: string[];
  /** Flow that watch/schedule triggers drive (defaults to the pack's only flow). */
  entryFlow?: string;
  /** Directory watched for new files (default inbox). */
  watchDir?: string;
  /**
   * Default model provider for this pack's Stages (same philosophy as the
   * flow declaration: the pack says what it runs on; a Stage may override).
   */
  provider?: string;
  /** Default model id for this pack's Stages. */
  model?: string;
  /** Default thinking effort for this pack's Stages (off…max). */
  thinkingLevel?: string;
}

export interface DiscoveredPack {
  dir: string;
  manifest: PackManifest;
}

/**
 * Pack discovery by directory convention (spec §10 leaves registry-vs-convention
 * open; v1: every direct child of packsRoot with a pack.yml is a pack).
 */
export function discoverPacks(packsRoot: string): DiscoveredPack[] {
  if (!existsSync(packsRoot)) return [];
  const packs: DiscoveredPack[] = [];
  for (const entry of readdirSorted(packsRoot)) {
    const dir = join(packsRoot, entry);
    const manifestPath = join(dir, "pack.yml");
    if (!existsSync(manifestPath)) continue;
    const manifest = parsePackYml(readFileSync(manifestPath, "utf8"));
    if (!manifest) continue;
    packs.push({ dir, manifest });
  }
  return packs;
}

/**
 * Per-machine model overrides (pack-models.json): the pack declares which
 * provider/model it runs on by default; a machine whose endpoints differ
 * overrides it without editing the pack. The machine's business stays on
 * the machine — same split as providers.json / gateways.json.
 */
export function applyModelOverrides(
  packs: DiscoveredPack[],
  overrides: Record<string, { provider?: string; model?: string; thinkingLevel?: string }>,
): DiscoveredPack[] {
  const entries = Object.entries(overrides);
  if (entries.length === 0) return packs;
  return packs.map((pack) => {
    const override = overrides[pack.manifest.name];
    if (!override) return pack;
    return {
      ...pack,
      manifest: {
        ...pack.manifest,
        provider: override.provider ?? pack.manifest.provider,
        model: override.model ?? pack.manifest.model,
        thinkingLevel: override.thinkingLevel ?? pack.manifest.thinkingLevel,
      },
    };
  });
}

function readdirSorted(dir: string): string[] {
  return readdirSync(dir).sort();
}

/**
 * Deliberately tiny YAML subset parser for pack.yml (flat keys + one list).
 * A real YAML lib arrives with the flow.yml validator (T3+, spec §10).
 */
export function parsePackYml(raw: string): PackManifest | undefined {
  const fields: Record<string, string> = {};
  const listItems: string[] = [];
  let inList = false;
  let listKey = "";
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const listItem = /^- (.+)$/.exec(trimmed);
    if (listItem && inList) {
      listItems.push(listItem[1]!.trim());
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(trimmed);
    if (kv) {
      inList = kv[2]!.length === 0;
      listKey = kv[1]!;
      if (!inList) fields[listKey] = kv[2]!.trim();
      continue;
    }
  }
  const { name, title, version, entryFlow, watchDir, provider, model, thinkingLevel } = fields;
  if (!name || !title || !version) return undefined;
  return {
    name: stripQuotes(name),
    title: stripQuotes(title),
    version: stripQuotes(version),
    assetDirs: listKey === "assetDirs" ? listItems.map(stripQuotes) : [],
    ...(entryFlow ? { entryFlow: stripQuotes(entryFlow) } : {}),
    ...(watchDir ? { watchDir: stripQuotes(watchDir) } : {}),
    ...(provider ? { provider: stripQuotes(provider) } : {}),
    ...(model ? { model: stripQuotes(model) } : {}),
    ...(thinkingLevel ? { thinkingLevel: stripQuotes(thinkingLevel) } : {}),
  };
}

function stripQuotes(value: string): string {
  const q = value[0];
  if ((q === '"' || q === "'") && value.endsWith(q)) return value.slice(1, -1);
  return value;
}
