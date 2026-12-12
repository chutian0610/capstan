import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
// AuthStorage is not re-exported from the package entry; deep path per vendored
// upstream tests.
import { AuthStorage } from "@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import { fauxAssistantMessage, registerFauxProvider, type FauxProviderRegistration } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import * as typebox from "typebox";
import { fetchWeb } from "./web-fetch.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { PiRunner, SessionEvent, SessionResult } from "./pi-runner.ts";

export interface RealPiRunnerOptions {
  /**
   * When set, sessions run against the scripted faux provider (zero real model
   * tokens) with these canned assistant responses, one per prompt. Sessions
   * whose Stage names a provider/model AND a key exists for it (providerKeys)
   * run against the real model instead — faux is the no-key fallback.
   */
  fauxResponses?: string[];
  /** Provider keys for real-provider sessions (per-Stage model/provider). */
  providerKeys?: import("./provider-keys.ts").ProviderKeys;
  /**
   * Custom OpenAI-compatible gateways not in pi's built-in catalog:
   * provider name → base URL. Key still comes from providerKeys (interpolated
   * as "$ENV" into the scratch models.json, never written in plaintext).
   */
  customGateways?: Record<string, string>;
  /**
   * Wall-clock limit for one session (default 5 min). A provider that stops
   * answering must not leave the Stage running forever: a hung session is
   * worse than a failed one, because nothing can cancel it — the engine only
   * checks cancellation at stage boundaries, and a hung session never reaches
   * one.
   */
  sessionTimeoutMs?: number;
}

/** Wall-clock ceiling for one model session. */
const DEFAULT_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

/** Thinking effort levels pi understands (the model clamps to its own). */
const THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Accept only levels pi knows; an unknown value is simply not set. */
function normalizeThinkingLevel(value: string | undefined): ModelThinkingLevel | undefined {
  return value && (THINKING_LEVELS as string[]).includes(value) ? (value as ModelThinkingLevel) : undefined;
}

interface ActiveSession {
  session: AgentSession;
  cleanup: () => Promise<void>;
}

/**
 * Real vendored-pi runner behind the T1 PiRunner seam. One fresh
 * createAgentSession per Stage (GLOSSARY: per-Stage 会话), in-memory session
 * state (capstan's SQLite is the sole authority), tool whitelist passed
 * physically to pi, and no skills/prompt-templates loading (Stage skills come
 * from the pack, injected as the system prompt).
 */
export class RealPiRunner implements PiRunner {
  private faux?: FauxProviderRegistration;
  private fauxIndex = 0;
  private readonly options: RealPiRunnerOptions;
  /** The session in flight — abortable when the engine cancels the run. */
  private active?: { abort(): Promise<void> };

  constructor(options: RealPiRunnerOptions = {}) {
    this.options = options;
  }

  async runSession(options: {
    systemPrompt: string;
    userMessage: string;
    allowedTools: string[];
    maxOutputTokens: number;
    workspaceRoot?: string;
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    askTool?: boolean;
  }): Promise<SessionResult> {
    const { session, cleanup } = await this.createSession({ ...options, maxOutputTokens: options.maxOutputTokens });
    this.active = session;
    try {
      const events: SessionEvent[] = [];
      const artifacts: Array<{ path: string; content: string }> = [];
      // write-tool args live on tool_execution_start; success on _end. Pair
      // them by toolCallId so only successful writes become artifacts.
      const pendingWrites = new Map<string, { path: string; content: string }>();
      // A failed model call must NOT read as success (the whole point of the
      // engine: the model's "I finished" is a claim, not a fact). pi reports
      // error/aborted as an assistant message with stopReason — we read it.
      let failure: string | null = null;
      let sawAssistant = false;
      let askQuestion: SessionResult["askQuestion"];
      session.subscribe((event: unknown) => {
        const mapped = mapSessionEvent(event);
        if (mapped) events.push(mapped);
        const e = event as { type?: string; message?: { role?: string; stopReason?: string; errorMessage?: string } };
        if (e.type === "message_end" && e.message?.role === "assistant") {
          sawAssistant = true;
          if (e.message.stopReason === "error" || e.message.stopReason === "aborted") {
            failure = e.message.errorMessage ?? `session ${e.message.stopReason}`;
          }
        }
        // T6: extract artifacts from write-tool calls (the session's file
        // production). Only whitelisted sessions even have write registered.
        collectWriteArgs(event, pendingWrites);
        const extracted = extractArtifact(event, options.workspaceRoot, pendingWrites);
        if (extracted) artifacts.push(extracted);
        // Structured ask (ticket #17): the model calls ask({question,
        // recommended}) when it needs a human decision. The model's own
        // question replaces the YML template at the gate.
        const ask = collectAskCall(event);
        if (ask) askQuestion = ask;
      });
      await promptWithTimeout(session, options.systemPrompt ? `${options.systemPrompt}\n\n${options.userMessage}` : options.userMessage, this.options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS);
      if (failure) throw new Error(`pi session failed: ${failure}`);
      if (!sawAssistant) throw new Error("pi session produced no assistant message");
      const finalText = session.getLastAssistantText?.() ?? extractFinalText(events);
      const usage = extractUsage(events);
      return {
        events,
        finalText,
        inputTokens: usage.input,
        outputTokens: usage.output,
        artifacts,
        ...(askQuestion ? { askQuestion } : {}),
      };
    } finally {
      this.active = undefined;
      await cleanup();
    }
  }

  /** Abort the session in flight (engine's cancel path). */
  abort(): void {
    void this.active?.abort().catch(() => {});
  }

  private async createSession(options: {
    systemPrompt: string;
    allowedTools: string[];
    workspaceRoot?: string;
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    askTool?: boolean;
    /** Hard output cap written into the model definition (pi reads Model.maxTokens). */
    maxOutputTokens?: number;
  }): Promise<ActiveSession> {
    // Scratch agentDir: pi requires one even with in-memory sessions; nothing
    // of ours persists there (state lives in capstan's SQLite).
    const agentDir = mkdtempSync(join(tmpdir(), "capstan-pi-"));

    // Real-provider path, two layers — both inside pi's official mechanisms:
    // 1. Builtin providers (zai, minimax-cn, …): the model comes from pi's
    //    static catalog (getBuiltinModel); the key is injected into an
    //    in-memory AuthStorage and never touches disk.
    // 2. Custom gateways (LAN OpenAI-compatible endpoints, ollama, …): declared
    //    in pi's models.json convention, written into the scratch agentDir with
    //    "$ENV_NAME" key interpolation — no plaintext key on disk, no private
    //    capstan protocol.
    // Anything else falls back to the scripted faux provider (zero real tokens),
    // the same path all existing tests take.
    const key = options.provider && options.model
      ? (this.options.providerKeys?.for(options.provider) ?? null)
      : null;
    // The leash is enforced at the MODEL level: pi takes the request cap
    // from Model.maxTokens, so the engine's budget is written into the model
    // definition — the model cannot produce past it (ticket #19).
    const maxTokens = options.maxOutputTokens ?? 16_384;
    // The built-in catalog is keyed by literal provider/model unions; a
    // runtime lookup needs a widened signature.
    const lookupBuiltin = getBuiltinModel as unknown as (provider: string, model: string) => Model<string> | undefined;
    const builtinModel = options.provider && options.model
      ? (lookupBuiltin(options.provider, options.model) ?? null)
      : null;
    const modelsJson = !builtinModel && options.provider && options.model && key
      ? customGatewayModelsJson(
          options.provider,
          options.model,
          key,
          this.options.customGateways?.[options.provider],
          maxTokens,
        )
      : null;
    if (modelsJson) writeFileSync(join(agentDir, "models.json"), modelsJson);

    const authStorage = AuthStorage.inMemory();
    let faux: FauxProviderRegistration | null = null;
    let model: Model<string>;
    if (builtinModel && key && options.provider) {
      await authStorage.modify(options.provider, async () => ({ type: "api_key", key }));
      model = { ...(builtinModel as unknown as Model<string>), maxTokens };
    } else if (modelsJson && options.provider && options.model) {
      // Custom gateway: pi resolves the provider from models.json (config
      // layer); the key interpolates from the environment at request time.
      // Placeholder here — replaced by the runtime-composed model below so
      // pi's defaults (contextWindow/maxTokens) apply.
      model = {
        id: options.model,
        name: options.model,
        api: "openai-completions",
        provider: options.provider,
        baseUrl: this.options.customGateways?.[options.provider] ?? "",
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens,
      } as unknown as Model<string>;
    } else {
      // Faux fallback (no provider/model named, or no key): scripted responses,
      // zero real tokens. Same fallback path as all existing tests. The faux
      // api is a global registration; the runtime also needs the provider
      // config (it is not in the built-in catalog).
      faux = registerFauxProvider();
      const responses = this.options.fauxResponses ?? [];
      const canned = responses.length > 0 ? responses[this.fauxIndex % responses.length]! : "ok";
      this.fauxIndex++;
      faux.setResponses([fauxAssistantMessage(canned)]);
      const fauxModel = faux.getModel();
      await authStorage.modify(fauxModel.provider, async () => ({ type: "api_key", key: "faux-key" }));
      model = fauxModel as unknown as Model<string>;
    }

    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      modelsPath: join(agentDir, "models.json"),
      // Static built-in catalog is complete (baseUrl/api/compat included);
      // skip the remote-catalog refresh so sessions work fully offline.
      refreshOnCreate: false,
    });
    if (faux) {
      const fauxModel = faux.getModel();
      modelRuntime.registerProvider(fauxModel.provider, {
        baseUrl: fauxModel.baseUrl,
        api: fauxModel.api,
        models: [
          {
            id: fauxModel.id,
            name: fauxModel.name,
            api: fauxModel.api,
            reasoning: fauxModel.reasoning,
            input: fauxModel.input,
            cost: fauxModel.cost,
            contextWindow: fauxModel.contextWindow,
            maxTokens: fauxModel.maxTokens,
            baseUrl: fauxModel.baseUrl,
          },
        ],
      });
    }
    if (modelsJson && options.provider) {
      // models.json providers load via ModelConfig; fetch the composed model
      // from the runtime so contextWindow/maxTokens defaults come from pi.
      const composed = modelRuntime.getModel(options.provider, options.model!);
      if (composed) model = composed as unknown as Model<string>;
    }

    // Stage skills come from the pack, not from pi's resource loading: disable
    // skills/prompt-templates/themes and inject the Stage skill as the system
    // prompt override (per-Stage 会话, user story 4-5).
    const resourceLoader = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      noExtensions: true,
      systemPromptOverride: () => options.systemPrompt,
    });
    await resourceLoader.reload();

    // Custom tools: `fetch` (T11) and `ask` (#17) are physically registered
    // only for stages that declare them — the boundary stays mechanical.
    const customTools: import("@earendil-works/pi-coding-agent").ToolDefinition[] = [];
    if (options.allowedTools.includes("fetch")) customTools.push(createFetchTool(options.workspaceRoot ?? agentDir));
    if (options.askTool) customTools.push(createAskTool());

    const { session } = await createAgentSession({
      cwd: options.workspaceRoot ?? agentDir,
      agentDir,
      model,
      modelRuntime,
      // Physical tool boundary (user story 5): only whitelisted tools
      // registered. The ask tool joins the whitelist when the stage declares
      // an ask gate — pi's `tools` list gates custom tools too.
      tools: options.askTool ? [...options.allowedTools, "ask"] : options.allowedTools,
      customTools,
      sessionManager: SessionManager.inMemory(agentDir),
      settingsManager: SettingsManager.inMemory(),
      resourceLoader,
      // Thinking effort (off…max); pi clamps it to the model's capability.
      ...(normalizeThinkingLevel(options.thinkingLevel)
        ? { thinkingLevel: normalizeThinkingLevel(options.thinkingLevel)! }
        : {}),
    });
    return {
      session,
      cleanup: async () => {
        faux?.unregister();
        session.dispose?.();
        await rmSync(agentDir, { recursive: true, force: true });
      },
    };
  }
}

/**
 * Run one prompt with a wall-clock limit. On timeout the session is aborted
 * and the timeout is thrown as a failure: the engine then records the stage
 * as failed (visible) instead of leaving it running forever (invisible).
 */
async function promptWithTimeout(
  session: { prompt(text: string): Promise<void>; abort(): Promise<void> },
  text: string,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted = false;
  // The prompt promise keeps living after the timeout wins the race; aborting
  // the session makes it reject — with nobody listening, that rejection would
  // surface as an unhandled rejection and take the whole daemon down.
  const prompt = session.prompt(text).catch((error: unknown) => {
    if (aborted) return; // our own abort — the timeout below reports it
    throw error;
  });
  try {
    await Promise.race([
      prompt,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          aborted = true;
          void session.abort().catch(() => {});
          reject(new Error(`pi session exceeded ${Math.round(timeoutMs / 1000)}s and was aborted`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The structured ask tool (ticket #17): the model calls it when a human
 * decision is needed. It performs nothing — calling it IS the question;
 * the runner reads the arguments from the tool-call event and surfaces
 * them as SessionResult.askQuestion (the gate's question, replacing the
 * YML template). Registered only for stages that declare an ask gate.
 */
function createAskTool(): import("@earendil-works/pi-coding-agent").ToolDefinition {
  const { Type } = typebox;
  return {
    name: "ask",
    label: "Ask the human",
    description:
      "Ask the human reviewer a decision question. Call this ONCE when the work needs human judgment. Provide the question and your recommended answer.",
    promptSnippet: "Ask the human reviewer a structured question with your recommendation",
    parameters: Type.Object({
      question: Type.String({ description: "The decision question, in the reader's language" }),
      recommended: Type.String({ description: "Your recommendation, e.g. approve / reject / a concrete choice" }),
    }),
    async execute(_toolCallId: string, params: { question: string; recommended?: string }) {
      return {
        isError: false,
        content: [{ type: "text" as const, text: "Question recorded — the run pauses for the human's answer." }],
      };
    },
  } as unknown as import("@earendil-works/pi-coding-agent").ToolDefinition;
}

/** The ask tool's arguments from a tool_execution_start event, if any. */
export function collectAskCall(event: unknown): { question: string; recommended: string | null } | null {
  const e = event as { type?: string; toolName?: string; args?: { question?: string; recommended?: string } };
  if (e.type !== "tool_execution_start" || e.toolName !== "ask") return null;
  const question = e.args?.question;
  if (typeof question !== "string" || question.length === 0) return null;
  const recommended = e.args?.recommended;
  return { question, recommended: typeof recommended === "string" && recommended.length > 0 ? recommended : null };
}

/**
 * pi models.json for a custom OpenAI-compatible gateway (the official
 * convention for LAN/ollama/vLLM endpoints — no capstan-private protocol).
 * The requested model is listed explicitly (a models.json provider only has
 * the models it declares). The key interpolates from the environment
 * (`$NAME`), so no plaintext secret lands on disk.
 */
function customGatewayModelsJson(provider: string, modelId: string, key: string, baseUrl?: string, maxTokens = 16_384): string {
  const envName = `CAPSTAN_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  process.env[envName] = key;
  return JSON.stringify(
    {
      providers: {
        [provider]: {
          name: provider,
          baseUrl,
          type: "api",
          api: "openai-completions",
          apiKey: `$${envName}`,
          authHeader: true,
          models: [{ id: modelId, name: modelId, reasoning: true, contextWindow: 200000, maxTokens }],
        },
      },
    },
    null,
    2,
  );
}

/**
 * TypeBox schema + execute for the fetch tool (web sources, user story 42).
 * Physically registered only for stages whose whitelist names `fetch`.
 */
function createFetchTool(_cwd: string): import("@earendil-works/pi-coding-agent").ToolDefinition {
  const { Type } = typebox;
  return {
    name: "fetch",
    label: "Fetch web page",
    description: "Fetch an https:// URL, return its readable text plus a snapshot hash for provenance.",
    promptSnippet: "Fetch web pages (https only) with snapshot hashes for citations",
    parameters: Type.Object({ url: Type.String({ description: "The https:// URL to fetch" }) }),
    async execute(_toolCallId: string, params: { url: string }) {
      try {
        const result = await fetchWeb(params.url);
        // Persist the captured snapshot: the commit gate verifies a web
        // entry's declared hash against THESE bytes (ticket #18 — without
        // the snapshot on disk, the hash is just the model's word).
        const snapshotDir = join(_cwd, ".snapshots");
        mkdirSync(snapshotDir, { recursive: true });
        writeFileSync(join(snapshotDir, result.snapshotHash), result.raw);
        return {
          isError: false,
          content: [
            {
              type: "text" as const,
              text: `url: ${result.url}\nsnapshot_hash: ${result.snapshotHash}\n\n${result.content.slice(0, 20_000)}`,
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `fetch failed: ${error instanceof Error ? error.message : String(error)}` }],
        };
      }
    },
  } as unknown as import("@earendil-works/pi-coding-agent").ToolDefinition;
}

function mapSessionEvent(event: unknown): SessionEvent | null {
  const e = event as { type?: string; message?: { role?: string; usage?: { input?: number; output?: number } } };
  if (e.type === "message_end" && e.message?.role === "assistant" && e.message.usage) {
    return { type: "usage", inputTokens: e.message.usage.input ?? 0, outputTokens: e.message.usage.output ?? 0 };
  }
  if (e.type === "agent_end") return { type: "session_end", reason: "completed" };
  return null;
}

/**
 * Extract a produced file from a successful write-tool execution. The write
 * args (path/content) arrive on `tool_execution_start`; the matching
 * `tool_execution_end` (paired by toolCallId) confirms success. Paths are
 * resolved against the workspace root; anything escaping it is ignored (the
 * write tool itself is cwd-confined, this is a second guard).
 */
function collectWriteArgs(
  event: unknown,
  pending: Map<string, { path: string; content: string }>,
): void {
  const e = event as { type?: string; toolCallId?: string; toolName?: string; args?: { path?: string; content?: string } };
  if (e.type !== "tool_execution_start" || e.toolName !== "write") return;
  const rel = e.args?.path;
  const content = e.args?.content;
  if (typeof e.toolCallId === "string" && typeof rel === "string" && typeof content === "string") {
    pending.set(e.toolCallId, { path: rel, content });
  }
}

function extractArtifact(
  event: unknown,
  workspaceRoot: string | undefined,
  pending: Map<string, { path: string; content: string }>,
): { path: string; content: string } | null {
  if (!workspaceRoot) return null;
  const e = event as { type?: string; toolCallId?: string; toolName?: string; isError?: boolean };
  if (e.type !== "tool_execution_end" || e.toolName !== "write" || e.isError) return null;
  const write = typeof e.toolCallId === "string" ? pending.get(e.toolCallId) : undefined;
  if (!write) return null;
  pending.delete(e.toolCallId!);
  const resolved = resolve(workspaceRoot, write.path);
  if (!resolved.startsWith(resolve(workspaceRoot) + sep)) return null;
  return { path: relative(workspaceRoot, resolved), content: write.content };
}

function extractFinalText(events: SessionEvent[]): string {
  let text = "";
  for (const event of events) {
    if (event.type === "message_delta" && event.role === "assistant") text += event.text;
  }
  return text;
}

function extractUsage(events: SessionEvent[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const event of events) {
    if (event.type === "usage") {
      input += event.inputTokens;
      output += event.outputTokens;
    }
  }
  return { input, output };
}
