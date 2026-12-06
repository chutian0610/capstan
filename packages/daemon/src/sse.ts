import type { IncomingMessage, ServerResponse } from "node:http";
import type { Store } from "./store.ts";

export interface SseHubOptions {
  store: Store;
  /** Poll interval for state diffing (default 500ms). */
  pollMs?: number;
}

type RunStateSnapshot = Map<number, { status: string; stageSummary: string }>;

/**
 * SSE hub (user stories 2/53): streams run/stage state changes to connected
 * consoles. Implementation polls the store (single writer, local DB — a
 * diffing poll is simpler and more robust than instrumenting every write
 * path) and pushes an event per transition.
 */
export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: RunStateSnapshot = new Map();
  private readonly options: SseHubOptions;

  constructor(options: SseHubOptions) {
    this.options = options;
  }

  /** Subscribe an HTTP response; keeps it open and streams events. */
  addClient(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`event: hello\ndata: {"ok":true}\n\n`);
    // Immediate snapshot so fresh clients render current state.
    const snapshot = this.takeSnapshot();
    for (const [id, state] of snapshot) {
      res.write(`event: run\ndata: ${JSON.stringify({ runId: id, ...state })}\n\n`);
    }
    this.clients.add(res);
    req.on("close", () => {
      this.clients.delete(res);
    });
    this.ensurePolling();
  }

  private ensurePolling(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.diffAndPush(), this.options.pollMs ?? 500);
    this.timer.unref?.();
    this.last = this.takeSnapshot();
  }

  private takeSnapshot(): RunStateSnapshot {
    const map: RunStateSnapshot = new Map();
    for (const run of this.options.store.listRuns()) {
      const stages = this.options.store.listStageRuns(run.id);
      const summary = stages.map((s) => `${s.stageIndex}:${s.status}`).join(",");
      map.set(run.id, { status: run.status, stageSummary: summary });
    }
    return map;
  }

  private diffAndPush(): void {
    const current = this.takeSnapshot();
    for (const [id, state] of current) {
      const before = this.last.get(id);
      if (!before || before.status !== state.status || before.stageSummary !== state.stageSummary) {
        this.broadcast(`event: run\ndata: ${JSON.stringify({ runId: id, ...state })}\n\n`);
      }
    }
    // Removed runs (v1: none — runs are never deleted) — skip.
    this.last = current;
  }

  private broadcast(chunk: string): void {
    for (const client of this.clients) {
      try {
        client.write(chunk);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}

/** Route handler for GET /events (auth-protected like the rest). */
export function sseHandler(hub: SseHub): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => hub.addClient(req, res);
}
