import type { FlowDefinition } from "./flow.ts";

/**
 * Schedule trigger (user story 20): cron-style expression + injectable clock.
 * Minimal 5-field cron (minute hour day-of-month month day-of-week); `*`,
 * numbers, and comma lists. Steps (star-slash-n) and ranges (a-b) are v2 — the
 * learning pack only needs simple daily schedules.
 */

export interface ScheduleOptions {
  cron: string;
  /** Called when the schedule fires (args: fire time). */
  onFire(now: Date): void;
  /** Injectable clock for tests; defaults to system now. */
  now?(): Date;
  /** Poll interval ms (default 30s; tests shorten). */
  pollMs?: number;
}

export class ScheduleTrigger {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly fields: number[][] | null;
  private readonly options: ScheduleOptions;

  constructor(options: ScheduleOptions) {
    this.options = options;
    this.fields = parseCron(options.cron);
    if (!this.fields) {
      throw new Error(`schedule: unsupported cron expression "${options.cron}"`);
    }
  }

  start(): void {
    const pollMs = this.options.pollMs ?? 30_000;
    this.timer = setInterval(() => this.tick(), pollMs);
    this.timer.unref?.();
  }

  private tick(): void {
    const now = this.options.now?.() ?? new Date();
    if (!this.fields) return;
    const [minutes, hours, dom, month, dow] = this.fields;
    const matches =
      minutes!.includes(now.getMinutes()) &&
      hours!.includes(now.getHours()) &&
      dom!.includes(now.getDate()) &&
      month!.includes(now.getMonth() + 1) &&
      dow!.includes(now.getDay());
    if (!matches) return;
    // Fire at most once per minute: remember the last fired minute.
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (this.lastFired === key) return;
    this.lastFired = key;
    this.options.onFire(now);
  }

  private lastFired: string | null = null;

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Parse "m h dom mon dow" into per-field number lists; null when unsupported. */
export function parseCron(expr: string): number[][] | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const ranges: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  const out: number[][] = [];
  for (const [i, part] of parts.entries()) {
    const [lo, hi] = ranges[i]!;
    if (part === "*") {
      out.push(range(lo, hi));
      continue;
    }
    if (!/^\d+(,\d+)*$/.test(part)) return null; // steps/ranges unsupported in v1
    const nums = part.split(",").map(Number);
    for (const n of nums) {
      if (n < lo || n > hi) return null;
    }
    out.push(nums);
  }
  return out;
}

function range(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}

/** Read the schedule trigger declared on a flow (absent = none). */
export function flowSchedule(flow: FlowDefinition): string | null {
  const triggers = flow.triggers as unknown as { schedule?: { cron?: string } };
  return triggers.schedule?.cron ?? null;
}
