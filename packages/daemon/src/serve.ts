import { FakePiRunner } from "./fake-pi-runner.ts";
import { RealPiRunner } from "./pi-runner-real.ts";
import { stateDir } from "./state-dir.ts";
import { Store } from "./store.ts";
import { startDaemon, type StartedDaemon } from "./server.ts";

export interface ServeOptions {
  port?: number;
  stateRoot?: string;
  packsRoot?: string;
  /** Watch debounce window override (tests shorten it); default 30s. */
  watchDebounceMs?: number;
  /** Leash settings override (tests); spec defaults otherwise. */
  budget?: import("./budget.ts").BudgetConfig;
  /** Runner override (tests); real vendored pi (faux model) by default. */
  runner?: import("./pi-runner.ts").PiRunner;
  /** Force the scripted fake runner even in serve (tests without pi). */
  fakeRunner?: boolean;
  /** Fixed shared token (tests); omit to read/generate the persisted one. */
  token?: string;
}

/** `capstan serve` — start the daemon and print the token-embedded console URL. */
export async function serve(options: ServeOptions = {}): Promise<StartedDaemon> {
  const dir = stateDir(options.stateRoot);
  const token = options.token ?? dir.readSharedToken();
  const store = new Store(dir.dbPath);
  const runner = options.runner ?? (options.fakeRunner ? new FakePiRunner() : new RealPiRunner({ fauxResponses: ["(capstan: no model wired yet; faux default until T8)"] }));
  const started = await startDaemon({
    host: "0.0.0.0",
    port: options.port,
    token,
    stateRoot: options.stateRoot,
    packsRoot: options.packsRoot,
    watchDebounceMs: options.watchDebounceMs,
    budget: options.budget,
    store,
    runner,
  });
  console.log(`capstan daemon listening on ${started.host}:${started.port}`);
  console.log(`console: ${started.consoleUrl}`);
  console.log(`state:   ${dir.root}`);
  return started;
}
