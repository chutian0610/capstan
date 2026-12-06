import type { PiRunner, SessionEvent, SessionOptions, SessionResult } from "./pi-runner.ts";
import { parseJsonl } from "./pi-runner.ts";

export interface ScriptedScenario {
  /** Raw JSONL to replay as session events, one JSON object per line. */
  jsonl: string;
}

/**
 * Scripted JSONL session runner — zero real model tokens (spec §10). Tests script
 * a scenario; the runner replays its events verbatim as the session result.
 */
export class FakePiRunner implements PiRunner {
  private readonly queue: ScriptedScenario[];

  constructor(scenarios: ScriptedScenario[] = []) {
    this.queue = [...scenarios];
  }

  /** Push more scripted scenarios after construction (multi-phase tests). */
  addScenarios(scenarios: ScriptedScenario[]): void {
    this.queue.push(...scenarios);
  }

  async runSession(options: SessionOptions): Promise<SessionResult> {
    const scenario = this.queue.shift();
    if (!scenario) {
      throw new Error("FakePiRunner: no scripted scenario left (test bug)");
    }
    const events = parseJsonl(scenario.jsonl);
    let inputTokens = 0;
    let outputTokens = 0;
    let finalText = "";
    const artifacts: Array<{ path: string; content: string }> = [];
    let askQuestion: SessionResult["askQuestion"];
    for (const event of events as SessionEvent[]) {
      if (event.type === "usage") {
        inputTokens += event.inputTokens;
        outputTokens += event.outputTokens;
      } else if (event.type === "message_delta" && event.role === "assistant") {
        finalText += event.text;
      } else if (event.type === "artifact") {
        artifacts.push({ path: event.path, content: event.content });
      } else if (event.type === "ask") {
        askQuestion = { question: event.question, recommended: event.recommended };
      }
    }
    void options; // The fake ignores prompts; the real runner (T3+) will not.
    return { events, finalText, inputTokens, outputTokens, artifacts, ...(askQuestion ? { askQuestion } : {}) };
  }
}
