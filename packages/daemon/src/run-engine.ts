import type { FlowDefinition, FlowStage } from "./flow.ts";
import type { PiRunner, SessionOptions } from "./pi-runner.ts";
import type { Store } from "./store.ts";

export interface StartRunRequest {
  workspaceId: number;
  flow: FlowDefinition;
  trigger: string;
  inputs: Record<string, unknown>;
}

export interface RunEngineOptions {
  store: Store;
  runner: PiRunner;
  /** Workspace root lookup; injected to keep engine free of store joins. */
  workspaceRoot(workspaceId: number): string;
}

/**
 * Run engine — v1 global serial (GLOSSARY: 排队, single FIFO queue). Runs are
 * created queued; the pump executes them one at a time. The flow definition is
 * snapshotted into the DB at creation (ADR-0004) and execution reads only the
 * snapshot.
 */
export class RunEngine {
  private readonly opts: RunEngineOptions;
  private pumping = false;

  constructor(options: RunEngineOptions) {
    this.opts = options;
  }

  /** Create a queued run. Returns its id. */
  startRun(request: StartRunRequest): number {
    const run = this.opts.store.createRun(
      request.workspaceId,
      request.flow.name,
      JSON.stringify(request.flow),
      request.trigger,
      request.inputs,
    );
    void this.pump();
    return run.id;
  }

  /**
   * Execute queued runs serially. Re-entrant safe: while a run executes the
   * pump flag is held, queued runs chain after it.
   */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const next = this.opts.store.getRunningRun();
        if (!next || next.status !== "queued") break;
        await this.executeRun(next.id, JSON.parse(next.flowSnapshot) as FlowDefinition, JSON.parse(next.inputs) as Record<string, unknown>);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async executeRun(runId: number, flow: FlowDefinition, inputs: Record<string, unknown>): Promise<void> {
    const store = this.opts.store;
    store.setRunStatus(runId, "running", { startedAt: new Date().toISOString() });
    const root = this.opts.workspaceRoot(store.getRun(runId)!.workspaceId);
    let failed = false;
    try {
      for (const [index, stage] of flow.stages.entries()) {
        await this.executeStage(runId, index, stage, inputs, root);
      }
    } catch {
      failed = true;
    }
    const finalStatus = failed ? "failed" : "completed";
    store.setRunStatus(runId, finalStatus, { finishedAt: new Date().toISOString() });
  }

  private async executeStage(
    runId: number,
    index: number,
    stage: FlowStage,
    inputs: Record<string, unknown>,
    workspaceRoot: string,
  ): Promise<void> {
    const store = this.opts.store;
    const stageRun = store.createStageRun(runId, index, stage.name);
    store.setStageRunStatus(stageRun.id, "running", { startedAt: new Date().toISOString() });
    const sessionOptions: SessionOptions = {
      systemPrompt: stage.skill,
      userMessage: renderUserMessage(inputs),
      allowedTools: stage.tools,
      maxOutputTokens: 4096, // Budget leash wiring lands in T8; per-session cap for now.
    };
    try {
      const result = await this.opts.runner.runSession(sessionOptions);
      store.setStageRunStatus(stageRun.id, "completed", {
        outputTokens: result.outputTokens,
        finishedAt: new Date().toISOString(),
      });
      const run = store.getRun(runId)!;
      store.addRunTokens(run.id, result.inputTokens, result.outputTokens);
      void workspaceRoot; // Artifact writing lands with the real runner (write_file tool).
    } catch (error) {
      store.setStageRunStatus(stageRun.id, "failed", { finishedAt: new Date().toISOString() });
      throw error;
    }
  }
}

function renderUserMessage(inputs: Record<string, unknown>): string {
  if (Object.keys(inputs).length === 0) return "";
  return `Inputs:\n${JSON.stringify(inputs, null, 2)}`;
}
