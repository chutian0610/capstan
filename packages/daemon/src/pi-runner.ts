/**
 * JSONL session events — the shape both the real vendored-pi runner (T3+) and the
 * fake runner speak. One JSON object per line.
 */
export type SessionEvent =
  | { type: "message_start"; role: "user" | "assistant" }
  | { type: "message_delta"; role: "user" | "assistant"; text: string }
  | { type: "message_end"; role: "user" | "assistant" }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: unknown }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  /** The session produced a file artifact (workspace-relative path). */
  | { type: "artifact"; path: string; content: string }
  /** The session raised an ask-gate question (T5: structured, engine-parked). */
  | { type: "ask"; question: string; recommended: string | null }
  | { type: "session_end"; reason: "completed" | "aborted" | "error"; error?: string };

export interface SessionOptions {
  /** The Stage's skill/system prompt. */
  systemPrompt: string;
  /** Injected upstream artifacts and gate answers, already rendered. */
  userMessage: string;
  /** Physical tool boundary: only these tool names are registered. */
  allowedTools: string[];
  /** Budget leash in tokens; the runner must respect it (T8 enforces hard). */
  maxOutputTokens: number;
  /** Workspace root: anchors tool cwd and artifact extraction (T6). */
  workspaceRoot?: string;
  /** Thinking effort for this session (off…max); the model clamps it. */
  thinkingLevel?: string;
  /**
   * Register the structured `ask` tool for this session (the stage has an
   * ask gate). The model calls ask({question, recommended}) when it needs a
   * human decision; the runner surfaces it as SessionResult.askQuestion.
   * Without it the gate falls back to the YML template question.
   */
  askTool?: boolean;
}

export interface SessionResult {
  events: SessionEvent[];
  finalText: string;
  inputTokens: number;
  outputTokens: number;
  /** Files the session produced (extracted from artifact events / tool calls). */
  artifacts: Array<{ path: string; content: string }>;
  /**
   * Structured ask-gate question produced by the session (T5). Absent when the
   * session didn't raise one; the engine then falls back to the YML question
   * template.
   */
  askQuestion?: { question: string; recommended: string | null };
}

/**
 * The seam under the daemon's HTTP surface. The fake runner replays scripted JSONL;
 * the real vendored-pi runner arrives in T3 behind this same interface.
 */
export interface PiRunner {
  runSession(options: SessionOptions): Promise<SessionResult>;
  /**
   * Abort the session in flight, if any. The engine calls this when a run is
   * cancelled: a cooperative flag alone only takes effect at stage
   * boundaries, and a session that never returns never reaches one.
   */
  abort?(): void;
}

export function parseJsonl(raw: string): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    events.push(JSON.parse(trimmed) as SessionEvent);
  }
  return events;
}
