import { artifactsGate, retryDecision, type ArtifactCandidate, type GateVerdict } from "./gates.ts";
import type { FlowDefinition, FlowStage } from "./flow.ts";
import { commitGate, externalEditConflict, hashLocalFile, type CommitCandidate } from "./provenance.ts";
import { gitCommitPaths } from "./install.ts";
import { dailyCapVerdict, dayKey, runBudgetVerdict, truncateForInjection, DEFAULT_BUDGET, type BudgetConfig } from "./budget.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import type { PiRunner, SessionOptions } from "./pi-runner.ts";
import type { Store } from "./store.ts";

/** Thrown by startRun when the workflow's daily cap is reached (HTTP 429). */
export class DailyCapReachedError extends Error {}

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
  /** Leash settings (spec defaults 500k tokens / 10 runs per day). */
  budget?: BudgetConfig;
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
  private readonly budget: BudgetConfig;
  private pumping = false;
  /** Approved ask-gate notes awaiting injection into the next stage (T5). */
  private readonly approveNoteByRun = new Map<number, string>();

  constructor(options: RunEngineOptions) {
    this.opts = options;
    this.maxStageRetries = options.maxStageRetries ?? 2;
    this.budget = options.budget ?? DEFAULT_BUDGET;
  }

  /**
   * Create a queued run. Manual triggers jump the FIFO queue (user story 11:
   * a human is waiting); the daily cap is checked at trigger time for every
   * trigger — jumping the queue does not skip the leash.
   */
  startRun(request: StartRunRequest): number {
    const day = dayKey(new Date());
    if (dailyCapVerdict(this.opts.store.countRunsExecutedOn(request.flow.name, day), this.budget) === "capped") {
      throw new DailyCapReachedError(`daily run cap reached for flow "${request.flow.name}" (resets tomorrow)`);
    }
    const run = this.opts.store.createRun(
      request.workspaceId,
      request.flow.name,
      JSON.stringify(request.flow),
      request.trigger,
      request.inputs,
    );
    if (request.trigger === "manual") {
      this.opts.store.moveToQueueFront(run.id);
    }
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
    store.setParkedTier(runId, null);
    // Fresh single-run budget handed out here (user story 33): tokens spent
    // before this resume are prepaid — the leash measures from the baseline.
    const fresh = store.getRun(runId)!;
    store.setBudgetBaseline(runId, fresh.inputTokens + fresh.outputTokens);
    // Reset terminal fields; the pump treats queued as "start from first
    // non-completed stage".
    store.setRunStatus(runId, "queued");
    void this.pump();
  }

  /**
   * Cancel (user stories 6-7): any non-terminal run → cancelled; no retry,
   * not a failure. Queued → dequeue; parked → end the suspension; running →
   * cooperative abort (the pump checks at stage boundaries; the session in
   * flight is left to finish its step and the run ends cancelled right after).
   */
  cancelRun(runId: number): "cancelled" | "cancel-requested" | "not-cancellable" {
    const store = this.opts.store;
    const run = store.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (store.cancelIfNotRunning(runId)) return "cancelled";
    if (run.status === "running") {
      this.cancelRequested.add(runId);
      // A flag alone only lands at the next stage boundary — and a session that
      // never returns never reaches one. Interrupt the session now.
      this.opts.runner.abort?.();
      return "cancel-requested";
    }
    return "not-cancellable";
  }

  /** Cooperative cancel check at stage boundaries. */
  private isCancelRequested(runId: number): boolean {
    return this.cancelRequested.has(runId);
  }

  private readonly cancelRequested = new Set<number>();

  /**
   * Answer the run's open ask gate (T5). approve → the run continues from the
   * NEXT stage (the gated stage's output already passed artifacts); the note
   * is injected into the next stage's session. reject → terminal `rejected`,
   * not a failure (user story 17). Batch runs (T7): the answer settles only
   * the parked FILE — approve continues the batch, reject marks that file
   * rejected and the batch moves on.
   */
  answerAsk(runId: number, decision: "approve" | "reject", note: string | null): void {
    const store = this.opts.store;
    const run = store.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (run.status !== "parked") throw new Error(`run ${runId} is not parked (status: ${run.status})`);
    const gate = store.getOpenAskGate(runId);
    if (!gate) throw new Error(`run ${runId} has no open ask gate`);
    store.answerAskGate(gate.id, decision === "approve" ? "approved" : "rejected", note);
    // Batch runs: several per-file stage rows share a stage_index — the gated
    // row is the one currently parked.
    const gatedStage =
      store.listStageRuns(runId).find((s) => s.stageIndex === gate.stageIndex && s.status === "parked") ??
      store.listStageRuns(runId).find((s) => s.stageIndex === gate.stageIndex);
    const parkedFile =
      store.listRunFiles(runId).find((f) => f.status === "awaiting-ask") ??
      store.listRunFiles(runId).find((f) => f.status === "parked");
    if (decision === "reject") {
      if (parkedFile) {
        // Reject settles this file; if other files still wait, keep the park
        // (single-file runs fall through to the terminal rejected state).
        store.setRunFileStatus(runId, parkedFile.path, "rejected", note ?? "ask gate rejected");
        if (gatedStage) store.setStageRunStatus(gatedStage.id, "failed", { lastGateReason: "ask gate rejected" });
        const stillWaiting = store.listRunFiles(runId).filter((f) => f.status === "awaiting-ask").length;
        if (stillWaiting > 0) {
          store.setParkedReason(runId, `${stillWaiting} file(s) awaiting ask answers`, "ask");
          return; // stay parked for the next answer
        }
        store.setRunStatus(runId, "queued");
        store.setParkedReason(runId, null);
        void this.pump();
        return;
      }
      store.setRunStatus(runId, "rejected", { finishedAt: new Date().toISOString() });
      store.setParkedReason(runId, null);
      return;
    }
    // approve: the gated stage does NOT rerun (its output already passed
    // artifacts; decision #11) — mark it complete; the note is injected into
    // the next stage's session.
    if (gatedStage) {
      store.setStageRunStatus(gatedStage.id, "completed", { finishedAt: new Date().toISOString() });
    }
    if (parkedFile) {
      store.setRunFileStatus(runId, parkedFile.path, "parked-approved", note ?? undefined);
      const stillWaiting = store.listRunFiles(runId).filter((f) => f.status === "awaiting-ask").length;
      if (stillWaiting > 0) {
        // More answers pending: stay parked, keep collecting (user story 24).
        store.setParkedReason(runId, `${stillWaiting} file(s) awaiting ask answers`, "ask");
        return;
      }
    }
    store.setRunStatus(runId, "queued");
    store.setParkedReason(runId, null);
    this.approveNoteByRun.set(runId, note ?? "");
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
    // Batch path (T7): a files list (watch aggregation / manual multi-file)
    // walks the stage chain per file with per-file state.
    const files = Array.isArray(inputs.files) && inputs.files.length > 0 ? (inputs.files as string[]) : null;
    if (files) {
      await this.executeBatchRun(runId, flow, inputs, files);
      return;
    }
    await this.executeSingleRun(runId, flow, inputs);
  }

  /**
   * Batch path (T7, user stories 21/23/25/27): files landing in one debounce
   * window share a Run; each file walks the stage chain independently — one
   * file failing or rejected only marks THAT file. Run terminal state
   * aggregates per-file outcomes: all rejected → rejected; otherwise
   * completed. Committed sources archive to processed/ (story 27).
   */
  private async executeBatchRun(runId: number, flow: FlowDefinition, inputs: Record<string, unknown>, files: string[]): Promise<void> {
    const store = this.opts.store;
    store.setRunStatus(runId, "running");
    store.addRunFiles(runId, files);
    const root = this.opts.workspaceRoot(store.getRun(runId)!.workspaceId);
    // Archiving is declared by the pack (flow watch trigger) and travels in
    // the snapshot — the engine just follows the data (ADR-0004).
    const watchDir = flow.triggers.watch?.dir ?? "inbox";
    const archiveTo = flow.triggers.watch?.archiveTo;
    const terminal = new Set(["committed", "rejected", "failed"]);
    for (const file of files) {
      if (this.isCancelRequested(runId)) {
        store.setRunStatus(runId, "cancelled", { finishedAt: new Date().toISOString() });
        this.cancelRequested.delete(runId);
        store.setParkedReason(runId, null);
        return;
      }
      const prior = store.listRunFiles(runId).find((f) => f.path === file);
      if (prior && terminal.has(prior.status)) continue; // resume: skip settled files
      if (prior?.status === "awaiting-ask") continue; // waiting at its gate; answers drive it
      if (prior?.status === "parked-approved") {
        // Approved mid-chain: run the REMAINING stages only (skip completed).
        const chainOutcome = await this.executeFileChain(runId, flow, file, root);
        if (chainOutcome === "committed") {
          store.setRunFileStatus(runId, file, "committed");
          if (archiveTo) this.archiveSource(root, file, watchDir, archiveTo);
        } else {
          store.setRunFileStatus(runId, file, chainOutcome, `post-approve ${chainOutcome}`);
        }
        continue;
      }
      const fileOutcome = await this.executeFileChain(runId, flow, file, root);
      if (this.isCancelRequested(runId)) {
        store.setRunFileStatus(runId, file, fileOutcome === "committed" ? "committed" : "cancelled", "run cancelled");
        store.setRunStatus(runId, "cancelled", { finishedAt: new Date().toISOString() });
        this.cancelRequested.delete(runId);
        store.setParkedReason(runId, null);
        return;
      }
      if (fileOutcome === "failed") {
        store.setRunFileStatus(runId, file, "failed", "stage session failed");
      } else if (fileOutcome === "rejected") {
        store.setRunFileStatus(runId, file, "rejected", "ask gate rejected");
      } else if (fileOutcome === "parked") {
        // T13 gate aggregation: hold this file at its ask gate and keep going;
        // once every file reaches a gate or terminal state, park ONCE with the
        // whole inbox of questions (user story 24).
        store.setRunFileStatus(runId, file, "awaiting-ask");
      } else {
        store.setRunFileStatus(runId, file, "committed");
        if (archiveTo) this.archiveSource(root, file, watchDir, archiveTo);
      }
    }
    // Park once if any files are waiting at ask gates.
    const waiting = store.listRunFiles(runId).filter((f) => f.status === "awaiting-ask");
    if (waiting.length > 0) {
      store.setRunStatus(runId, "parked");
      store.setParkedReason(runId, `${waiting.length} file(s) awaiting ask answers`, "ask");
      return;
    }
    const states = store.listRunFiles(runId).map((f) => f.status);
    // parked-approved files finished their chain on resume; count them committed.
    const effective = states.map((s) => (s === "parked-approved" ? "committed" : s));
    store.setRunStatus(runId, effective.every((s) => s === "rejected") ? "rejected" : "completed", {
      finishedAt: new Date().toISOString(),
    });
  }

  /** Walk the stage chain for ONE file. Per-file stage rows (name-prefixed); completed stages never rerun on resume. */
  private async executeFileChain(
    runId: number,
    flow: FlowDefinition,
    file: string,
    root: string,
  ): Promise<"committed" | "rejected" | "parked" | "failed"> {
    for (const [index, stage] of flow.stages.entries()) {
      const perFileName = `${file} :: ${stage.name}`;
      const priorRow = this.opts.store.listStageRuns(runId).find((s) => s.stageIndex === index && s.name === perFileName);
      if (priorRow?.status === "completed") continue; // resume: don't rerun
      const perFileStage: FlowStage = { ...stage, name: perFileName };
      const outcome = await this.executeStage(runId, index, perFileStage, { file }, root);
      if (outcome === "parked") return "parked";
    }
    return "committed";
  }

  /**
   * Ingest lifecycle (user story 27): after a file's chain commits, its
   * source moves from the watched directory to the archive directory the
   * PACK declared (flow watch `archiveTo`). Both directories are declared
   * data — the engine never hardcodes "inbox" or "processed". Best-effort:
   * the entry is already committed.
   */
  private archiveSource(root: string, file: string, watchDir: string, archiveTo: string): void {
    const rel = file.includes("/") ? file : `${watchDir}/${file}`;
    const source = join(root, rel);
    const target = join(root, archiveTo, rel.replace(/^.*\//, ""));
    try {
      mkdirSync(join(root, archiveTo), { recursive: true });
      renameSync(source, target);
    } catch (error) {
      // The entry is already committed — archiving is housekeeping, not a
      // gate. But a silent failure hides a real problem, so say so.
      const reason = error instanceof Error ? error.message : String(error);
      if (!/ENOENT/.test(reason)) console.error(`capstan: could not archive ${rel}: ${reason}`);
    }
  }

  private async executeSingleRun(runId: number, flow: FlowDefinition, inputs: Record<string, unknown>): Promise<void> {
    const store = this.opts.store;
    const stageRows = store.listStageRuns(runId);
    if (stageRows.length === 0) {
      store.setRunStatus(runId, "running", { startedAt: new Date().toISOString() });
    } else {
      store.setRunStatus(runId, "running");
    }
    // Resume semantics: start from the first non-completed stage. With no
    // rows at all that's 0; with all rows completed that's the next row slot
    // (later stages may still exist beyond the recorded rows).
    const firstIncomplete = stageRows.findIndex((stage) => stage.status !== "completed");
    const startIndex =
      firstIncomplete === -1 ? Math.min(stageRows.length, flow.stages.length) : firstIncomplete;
    const root = this.opts.workspaceRoot(store.getRun(runId)!.workspaceId);
    let outcome: "completed" | "parked" | "failed" | "cancelled" = "completed";
    try {
      for (let index = startIndex; index < flow.stages.length; index++) {
        if (this.isCancelRequested(runId)) {
          outcome = "cancelled";
          break;
        }
        const stage = flow.stages[index]!;
        const stageOutcome = await this.executeStage(runId, index, stage, inputs, root);
        if (this.isCancelRequested(runId)) {
          outcome = "cancelled";
          break;
        }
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
    } else if (outcome === "cancelled") {
      // User story 7: cancelled is a terminal state, not a failure; the
      // in-flight stage row gets its cancelled marker too.
      const runningRow = store.listStageRuns(runId).find((s) => s.status === "running");
      if (runningRow) store.setStageRunStatus(runningRow.id, "cancelled", { finishedAt: new Date().toISOString() });
      store.setRunStatus(runId, "cancelled", { finishedAt: new Date().toISOString() });
      this.cancelRequested.delete(runId);
      store.setParkedReason(runId, null);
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
    // Batch runs carry per-file rows sharing a stage_index — match on name too.
    const existing = store.listStageRuns(runId).find((s) => s.stageIndex === index && s.name === stage.name);
    const stageRun = existing ?? store.createStageRun(runId, index, stage.name);
    // In a batch, each file's chain audits only its own entries: an entry
    // belongs to the input file named in its provenance. Without this, one
    // file's commit gate would judge another file's entry — and the source
    // document itself (no frontmatter) would fail the provenance check.
    const fileScope = typeof inputs.file === "string" ? inputs.file : undefined;
    let attempts = stageRun.attempts;
    for (;;) {
      attempts++;
      store.setStageRunStatus(stageRun.id, "running", { attempts, startedAt: stageRun.startedAt ?? new Date().toISOString() });
      // Pre-flight leash check (ticket #19): a run that has already spent its
      // allowance must not START another session — the post-session check
      // below only catches overspend after the money is gone.
      const before = store.getRun(runId)!;
      const spentBefore = before.inputTokens + before.outputTokens - before.budgetBaseline;
      if (runBudgetVerdict({ inputTokens: spentBefore, outputTokens: 0 }, this.budget) === "overspent") {
        store.setStageRunStatus(stageRun.id, "parked", {
          attempts,
          lastGateReason: `run budget exhausted before this stage (${spentBefore} tokens spent since resume)`,
        });
        store.setParkedReason(runId, "run budget exhausted", "run-budget");
        return "parked";
      }
      // A retry must know why the last attempt was rejected — otherwise the
      // session redoes the same work blindly and burns tokens for nothing.
      // The gate's verdict is the engine's authority; hand it to the model.
      const previousRejection = store.listStageRuns(runId).find((s) => s.id === stageRun.id)?.lastGateReason;
      const sessionOptions: SessionOptions = {
        systemPrompt: stage.skill,
        userMessage: renderUserMessage(inputs, this.approveNoteByRun.get(runId), previousRejection ?? undefined),
        allowedTools: stage.tools,
        maxOutputTokens: 4096, // Budget leash wiring lands in T8; per-session cap for now.
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(stage.provider ? { provider: stage.provider } : {}),
        ...(stage.model ? { model: stage.model } : {}),
        ...(stage.thinkingLevel ? { thinkingLevel: stage.thinkingLevel } : {}),
        // The structured ask tool is only physically present when the stage
        // declares an ask gate (tool boundary = declared boundary).
        ...(parseAskGate(stage.gate) ? { askTool: true } : {}),
      };
      const result = await this.opts.runner.runSession(sessionOptions);
      this.approveNoteByRun.delete(runId);
      const run = store.getRun(runId)!;
      store.addRunTokens(run.id, result.inputTokens, result.outputTokens);

      // Leash check (user stories 29/31): overspent runs park for a human —
      // auto-continuing a runaway burns money with no bound.
      const after = store.getRun(runId)!;
      const withinAllowance = after.inputTokens + after.outputTokens - after.budgetBaseline;
      const allowanceVerdict = runBudgetVerdict(
        { inputTokens: withinAllowance, outputTokens: 0 },
        this.budget,
      );
      if (allowanceVerdict === "overspent") {
        // The session itself succeeded — the stage is complete; the RUN is
        // what parks (fresh budget on resume continues from the next stage).
        const reason = `run token budget exceeded (${this.budget.runTokenBudget})`;
        store.setStageRunStatus(stageRun.id, "completed", {
          attempts,
          outputTokens: result.outputTokens,
          finishedAt: new Date().toISOString(),
        });
        store.setParkedReason(runId, reason, "run-budget");
        return "parked";
      }

      // Gate verdict (engine decides, not the model — spec §2). Session
      // artifacts are the primary evidence; for review/commit stages that
      // produce nothing themselves (tools: []), the artifacts on disk in the
      // expectedDirs backfill the evidence (ADR: assets live on the fs — a
      // real model edits files in place instead of re-emitting content).
      const candidates: ArtifactCandidate[] = result.artifacts.length > 0
        ? (result.artifacts as ArtifactCandidate[])
        : backfillFromDisk(workspaceRoot, stage.gate, fileScope);
      const verdict = stage.gate
        ? artifactsGate(candidates, parseArtifactsGate(stage.gate))
        : ({ decision: "pass" } as GateVerdict);
      if (verdict.decision === "pass") {
        // Command gate (T6): the TS escape hatch — the pack-declared command
        // checks provenance and lands entries in fs + index + git. Rejection
        // is physical: rejected candidates never reach the workspace store.
        const commitConfig = parseCommitGate(stage.gate);
        if (commitConfig) {
          // The command gate's semantics are DECLARED BY THE PACK (GLOSSARY:
          // the engine is domain-agnostic — a new pack needs zero engine
          // changes). An undeclared semantics parks: strictness comes from
          // the engine interpreting complete data, so incomplete data stops
          // for a human instead of guessing.
          if (commitConfig.requireProvenance === undefined) {
            const reason = `command gate "${commitConfig.command ?? stage.name}" lacks a requireProvenance declaration — the pack must state whether entries demand provenance`;
            store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: reason });
            store.setParkedReason(runId, reason, "command");
            return "parked";
          }
          const commitOutcome = this.runCommitGate(runId, workspaceRoot, candidates, {
            requireProvenance: commitConfig.requireProvenance,
            fileScope,
          });
          if (commitOutcome !== "pass") {
            // External-edit conflicts park immediately: retrying can't help —
            // the user must decide (user story 37-38).
            if (commitOutcome.conflict) {
              store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: commitOutcome.reason });
              store.setParkedReason(runId, commitOutcome.reason);
              return "parked";
            }
            const retry = retryDecision(attempts, this.maxStageRetries);
            if (retry.decision === "parked-fail") {
              store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: `${commitOutcome.reason}; ${retry.reason}` });
              store.setParkedReason(runId, `${commitOutcome.reason}; ${retry.reason}`);
              return "parked";
            }
            store.setStageRunStatus(stageRun.id, "failed", { attempts, lastGateReason: commitOutcome.reason });
            continue; // retryable: another session attempt
          }
        }
        // Review gate (T12): the stage produced review questions; the run
        // parks awaiting per-entry answers (POST /runs/:id/review-answer).
        const reviewConfig = parseReviewGate(stage.gate);
        if (reviewConfig) {
          const reason = "awaiting review answers";
          // 题目入 DB(ADR-0003: 运行数据不进 git — ticket #20): the
          // generating stage's artifact reviews/questions.json carries them.
          const questionsArtifact = candidates.find((c) => c.path.endsWith("questions.json"));
          if (questionsArtifact) {
            try {
              const parsed = JSON.parse(questionsArtifact.content) as Array<{ entry?: string; question?: string }>;
              const items = parsed
                .filter((q) => typeof q?.entry === "string" && typeof q?.question === "string")
                .map((q) => ({ entryPath: q.entry!, question: q.question! }));
              if (items.length > 0) store.addReviewQuestions(runId, items);
            } catch (error) {
              console.error(`capstan: could not persist review questions: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: reason });
          store.setParkedReason(runId, reason, "review");
          return "parked";
        }
        // Ask gate on this stage's output? (T5) The producing session's
        // structured question wins; the YML question text is the fallback.
        const askConfig = parseAskGate(stage.gate);
        if (askConfig) {
          const question = result.askQuestion?.question ?? askConfig.question ?? "Review this stage's output";
          const recommended = result.askQuestion?.recommended ?? null;
          store.createAskGate(runId, index, question, recommended);
          const reason = recommended === null ? `needs-human: ${question}` : `ask: ${question}`;
          store.setStageRunStatus(stageRun.id, "parked", { attempts, lastGateReason: reason });
          store.setParkedReason(runId, reason);
          return "parked";
        }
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

  /**
   * Command gate body (semantics declared by the pack): for each produced artifact, verify
   * provenance against the entry's own frontmatter, write the file (never
   * overwriting external edits), index it, and git commit the workspace.
   * Returns "pass" or { reason, conflict } — conflict = external edit, parks
   * immediately (user stories 18-19, 37, 40).
   */
  private runCommitGate(
    runId: number,
    workspaceRoot: string,
    artifacts: Array<{ path: string; content: string }>,
    options: { requireProvenance: boolean; fileScope?: string },
  ): "pass" | { reason: string; conflict: boolean } {
    const store = this.opts.store;
    const run = store.getRun(runId)!;
    // Batch scope: only entries whose provenance names THIS input file. The
    // workspace may hold other files' entries and the source documents
    // themselves; neither belongs to this file's commit gate.
    const scoped = options.fileScope
      ? artifacts.filter((artifact) => entryBelongsToFile(artifact, options.fileScope!, { requireProvenance: options.requireProvenance }))
      : artifacts;
    if (options.fileScope && scoped.length === 0) {
      return { reason: `no entry for ${options.fileScope} in the produced files`, conflict: false };
    }
    const committedDirs = new Set<string>();
    for (const artifact of scoped) {
      // The entry's frontmatter carries its own provenance; the gate hashes
      // the declared source path/URL and compares against the recorded hash.
      const declared = parseFrontmatterProvenance(artifact.content);
      let fingerprint: string;
      if (!declared) {
        // publish semantics: own writing lands without external provenance —
        // provenance is intrinsic. The fingerprint is the entry's OWN content
        // hash: real and verifiable, never a fabricated placeholder (#18).
        if (options.requireProvenance) {
          return { reason: `${artifact.path}: entry lacks source/source_hash frontmatter`, conflict: false };
        }
        fingerprint = `self:${artifact.path}@${hashLocalFile(artifact.path, artifact.content).slice(0, 12)}`;
      } else {
      // Local sources verify against the file on disk; web sources against
      // the snapshot the fetch tool persisted at capture time (#18).
      const isWeb = /^https?:\/\//.test(declared!.source);
      const candidate: CommitCandidate = {
        path: artifact.path,
        content: artifact.content,
        provenance: isWeb
          ? { kind: "web", url: declared!.source, sourceHash: declared!.sourceHash }
          : { kind: "local", path: declared!.source, sourceHash: declared!.sourceHash },
      };
      let sourceContent: string | null = null;
      if (isWeb) {
        const snapshotPath = join(workspaceRoot, ".snapshots", declared!.sourceHash);
        if (existsSync(snapshotPath)) sourceContent = readFileSync(snapshotPath, "utf8");
      } else {
        const sourcePath = join(workspaceRoot, declared!.source);
        if (existsSync(sourcePath)) sourceContent = readFileSync(sourcePath, "utf8");
      }
      const verdict = commitGate(candidate, sourceContent);
      if (verdict.decision === "reject") return { reason: `${artifact.path}: ${verdict.reason}`, conflict: false };
      fingerprint = verdict.fingerprint;
      } // end provenance block
      committedDirs.add(artifact.path.split("/")[0] ?? artifact.path);
      // External-edit check: never silently overwrite (user story 37).
      const target = join(workspaceRoot, artifact.path);
      if (existsSync(target)) {
        const onDisk = readFileSync(target, "utf8");
        if (externalEditConflict(artifact.content, onDisk)) {
          return {
            reason: `${artifact.path}: changed on disk during the run; not overwriting (user decides)`,
            conflict: true,
          };
        }
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, artifact.content);
      store.upsertAsset({
        workspaceId: run.workspaceId,
        path: artifact.path,
        contentHash: hashLocalFile(artifact.path, artifact.content),
        fingerprint,
        schemaStatus: "valid",
        runId,
      });
    }
    if (committedDirs.size > 0)
      gitCommitPaths(
        workspaceRoot,
        `capstan: run #${runId} committed ${scoped.length} entr${scoped.length === 1 ? "y" : "ies"}`,
        [...committedDirs],
      );
    return "pass";
  }
}

function parseFrontmatterProvenance(content: string): { source: string; sourceHash: string } | null {
  const match = /^---\n([\s\S]*?)\n---/.exec(content);
  if (!match) return null;
  const source = /^source:\s*(.+)$/m.exec(match[1]!)?.[1]?.trim();
  const sourceHash = /^source_hash:\s*(.+)$/m.exec(match[1]!)?.[1]?.trim();
  if (!source || !sourceHash) return null;
  return { source, sourceHash };
}

/**
 * Does this entry belong to the given input file? The entry's provenance
 * names its source; the source's file name is what ties an entry to a file
 * in a batch. An entry without provenance (one's own writing) is matched by
 * file name instead — unless the caller demands provenance, in which case an
 * unprovenanced entry belongs to nobody (the source document itself must
 * never be judged as an entry).
 */
function entryBelongsToFile(
  artifact: { path: string; content: string },
  file: string,
  options: { requireProvenance?: boolean } = {},
): boolean {
  const wanted = file.replace(/^.*\//, "");
  const declared = parseFrontmatterProvenance(artifact.content);
  if (declared) return declared.source.replace(/^.*\//, "") === wanted;
  if (options.requireProvenance) return false;
  return artifact.path.replace(/^.*\//, "") === wanted;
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

/**
 * When a stage session produced nothing but the gate expects artifacts, the
 * files already in the workspace stand as the candidates (review / commit
 * stages audit upstream output; they don't re-emit it). Two sources:
 * 1. The gate's expectedDirs (artifacts-gate audit shape), or
 * 2. git's uncommitted changes (commit/publish gates without expectedDirs) —
 *    everything since the last commit is exactly what this run (or the human
 *    in between) produced, and the commit gate itself re-commits the tree.
 */
function backfillFromDisk(
  workspaceRoot: string | undefined,
  gate: unknown,
  fileScope?: string,
): ArtifactCandidate[] {
  if (!workspaceRoot) return [];
  // In a batch, only the entries belonging to THIS input file count — the
  // workspace also holds other files' entries and the source documents.
  const scope = (candidates: ArtifactCandidate[]): ArtifactCandidate[] =>
    fileScope ? candidates.filter((c) => entryBelongsToFile(c, fileScope)) : candidates;
  const expectedDirs = (gate as { artifacts?: { expectedDirs?: string[] } })?.artifacts?.expectedDirs;
  if (expectedDirs && expectedDirs.length > 0) {
    const candidates: ArtifactCandidate[] = [];
    for (const dir of expectedDirs) {
      const abs = join(workspaceRoot, dir);
      if (!existsSync(abs)) continue;
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = `${dir}/${entry.name}`;
        candidates.push({ path, content: readFileSync(join(abs, entry.name), "utf8") });
        if (candidates.length >= 200) return scope(candidates);
      }
    }
    return scope(candidates);
  }
  // No expectedDirs (commit/publish shape): git uncommitted changes.
  return scope(
    gitUncommittedFiles(workspaceRoot)
      .slice(0, 200)
      .map((path) => ({ path, content: readFileSync(join(workspaceRoot, path), "utf8") }))
      .filter((c) => existsSync(join(workspaceRoot, c.path))),
  );
}

/** Paths of uncommitted changes (untracked + modified), workspace-relative. */
function gitUncommittedFiles(root: string): string[] {
  try {
    // -uall expands untracked directories to their files (porcelain lists
    // bare directory names otherwise, which are not readable as files).
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out
      .split("\n")
      .map((line) => line.replace(/^..\s+/, "").trim().replace(/^"(.*)"$/, "$1"))
      .filter((p) => p.length > 0 && !p.endsWith("/"));
  } catch {
    return [];
  }
}

function renderUserMessage(inputs: Record<string, unknown>, approveNote?: string, gateRejection?: string): string {
  const parts: string[] = [];
  if (approveNote) parts.push(`Reviewer note (approved): ${truncateForInjection(approveNote, 4000)}`);
  if (gateRejection) {
    // The engine's verdict is authoritative — hand it to the next attempt so
    // the session can fix what the gate actually objected to.
    parts.push(
      `Previous attempt was rejected by the gate:\n${truncateForInjection(gateRejection, 4000)}\n` +
        "Fix that specific problem, then produce the output again.",
    );
  }
  if (Object.keys(inputs).length > 0) {
    parts.push(`Inputs:\n${truncateForInjection(JSON.stringify(inputs, null, 2), 60_000)}`);
  }
  return parts.join("\n\n");
}

function parseReviewGate(gate: unknown): { questions?: string } | null {
  const g = gate as { review?: unknown } | undefined;
  if (!g || !g.review) return null;
  return { questions: "questions" };
}

function parseAskGate(gate: unknown): { question?: string } | null {
  const g = gate as { ask?: { question?: string } } | undefined;
  if (!g || !g.ask) return null;
  return { question: g.ask.question };
}

function parseCommitGate(gate: unknown): { command?: string; requireProvenance?: boolean } | null {
  const g = gate as { command?: { name?: string; requireProvenance?: boolean | string } } | undefined;
  if (!g || !g.command) return null;
  // The mini YAML parser keeps scalars as strings — "true" never becomes a
  // boolean on its way through. Normalize here so the declaration reads the
  // same however the parser typed it.
  const raw = g.command.requireProvenance;
  const requireProvenance =
    typeof raw === "boolean" ? raw : raw === "true" ? true : raw === "false" ? false : undefined;
  return {
    command: g.command.name,
    // undefined = the pack did not declare the semantics (caller parks).
    ...(requireProvenance === undefined ? {} : { requireProvenance }),
  };
}
