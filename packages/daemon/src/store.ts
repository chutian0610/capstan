import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackRow {
  id: number;
  name: string;
  title: string;
  /** Version of the pack definition discovered at install/scan time. */
  version: string;
}

export interface WorkspaceRow {
  id: number;
  packId: number;
  /** User-facing root of this workspace instance (assets live under it). */
  root: string;
  /** ISO timestamp of creation. */
  createdAt: string;
}

export type RunStatus = "queued" | "running" | "parked" | "completed" | "rejected" | "cancelled" | "failed";

export interface RunRow {
  id: number;
  workspaceId: number;
  /** Flow name, e.g. "ingest". */
  flowName: string;
  status: RunStatus;
  /** Parsed flow definition frozen at start (ADR-0004); JSON. */
  flowSnapshot: string;
  /** The trigger that started this run ("manual" in v1 non-scheduled paths). */
  trigger: string;
  /** Inputs as submitted at trigger time; JSON. */
  inputs: string;
  inputTokens: number;
  outputTokens: number;
  resumeCount: number;
  /** Why the run parked (null unless parked). */
  parkedReason: string | null;
  /** Which leash parked it: 'run-budget' | 'daily-cap' | null (T8). */
  parkedTier: string | null;
  /** Tokens spent before the current budget allowance began (resume resets it). */
  budgetBaseline: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type StageStatus = "pending" | "running" | "completed" | "interrupted" | "cancelled" | "failed" | "parked";

export interface StageRunRow {
  id: number;
  runId: number;
  stageIndex: number;
  name: string;
  status: StageStatus;
  /** Attempts consumed (1 = first run); retries chain on the same row (T4). */
  attempts: number;
  outputTokens: number;
  lastGateReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

const MIGRATIONS: string[] = [
  // 0001 — packs and workspaces (ADR-0002: workspace = pack instantiation).
  `
  CREATE TABLE packs (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    version TEXT NOT NULL
  );
  CREATE TABLE workspaces (
    id INTEGER PRIMARY KEY,
    pack_id INTEGER NOT NULL REFERENCES packs(id),
    root TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  `,
  // 0002 — runs and per-stage records (ADR-0004: flow snapshot frozen at start).
  `
  CREATE TABLE runs (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
    flow_name TEXT NOT NULL,
    status TEXT NOT NULL,
    flow_snapshot TEXT NOT NULL,
    trigger TEXT NOT NULL,
    inputs TEXT NOT NULL DEFAULT '{}',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    resume_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE TABLE stage_runs (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    stage_index INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT
  );
  `,
  // 0003 — parked reason + gate status (T4: artifacts gate + retry + Parked).
  `
  ALTER TABLE runs ADD COLUMN parked_reason TEXT;
  ALTER TABLE stage_runs ADD COLUMN last_gate_reason TEXT;
  `,
  // 0004 — ask gates (T5: structured question/answer, approve/reject).
  `
  CREATE TABLE ask_gates (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    stage_index INTEGER NOT NULL,
    question TEXT NOT NULL,
    recommended TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    answer_note TEXT,
    created_at TEXT NOT NULL,
    answered_at TEXT
  );
  `,
  // 0005 — asset index (T6: ADR-0003 — content in fs+git, index in DB).
  `
  CREATE TABLE assets (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
    path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    schema_status TEXT NOT NULL DEFAULT 'unknown',
    run_id INTEGER REFERENCES runs(id),
    committed_at TEXT NOT NULL,
    UNIQUE (workspace_id, path)
  );
  `,
  // 0006 — per-file state for batch runs (T7: watch aggregation).
  `
  CREATE TABLE run_files (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    detail TEXT,
    UNIQUE (run_id, path)
  );
  `,
  // 0007 — budget leash bookkeeping (T8): park tiers + manual queue jumps.
  `
  ALTER TABLE runs ADD COLUMN parked_tier TEXT;
  ALTER TABLE runs ADD COLUMN queue_pos INTEGER;
  `,
  // 0008 — fresh budget on resume: tokens already spent before the resume
  // don't count against the new allowance (user story 33).
  `
  ALTER TABLE runs ADD COLUMN budget_baseline INTEGER NOT NULL DEFAULT 0;
  `,
  // 0010 — review questions (ADR-0003: 题目也是运行数据,入 DB 不入 git — #20)
  `
  CREATE TABLE review_questions (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    entry_path TEXT NOT NULL,
    question TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 0009 — review records (T12: ADR-0003 — answers live in the DB, not git).
  `
  CREATE TABLE review_records (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    entry_path TEXT NOT NULL,
    grade TEXT NOT NULL,
    interval_days INTEGER NOT NULL,
    ease REAL NOT NULL,
    streak INTEGER NOT NULL,
    answered_at TEXT NOT NULL
  );
  `,
];

export type AskGateStatus = "open" | "approved" | "rejected";

export interface AssetRow {
  id: number;
  workspaceId: number;
  /** Workspace-relative path of the entry file. */
  path: string;
  contentHash: string;
  fingerprint: string;
  schemaStatus: string;
  runId: number | null;
  committedAt: string;
}

export interface AskGateRow {
  id: number;
  runId: number;
  stageIndex: number;
  question: string;
  /** Recommended answer from the producing agent; null = explicit needs-human. */
  recommended: string | null;
  status: AskGateStatus;
  answerNote: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export class Store {
  private readonly db: Database.Database;
  /**
   * Optional run-status transition observer (notifier seam). Invoked after
   * every setRunStatus — the single write path for run state, so the hook
   * sees every transition, in write order. Observers swallow their own
   * errors; a broken notifier must never fail the engine's write.
   */
  onRunStatusChange?: (run: { id: number; flowName: string; status: RunStatus; parkedReason: string | null }) => void;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const applied = new Set(
      this.db.prepare("SELECT id FROM migrations").all().map((r) => (r as { id: number }).id),
    );
    const apply = this.db.transaction((id: number, sql: string) => {
      this.db.exec(sql);
      this.db.prepare("INSERT INTO migrations (id, applied_at) VALUES (?, ?)").run(id, new Date().toISOString());
    });
    MIGRATIONS.forEach((sql, index) => {
      const id = index + 1;
      if (!applied.has(id)) apply(id, sql);
    });
  }

  // ---- packs ----

  upsertPack(name: string, title: string, version: string): PackRow {
    this.db
      .prepare(
        `INSERT INTO packs (name, title, version) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET title = excluded.title, version = excluded.version`,
      )
      .run(name, title, version);
    return this.getPack(name)!;
  }

  getPack(name: string): PackRow | undefined {
    return this.db.prepare("SELECT id, name, title, version FROM packs WHERE name = ?").get(name) as
      | PackRow
      | undefined;
  }

  listPacks(): PackRow[] {
    return this.db.prepare("SELECT id, name, title, version FROM packs ORDER BY id").all() as PackRow[];
  }

  // ---- workspaces ----

  createWorkspace(packId: number, root: string): WorkspaceRow {
    const createdAt = new Date().toISOString();
    const info = this.db
      .prepare("INSERT INTO workspaces (pack_id, root, created_at) VALUES (?, ?, ?)")
      .run(packId, root, createdAt);
    return this.getWorkspace(Number(info.lastInsertRowid))!;
  }

  getWorkspace(id: number): WorkspaceRow | undefined {
    return this.db.prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces WHERE id = ?").get(id) as
      | WorkspaceRow
      | undefined;
  }

  getWorkspaceByPack(packId: number): WorkspaceRow | undefined {
    return this.db.prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces WHERE pack_id = ?").get(packId) as
      | WorkspaceRow
      | undefined;
  }

  listWorkspaces(): WorkspaceRow[] {
    return this.db
      .prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces ORDER BY id")
      .all() as WorkspaceRow[];
  }

  // ---- runs ----

  createRun(workspaceId: number, flowName: string, flowSnapshot: string, trigger: string, inputs: unknown): RunRow {
    const createdAt = new Date().toISOString();
    const info = this.db
      .prepare(
        "INSERT INTO runs (workspace_id, flow_name, status, flow_snapshot, trigger, inputs, created_at) VALUES (?, ?, 'queued', ?, ?, ?, ?)",
      )
      .run(workspaceId, flowName, flowSnapshot, trigger, JSON.stringify(inputs ?? {}), createdAt);
    return this.getRun(Number(info.lastInsertRowid))!;
  }

  getRun(id: number): RunRow | undefined {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, flow_name AS flowName, status, flow_snapshot AS flowSnapshot,
                trigger, inputs, input_tokens AS inputTokens, output_tokens AS outputTokens,
                resume_count AS resumeCount, parked_reason AS parkedReason, parked_tier AS parkedTier, budget_baseline AS budgetBaseline, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM runs WHERE id = ?`,
      )
      .get(id) as RunRow | undefined;
  }

  /** The single running run (v1 global serial), if any. */
  getRunningRun(): RunRow | undefined {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, flow_name AS flowName, status, flow_snapshot AS flowSnapshot,
                trigger, inputs, input_tokens AS inputTokens, output_tokens AS outputTokens,
                resume_count AS resumeCount, parked_reason AS parkedReason, parked_tier AS parkedTier, budget_baseline AS budgetBaseline, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM runs WHERE status IN ('running', 'queued') ORDER BY status = 'running' DESC, queue_pos IS NULL, queue_pos, id LIMIT 1`,
      )
      .get() as RunRow | undefined;
  }

  listRuns(): RunRow[] {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, flow_name AS flowName, status, flow_snapshot AS flowSnapshot,
                trigger, inputs, input_tokens AS inputTokens, output_tokens AS outputTokens,
                resume_count AS resumeCount, parked_reason AS parkedReason, parked_tier AS parkedTier, budget_baseline AS budgetBaseline, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM runs ORDER BY id DESC`,
      )
      .all() as RunRow[];
  }

  setRunStatus(id: number, status: RunStatus, timestamps: { startedAt?: string; finishedAt?: string } = {}): void {
    if (timestamps.startedAt !== undefined && timestamps.finishedAt !== undefined) {
      this.db
        .prepare("UPDATE runs SET status = ?, started_at = ?, finished_at = ? WHERE id = ?")
        .run(status, timestamps.startedAt, timestamps.finishedAt, id);
    } else if (timestamps.startedAt !== undefined) {
      this.db.prepare("UPDATE runs SET status = ?, started_at = ? WHERE id = ?").run(status, timestamps.startedAt, id);
    } else if (timestamps.finishedAt !== undefined) {
      this.db.prepare("UPDATE runs SET status = ?, finished_at = ? WHERE id = ?").run(status, timestamps.finishedAt, id);
    } else {
      this.db.prepare("UPDATE runs SET status = ? WHERE id = ?").run(status, id);
    }
    this.notifyStatusChange(id, status);
  }

  /** Fire the observer after a status write; a throwing observer never breaks the write. */
  private notifyStatusChange(id: number, status: RunStatus): void {
    if (!this.onRunStatusChange) return;
    try {
      const run = this.getRun(id);
      if (!run) return;
      this.onRunStatusChange({ id: run.id, flowName: run.flowName, status, parkedReason: run.parkedReason });
    } catch (error) {
      console.error(`capstan: run-status observer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  addRunTokens(id: number, inputTokens: number, outputTokens: number): void {
    this.db
      .prepare("UPDATE runs SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE id = ?")
      .run(inputTokens, outputTokens, id);
  }

  incrementResumeCount(id: number): void {
    this.db.prepare("UPDATE runs SET resume_count = resume_count + 1 WHERE id = ?").run(id);
  }

  createStageRun(runId: number, index: number, name: string): StageRunRow {
    const info = this.db
      .prepare("INSERT INTO stage_runs (run_id, stage_index, name, status) VALUES (?, ?, ?, 'pending')")
      .run(runId, index, name);
    return this.getStageRun(Number(info.lastInsertRowid))!;
  }

  getStageRun(id: number): StageRunRow | undefined {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, stage_index AS stageIndex, name, status, attempts, output_tokens AS outputTokens,
                last_gate_reason AS lastGateReason, started_at AS startedAt, finished_at AS finishedAt
         FROM stage_runs WHERE id = ?`,
      )
      .get(id) as StageRunRow | undefined;
  }

  listStageRuns(runId: number): StageRunRow[] {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, stage_index AS stageIndex, name, status, attempts, output_tokens AS outputTokens,
                last_gate_reason AS lastGateReason, started_at AS startedAt, finished_at AS finishedAt
         FROM stage_runs WHERE run_id = ? ORDER BY stage_index`,
      )
      .all(runId) as StageRunRow[];
  }

  setStageRunStatus(
    id: number,
    status: StageStatus,
    fields: { outputTokens?: number; attempts?: number; lastGateReason?: string; startedAt?: string; finishedAt?: string } = {},
  ): void {
    const sets: string[] = ["status = ?"];
    const values: unknown[] = [status];
    if (fields.outputTokens !== undefined) {
      sets.push("output_tokens = ?");
      values.push(fields.outputTokens);
    }
    if (fields.attempts !== undefined) {
      sets.push("attempts = ?");
      values.push(fields.attempts);
    }
    if (fields.lastGateReason !== undefined) {
      sets.push("last_gate_reason = ?");
      values.push(fields.lastGateReason);
    }
    if (fields.startedAt !== undefined) {
      sets.push("started_at = ?");
      values.push(fields.startedAt);
    }
    if (fields.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      values.push(fields.finishedAt);
    }
    values.push(id);
    this.db.prepare(`UPDATE stage_runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  setParkedReason(runId: number, reason: string | null, tier?: string): void {
    this.db
      .prepare("UPDATE runs SET parked_reason = ?, parked_tier = ? WHERE id = ?")
      .run(reason, tier ?? null, runId);
  }

  /** Manual triggers jump the FIFO queue (user story 11): queue_pos ahead of every queued run. */
  moveToQueueFront(runId: number): void {
    const min = this.db
      .prepare("SELECT MIN(queue_pos) AS m FROM runs WHERE status = 'queued'")
      .get() as { m: number | null };
    this.db.prepare("UPDATE runs SET queue_pos = ? WHERE id = ?").run((min.m ?? 0) - 1, runId);
  }

  /** Immediate per-answer persistence (user story 45): SM-2 applies at answer time. */
  addReviewRecord(
    runId: number,
    entryPath: string,
    grade: string,
    outcome: { intervalDays: number; ease: number; streak: number },
  ): void {
    this.db
      .prepare(
        "INSERT INTO review_records (run_id, entry_path, grade, interval_days, ease, streak, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(runId, entryPath, grade, outcome.intervalDays, outcome.ease, outcome.streak, new Date().toISOString());
  }

  /** The questions a review run parked with (ADR-0003: in the DB, not git). */
  addReviewQuestions(runId: number, questions: Array<{ entryPath: string; question: string }>): void {
    const insert = this.db.prepare(
      "INSERT INTO review_questions (run_id, entry_path, question, created_at) VALUES (?, ?, ?, ?)",
    );
    const now = new Date().toISOString();
    const tx = this.db.transaction((items: Array<{ entryPath: string; question: string }>) => {
      for (const q of items) insert.run(runId, q.entryPath, q.question, now);
    });
    tx(questions);
  }

  listReviewQuestions(runId: number): Array<{ id: number; runId: number; entryPath: string; question: string }> {
    return this.db
      .prepare(
        "SELECT id, run_id AS runId, entry_path AS entryPath, question FROM review_questions WHERE run_id = ? ORDER BY id",
      )
      .all(runId) as Array<{ id: number; runId: number; entryPath: string; question: string }>;
  }

  listReviewRecords(runId: number): Array<{ id: number; runId: number; entryPath: string; grade: string; intervalDays: number; ease: number; streak: number; answeredAt: string }> {
    return this.db
      .prepare(
        "SELECT id, run_id AS runId, entry_path AS entryPath, grade, interval_days AS intervalDays, ease, streak, answered_at AS answeredAt FROM review_records WHERE run_id = ? ORDER BY id",
      )
      .all(runId) as Array<{ id: number; runId: number; entryPath: string; grade: string; intervalDays: number; ease: number; streak: number; answeredAt: string }>;
  }

  /** Freeze the fresh-budget baseline: tokens before this point are prepaid. */
  setBudgetBaseline(runId: number, baseline: number): void {
    this.db.prepare("UPDATE runs SET budget_baseline = ? WHERE id = ?").run(baseline, runId);
  }

  /** Cancel semantics (user story 6): queued → cancelled + dequeue; parked → cancelled. */
  cancelIfNotRunning(runId: number): boolean {
    const run = this.getRun(runId);
    if (!run) return false;
    if (run.status !== "queued" && run.status !== "parked") return false;
    this.db
      .prepare("UPDATE runs SET status = 'cancelled', parked_reason = NULL, parked_tier = NULL, finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    return true;
  }

  /**
   * Startup recovery (user story 36): running stages from a previous process
   * can't still be running — mark them interrupted; their runs park red for
   * a human resume (no auto-retry: restart storms would burn budget).
   */
  recoverInterruptedStages(): number {
    const running = this.db
      .prepare("SELECT id, run_id AS runId, name FROM stage_runs WHERE status = 'running'")
      .all() as Array<{ id: number; runId: number; name: string }>;
    const tx = this.db.transaction(() => {
      for (const stage of running) {
        this.db
          .prepare("UPDATE stage_runs SET status = 'interrupted', finished_at = ?, last_gate_reason = ? WHERE id = ?")
          .run(new Date().toISOString(), "daemon restarted mid-stage", stage.id);
        this.db
          .prepare("UPDATE runs SET status = 'parked', parked_reason = ?, parked_tier = NULL WHERE id = ? AND status IN ('running', 'queued')")
          .run("daemon restarted during stage; resume to continue", stage.runId);
      }
    });
    tx();
    return running.length;
  }

  setParkedTier(runId: number, tier: string | null): void {
    this.db.prepare("UPDATE runs SET parked_tier = ? WHERE id = ?").run(tier, runId);
  }

  /** Runs of this flow that actually EXECUTED (started) on the given day. */
  countRunsExecutedOn(flowName: string, dayKeyStr: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM runs WHERE flow_name = ? AND started_at IS NOT NULL AND substr(started_at, 1, 10) = ?",
      )
      .get(flowName, dayKeyStr) as { n: number };
    return row.n;
  }

  // ---- ask gates (T5) ----

  createAskGate(runId: number, stageIndex: number, question: string, recommended: string | null): AskGateRow {
    const info = this.db
      .prepare("INSERT INTO ask_gates (run_id, stage_index, question, recommended, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(runId, stageIndex, question, recommended, new Date().toISOString());
    return this.getAskGate(Number(info.lastInsertRowid))!;
  }

  getAskGate(id: number): AskGateRow | undefined {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, stage_index AS stageIndex, question, recommended, status,
                answer_note AS answerNote, created_at AS createdAt, answered_at AS answeredAt
         FROM ask_gates WHERE id = ?`,
      )
      .get(id) as AskGateRow | undefined;
  }

  getOpenAskGate(runId: number): AskGateRow | undefined {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, stage_index AS stageIndex, question, recommended, status,
                answer_note AS answerNote, created_at AS createdAt, answered_at AS answeredAt
         FROM ask_gates WHERE run_id = ? AND status = 'open' ORDER BY id LIMIT 1`,
      )
      .get(runId) as AskGateRow | undefined;
  }

  listAskGates(runId: number): AskGateRow[] {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, stage_index AS stageIndex, question, recommended, status,
                answer_note AS answerNote, created_at AS createdAt, answered_at AS answeredAt
         FROM ask_gates WHERE run_id = ? ORDER BY id`,
      )
      .all(runId) as AskGateRow[];
  }

  answerAskGate(
    id: number,
    status: "approved" | "rejected",
    answerNote: string | null,
  ): AskGateRow {
    this.db
      .prepare("UPDATE ask_gates SET status = ?, answer_note = ?, answered_at = ? WHERE id = ? AND status = 'open'")
      .run(status, answerNote, new Date().toISOString(), id);
    const gate = this.getAskGate(id);
    if (!gate || gate.status !== status) throw new Error(`ask gate ${id} is not open`);
    return gate;
  }

  // ---- assets (T6) ----

  upsertAsset(asset: Omit<AssetRow, "id" | "committedAt">): AssetRow {
    this.db
      .prepare(
        `INSERT INTO assets (workspace_id, path, content_hash, fingerprint, schema_status, run_id, committed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, path) DO UPDATE SET
           content_hash = excluded.content_hash,
           fingerprint = excluded.fingerprint,
           schema_status = excluded.schema_status,
           run_id = excluded.run_id,
           committed_at = excluded.committed_at`,
      )
      .run(asset.workspaceId, asset.path, asset.contentHash, asset.fingerprint, asset.schemaStatus, asset.runId, new Date().toISOString());
    return this.getAsset(asset.workspaceId, asset.path)!;
  }

  getAsset(workspaceId: number, path: string): AssetRow | undefined {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, path, content_hash AS contentHash, fingerprint,
                schema_status AS schemaStatus, run_id AS runId, committed_at AS committedAt
         FROM assets WHERE workspace_id = ? AND path = ?`,
      )
      .get(workspaceId, path) as AssetRow | undefined;
  }

  listAssets(workspaceId: number): AssetRow[] {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, path, content_hash AS contentHash, fingerprint,
                schema_status AS schemaStatus, run_id AS runId, committed_at AS committedAt
         FROM assets WHERE workspace_id = ? ORDER BY path`,
      )
      .all(workspaceId) as AssetRow[];
  }

  // ---- run files (T7 batch state) ----

  addRunFiles(runId: number, paths: string[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO run_files (run_id, path, status) VALUES (?, ?, 'pending')");
    const tx = this.db.transaction((paths2: string[]) => {
      for (const path of paths2) insert.run(runId, path);
    });
    tx(paths);
  }

  listRunFiles(runId: number): Array<{ id: number; runId: number; path: string; status: string; detail: string | null }> {
    return this.db
      .prepare("SELECT id, run_id AS runId, path, status, detail FROM run_files WHERE run_id = ? ORDER BY path")
      .all(runId) as Array<{ id: number; runId: number; path: string; status: string; detail: string | null }>;
  }

  setRunFileStatus(runId: number, path: string, status: string, detail?: string): void {
    this.db
      .prepare("UPDATE run_files SET status = ?, detail = COALESCE(?, detail) WHERE run_id = ? AND path = ?")
      .run(status, detail ?? null, runId, path);
  }

  close(): void {
    this.db.close();
  }
}
