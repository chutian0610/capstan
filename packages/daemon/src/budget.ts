/**
 * Budget leash (缰绳, user stories 29-33) — pure decision functions.
 * Two tiers with different recovery semantics:
 * - Per-run token budget exceeded → Parked, needs a human (config error or
 *   runaway loop; auto-resume would burn money).
 * - Daily run cap reached → automatic triggers refused for the rest of the
 *   day; the scheduler naturally recovers next day. No human needed.
 */

export interface BudgetConfig {
  /** Token ceiling per Run (spec default 500k). */
  runTokenBudget: number;
  /** Max Runs per workflow per day (spec default 10). */
  dailyRunCap: number;
}

export const DEFAULT_BUDGET: BudgetConfig = {
  runTokenBudget: 500_000,
  dailyRunCap: 10,
};

/** Tokens consumed so far by a run (run-level cumulative, across resumes). */
export type SpentTokens = { inputTokens: number; outputTokens: number };

/** Per-run check: has this run burned through its budget? */
export function runBudgetVerdict(spent: SpentTokens, config: BudgetConfig): "ok" | "overspent" {
  return spent.inputTokens + spent.outputTokens >= config.runTokenBudget ? "overspent" : "ok";
}

/**
 * Daily-cap check: may another run of this workflow start today?
 * `runsToday` counts runs that actually EXECUTED today (parked ones don't
 * count — user story 12/32: the cap measures execution, not queue length).
 * `now` is injectable for tests (clock).
 */
export function dailyCapVerdict(runsExecutedToday: number, config: BudgetConfig): "allowed" | "capped" {
  return runsExecutedToday >= config.dailyRunCap ? "capped" : "allowed";
}

/**
 * Context-injection truncation (user story 5's budget note + spec §5): when
 * injecting upstream artifacts/gate answers into the next session, respect a
 * character budget; truncate with a marker rather than dropping silently.
 */
export function truncateForInjection(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n\n[…truncated ${text.length - maxChars + 20} chars, budget ${maxChars}]`;
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}

/** Local calendar day key (daemon-local timezone; tests inject dates). */
export function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
