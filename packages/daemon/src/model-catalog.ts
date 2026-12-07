import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

/**
 * The model catalog the console shows: which providers this machine can
 * reach and which models they serve. Two sources:
 * - pi's built-in catalog (static, offline): zai, openai, anthropic, …
 * - custom OpenAI-compatible gateways (LAN endpoints, ollama, …): the
 *   gateway's own /models listing.
 */
export interface ModelProviderInfo {
  name: string;
  source: "builtin" | "gateway";
  models: string[];
  /** Set when the listing could not be fetched (the console shows it anyway). */
  unavailable?: string;
}

export interface ModelCatalog {
  providers: ModelProviderInfo[];
}

/** Thinking effort levels the console offers (pi clamps them per model). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** pi's built-in catalog: provider → its model ids. Static, no network. */
export function builtinModelProviders(): ModelProviderInfo[] {
  return getBuiltinProviders().map((provider) => ({
    name: provider,
    source: "builtin" as const,
    models: getBuiltinModels(provider).map((m) => m.id).sort(),
  }));
}

/**
 * A gateway's own model listing. The key is looked up by the gateway's
 * provider name; a gateway without a key is reported as unavailable rather
 * than silently missing — the console should show what exists.
 */
export async function gatewayModelProviders(
  gateways: Record<string, string>,
  keyFor: (provider: string) => string | null,
): Promise<ModelProviderInfo[]> {
  const out: ModelProviderInfo[] = [];
  for (const [name, baseUrl] of Object.entries(gateways)) {
    const key = keyFor(name);
    if (!key) {
      out.push({ name, source: "gateway", models: [], unavailable: "no API key for this provider" });
      continue;
    }
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        out.push({ name, source: "gateway", models: [], unavailable: `gateway answered ${res.status}` });
        continue;
      }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      // Gateways list ids like "provider/model". Keep the full id: a bare
      // model name would be ambiguous at the gateway (it routes bare names
      // to whichever provider it finds first).
      const ids = (body.data ?? [])
        .map((m) => m.id ?? "")
        .filter((id) => id.length > 0);
      out.push({ name, source: "gateway", models: [...new Set(ids)].sort() });
    } catch (error) {
      out.push({
        name,
        source: "gateway",
        models: [],
        unavailable: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return out;
}
