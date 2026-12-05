import type { PiRunner, SessionOptions, SessionResult } from "./pi-runner.ts";
import type { Route } from "./router.ts";
import { readJsonBody, sendJson } from "./router.ts";

/**
 * Debug surface for T1: proves a Pi session can be driven end-to-end through the
 * daemon with the fake runner — JSONL in, full event round-trip out. Not part of
 * the console contract; T3+ replaces the runner behind PiRunner, this endpoint stays.
 */
export function debugRoutes(runner: PiRunner): Route[] {
  return [
    {
      method: "POST",
      pattern: "/debug/pi-session",
      handler: async (req, res) => {
        const body = (await readJsonBody(req)) as Partial<SessionOptions> | undefined;
        const options: SessionOptions = {
          systemPrompt: body?.systemPrompt ?? "",
          userMessage: body?.userMessage ?? "",
          allowedTools: body?.allowedTools ?? [],
          maxOutputTokens: body?.maxOutputTokens ?? 4096,
        };
        let result: SessionResult;
        try {
          result = await runner.runSession(options);
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        sendJson(res, 200, {
          events: result.events,
          finalText: result.finalText,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        });
      },
    },
  ];
}
