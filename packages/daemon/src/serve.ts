import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakePiRunner } from "./fake-pi-runner.ts";
import { builtinModelProviders, gatewayModelProviders } from "./model-catalog.ts";
import { loadNotifyConfig, dispatchNotify } from "./notifier.ts";
import { RealPiRunner } from "./pi-runner-real.ts";
import { loadProviderKeys } from "./provider-keys.ts";
import { stateDir } from "./state-dir.ts";
import { Store } from "./store.ts";
import { startDaemon, type StartedDaemon } from "./server.ts";

export interface ServeOptions {
  port?: number;
  stateRoot?: string;
  packsRoot?: string;
  /** Watch debounce window override (tests shorten it); default 30s. */
  watchDebounceMs?: number;
  /** Schedule poll interval override (tests shorten it); default 30s. */
  schedulePollMs?: number;
  /** Leash settings override (tests); spec defaults otherwise. */
  budget?: import("./budget.ts").BudgetConfig;
  /** Runner override (tests); real vendored pi (faux model) by default. */
  runner?: import("./pi-runner.ts").PiRunner;
  /** Force the scripted fake runner even in serve (tests without pi). */
  fakeRunner?: boolean;
  /** Fixed shared token (tests); omit to read/generate the persisted one. */
  token?: string;
}

/**
 * Custom OpenAI-compatible gateways (LAN endpoints, ollama, …) not in pi's
 * built-in catalog: provider name → base URL, from `<stateRoot>/gateways.json`
 * or the CAPSTAN_GATEWAYS env var ("name=url,name=url"). Keys live in
 * providers.json / env as usual; URLs are not secrets.
 */
function loadCustomGateways(stateRoot: string): Record<string, string> {
  const path = join(stateRoot, "gateways.json");
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
      return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string" && v.length > 0));
    } catch {
      // Malformed file: fall through to env.
    }
  }
  const raw = process.env.CAPSTAN_GATEWAYS;
  if (!raw) return {};
  const gateways: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const [name, url] = pair.split("=", 2);
    if (name && url) gateways[name.trim()] = url.trim();
  }
  return gateways;
}

/**
 * Per-machine model overrides: `<stateRoot>/pack-models.json` maps a pack
 * name to the provider/model this machine runs it on. The pack declares its
 * default (public provider + model); a machine with different endpoints
 * overrides without editing the pack. Same philosophy as providers.json:
 * the machine's business stays on the machine.
 */
function loadPackModelOverrides(stateRoot: string): Record<string, { provider?: string; model?: string }> {
  const path = join(stateRoot, "pack-models.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, { provider?: string; model?: string }>;
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => v && typeof v === "object"),
    );
  } catch {
    return {};
  }
}

/** `capstan serve` — start the daemon and print the token-embedded console URL. */
export async function serve(options: ServeOptions = {}): Promise<StartedDaemon> {
  // The daemon is a long-lived single-writer service: one run's failure must
  // not take the whole thing down. Unhandled rejections are logged and the
  // process keeps serving — the engine already records per-run failures.
  process.on("unhandledRejection", (reason) => {
    console.error(`capstan: unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
  process.on("uncaughtException", (error) => {
    console.error(`capstan: uncaught exception: ${error.stack ?? error.message}`);
  });

  const dir = stateDir(options.stateRoot);
  const token = options.token ?? dir.readSharedToken();
  const store = new Store(dir.dbPath);
  // 主动通知(v2):Run 到达 parked/终态时 fan-out 到 ntfy/webhook。
  // fire-and-forget:投递失败只落 stderr,绝不影响引擎。
  const notifyConfig = loadNotifyConfig(dir.root);
  if (notifyConfig.ntfy?.length || notifyConfig.webhook?.length) {
    store.onRunStatusChange = (run) => {
      void dispatchNotify(notifyConfig, {
        runId: run.id,
        flowName: run.flowName,
        status: run.status,
        reason: run.parkedReason,
      });
    };
  }
  // Provider keys (~/.capstan/providers.json or env): Stages naming a
  // provider/model run against the real model when a key exists; otherwise
  // the runner falls back to the scripted faux provider. Custom gateways
  // (gateways.json / CAPSTAN_GATEWAYS) extend pi's built-in catalog the same
  // official models.json way.
  const runner = options.runner ?? (options.fakeRunner
    ? new FakePiRunner()
    : new RealPiRunner({
        providerKeys: loadProviderKeys(dir.root),
        customGateways: loadCustomGateways(dir.root),
        fauxResponses: ["(capstan: no provider key on file; faux fallback)"],
      }));
  // The console's model list: pi's built-in catalog plus this machine's
  // custom gateways (each gateway lists its own models).
  const providerKeys = loadProviderKeys(dir.root);
  const gateways = loadCustomGateways(dir.root);
  const modelCatalog = async () => ({
    providers: [
      ...builtinModelProviders(),
      ...(await gatewayModelProviders(gateways, (name) => providerKeys.for(name))),
    ],
  });

  const started = await startDaemon({
    host: "0.0.0.0",
    port: options.port,
    token,
    // The resolved state dir (not the raw option): the daemon writes the
    // machine's model choices under it.
    stateRoot: dir.root,
    packsRoot: options.packsRoot,
    watchDebounceMs: options.watchDebounceMs,
    schedulePollMs: options.schedulePollMs,
    budget: options.budget,
    packModelOverrides: loadPackModelOverrides(dir.root),
    modelCatalog,
    store,
    runner,
  });
  console.log(`capstan daemon listening on ${started.host}:${started.port}`);
  console.log(`console: ${started.consoleUrl}`);
  console.log(`state:   ${dir.root}`);
  return started;
}
