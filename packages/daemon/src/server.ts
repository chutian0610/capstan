import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { TokenAuth } from "./auth.ts";
import { debugRoutes } from "./debug-routes.ts";
import type { PiRunner } from "./pi-runner.ts";
import { matchRoute, sendJson, type Route } from "./router.ts";

export interface DaemonOptions {
  host?: string;
  port?: number;
  /** Fixed token (tests); random shared token when omitted. */
  token?: string;
  stateRoot?: string;
  runner: PiRunner;
}

export interface StartedDaemon {
  server: Server;
  host: string;
  port: number;
  /** Full console URL with embedded shared token. */
  consoleUrl: string;
  authToken: string;
  close(): Promise<void>;
}

/**
 * The daemon — single process, single writer (GLOSSARY: Daemon). T1 skeleton:
 * token auth + debug pi-session surface. Engine/scheduler/asset lib land in T2+.
 */
export async function startDaemon(options: DaemonOptions): Promise<StartedDaemon> {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 0; // 0 = OS-assigned; `serve` passes a fixed default.
  const auth = new TokenAuth(options.token);

  const routes: Route[] = [...debugRoutes(options.runner), ...systemRoutes()];

  const server = createServer((req, res) => {
    void handle(routes, auth, req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error(`daemon failed to bind ${host}:${port}`);
  }
  const actualPort = options.port ?? address.port;
  const urlHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const consoleUrl = `http://${urlHost}:${actualPort}/?token=${auth.token}`;

  return {
    server,
    host,
    port: actualPort,
    consoleUrl,
    authToken: auth.token,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function systemRoutes(): Route[] {
  return [
    {
      // Liveness probe: unauthenticated by design — capstan status must work
      // without the shared token; it leaks nothing but liveness.
      method: "GET",
      pattern: "/healthz",
      handler: async (_req, res) => sendJson(res, 200, { ok: true }),
    },
  ];
}

/** Routes reachable without the shared token. */
const PUBLIC_PATHS = new Set(["/healthz"]);

async function handle(routes: Route[], auth: TokenAuth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const matched = matchRoute(routes, req.method ?? "GET", url.pathname);
    const isPublic = PUBLIC_PATHS.has(url.pathname);
    // Auth before 404: unauthenticated callers must not be able to enumerate
    // routes. Only the liveness probe is public.
    if (!isPublic && !auth.check(req, res)) return;
    if (!matched) {
      sendJson(res, 404, { error: `no route for ${req.method} ${url.pathname}` });
      return;
    }
    await matched.route.handler(req, res, matched.params);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } else {
      res.end();
    }
  }
}
