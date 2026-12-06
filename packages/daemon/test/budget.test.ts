import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dailyCapVerdict,
  dayKey,
  runBudgetVerdict,
  truncateForInjection,
  DEFAULT_BUDGET,
  type BudgetConfig,
} from "../src/budget.ts";

const cfg: BudgetConfig = { runTokenBudget: 1000, dailyRunCap: 3 };

test("run budget: under/over boundaries", () => {
  const table: Array<{ input: number; expect: string }> = [
    { input: 0, expect: "ok" },
    { input: 500, expect: "ok" },
    { input: 999, expect: "ok" },
    { input: 1000, expect: "overspent" },
    { input: 5000, expect: "overspent" },
  ];
  for (const row of table) {
    const verdict = runBudgetVerdict({ inputTokens: row.input, outputTokens: 0 }, cfg);
    assert.equal(verdict, row.expect, `input=${row.input}`);
  }
  // input+output combined counts.
  assert.equal(runBudgetVerdict({ inputTokens: 600, outputTokens: 400 }, cfg), "overspent");
});

test("daily cap: counts executed runs; reset next day is scheduler's job", () => {
  assert.equal(dailyCapVerdict(0, cfg), "allowed");
  assert.equal(dailyCapVerdict(2, cfg), "allowed");
  assert.equal(dailyCapVerdict(3, cfg), "capped");
  assert.equal(dailyCapVerdict(10, cfg), "capped");
});

test("dayKey formats local calendar day", () => {
  assert.equal(dayKey(new Date(2026, 11, 5)), "2026-12-05");
  assert.equal(dayKey(new Date(2026, 0, 1)), "2026-01-01");
});

test("truncateForInjection: short text untouched; long text cut with marker", () => {
  const short = "hello";
  assert.equal(truncateForInjection(short, 100), short);
  const long = "x".repeat(500);
  const cut = truncateForInjection(long, 100);
  assert.ok(cut.length <= 100, `cut length ${cut.length}`);
  assert.match(cut, /truncated/);
});

test("spec defaults: 500k tokens / 10 runs per day", () => {
  assert.equal(DEFAULT_BUDGET.runTokenBudget, 500_000);
  assert.equal(DEFAULT_BUDGET.dailyRunCap, 10);
});
