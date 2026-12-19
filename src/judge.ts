import {
  scoreDelta,
  type JudgeConfig,
  type JudgeDecision,
  type JudgeObservation,
  type JudgeVerdict,
  type OptimizationDirection,
} from "./types.ts";

const VALID_VERDICTS: ReadonlySet<JudgeVerdict> = new Set([
  "continue",
  "stall_micro_tuning",
  "stall_plateau",
  "budget_exhausted",
]);

export interface JudgeBackend {
  evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision>;
}

/**
 * Find the best (highest-improving) finite score in a list of observations.
 */
function bestScoreIn(
  observations: JudgeObservation[],
  direction: OptimizationDirection,
): number | null {
  let best: number | null = null;
  for (const obs of observations) {
    if (!Number.isFinite(obs.score)) continue;
    if (best === null || scoreDelta(obs.score, best, direction) > 0) {
      best = obs.score;
    }
  }
  return best;
}

/**
 * Sanitize action summaries so the judge never receives multi-line reasoning or noisy tool artifacts.
 */
function sanitizeActionSummary(summary: string): string {
  const collapsed = summary.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (collapsed.length <= 160) return collapsed;
  return `${collapsed.slice(0, 157)}...`;
}

/**
 * Build a clean, context-free prompt for an independent LLM stall judge.
 * Strips worker chat history and tooling artifacts, exposing only metrics and edit structure.
 */
export function createJudgePrompt(
  observations: JudgeObservation[],
  direction: OptimizationDirection,
  config: JudgeConfig,
): string {
  let runningBest: number | null = null;
  const rows = observations.map((obs) => {
    const finite = Number.isFinite(obs.score);
    let deltaStr = "n/a";
    if (finite) {
      if (runningBest === null) {
        runningBest = obs.score;
        deltaStr = "0.000000 (baseline)";
      } else {
        const delta = scoreDelta(obs.score, runningBest, direction);
        deltaStr = `${delta >= 0 ? "+" : ""}${delta.toFixed(6)}`;
        if (delta > 0) runningBest = obs.score;
      }
    }
    const kind = obs.isStructuralChange ? "structural" : "micro";
    const scoreStr = finite ? String(obs.score) : "NaN";
    const summary = sanitizeActionSummary(obs.actionSummary);
    return `| ${obs.step} | ${scoreStr} | ${deltaStr} | ${obs.diffLines} | ${kind} | ${summary} |`;
  });

  return [
    "You are an independent stall judge for an iterative optimization worker.",
    "You have zero access to worker reasoning or chat history. Decide strictly from the metrics below.",
    "",
    `Optimization direction: ${direction} (positive delta = improvement)`,
    `Thresholds:`,
    `- minObservations: ${config.minObservations}`,
    `- patienceSteps: ${config.patienceSteps}`,
    `- minImprovementEpsilon: ${config.minImprovementEpsilon}`,
    `- microTuneRatioThreshold: ${config.microTuneRatioThreshold}`,
    "",
    "Observations:",
    "| step | score | delta_vs_best | diff_lines | change_type | action_summary |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "Rules:",
    `- Never wipe when observations count (${observations.length}) < minObservations (${config.minObservations}).`,
    "- Return 'stall_micro_tuning' if recent edits are predominantly non-structural micro-tuning AND score progress is stagnant.",
    "- Return 'stall_plateau' if the last patienceSteps observations show improvement <= minImprovementEpsilon.",
    "- Return 'budget_exhausted' only if progress is explicitly exhausted with no viable structural gain remaining.",
    "- Return 'continue' otherwise.",
    "",
    "Respond ONLY with a single JSON object matching:",
    '{"verdict":"continue"|"stall_micro_tuning"|"stall_plateau"|"budget_exhausted","reason":"<concise justification>","confidence":0.0}',
  ].join("\n");
}

/**
 * Deterministic, offline-safe heuristic stall judge implementing the Paradigm criteria.
 */
export class HeuristicStallJudge implements JudgeBackend {
  async evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision> {
    if (observations.length < config.minObservations) {
      return {
        verdict: "continue",
        reason: `Insufficient observations (${observations.length}/${config.minObservations}) to trigger wipe.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const windowSize = Math.max(1, config.patienceSteps);
    const recent = observations.slice(-windowSize);
    const prior = observations.slice(0, Math.max(0, observations.length - windowSize));

    const bestRecent = bestScoreIn(recent, direction);
    const firstRecent = recent[0];
    const referenceScore =
      prior.length > 0
        ? bestScoreIn(prior, direction)
        : firstRecent !== undefined && Number.isFinite(firstRecent.score)
          ? firstRecent.score
          : null;

    const recentImprovement =
      bestRecent !== null && referenceScore !== null
        ? scoreDelta(bestRecent, referenceScore, direction)
        : 0;
    const isStagnant = recentImprovement <= config.minImprovementEpsilon;

    const nonStructuralCount = recent.filter((obs) => !obs.isStructuralChange).length;
    const microTuneRatio = recent.length > 0 ? nonStructuralCount / recent.length : 0;

    if (microTuneRatio >= config.microTuneRatioThreshold && isStagnant) {
      return {
        verdict: "stall_micro_tuning",
        reason: `Micro-tuning ratio ${microTuneRatio.toFixed(2)} >= ${config.microTuneRatioThreshold.toFixed(2)} over last ${recent.length} steps with stagnant improvement (${recentImprovement.toFixed(6)} <= ${config.minImprovementEpsilon}).`,
        confidence: Math.min(1, 0.7 + 0.3 * microTuneRatio),
        shouldWipe: true,
      };
    }

    if (recent.length >= windowSize && isStagnant) {
      return {
        verdict: "stall_plateau",
        reason: `Score plateau detected over last ${recent.length} steps (improvement ${recentImprovement.toFixed(6)} <= ${config.minImprovementEpsilon}).`,
        confidence: 0.85,
        shouldWipe: true,
      };
    }

    return {
      verdict: "continue",
      reason: `Progress active over last ${recent.length} steps (improvement ${recentImprovement.toFixed(6)}, micro-tune ratio ${microTuneRatio.toFixed(2)}).`,
      confidence: 0.8,
      shouldWipe: false,
    };
  }
}

/**
 * Extract all balanced top-level `{...}` object candidates from arbitrary text,
 * respecting JSON string literals and backslash escapes.
 */
function extractBalancedObjects(text: string): Array<{ text: string; endIndex: number }> {
  const candidates: Array<{ text: string; endIndex: number }> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      if (depth > 0) inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          candidates.push({ text: text.slice(start, i + 1), endIndex: i + 1 });
          start = -1;
        }
      }
    }
  }

  return candidates;
}

/**
 * Validate a parsed JSON value as a JudgeDecision payload.
 */
function validateDecisionPayload(parsed: unknown): JudgeDecision | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const verdict = obj.verdict;
  const reason = obj.reason;
  const confidence = obj.confidence;

  if (typeof verdict !== "string" || !VALID_VERDICTS.has(verdict as JudgeVerdict)) {
    return null;
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    return null;
  }
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
    return null;
  }

  const typedVerdict = verdict as JudgeVerdict;
  return {
    verdict: typedVerdict,
    reason: reason.trim(),
    confidence: Math.max(0, Math.min(1, confidence)),
    shouldWipe: typedVerdict !== "continue",
  };
}

/**
 * Extract and validate a JudgeDecision JSON payload from raw model output.
 * Collects all fenced JSON blocks and balanced `{...}` object candidates from prose,
 * returning the last candidate (by end position) that passes schema validation.
 */
function parseModelVerdict(raw: string): JudgeDecision | null {
  const candidates: Array<{ text: string; endIndex: number }> = [];

  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1];
    const startIndex = match.index;
    if (inner !== undefined && startIndex !== undefined) {
      candidates.push({
        text: inner.trim(),
        endIndex: startIndex + match[0].length,
      });
    }
  }

  for (const objCandidate of extractBalancedObjects(raw)) {
    candidates.push(objCandidate);
  }

  candidates.sort((a, b) => a.endIndex - b.endIndex);

  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i];
    if (candidate === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(candidate.text);
      const validated = validateDecisionPayload(parsed);
      if (validated !== null) return validated;
    } catch {
      // Ignore invalid JSON candidate and continue checking earlier candidates.
    }
  }

  return null;
}

/**
 * Independent LLM judge adapter that operates with zero worker chat history.
 * Automatically falls back to HeuristicStallJudge on invocation failure or malformed JSON.
 */
export class ModelStallJudge implements JudgeBackend {
  private readonly invokeModel: (prompt: string) => Promise<string>;
  private readonly fallback: JudgeBackend;

  constructor(
    invokeModel: (prompt: string) => Promise<string>,
    fallback: JudgeBackend = new HeuristicStallJudge(),
  ) {
    this.invokeModel = invokeModel;
    this.fallback = fallback;
  }

  async evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision> {
    if (observations.length < config.minObservations) {
      return {
        verdict: "continue",
        reason: `Insufficient observations (${observations.length}/${config.minObservations}) to trigger wipe.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const prompt = createJudgePrompt(observations, direction, config);
    try {
      const response = await this.invokeModel(prompt);
      const parsed = parseModelVerdict(response);
      if (parsed) return parsed;
    } catch {
      // Fall through to deterministic heuristic fallback.
    }

    return this.fallback.evaluate(observations, config, direction);
  }
}
