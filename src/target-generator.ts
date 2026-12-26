import type {
  OptimizationDirection,
  TargetAssignment,
  TargetProfile,
} from './types.ts';

const PROFILE_ORDER: readonly TargetProfile[] = [
  'conservative',
  'balanced',
  'aggressive',
  'moonshot',
];

/** Multipliers applied to `baseAggressiveness` for each risk/reward profile. */
const PROFILE_MULTIPLIERS: Record<TargetProfile, number> = {
  conservative: 0.5,
  balanced: 1.0,
  aggressive: 1.75,
  moonshot: 2.75,
};

function selectProfileAndMultiplier(
  workerId: number,
  legIndex: number,
  totalWorkers: number,
): { profile: TargetProfile; multiplier: number } {
  if (totalWorkers <= 1) {
    return { profile: 'balanced', multiplier: PROFILE_MULTIPLIERS.balanced };
  }
  // Assign distinct slots across each wave of K workers so workerId 0..K-1 never collide,
  // rotating the assignment cleanly on each subsequent wave.
  const safeWorkerId = Number.isFinite(workerId) ? Math.floor(Math.abs(workerId)) : 0;
  const safeLegIndex = Number.isFinite(legIndex) ? Math.floor(Math.abs(legIndex)) : 0;
  const slot =
    ((safeWorkerId % totalWorkers) + Math.floor(safeLegIndex / totalWorkers)) %
    totalWorkers;
  const normalized = slot / (totalWorkers - 1);
  const profileIdx = Math.min(
    PROFILE_ORDER.length - 1,
    Math.round(normalized * (PROFILE_ORDER.length - 1)),
  );
  const profile = PROFILE_ORDER[profileIdx] ?? 'balanced';
  const baseMult = PROFILE_MULTIPLIERS[profile];
  // Give distinct concurrent workers slightly separated gradients even when
  // totalWorkers > PROFILE_ORDER.length.
  const spreadOffset =
    totalWorkers > PROFILE_ORDER.length ? (normalized - 0.5) * 0.4 : 0;
  const multiplier = Math.max(0.2, baseMult + spreadOffset);
  return { profile, multiplier };
}

/** Minimum positive step magnitude when baselineScore === 0 or floating-point rounding collapses. */
function zeroBaselineStep(aggressiveness: number): number {
  return Math.max(1e-6, aggressiveness);
}

/**
 * Computes a target strictly moving from `baselineScore` toward
 * `theoreticalOptimum` without crossing `y*`, and never returning
 * `baselineScore` when a finite gap exists. If no IEEE 754 float lies strictly
 * between the two (1-ULP adjacent), returns `theoreticalOptimum` directly so
 * the target still advances without crossing `y*`.
 */
function computeBoundedTarget(
  baselineScore: number,
  theoreticalOptimum: number,
  aggressiveness: number,
  direction: OptimizationDirection,
): number {
  const isMin = direction === 'min';
  const rawGap = isMin
    ? baselineScore - theoreticalOptimum
    : theoreticalOptimum - baselineScore;

  // Overflow-safe step computation when baseline and y* have extreme opposite signs.
  const candidate = Number.isFinite(rawGap)
    ? isMin
      ? baselineScore - rawGap * aggressiveness
      : baselineScore + rawGap * aggressiveness
    : (() => {
        const halfGap = isMin
          ? baselineScore * 0.5 - theoreticalOptimum * 0.5
          : theoreticalOptimum * 0.5 - baselineScore * 0.5;
        return isMin
          ? baselineScore - 2 * halfGap * aggressiveness
          : baselineScore + 2 * halfGap * aggressiveness;
      })();

  const strictlyInside = (v: number): boolean =>
    Number.isFinite(v) &&
    (isMin
      ? v < baselineScore && v > theoreticalOptimum
      : v > baselineScore && v < theoreticalOptimum);

  if (strictlyInside(candidate)) {
    return candidate;
  }

  // Fallback to midpoint (overflow-safe) when step rounds to a boundary.
  const mid = baselineScore * 0.5 + theoreticalOptimum * 0.5;
  if (strictlyInside(mid)) {
    return mid;
  }

  // No strictly interior float (1-ULP adjacent): target y* itself without crossing.
  return theoreticalOptimum;
}

/**
 * Generates an aggressive, direction-aware target score for a worker leg.
 *
 * Invariants guaranteed:
 * - For `direction === 'min'`: `targetScore < baselineScore`, and when
 *   `theoreticalOptimum !== undefined && baselineScore > theoreticalOptimum`,
 *   `targetScore >= theoreticalOptimum` (strictly greater whenever a float
 *   exists strictly between them).
 * - For `direction === 'max'`: `targetScore > baselineScore`, and when
 *   `theoreticalOptimum !== undefined && baselineScore < theoreticalOptimum`,
 *   `targetScore <= theoreticalOptimum` (strictly less whenever a float
 *   exists strictly between them).
 * - Handles `baselineScore === 0` cleanly without collapsing to `0`.
 */
export function generateTarget(params: {
  baselineScore: number;
  direction: OptimizationDirection;
  workerId: number;
  legIndex: number;
  totalWorkers: number;
  theoreticalOptimum?: number;
  baseAggressiveness?: number;
  baselineKnown?: boolean;
}): TargetAssignment {
  const {
    baselineScore,
    direction,
    workerId,
    legIndex,
    totalWorkers,
    theoreticalOptimum,
    baselineKnown = true,
  } = params;

  if (!baselineKnown) {
    const baseAgg = params.baseAggressiveness ?? 0.15;
    if (!Number.isFinite(baseAgg) || baseAgg <= 0 || baseAgg >= 1) {
      throw new Error(
        `baseAggressiveness must be in (0, 1), got ${String(baseAgg)}`,
      );
    }
    const { profile, multiplier } = selectProfileAndMultiplier(
      workerId,
      legIndex,
      Math.max(1, totalWorkers),
    );
    const legDecay = 1 / (1 + Math.max(0, legIndex) * 0.05);
    const aggressiveness = Math.min(0.9, Math.max(0.01, baseAgg * multiplier * legDecay));
    return {
      workerId,
      legIndex,
      baselineScore: Number.isFinite(baselineScore) ? baselineScore : Number.NaN,
      targetScore: Number.NaN,
      aggressiveness,
      profile,
      direction,
      ...(theoreticalOptimum !== undefined ? { theoreticalOptimum } : {}),
      baselineKnown: false,
      rationale: 'Cold-start exploration (no verified baseline score yet)',
    };
  }

  if (!Number.isFinite(baselineScore)) {
    throw new Error(`baselineScore must be finite, got ${String(baselineScore)}`);
  }
  if (direction !== 'min' && direction !== 'max') {
    throw new Error(`Invalid optimization direction: ${String(direction)}`);
  }
  if (
    theoreticalOptimum !== undefined &&
    !Number.isFinite(theoreticalOptimum)
  ) {
    throw new Error(
      `theoreticalOptimum must be finite if provided, got ${String(theoreticalOptimum)}`,
    );
  }

  const baseAgg = params.baseAggressiveness ?? 0.15;
  if (!Number.isFinite(baseAgg) || baseAgg <= 0 || baseAgg >= 1) {
    throw new Error(
      `baseAggressiveness must be in (0, 1), got ${String(baseAgg)}`,
    );
  }

  const { profile, multiplier } = selectProfileAndMultiplier(
    workerId,
    legIndex,
    Math.max(1, totalWorkers),
  );
  // Gently decay aggressiveness across legs to keep late-stage targets realistic.
  const legDecay = 1 / (1 + Math.max(0, legIndex) * 0.05);
  const aggressiveness = Math.min(0.9, Math.max(0.01, baseAgg * multiplier * legDecay));

  let targetScore: number;
  let rationale: string;

  if (direction === 'min') {
    if (theoreticalOptimum !== undefined && baselineScore > theoreticalOptimum) {
      targetScore = computeBoundedTarget(
        baselineScore,
        theoreticalOptimum,
        aggressiveness,
        direction,
      );
      rationale = `min ${profile} (${(aggressiveness * 100).toFixed(1)}% of gap to y*=${theoreticalOptimum})`;
    } else {
      const magnitude =
        baselineScore === 0
          ? zeroBaselineStep(aggressiveness)
          : Math.abs(baselineScore) * aggressiveness;
      targetScore = baselineScore - magnitude;
      if (targetScore >= baselineScore) {
        targetScore = baselineScore - zeroBaselineStep(aggressiveness);
      }
      rationale = `min ${profile} (${(aggressiveness * 100).toFixed(1)}% below baseline)`;
    }
  } else {
    if (theoreticalOptimum !== undefined && baselineScore < theoreticalOptimum) {
      targetScore = computeBoundedTarget(
        baselineScore,
        theoreticalOptimum,
        aggressiveness,
        direction,
      );
      rationale = `max ${profile} (${(aggressiveness * 100).toFixed(1)}% of gap to y*=${theoreticalOptimum})`;
    } else {
      const magnitude =
        baselineScore === 0
          ? zeroBaselineStep(aggressiveness)
          : Math.abs(baselineScore) * aggressiveness;
      targetScore = baselineScore + magnitude;
      if (targetScore <= baselineScore) {
        targetScore = baselineScore + zeroBaselineStep(aggressiveness);
      }
      rationale = `max ${profile} (${(aggressiveness * 100).toFixed(1)}% above baseline)`;
    }
  }

  return {
    workerId,
    legIndex,
    baselineScore,
    targetScore,
    aggressiveness,
    profile,
    direction,
    ...(theoreticalOptimum !== undefined ? { theoreticalOptimum } : {}),
    rationale,
  };
}
