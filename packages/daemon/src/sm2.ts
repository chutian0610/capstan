/**
 * SM-2 spaced repetition (user stories 43-46) — pure functions.
 * Self-graded three tiers (记得/模糊/忘了) drive the interval; zero model
 * cost, deterministic judgement (review scoring stays human in v1).
 */

export type Grade = "remembered" | "fuzzy" | "forgot";

export interface ReviewState {
  /** Current interval in days (0 = never reviewed / new). */
  intervalDays: number;
  /** SM-2 easiness factor (2.5 default). */
  ease: number;
  /** Consecutive successful recalls at the current interval. */
  streak: number;
}

export const NEW_CARD: ReviewState = { intervalDays: 0, ease: 2.5, streak: 0 };

export interface ReviewOutcome extends ReviewState {
  /** Days until the entry is due again. */
  dueInDays: number;
}

/** Grade SM-2 update: quality mapping remembered=5, fuzzy=3, forgot=1. */
export function applyGrade(state: ReviewState, grade: Grade): ReviewOutcome {
  const quality = grade === "remembered" ? 5 : grade === "fuzzy" ? 3 : 1;
  let { intervalDays, ease, streak } = state;
  // EF adjustment per SM-2: EF' = EF + (0.1 - (5-q) * (0.08 + (5-q) * 0.02)), min 1.3.
  ease = Math.max(1.3, ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)));
  if (grade === "forgot") {
    // Lapse: relearn tomorrow, repetition sequence restarts.
    streak = 0;
    intervalDays = 1;
  } else if (grade === "fuzzy") {
    // Anki-style hard: keep the current interval (+0 days) but drop ease —
    // the card comes back at roughly the same time; the lapse already cost ease.
    streak = 0;
    intervalDays = intervalDays === 0 ? 1 : Math.min(intervalDays, Math.max(1, Math.round(intervalDays * 1.2)));
  } else {
    streak += 1;
    intervalDays = streak === 1 ? 1 : streak === 2 ? 6 : Math.round(intervalDays * ease);
  }
  return { intervalDays, ease, streak, dueInDays: intervalDays };
}

/** Frontmatter fields written back into the entry (goes to git via commit gate, ADR-0003). */
export function frontmatterFor(
  outcome: ReviewState,
  now: Date,
): { due: string; intervalDays: number; ease: string } {
  const due = new Date(now.getTime() + outcome.intervalDays * 86_400_000);
  // Local calendar date (toISOString would shift days across timezones).
  const local = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
  return {
    due: local,
    intervalDays: outcome.intervalDays,
    ease: outcome.ease.toFixed(2),
  };
}

/** Parse existing review frontmatter (absent fields = new card). */
export function parseReviewFrontmatter(frontmatter: Record<string, unknown>): ReviewState {
  return {
    intervalDays: typeof frontmatter.intervalDays === "number" ? frontmatter.intervalDays : 0,
    ease: typeof frontmatter.ease === "number" ? frontmatter.ease : 2.5,
    streak: typeof frontmatter.streak === "number" ? frontmatter.streak : 0,
  };
}
