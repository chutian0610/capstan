import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TokenAuth } from "./auth.ts";
import { debugRoutes } from "./debug-routes.ts";
import { installPack } from "./install.ts";
import type { PiRunner } from "./pi-runner.ts";
import { applyModelOverrides, discoverPacks, type DiscoveredPack } from "./packs.ts";
import { THINKING_LEVELS } from "./model-catalog.ts";
import { parseFlow, type FlowDefinition } from "./flow.ts";
import { DailyCapReachedError, RunEngine } from "./run-engine.ts";
import { WatchTrigger } from "./watch-trigger.ts";
import { ScheduleTrigger, flowSchedule } from "./schedule-trigger.ts";
import { applyGrade, frontmatterFor, parseReviewFrontmatter, NEW_CARD, type Grade } from "./sm2.ts";
import { SseHub } from "./sse.ts";
import { sendConsole } from "./console.ts";
import { matchRoute, sendJson, readJsonBody, type Route } from "./router.ts";
import type { RunRow, Store, WorkspaceRow } from "./store.ts";

export interface DaemonOptions {
  host?: string;
  port?: number;
  /** Fixed token (tests); random shared token when omitted. */
  token?: string;
  stateRoot?: string;
  /** Directory containing packs (defaults to the vendored packs dir). */
  packsRoot?: string;
  /** Root under which workspace instances are created (defaults <stateRoot>/workspaces). */
  workspacesRoot?: string;
  /** Watch debounce window override (tests shorten it); default 30s. */
  watchDebounceMs?: number;
  /** Leash settings override (tests); spec defaults otherwise. */
  budget?: import("./budget.ts").BudgetConfig;
  /** Schedule poll interval override (tests); default 30s. */
  schedulePollMs?: number;
  /**
   * Per-machine provider/model overrides by pack name (pack-models.json).
   * The pack declares its default; this machine may run it elsewhere.
   */
  packModelOverrides?: Record<string, { provider?: string; model?: string; thinkingLevel?: string }>;
  /** Optional provider/model listing for the console (built-in + gateways). */
  modelCatalog?: () => Promise<{ providers: unknown[] }>;
  store: Store;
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
 * The daemon — single process, single writer (GLOSSARY: Daemon). T2 adds pack
 * discovery + workspace instantiation; engine lands in T3.
 */
export async function startDaemon(options: DaemonOptions): Promise<StartedDaemon> {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 0; // 0 = OS-assigned; `serve` passes a fixed default.
  const auth = new TokenAuth(options.token);

  const packsRoot = options.packsRoot ?? defaultPacksRoot();
  // Pack discovery with this machine's model overrides applied (the pack
  // declares its default provider/model; pack-models.json overrides it).
  const packOverrides = options.packModelOverrides ?? {};
  const discover = () => applyModelOverrides(discoverPacks(packsRoot), packOverrides);
  const workspacesRoot = options.workspacesRoot ?? join(options.stateRoot ?? defaultStateRoot(), "workspaces");
  const engine = new RunEngine({
    store: options.store,
    runner: options.runner,
    budget: options.budget,
    workspaceRoot: (workspaceId) => {
      const ws = options.store.getWorkspace(workspaceId);
      if (!ws) throw new Error(`workspace not found: ${workspaceId}`);
      return ws.root;
    },
  });

  // Watch triggers: one per installed workspace's inbox (user story 20).
  // v1 watch path: the learning ingest flow is the only watchable workflow.
  const watchTriggers: WatchTrigger[] = [];
  const scheduleTriggers: ScheduleTrigger[] = [];
  const attachSchedule = (workspaceId: number, flow: FlowDefinition): void => {
    const cron = flowSchedule(flow);
    if (!cron) return;
    const trigger = new ScheduleTrigger({
      cron,
      pollMs: options.schedulePollMs ?? 30_000,
      onFire: () => {
        // Reload the flow at fire time (ADR-0004 applies to each RUN's
        // snapshot — a NEW run should run the NEW declaration, same as the
        // watch path does; capturing the startup copy would freeze it).
        const current = loadEntryFlow(discover, packNameOf(workspaceId));
        if (!current) return;
        // DailyCap throws DailyCapReachedError; swallow — scheduler retries
        // next minute, recovers naturally tomorrow (user story 32).
        try {
          engine.startRun({ workspaceId, flow: current, trigger: "schedule", inputs: {} });
        } catch (error) {
          if (!(error instanceof DailyCapReachedError)) throw error;
        }
      },
    });
    trigger.start();
    scheduleTriggers.push(trigger);
  };
  /** The pack a workspace instantiates (workspace → pack name). */
  const packNameOf = (workspaceId: number): string => {
    const ws = options.store.getWorkspace(workspaceId);
    const packRow = ws ? options.store.listPacks().find((p) => p.id === ws.packId) : undefined;
    return packRow?.name ?? "";
  };

  const attachWatcher = (workspaceId: number, packName: string): void => {
    const ws = options.store.getWorkspace(workspaceId);
    if (!ws) return;
    // Watch semantics come from the PACK's flow declaration (dir/extensions),
    // not from engine hardcoding; pack.yml watchDir is the legacy fallback.
    const flow = loadEntryFlow(discover, packName);
    const manifest = discover().find((p) => p.manifest.name === packName)?.manifest;
    const watchDirName =
      flow?.triggers.watch?.dir ??
      (manifest && "watchDir" in manifest ? String((manifest as { watchDir?: string }).watchDir ?? "inbox") : "inbox");
    const extensions = flow?.triggers.watch?.extensions ?? [".md", ".txt"];
    const inbox = join(ws.root, watchDirName);
    if (!existsSync(inbox)) return;
    const trigger = new WatchTrigger({
      dir: inbox,
      extensions,
      debounceMs: options.watchDebounceMs ?? 30_000,
      onBatch: (files) => {
        // Watch aggregation: one Run for the whole window (user story 21).
        const current = loadEntryFlow(discover, packName);
        if (!current) return;
        engine.startRun({ workspaceId, flow: current, trigger: "watch", inputs: { files } });
      },
    });
    trigger.start();
    watchTriggers.push(trigger);
  };
  // Startup recovery (user story 36): stages running when the previous
  // process died are marked interrupted; their runs park for human resume.
  const recovered = options.store.recoverInterruptedStages();
  if (recovered > 0) console.error(`capstan: recovered ${recovered} interrupted stage(s) from previous process`);

  for (const ws of options.store.listWorkspaces()) {
    const packRow = options.store.listPacks().find((p) => p.id === ws.packId);
    const packName = packRow?.name ?? "learning";
    attachWatcher(ws.id, packName);
    // A workspace's entry flow with a declared schedule gets its trigger.
    const entry = loadEntryFlow(discover, packName);
    if (entry) {
      const cron = (entry.triggers as unknown as { schedule?: { cron?: string } }).schedule?.cron;
      if (cron) attachSchedule(ws.id, entry);
    }
  }

  const hub = new SseHub({ store: options.store });

  const routes: Route[] = [
    ...debugRoutes(options.runner),
    ...systemRoutes(),
    ...packRoutes(options.store, discover, workspacesRoot, attachWatcher, attachSchedule),
    ...flowRoutes(options.store, discover, engine),
    ...modelRoutes(discover, packOverrides, options.stateRoot, options.modelCatalog),
  ];

  const server = createServer((req, res) => {
    void handle(routes, auth, req, res, hub);
  });
  let closed = false;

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
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      watchTriggers.forEach((t) => t.stop());
      scheduleTriggers.forEach((t) => t.stop());
      hub.stop();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve()));
        options.store.close();
      });
    },
  };
}

/** Load a pack's entry flow (pack.yml entryFlow; fallback: its only flow). */
function loadEntryFlow(discover: () => DiscoveredPack[], packName: string): FlowDefinition | null {
  const pack = discover().find((p) => p.manifest.name === packName);
  if (!pack) return null;
  const flowsDir = join(pack.dir, "workflows");
  if (!existsSync(flowsDir)) return null;
  const candidates = pack.manifest.entryFlow
    ? [`${pack.manifest.entryFlow}.flow.yml`]
    : readdirSync(flowsDir).filter((f) => f.endsWith(".flow.yml"));
  for (const candidate of candidates) {
    const flowPath = join(flowsDir, candidate);
    if (existsSync(flowPath)) {
      return fillStageDefaults(parseFlow(readFileSync(flowPath, "utf8")), pack.manifest);
    }
  }
  return null;
}

/**
 * Model inheritance (v2): the pack declares which provider/model its Stages
 * run on; a Stage that names its own wins. The pack says what it runs on —
 * same philosophy as the flow declaration (no per-Stage repetition).
 */
function fillStageDefaults(
  flow: FlowDefinition,
  manifest: { provider?: string; model?: string; thinkingLevel?: string },
): FlowDefinition {
  if (!manifest.provider && !manifest.model && !manifest.thinkingLevel) return flow;
  return {
    ...flow,
    stages: flow.stages.map((stage) => ({
      ...stage,
      provider: stage.provider ?? manifest.provider,
      model: stage.model ?? manifest.model,
      thinkingLevel: stage.thinkingLevel ?? manifest.thinkingLevel,
    })),
  };
}

function packRoutes(
  store: Store,
  discover: () => DiscoveredPack[],
  workspacesRoot: string,
  attachWatcher: (workspaceId: number, packName: string) => void,
  attachSchedule: (workspaceId: number, flow: FlowDefinition) => void,
): Route[] {
  return [
    {
      // Console "packs" view: discovered packs with installed state (user story 48).
      method: "GET",
      pattern: "/packs",
      handler: async (_req, res) => {
        const discovered = discover();
        sendJson(res, 200, {
          packs: discovered.map((p) => {
            const row = store.getPack(p.manifest.name);
            const ws = row ? store.getWorkspaceByPack(row.id) : undefined;
            return {
              name: p.manifest.name,
              title: p.manifest.title,
              version: p.manifest.version,
              installed: ws !== undefined,
              workspace: ws ? workspaceJson(ws) : null,
            };
          }),
        });
      },
    },
    {
      // Install: instantiate the workspace (T2 acceptance).
      method: "POST",
      pattern: "/packs/:name/install",
      handler: async (_req, res, params) => {
        const pack = discover().find((p) => p.manifest.name === params.name);
        if (!pack) {
          sendJson(res, 404, { error: `pack not found: ${params.name}` });
          return;
        }
        const result = installPack(store, pack, resolve(workspacesRoot));
        if (result.created) {
          attachWatcher(result.workspaceId, pack.manifest.name);
          // The pack's declared schedule mounts at install time too — not
          // only on daemon restart (that seam is exactly how v1 shipped the
          // feature dead: install never mounted it, parsing never read it).
          const entryFlow = loadEntryFlow(discover, pack.manifest.name);
          if (entryFlow) attachSchedule(result.workspaceId, entryFlow);
        }
        const ws = store.getWorkspace(result.workspaceId)!;
        sendJson(res, result.created ? 201 : 200, {
          installed: true,
          created: result.created,
          workspace: workspaceJson(ws),
        });
      },
    },
    {
      method: "GET",
      pattern: "/workspaces",
      handler: async (_req, res) => {
        sendJson(res, 200, { workspaces: store.listWorkspaces().map(workspaceJson) });
      },
    },
    {
      // Asset index (ADR-0003): paths/hashes/fingerprints live in the DB.
      method: "GET",
      pattern: "/workspaces/:id/assets",
      handler: async (_req, res, params) => {
        const workspaceId = Number(params.id);
        if (!store.getWorkspace(workspaceId)) {
          sendJson(res, 404, { error: `workspace not found: ${workspaceId}` });
          return;
        }
        sendJson(res, 200, { assets: store.listAssets(workspaceId) });
      },
    },
  ];
}

function workspaceJson(ws: WorkspaceRow) {
  return { id: ws.id, packId: ws.packId, root: ws.root, createdAt: ws.createdAt };
}

function flowRoutes(store: Store, discover: () => DiscoveredPack[], engine: RunEngine): Route[] {
  function loadFlow(packName: string, flowName: string): { packDir: string; flow: FlowDefinition } | undefined {
    const pack = discover().find((p) => p.manifest.name === packName);
    if (!pack) return undefined;
    const flowPath = join(pack.dir, "workflows", `${flowName}.flow.yml`);
    if (!existsSync(flowPath)) return undefined;
    return { packDir: pack.dir, flow: fillStageDefaults(parseFlow(readFileSync(flowPath, "utf8")), pack.manifest) };
  }

  return [
    {
      // Flows with their manual-trigger input schemas (console renders the form).
      method: "GET",
      pattern: "/packs/:name/flows",
      handler: async (_req, res, params) => {
        const pack = discover().find((p) => p.manifest.name === params.name);
        if (!pack) {
          sendJson(res, 404, { error: `pack not found: ${params.name}` });
          return;
        }
        const workflowsDir = join(pack.dir, "workflows");
        const flows = existsSync(workflowsDir)
          ? readdirSync(workflowsDir)
              .filter((f) => f.endsWith(".flow.yml"))
              .map((f) => parseFlow(readFileSync(join(workflowsDir, f), "utf8")))
          : [];
        sendJson(res, 200, {
          flows: flows.map((flow) => ({
            name: flow.name,
            title: flow.title,
            stages: flow.stages.map((s) => s.name),
            manualInputs: flow.triggers.manual.inputs,
          })),
        });
      },
    },
    {
      // Manual trigger → queued run (user story 1). Inputs validated against
      // the flow's declared schema; flow snapshot frozen at start (ADR-0004).
      method: "POST",
      pattern: "/packs/:name/flows/:flow/runs",
      handler: async (req, res, params) => {
        const loaded = loadFlow(params.name!, params.flow!);
        if (!loaded) {
          sendJson(res, 404, { error: `flow not found: ${params.name}/${params.flow}` });
          return;
        }
        const body = (await readJsonBody(req)) as { workspaceId?: number; inputs?: Record<string, unknown> } | undefined;
        const workspaceId = body?.workspaceId;
        if (typeof workspaceId !== "number") {
          sendJson(res, 400, { error: "workspaceId is required" });
          return;
        }
        if (!store.getWorkspace(workspaceId)) {
          sendJson(res, 404, { error: `workspace not found: ${workspaceId}` });
          return;
        }
        const inputs = body?.inputs ?? {};
        let runId: number;
        try {
          runId = engine.startRun({ workspaceId, flow: loaded.flow, trigger: "manual", inputs });
        } catch (error) {
          if (error instanceof DailyCapReachedError) {
            sendJson(res, 429, { error: error.message });
            return;
          }
          throw error;
        }
        sendJson(res, 202, { runId, flowName: loaded.flow.name, snapshotFrozen: true });
      },
    },
    {
      // Review answer (T12, user stories 44-46): per-entry self-grade, SM-2
      // applied immediately, frontmatter updated in the workspace file (goes
      // to git via the commit gate; records stay in the DB per ADR-0003).
      method: "POST",
      pattern: "/runs/:id/review-answer",
      handler: async (req, res, params) => {
        const body = (await readJsonBody(req)) as { entry?: string; grade?: string } | undefined;
        const entry = body?.entry;
        const grade = body?.grade;
        if (!entry || !grade || !["remembered", "fuzzy", "forgot"].includes(grade)) {
          sendJson(res, 400, { error: "entry and grade (remembered|fuzzy|forgot) are required" });
          return;
        }
        const runId = Number(params.id);
        const run = store.getRun(runId);
        if (!run || run.status !== "parked") {
          sendJson(res, 409, { error: `run ${runId} is not awaiting review` });
          return;
        }
        // Read current state from the entry's frontmatter (wiki/<name>.md).
        const ws = store.getWorkspace(run.workspaceId)!;
        const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
        const entryPath = join(ws.root, entry);
        let state = NEW_CARD;
        let content = "";
        if (existsSync(entryPath)) {
          content = readFileSync(entryPath, "utf8");
          const fm = /^---\n([\s\S]*?)\n---/.exec(content);
          if (fm) {
            const fields: Record<string, unknown> = {};
            for (const line of fm[1]!.split("\n")) {
              const kv = /^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line.trim());
              if (kv) {
                const v = kv[2]!.trim();
                fields[kv[1]!] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
              }
            }
            state = parseReviewFrontmatter(fields);
          }
        }
        const outcome = applyGrade(state, grade as Grade);
        const fmFields = frontmatterFor(outcome, new Date());
        store.addReviewRecord(runId, entry, grade, outcome);
        // Rewrite frontmatter fields in the workspace file (due/intervalDays/ease/streak).
        if (content) {
          let updated = content;
          for (const [key, value] of Object.entries(fmFields)) {
            const re = new RegExp(`^(${key}:).*$', 'm`);
            if (re.test(updated)) updated = updated.replace(new RegExp(`^(${key}:).*`, "m"), `$1 ${value}`);
            else if (/^---\n/.test(updated)) updated = updated.replace(/^---\n/, `---\n${key}: ${value}\n`);
          }
          const streakRe = new RegExp(`^(streak:).*`, "m");
          if (streakRe.test(updated)) updated = updated.replace(streakRe, `streak: ${outcome.streak}`);
          else if (/^---\n/.test(updated)) updated = updated.replace(/^---\n/, `---\nstreak: ${outcome.streak}\n`);
          writeFileSync(entryPath, updated);
        }
        sendJson(res, 200, { recorded: true, entry, grade, due: fmFields.due, intervalDays: fmFields.intervalDays });
      },
    },
    {
      // Finish the review run: all answered (or remaining skipped) → completed.
      method: "POST",
      pattern: "/runs/:id/review-finish",
      handler: async (req, res, params) => {
        const body = (await readJsonBody(req)) as { skipRemaining?: string[] } | undefined;
        const runId = Number(params.id);
        const run = store.getRun(runId);
        if (!run || run.status !== "parked") {
          sendJson(res, 409, { error: `run ${runId} is not awaiting review` });
          return;
        }
        const skip = body?.skipRemaining ?? [];
        const ws = store.getWorkspace(run.workspaceId)!;
        // Skipped entries keep their schedule (no SM-2 update); mark in file? v1: no-op.
        void skip;
        void ws;
        store.setRunStatus(runId, "completed", { finishedAt: new Date().toISOString() });
        store.setParkedReason(runId, null);
        store.setParkedTier(runId, null);
        sendJson(res, 200, { completed: true, skipped: skip.length });
      },
    },
    {
      // Cancel (user stories 6-7): queued/parked → cancelled immediately;
      // running → cooperative abort at the stage boundary.
      method: "POST",
      pattern: "/runs/:id/cancel",
      handler: async (_req, res, params) => {
        let result: string;
        try {
          result = engine.cancelRun(Number(params.id));
        } catch (error) {
          sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (result === "not-cancellable") {
          sendJson(res, 409, { error: `run ${params.id} is already terminal` });
          return;
        }
        sendJson(res, result === "cancelled" ? 200 : 202, { cancelled: true, mode: result });
      },
    },
    {
      // Resume a parked run from its parked stage (user story 33).
      method: "POST",
      pattern: "/runs/:id/resume",
      handler: async (_req, res, params) => {
        try {
          engine.resumeRun(Number(params.id));
        } catch (error) {
          sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        sendJson(res, 202, { resumed: true, runId: Number(params.id) });
      },
    },
    {
      method: "GET",
      pattern: "/runs",
      handler: async (_req, res) => {
        sendJson(res, 200, { runs: store.listRuns().map(runSummary) });
      },
    },
    {
      // Answer the run's open ask gate (T5, user stories 14-17).
      method: "POST",
      pattern: "/runs/:id/ask",
      handler: async (req, res, params) => {
        const body = (await readJsonBody(req)) as { decision?: string; note?: string } | undefined;
        const decision = body?.decision;
        if (decision !== "approve" && decision !== "reject") {
          sendJson(res, 400, { error: "decision must be 'approve' or 'reject'" });
          return;
        }
        try {
          engine.answerAsk(Number(params.id), decision, body?.note ?? null);
        } catch (error) {
          sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const run = store.getRun(Number(params.id))!;
        sendJson(res, 202, { answered: true, status: run.status });
      },
    },
    {
      // Pending-review inbox: open ask gates across all runs (console 待审视图).
      method: "GET",
      pattern: "/pending",
      handler: async (_req, res) => {
        const pending = store
          .listRuns()
          .filter((r) => r.status === "parked")
          .flatMap((r) =>
            store
              .listAskGates(r.id)
              .filter((g) => g.status === "open")
              .map((gate) => ({
                gateId: gate.id,
                runId: r.id,
                flowName: r.flowName,
                stageIndex: gate.stageIndex,
                question: gate.question,
                recommended: gate.recommended,
                createdAt: gate.createdAt,
              })),
          );
        sendJson(res, 200, { pending });
      },
    },
    {
      method: "GET",
      pattern: "/runs/:id",
      handler: async (_req, res, params) => {
        const run = store.getRun(Number(params.id));
        if (!run) {
          sendJson(res, 404, { error: `run not found: ${params.id}` });
          return;
        }
        sendJson(res, 200, {
          ...runSummary(run),
          flowSnapshot: JSON.parse(run.flowSnapshot),
          inputs: JSON.parse(run.inputs),
          stages: store.listStageRuns(run.id),
          askGates: store.listAskGates(run.id),
          reviewRecords: store.listReviewRecords(run.id),
        });
      },
    },
  ];
}

function runSummary(run: RunRow) {
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    flowName: run.flowName,
    status: run.status,
    trigger: run.trigger,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    resumeCount: run.resumeCount,
    parkedReason: run.parkedReason,
    parkedTier: run.parkedTier,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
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

/**
 * Model settings (console): what this machine can run, and what each pack
 * runs on. The pack declares a default; this machine's choice lives in
 * <stateRoot>/pack-models.json and applies immediately (the next Run reads
 * it — a running Run keeps its snapshot).
 */
function modelRoutes(
  discover: () => DiscoveredPack[],
  overrides: Record<string, { provider?: string; model?: string; thinkingLevel?: string }>,
  stateRoot: string | undefined,
  catalog: (() => Promise<{ providers: unknown[] }>) | undefined,
): Route[] {
  return [
    {
      method: "GET",
      pattern: "/models",
      handler: async (_req, res) => {
        const providers = catalog ? await catalog() : { providers: [] };
        const packs: Record<string, unknown> = {};
        for (const pack of discover()) {
          const override = overrides[pack.manifest.name];
          packs[pack.manifest.name] = {
            provider: override?.provider ?? pack.manifest.provider ?? null,
            model: override?.model ?? pack.manifest.model ?? null,
            thinkingLevel: override?.thinkingLevel ?? pack.manifest.thinkingLevel ?? null,
            declared: {
              provider: pack.manifest.provider ?? null,
              model: pack.manifest.model ?? null,
              thinkingLevel: pack.manifest.thinkingLevel ?? null,
            },
          };
        }
        sendJson(res, 200, { ...providers, packs, thinkingLevels: THINKING_LEVELS });
      },
    },
    {
      // Save this machine's choice for a pack. Written to pack-models.json
      // (the machine's business stays on the machine) and applied at once.
      method: "POST",
      pattern: "/packs/:name/model",
      handler: async (req, res, params) => {
        const body = (await readJsonBody(req)) as
          | { provider?: string; model?: string; thinkingLevel?: string | null }
          | undefined;
        const provider = body?.provider?.trim();
        const model = body?.model?.trim();
        if (!provider || !model) {
          sendJson(res, 400, { error: "provider and model are required" });
          return;
        }
        const thinkingLevel = body?.thinkingLevel?.trim();
        if (thinkingLevel && !THINKING_LEVELS.includes(thinkingLevel as (typeof THINKING_LEVELS)[number])) {
          sendJson(res, 400, { error: `unknown thinking level: ${thinkingLevel}` });
          return;
        }
        const packName = params.name!;
        if (!discover().some((p) => p.manifest.name === packName)) {
          sendJson(res, 404, { error: `pack not found: ${packName}` });
          return;
        }
        overrides[packName] = {
          provider,
          model,
          ...(thinkingLevel ? { thinkingLevel } : {}),
        };
        if (stateRoot) {
          try {
            writePackModelOverrides(stateRoot, overrides);
          } catch (error) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
            return;
          }
        }
        sendJson(res, 200, { saved: true, pack: packName, ...overrides[packName] });
      },
    },
  ];
}

/** Persist the machine's per-pack model choices (merge, keep other packs). */
function writePackModelOverrides(
  stateRoot: string,
  overrides: Record<string, { provider?: string; model?: string; thinkingLevel?: string }>,
): void {
  const path = join(stateRoot, "pack-models.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }
  const merged = { ...existing, ...overrides };
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
}

/** Routes reachable without the shared token. */
const PUBLIC_PATHS = new Set(["/healthz"]);

async function handle(
  routes: Route[],
  auth: TokenAuth,
  req: IncomingMessage,
  res: ServerResponse,
  sse?: SseHub,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    // The console page shell at GET /: static HTML with no data. Every API
    // call (including SSE) still requires the shared token — the shell alone
    // leaks nothing, and browsers hitting the bare URL get a usable page.
    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
      sendConsole(res);
      return;
    }
    if (sse && url.pathname === "/events" && (req.method ?? "GET") === "GET") {
      // SSE is auth-protected like every other route (except healthz).
      if (!auth.check(req, res)) return;
      sse.addClient(req, res);
      return;
    }
    const isPublic = PUBLIC_PATHS.has(url.pathname);
    // Auth before 404: unauthenticated callers must not be able to enumerate
    // routes. Only the liveness probe is public.
    if (!isPublic && !auth.check(req, res)) return;
    const matched = matchRoute(routes, req.method ?? "GET", url.pathname);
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

function defaultPacksRoot(): string {
  // Vendored packs live at <monorepo>/packages/packs; resolve from this module
  // (src → daemon → packages → packs).
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../../packs");
}

function defaultStateRoot(): string {
  return join(process.env.HOME ?? "~", ".capstan");
}
