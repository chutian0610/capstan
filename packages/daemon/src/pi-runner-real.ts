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
import type { Model } from "@earendil-works/pi-ai";
import * as typebox from "typebox";
import { fetchWeb } from "./web-fetch.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { PiRunner, SessionEvent, SessionResult } from "./pi-runner.ts";

export interface RealPiRunnerOptions {
  /**
   * When set, sessions run against the scripted faux provider (zero real model
   * tokens) with these canned assistant responses, one per prompt. Real
   * providers come from providerKeys below (per-Stage provider/model, T11).
   */
  fauxResponses?: string[];
  /** Provider keys for real-provider sessions (per-Stage model/provider). */
  providerKeys?: import("./provider-keys.ts").ProviderKeys;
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
  }): Promise<SessionResult> {
    const { session, cleanup } = await this.createSession(options);
    try {
      const events: SessionEvent[] = [];
      const artifacts: Array<{ path: string; content: string }> = [];
      session.subscribe((event: unknown) => {
        const mapped = mapSessionEvent(event);
        if (mapped) events.push(mapped);
        // T6: extract artifacts from write-tool calls (the session's file
        // production). Only whitelisted sessions even have write registered.
        const extracted = extractArtifact(event, options.workspaceRoot);
        if (extracted) artifacts.push(extracted);
      });
      await session.prompt(options.systemPrompt ? `${options.systemPrompt}\n\n${options.userMessage}` : options.userMessage);
      const finalText = session.getLastAssistantText?.() ?? extractFinalText(events);
      const usage = extractUsage(events);
      return { events, finalText, inputTokens: usage.input, outputTokens: usage.output, artifacts };
    } finally {
      await cleanup();
    }
  }

  private async createSession(options: {
    systemPrompt: string;
    allowedTools: string[];
    workspaceRoot?: string;
    provider?: string;
    model?: string;
  }): Promise<ActiveSession> {
    // Scratch agentDir: pi requires one even with in-memory sessions; nothing
    // of ours persists there (state lives in capstan's SQLite).
    const agentDir = mkdtempSync(join(tmpdir(), "capstan-pi-"));
    const faux = registerFauxProvider();
    const responses = this.options.fauxResponses ?? [];
    const canned = responses.length > 0 ? responses[this.fauxIndex % responses.length]! : "ok";
    this.fauxIndex++;
    faux.setResponses([fauxAssistantMessage(canned)]);

    const authStorage = AuthStorage.inMemory();
    await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      modelsPath: join(agentDir, "models.json"),
    });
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
    const model = fauxModel as unknown as Model<string>;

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

    // Custom tools (T11): `fetch` is physically registered only for stages
    // that whitelist it — the boundary stays mechanical.
    const customTools = options.allowedTools.includes("fetch")
      ? [createFetchTool(options.workspaceRoot ?? agentDir)]
      : [];

    const { session } = await createAgentSession({
      cwd: options.workspaceRoot ?? agentDir,
      agentDir,
      model,
      modelRuntime,
      // Physical tool boundary (user story 5): only whitelisted tools registered.
      tools: options.allowedTools,
      customTools,
      sessionManager: SessionManager.inMemory(agentDir),
      settingsManager: SettingsManager.inMemory(),
      resourceLoader,
    });
    return {
      session,
      cleanup: async () => {
        faux.unregister();
        session.dispose?.();
        await rmSync(agentDir, { recursive: true, force: true });
      },
    };
  }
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
 * Extract a produced file from a successful write-tool execution. Paths are
 * resolved against the workspace root; anything escaping it is ignored (the
 * write tool itself is cwd-confined, this is a second guard).
 */
function extractArtifact(event: unknown, workspaceRoot?: string): { path: string; content: string } | null {
  if (!workspaceRoot) return null;
  const e = event as { type?: string; toolName?: string; isError?: boolean; args?: { path?: string; content?: string } };
  if (e.type !== "tool_execution_end" || e.toolName !== "write" || e.isError) return null;
  const rel = e.args?.path;
  const content = e.args?.content;
  if (typeof rel !== "string" || typeof content !== "string") return null;
  const resolved = resolve(workspaceRoot, rel);
  if (!resolved.startsWith(resolve(workspaceRoot) + sep)) return null;
  return { path: relative(workspaceRoot, resolved), content };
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
