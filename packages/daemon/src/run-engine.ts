import { artifactsGate, retryDecision, type ArtifactCandidate, type GateVerdict } from "./gates.ts";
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
  /** Stage-level retry budget; beyond this the run parks (user story 34). */
  maxStageRetries?: number;
}

/**
 * Run engine — v1 global serial (GLOSSARY: 排队, single FIFO queue). Runs are
 * created queued; the pump executes them one at a time. The flow definition is
 * snapshotted into the DB at creation (ADR-0004) and execution reads only the
 * snapshot. T4: artifacts gate verdicts drive retry/park (user stories 13/34).
 */
export class RunEngine {
  private readonly opts: RunEngineOptions;
  private readonly maxStageRetries: number;
  private pumping = false;

  constructor(options: RunEngineOptions) {
    this.opts = options;
    this.maxStageRetries = options.maxStageRetries ?? 2;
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
   * Resume a parked run: fresh single-run budget handed out (user story 33),
   * execution restarts from the parked stage. The stage row keeps its history
   * (attempts chain).
   */
  resumeRun(runId: number): void {
    const store = this.opts.store;
    const run = store.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (run.status !== "parked") throw new Error(`run ${runId} is not parked (status: ${run.status})`);
    store.incrementResumeCount(runId);
    store.setParkedReason(runId, null);
    // Reset terminal fields; the pump treats queued as "start from first
    // non-completed stage".
    store.setRunStatus(runId, "queued");
    void this.pump();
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
    const stageRows = store.listStageRuns(runId);
    if (stageRows.length === 0) {
      store.setRunStatus(runId, "running", { startedAt: new Date().toISOString() });
    } else {
      store.setRunStatus(runId, "running");
    }
    // Resume semantics: start from the first non-completed stage; a run with
    // no stage rows yet starts from 0.
    const firstIncomplete = stageRows.findIndex((stage) => stage.status !== "completed");
    const startIndex = firstIncomplete === -1 ? (stageRows.length === 0 ? 0 : flow.stages.length) : firstIncomplete;
    const root = this.opts.workspaceRoot(store.getRun(runId)!.workspaceId);
    let outcome: "completed" | "parked" | "failed" = "completed";
    try {
      for (let index = startIndex; index < flow.stages.length; index++) {
        const stage = flow.stages[index]!;
        const stageOutcome = await this.executeStage(runId, index, stage, inputs, root);
        if (stageOutcome !== "completed") {
          outcome = stageOutcome;
          break; // parked: stop the run here; resume continues from this stage
        }
      }
    } catch (error) {
      outcome = "failed";
      // Runner errors (crashed/overspent session) still leave the stage row in
      // a terminal state — no zombie running stages (cf. user story 36).
      const store2 = this.opts.store;
      const failedIndex = store2.listStageRuns(runId).find((s) => s.status === "running");
      if (failedIndex) {
        store2.setStageRunStatus(failedIndex.id, "failed", {
          lastGateReason: error instanceof Error ? error.message : String(error),
          finishedAt: new Date().toISOString(),
        });
      }
      store2.setParkedReason(runId, null);
    }
    if (outcome === "completed") {
      store.setRunStatus(runId, "completed", { finishedAt: new Date().toISOString() });
    } else if (outcome === "parked") {
      // Parked keeps the run open (finishedAt stays null; user story 12: no
      // implicit expiry).
      store.setRunStatus(runId, "parked");
    } else {
      store.setRunStatus(runId, "failed", { finishedAt: new Date().toISOString() });
    }
  }

  /** Returns the stage outcome: "completed" | "parked". Throws on runner errors (→ run failed). */
  private async executeStage(
    runId: number,
    index: number,
    stage: FlowStage,
    inputs: Record<string, unknown>,
    workspaceRoot: string,
  ): Promise<"completed" | "parked"> {
    const store = this.opts.store;
    const existing = store.listStageRuns(runId).find((s) => s.stageIndex === index);
    const stageRun = existing ?? store.createStageRun(runId, index, stage.name);
    let attempts = stageRun.attempts;
    for (;;) {
      attempts++;
      store.setStageRunStatus(stageRun.id, "running", { attempts, startedAt: stageRun.startedAt ?? new Date().toISOString() });
      const sessionOptions: SessionOptions = {
        systemPrompt: stage.skill,
        userMessage: renderUserMessage(inputs),
        allowedTools: stage.tools,
        maxOutputTokens: 4096, // Budget leash wiring lands in T8; per-session cap for now.
      };
      const result = await this.opts.runner.runSession(sessionOptions);
      const run = store.getRun(runId)!;
      store.addRunTokens(run.id, result.inputTokens, result.outputTokens);

      // Gate verdict (engine decides, not the model — spec §2).
      const verdict = stage.gate
        ? artifactsGate(result.artifacts as ArtifactCandidate[], parseArtifactsGate(stage.gate))
        : ({ decision: "pass" } as GateVerdict);
      if (verdict.decision === "pass") {
        store.setStageRunStatus(stageRun.id, "completed", {
          attempts,
          outputTokens: result.outputTokens,
          finishedAt: new Date().toISOString(),
        });
        return "completed";
      }
      if (verdict.decision === "parked-fail") {
        store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: verdict.reason });
        store.setParkedReason(runId, verdict.reason);
        return "parked";
      }
      const retry = retryDecision(attempts, this.maxStageRetries);
      if (retry.decision === "parked-fail") {
        store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: `${verdict.reason}; ${retry.reason}` });
        store.setParkedReason(runId, `${verdict.reason}; ${retry.reason}`);
        return "parked";
      }
      // Retryable: loop straight back into another session (each retry burns
      // tokens — user story 34).
      store.setStageRunStatus(stageRun.id, "failed", { attempts, lastGateReason: verdict.reason });
    }
  }
}

function parseArtifactsGate(gate: unknown): Parameters<typeof artifactsGate>[1] {
  const g = gate as { artifacts?: { expectedDirs?: string[]; requireNonEmpty?: boolean; schema?: unknown } };
  const config: Parameters<typeof artifactsGate>[1] = {};
  if (g?.artifacts?.expectedDirs) config.expectedDirs = g.artifacts.expectedDirs;
  if (g?.artifacts?.requireNonEmpty !== undefined) config.requireNonEmpty = g.artifacts.requireNonEmpty;
  // Schema: v1 accepts a typebox JSON schema object verbatim.
  if (g?.artifacts?.schema) config.schema = g.artifacts.schema as Parameters<typeof artifactsGate>[1]["schema"];
  return config;
}

function renderUserMessage(inputs: Record<string, unknown>): string {
  if (Object.keys(inputs).length === 0) return "";
  return `Inputs:\n${JSON.stringify(inputs, null, 2)}`;
}
