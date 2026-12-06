import { FakePiRunner } from "./fake-pi-runner.ts";
import { stateDir } from "./state-dir.ts";
import { Store } from "./store.ts";
import { startDaemon, type StartedDaemon } from "./server.ts";

export interface ServeOptions {
  port?: number;
  stateRoot?: string;
  packsRoot?: string;
  /** Fixed shared token (tests); omit to read/generate the persisted one. */
  token?: string;
}

/** `capstan serve` — start the daemon and print the token-embedded console URL. */
export async function serve(options: ServeOptions = {}): Promise<StartedDaemon> {
  const dir = stateDir(options.stateRoot);
  const token = options.token ?? dir.readSharedToken();
  const store = new Store(dir.dbPath);
  const started = await startDaemon({
    host: "0.0.0.0",
    port: options.port,
    token,
    stateRoot: options.stateRoot,
    packsRoot: options.packsRoot,
    store,
    runner: new FakePiRunner(), // Real vendored-pi runner lands in T3.
  });
  console.log(`capstan daemon listening on ${started.host}:${started.port}`);
  console.log(`console: ${started.consoleUrl}`);
  console.log(`state:   ${dir.root}`);
  return started;
}
