import type { JudgeBackend } from "./judge.ts";
import {
  scoreDelta,
  type JudgeConfig,
  type JudgeDecision,
  type JudgeObservation,
  type OptimizationDirection,
} from "./types.ts";

/**
 * Compute the 1-indexed Luby universal restart sequence value:
 * `1, 1, 2, 1, 1, 2, 4, 1, 1, 2, 1, 1, 2, 4, 8, ...`
 *
 * Strictly returns a power of 2 in O(log n) time and O(1) space.
 * Reference: Luby, Sinclair & Zuckerman (1993).
 */
export function lubySequenceValue(index: number): number {
  if (!Number.isSafeInteger(index) || index < 1) {
    throw new RangeError(`Luby sequence index must be a positive safe integer, got ${index}.`);
  }

  let i = index;
  while (true) {
    // Find the smallest k >= 1 such that (2^k - 1) >= i without 32-bit bitwise overflow.
    let size = 1; // 2^k - 1 for k = 1
    while (size < i) {
      size = size * 2 + 1;
    }
    if (i === size) {
      return (size + 1) / 2; // 2^(k - 1)
    }
    i -= (size - 1) / 2; // i - 2^(k - 1) + 1
  }
}

/**
 * Compute the USD budget for a 0-indexed leg using the Luby restart sequence,
 * capped at `maxBudgetUsd`.
 */
export function computeLubyLegBudget(
  legIndex: number,
  baseBudgetUsd: number,
  maxBudgetUsd: number,
): number {
  if (!Number.isSafeInteger(legIndex) || legIndex < 0 || !Number.isSafeInteger(legIndex + 1)) {
    throw new RangeError(`legIndex must be a non-negative safe integer < MAX_SAFE_INTEGER, got ${legIndex}.`);
  }
  if (!Number.isFinite(baseBudgetUsd) || baseBudgetUsd < 0) {
    throw new RangeError(`baseBudgetUsd must be a non-negative finite number, got ${baseBudgetUsd}.`);
  }
  if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0) {
    throw new RangeError(`maxBudgetUsd must be a non-negative finite number, got ${maxBudgetUsd}.`);
  }

  const multiplier = lubySequenceValue(legIndex + 1);
  return Math.min(baseBudgetUsd * multiplier, maxBudgetUsd);
}

/**
 * Compute the timeout in milliseconds for a 0-indexed leg using the Luby restart sequence,
 * capped at `maxTimeoutMs`.
 */
export function computeLubyLegTimeout(
  legIndex: number,
  baseTimeoutMs: number,
  maxTimeoutMs: number,
): number {
  if (!Number.isSafeInteger(legIndex) || legIndex < 0 || !Number.isSafeInteger(legIndex + 1)) {
    throw new RangeError(`legIndex must be a non-negative safe integer < MAX_SAFE_INTEGER, got ${legIndex}.`);
  }
  if (!Number.isFinite(baseTimeoutMs) || baseTimeoutMs < 0) {
    throw new RangeError(`baseTimeoutMs must be a non-negative finite number, got ${baseTimeoutMs}.`);
  }
  if (!Number.isFinite(maxTimeoutMs) || maxTimeoutMs < 0) {
    throw new RangeError(`maxTimeoutMs must be a non-negative finite number, got ${maxTimeoutMs}.`);
  }

  const multiplier = lubySequenceValue(legIndex + 1);
  return Math.min(baseTimeoutMs * multiplier, maxTimeoutMs);
}

export interface DualEmaConfig {
  /** Smoothing factor for the fast EMA (0 < fastAlpha <= 1). Defaults to `0.35`. */
  fastAlpha?: number;
  /** Smoothing factor for the slow EMA (0 < slowAlpha <= 1). Defaults to `0.08`. */
  slowAlpha?: number;
  /** Collapse threshold: fastGainEma <= gainCollapseRatio * slowGainEma. Defaults to `0.25`. */
  gainCollapseRatio?: number;
  /** Edit-shrinkage threshold: fastDiffEma <= diffShrinkRatio * slowDiffEma. Defaults to `0.20`. */
  diffShrinkRatio?: number;
  /** Minimum total observations before a wipe can be triggered. Defaults to `4`. */
  minObservations?: number;
}

export const DEFAULT_DUAL_EMA_CONFIG: Readonly<Required<DualEmaConfig>> = {
  fastAlpha: 0.35,
  slowAlpha: 0.08,
  gainCollapseRatio: 0.25,
  diffShrinkRatio: 0.20,
  minObservations: 4,
};

export interface DualEmaMetrics {
  finiteScoreCount: number;
  gainStepCount: number;
  fastGainEma: number | null;
  slowGainEma: number | null;
  fastDiffEma: number | null;
  slowDiffEma: number | null;
  bestScore: number | null;
  gainCollapsed: boolean;
  diffShrunk: boolean;
  hasRecentStructuralBreakthrough: boolean;
}

function resolveDualEmaConfig(overrides?: DualEmaConfig): Required<DualEmaConfig> {
  const fastAlpha = overrides?.fastAlpha ?? DEFAULT_DUAL_EMA_CONFIG.fastAlpha;
  const slowAlpha = overrides?.slowAlpha ?? DEFAULT_DUAL_EMA_CONFIG.slowAlpha;
  const gainCollapseRatio = overrides?.gainCollapseRatio ?? DEFAULT_DUAL_EMA_CONFIG.gainCollapseRatio;
  const diffShrinkRatio = overrides?.diffShrinkRatio ?? DEFAULT_DUAL_EMA_CONFIG.diffShrinkRatio;
  const minObservations = overrides?.minObservations ?? DEFAULT_DUAL_EMA_CONFIG.minObservations;

  if (!Number.isFinite(fastAlpha) || fastAlpha <= 0 || fastAlpha > 1) {
    throw new RangeError(`fastAlpha must be in (0, 1], got ${fastAlpha}.`);
  }
  if (!Number.isFinite(slowAlpha) || slowAlpha <= 0 || slowAlpha > 1) {
    throw new RangeError(`slowAlpha must be in (0, 1], got ${slowAlpha}.`);
  }
  if (!Number.isFinite(gainCollapseRatio) || gainCollapseRatio < 0) {
    throw new RangeError(`gainCollapseRatio must be a non-negative finite number, got ${gainCollapseRatio}.`);
  }
  if (!Number.isFinite(diffShrinkRatio) || diffShrinkRatio < 0) {
    throw new RangeError(`diffShrinkRatio must be a non-negative finite number, got ${diffShrinkRatio}.`);
  }
  if (!Number.isSafeInteger(minObservations) || minObservations < 1) {
    throw new RangeError(`minObservations must be a positive safe integer, got ${minObservations}.`);
  }

  return {
    fastAlpha,
    slowAlpha,
    gainCollapseRatio,
    diffShrinkRatio,
    minObservations,
  };
}

/**
 * Compute Glucose-style fast/slow dual EMAs over score improvements and edit sizes (`diffLines`).
 * Non-finite scores (such as `step 0 = NaN`) are safely ignored rather than poisoning the EMAs.
 */
export function computeDualEmaMetrics(
  observations: readonly JudgeObservation[],
  direction: OptimizationDirection,
  emaConfig: DualEmaConfig = {},
  judgeConfig?: Pick<JudgeConfig, "patienceSteps" | "minImprovementEpsilon" | "relativeEpsilon">,
): DualEmaMetrics {
  const cfg = resolveDualEmaConfig(emaConfig);
  const rawPatience = judgeConfig?.patienceSteps;
  const windowSize = Number.isFinite(rawPatience) ? Math.max(1, Math.floor(rawPatience as number)) : 3;
  const windowStart = Math.max(0, observations.length - windowSize);
  const baseEpsilon = judgeConfig?.minImprovementEpsilon ?? 0;
  const useRelativeEpsilon = judgeConfig?.relativeEpsilon === true;

  let runningBest: number | null = null;
  let finiteScoreCount = 0;
  let gainStepCount = 0;
  let fastGainEma: number | null = null;
  let slowGainEma: number | null = null;
  let fastDiffEma: number | null = null;
  let slowDiffEma: number | null = null;
  let hasRecentStructuralBreakthrough = false;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i];
    if (obs === undefined) continue;

    if (Number.isFinite(obs.diffLines) && obs.diffLines >= 0) {
      if (fastDiffEma === null || slowDiffEma === null) {
        fastDiffEma = obs.diffLines;
        slowDiffEma = obs.diffLines;
      } else {
        fastDiffEma = cfg.fastAlpha * obs.diffLines + (1 - cfg.fastAlpha) * fastDiffEma;
        slowDiffEma = cfg.slowAlpha * obs.diffLines + (1 - cfg.slowAlpha) * slowDiffEma;
      }
    }

    if (!Number.isFinite(obs.score)) {
      continue;
    }

    finiteScoreCount += 1;

    if (runningBest === null) {
      runningBest = obs.score;
      continue;
    }

    const referenceScore = runningBest;
    const rawDelta = scoreDelta(obs.score, referenceScore, direction);
    const gain = rawDelta > 0 ? rawDelta : 0;
    if (rawDelta > 0) {
      runningBest = obs.score;
    }

    const effectiveEpsilon = useRelativeEpsilon
      ? baseEpsilon * Math.max(1, Math.abs(referenceScore))
      : baseEpsilon;
    if (i >= windowStart && obs.isStructuralChange && gain > effectiveEpsilon) {
      hasRecentStructuralBreakthrough = true;
    }

    gainStepCount += 1;
    if (fastGainEma === null || slowGainEma === null) {
      fastGainEma = gain;
      slowGainEma = gain;
    } else {
      fastGainEma = cfg.fastAlpha * gain + (1 - cfg.fastAlpha) * fastGainEma;
      slowGainEma = cfg.slowAlpha * gain + (1 - cfg.slowAlpha) * slowGainEma;
    }
  }

  const gainCollapsed =
    fastGainEma !== null &&
    slowGainEma !== null &&
    fastGainEma <= cfg.gainCollapseRatio * slowGainEma;

  const diffShrunk =
    fastDiffEma !== null &&
    slowDiffEma !== null &&
    slowDiffEma > 0 &&
    fastDiffEma <= cfg.diffShrinkRatio * slowDiffEma;

  return {
    finiteScoreCount,
    gainStepCount,
    fastGainEma,
    slowGainEma,
    fastDiffEma,
    slowDiffEma,
    bestScore: runningBest,
    gainCollapsed,
    diffShrunk,
    hasRecentStructuralBreakthrough,
  };
}

function formatMetric(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(4);
}

/**
 * Zero-LLM-cost mechanical stall judge inspired by Glucose's dual-EMA restart heuristic.
 *
 * Tracks fast vs. slow EMAs for both score improvement velocity and edit step size (`diffLines`).
 * Note: The judge interface in `src/judge.ts` is named `JudgeBackend`.
 */
export class DualEmaStallJudge implements JudgeBackend {
  private readonly emaConfig: Required<DualEmaConfig>;

  constructor(config: DualEmaConfig = {}) {
    this.emaConfig = resolveDualEmaConfig(config);
  }

  async evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision> {
    if (!config.enabled) {
      return {
        verdict: "continue",
        reason: "Stall judge disabled by config.",
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const cfgMinObs = Number.isFinite(config.minObservations)
      ? Math.max(0, Math.floor(config.minObservations))
      : 0;
    const minObs = Math.max(this.emaConfig.minObservations, cfgMinObs);
    if (observations.length < minObs) {
      return {
        verdict: "continue",
        reason: `Insufficient observations (${observations.length}/${minObs}) for dual-EMA judge.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const metrics = computeDualEmaMetrics(observations, direction, this.emaConfig, config);
    if (metrics.gainStepCount === 0) {
      return {
        verdict: "continue",
        reason: `Insufficient finite score transitions (${metrics.finiteScoreCount} finite score(s)) to evaluate dual-EMA stall.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    if (metrics.diffShrunk && (metrics.gainCollapsed || !metrics.hasRecentStructuralBreakthrough)) {
      const confidence = metrics.gainCollapsed ? 0.92 : 0.85;
      return {
        verdict: "stall_micro_tuning",
        reason:
          `Edit size collapsed (fastDiff=${formatMetric(metrics.fastDiffEma)}, slowDiff=${formatMetric(metrics.slowDiffEma)}, ` +
          `ratio<=${this.emaConfig.diffShrinkRatio.toFixed(2)}); gain EMA ` +
          `(fast=${formatMetric(metrics.fastGainEma)}, slow=${formatMetric(metrics.slowGainEma)}).`,
        confidence,
        shouldWipe: true,
      };
    }

    if (metrics.gainCollapsed && !metrics.hasRecentStructuralBreakthrough) {
      return {
        verdict: "stall_plateau",
        reason:
          `Score gain velocity collapsed (fastGain=${formatMetric(metrics.fastGainEma)}, ` +
          `slowGain=${formatMetric(metrics.slowGainEma)}, ratio<=${this.emaConfig.gainCollapseRatio.toFixed(2)}) ` +
          `with no recent structural breakthrough.`,
        confidence: 0.88,
        shouldWipe: true,
      };
    }

    return {
      verdict: "continue",
      reason:
        `Dual-EMA healthy (fastGain=${formatMetric(metrics.fastGainEma)}, slowGain=${formatMetric(metrics.slowGainEma)}, ` +
        `fastDiff=${formatMetric(metrics.fastDiffEma)}, slowDiff=${formatMetric(metrics.slowDiffEma)}).`,
      confidence: 0.8,
      shouldWipe: false,
    };
  }
}
