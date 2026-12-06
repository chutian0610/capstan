import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Multi-provider key registry (user story 51): daemon holds keys for several
 * providers; per-Stage model/provider selection (T11+) reads from here.
 * Keys come from ~/.capstan/providers.json or environment variables —
 * never hardcoded.
 */
export interface ProviderKeys {
  /** provider name → API key (e.g. "zai" → GLM key, "minimax-cn" → …). */
  readonly keys: ReadonlyMap<string, string>;
  /** Effective key for a provider, or null. */
  for(provider: string): string | null;
}

const ENV_BY_PROVIDER: Record<string, string> = {
  zai: "ZAI_API_KEY",
  "zai-coding-cn": "ZAI_CODING_CN_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_CN_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

export function loadProviderKeys(stateRoot: string, env: NodeJS.ProcessEnv = process.env): ProviderKeys {
  const keys = new Map<string, string>();
  // File takes precedence over env (explicit beats ambient).
  const path = join(stateRoot, "providers.json");
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
      for (const [provider, key] of Object.entries(parsed)) {
        if (typeof key === "string" && key.length > 0) keys.set(provider, key);
      }
    } catch {
      // Malformed file: fall through to env-only.
    }
  }
  for (const [provider, envName] of Object.entries(ENV_BY_PROVIDER)) {
    if (!keys.has(provider) && typeof env[envName] === "string" && env[envName]!.length > 0) {
      keys.set(provider, env[envName]!);
    }
  }
  return {
    keys,
    for(provider: string) {
      return keys.get(provider) ?? null;
    },
  };
}
