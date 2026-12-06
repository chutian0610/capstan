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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiRunner, SessionEvent, SessionResult } from "./pi-runner.ts";

export interface RealPiRunnerOptions {
  /**
   * When set, sessions run against the scripted faux provider (zero real model
   * tokens) with these canned assistant responses, one per prompt. Real
   * providers (GLM/MiniMax/local) arrive with T8's model wiring; the session
   * plumbing below is identical.
   */
  fauxResponses?: string[];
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

  async runSession(options: { systemPrompt: string; userMessage: string; allowedTools: string[]; maxOutputTokens: number }): Promise<SessionResult> {
    const { session, cleanup } = await this.createSession(options);
    try {
      const events: SessionEvent[] = [];
      session.subscribe((event: unknown) => {
        const mapped = mapSessionEvent(event);
        if (mapped) events.push(mapped);
      });
      await session.prompt(options.systemPrompt ? `${options.systemPrompt}\n\n${options.userMessage}` : options.userMessage);
      const finalText = session.getLastAssistantText?.() ?? extractFinalText(events);
      const usage = extractUsage(events);
      // Artifact extraction from real tool calls lands with the write tool in
      // T6; sessions without file tools legitimately produce none.
      return { events, finalText, inputTokens: usage.input, outputTokens: usage.output, artifacts: [] };
    } finally {
      await cleanup();
    }
  }

  private async createSession(options: { systemPrompt: string; allowedTools: string[] }): Promise<ActiveSession> {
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

    const { session } = await createAgentSession({
      cwd: agentDir,
      agentDir,
      model,
      modelRuntime,
      // Physical tool boundary (user story 5): only whitelisted tools registered.
      tools: options.allowedTools,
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

function mapSessionEvent(event: unknown): SessionEvent | null {
  const e = event as { type?: string; message?: { role?: string; usage?: { input?: number; output?: number } } };
  if (e.type === "message_end" && e.message?.role === "assistant" && e.message.usage) {
    return { type: "usage", inputTokens: e.message.usage.input ?? 0, outputTokens: e.message.usage.output ?? 0 };
  }
  if (e.type === "agent_end") return { type: "session_end", reason: "completed" };
  return null;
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
