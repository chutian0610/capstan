import { Type } from "typebox";
import { Value } from "typebox/value";

/**
 * Gate policies — pure decision functions (spec §10: 辅助测试缝, table-driven
 * unit tests). They see only verdict inputs and return verdicts; the engine
 * acts on them. No I/O, no clock, no store.
 */

export type ArtifactSchema = ReturnType<typeof Type.Object>;

/** A produced artifact as handed to the artifacts gate. */
export interface ArtifactCandidate {
  /** Relative path within the workspace (asset dirs). */
  path: string;
  content: string;
}

export type GateVerdict =
  | { decision: "pass" }
  | { decision: "retryable-fail"; reason: string }
  | { decision: "parked-fail"; reason: string };

export interface ArtifactsGateConfig {
  /** Asset dirs (relative to workspace root) the stage must produce into. */
  expectedDirs?: string[];
  /** Optional schema each artifact's JSON frontmatter/body must satisfy. */
  schema?: ArtifactSchema;
  /** When true, at least one artifact must be produced. Default true. */
  requireNonEmpty?: boolean;
}

/**
 * The artifacts gate (user story 13): existence + schema. Missing artifacts
 * and schema violations are retryable — the next session may produce them.
 */
export function artifactsGate(candidates: ArtifactCandidate[], config: ArtifactsGateConfig): GateVerdict {
  const requireNonEmpty = config.requireNonEmpty ?? true;
  if (requireNonEmpty && candidates.length === 0) {
    return { decision: "retryable-fail", reason: "no artifacts produced" };
  }
  if (config.expectedDirs && config.expectedDirs.length > 0) {
    const outside = candidates.filter((c) => !config.expectedDirs!.some((dir) => c.path === dir || c.path.startsWith(`${dir}/`)));
    if (outside.length > 0) {
      return {
        decision: "retryable-fail",
        reason: `artifacts outside expected dirs: ${outside.map((c) => c.path).join(", ")}`,
      };
    }
  }
  if (config.schema) {
    for (const candidate of candidates) {
      const parsed = tryParseArtifact(candidate.content);
      if (!parsed.ok) {
        return { decision: "retryable-fail", reason: `${candidate.path}: ${parsed.error}` };
      }
      if (!Value.Check(config.schema, parsed.value)) {
        const first = [...Value.Errors(config.schema, parsed.value)][0];
        return { decision: "retryable-fail", reason: `${candidate.path}: ${first?.message ?? "schema mismatch"}` };
      }
    }
  }
  return { decision: "pass" };
}

function tryParseArtifact(content: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(content) };
  } catch {
    return { ok: false, error: "artifact is not valid JSON (schema-gated artifacts are JSON documents)" };
  }
}

/**
 * Retry policy (user story 34): bounded stage-level retries, then Parked.
 * Pure function of attempt count and limit.
 */
export function retryDecision(attempt: number, maxRetries: number): GateVerdict {
  if (attempt <= maxRetries) return { decision: "retryable-fail", reason: `attempt ${attempt} of ${maxRetries + 1}` };
  return { decision: "parked-fail", reason: `stage failed after ${maxRetries + 1} attempts` };
}
