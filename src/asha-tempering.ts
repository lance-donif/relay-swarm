import { isBetterScore, type OptimizationDirection } from './types.ts';

/**
 * Configuration for ASHA asynchronous successive halving and Nelson
 * wide-to-narrow concurrency tapering.
 */
export interface AshaConfig {
  /** Minimum resource level (rung) before promotion decisions apply. */
  minResource: number;
  /** Maximum resource level (final rung). */
  maxResource: number;
  /** Reduction factor eta: top 1/eta completed trials promote (default 3). */
  reductionFactor?: number;
  /** Resource threshold below which trials are unconditionally promoted. */
  gracePeriod: number;
  /** Number of Hyperband-style brackets; bracket 0 is zero-elimination protected (default 3). */
  brackets?: number;
  /** Minimum worker concurrency after late-stage tapering (default 1). */
  taperMinWidth?: number;
  /** Maximum worker concurrency during early wide exploration. */
  taperMaxWidth: number;
  /** Score optimization direction for ranking completed rung results (default 'min'). */
  direction?: OptimizationDirection;
}

export interface NormalizedAshaConfig {
  minResource: number;
  maxResource: number;
  reductionFactor: number;
  gracePeriod: number;
  brackets: number;
  taperMinWidth: number;
  taperMaxWidth: number;
  direction: OptimizationDirection;
}

export interface RungStats {
  rung: number;
  bracket: number;
  completedCount: number;
  keepCount: number;
  bestScore: number | null;
  cutoffScore: number | null;
}

interface TrialRecord {
  bracket: number;
  scores: Map<number, number>;
}

/**
 * Validates and normalizes an AshaConfig with defaults.
 */
export function normalizeAshaConfig(config: AshaConfig): NormalizedAshaConfig {
  const reductionFactor = config.reductionFactor ?? 3;
  const brackets = config.brackets ?? 3;
  const taperMinWidth = config.taperMinWidth ?? 1;
  const direction = config.direction ?? 'min';

  if (!Number.isFinite(config.minResource) || config.minResource <= 0) {
    throw new Error(`minResource must be a finite positive number, got ${String(config.minResource)}`);
  }
  if (!Number.isFinite(config.maxResource) || config.maxResource < config.minResource) {
    throw new Error(
      `maxResource (${String(config.maxResource)}) must be >= minResource (${String(config.minResource)})`,
    );
  }
  if (!Number.isFinite(reductionFactor) || reductionFactor <= 1) {
    throw new Error(`reductionFactor must be a finite number > 1, got ${String(reductionFactor)}`);
  }
  if (!Number.isFinite(config.gracePeriod) || config.gracePeriod < 0) {
    throw new Error(`gracePeriod must be a finite number >= 0, got ${String(config.gracePeriod)}`);
  }
  if (!Number.isInteger(brackets) || brackets < 1) {
    throw new Error(`brackets must be an integer >= 1, got ${String(brackets)}`);
  }
  if (!Number.isInteger(taperMinWidth) || taperMinWidth < 1) {
    throw new Error(`taperMinWidth must be an integer >= 1, got ${String(taperMinWidth)}`);
  }
  if (!Number.isInteger(config.taperMaxWidth) || config.taperMaxWidth < taperMinWidth) {
    throw new Error(
      `taperMaxWidth (${String(config.taperMaxWidth)}) must be an integer >= taperMinWidth (${String(taperMinWidth)})`,
    );
  }
  if (direction !== 'min' && direction !== 'max') {
    throw new Error(`direction must be 'min' or 'max', got ${String(direction)}`);
  }

  return {
    minResource: config.minResource,
    maxResource: config.maxResource,
    reductionFactor,
    gracePeriod: config.gracePeriod,
    brackets,
    taperMinWidth,
    taperMaxWidth: config.taperMaxWidth,
    direction,
  };
}

function compareScoresBestFirst(
  a: { trialId: string; score: number },
  b: { trialId: string; score: number },
  direction: OptimizationDirection,
): number {
  const aFinite = Number.isFinite(a.score);
  const bFinite = Number.isFinite(b.score);
  if (aFinite && !bFinite) return -1;
  if (!aFinite && bFinite) return 1;
  if (a.score !== b.score) {
    return direction === 'min' ? a.score - b.score : b.score - a.score;
  }
  return a.trialId.localeCompare(b.trialId);
}

/**
 * ASHA (Asynchronous Successive Halving Algorithm) scheduler combined with
 * multi-bracket late-bloomer protection and Nelson wide-to-narrow tapering.
 */
export class AshaTaperScheduler {
  readonly config: NormalizedAshaConfig;
  private readonly trials = new Map<string, TrialRecord>();
  private nextBracketCursor = 0;

  constructor(config: AshaConfig) {
    this.config = normalizeAshaConfig(config);
  }

  /**
   * Registers a trial in an explicit bracket or assigns one round-robin.
   * Bracket 0 is always the zero-elimination protected bracket.
   */
  registerTrial(trialId: string, bracket?: number): number {
    const existing = this.trials.get(trialId);
    if (existing !== undefined) {
      if (bracket !== undefined) {
        this.assertValidBracket(bracket);
        existing.bracket = bracket;
      }
      return existing.bracket;
    }

    let assigned: number;
    if (bracket !== undefined) {
      this.assertValidBracket(bracket);
      assigned = bracket;
    } else {
      assigned = this.nextBracketCursor % this.config.brackets;
      this.nextBracketCursor += 1;
    }

    this.trials.set(trialId, {
      bracket: assigned,
      scores: new Map<number, number>(),
    });
    return assigned;
  }

  /**
   * Returns the assigned bracket index for `trialId`, or undefined if unseen.
   */
  getBracket(trialId: string): number | undefined {
    return this.trials.get(trialId)?.bracket;
  }

  /**
   * Computes geometric rung resource levels from `minResource` to `maxResource`.
   */
  getRungSchedule(): number[] {
    const rungs: number[] = [];
    const { minResource, maxResource, reductionFactor } = this.config;
    let level = minResource;
    while (level < maxResource) {
      rungs.push(level);
      const next = level * reductionFactor;
      if (next <= level) break;
      level = next;
    }
    if (rungs.length === 0 || rungs[rungs.length - 1] !== maxResource) {
      rungs.push(maxResource);
    }
    return rungs;
  }

  /**
   * Records a completed trial observation at the given rung without blocking
   * on slower concurrent trials.
   */
  recordTrialResult(
    trialId: string,
    rung: number,
    score: number,
    bracket?: number,
  ): void {
    if (!Number.isFinite(rung) || rung < 0) {
      throw new Error(`rung must be a finite number >= 0, got ${String(rung)}`);
    }
    this.registerTrial(trialId, bracket);
    const record = this.trials.get(trialId);
    if (!record) return;
    record.scores.set(rung, score);
  }

  /**
   * Asynchronous promotion check for `trialId` at `rung`:
   * - Bracket 0 (`s = 0`) is always promoted (late-bloomer protection).
   * - Any rung strictly below `gracePeriod` is unconditionally promoted.
   * - Otherwise, promotes if the trial ranks in the top `1 / eta` of currently
   *   completed trials in the same bracket at that rung (minimum 1 survivor).
   */
  shouldPromote(trialId: string, rung: number): boolean {
    const record = this.trials.get(trialId);
    if (!record) return false;

    const score = record.scores.get(rung);
    if (score === undefined) return false;

    // Bracket 0: zero-elimination hedge against killing late-blooming architectures.
    if (record.bracket === 0) return true;

    // Grace period: force pass before early pruning begins.
    if (rung < this.config.gracePeriod) return true;

    if (!Number.isFinite(score)) return false;

    const ranked = this.getRankedAtRung(rung, record.bracket);
    const finiteCount = ranked.filter((entry) => Number.isFinite(entry.score)).length;
    const keepCount = Math.max(
      1,
      Math.floor(finiteCount / this.config.reductionFactor),
    );
    const rank = ranked.findIndex((entry) => entry.trialId === trialId);
    return rank >= 0 && rank < keepCount;
  }

  /**
   * Returns summary statistics for completed trials at a given rung and bracket.
   */
  getRungStats(rung: number, bracket: number): RungStats {
    this.assertValidBracket(bracket);
    const ranked = this.getRankedAtRung(rung, bracket);
    const finiteCount = ranked.filter((entry) => Number.isFinite(entry.score)).length;
    const keepCount =
      finiteCount === 0
        ? 0
        : Math.max(1, Math.floor(finiteCount / this.config.reductionFactor));
    const bestEntry = ranked[0];
    const cutoffEntry = keepCount > 0 ? ranked[keepCount - 1] : undefined;

    return {
      rung,
      bracket,
      completedCount: ranked.length,
      keepCount,
      bestScore: bestEntry !== undefined && Number.isFinite(bestEntry.score) ? bestEntry.score : null,
      cutoffScore:
        cutoffEntry !== undefined && Number.isFinite(cutoffEntry.score) ? cutoffEntry.score : null,
    };
  }

  /**
   * Nelson wide-to-narrow concurrency tapering schedule.
   * Starts at `taperMaxWidth` for early broad exploration and smoothly narrows
   * monotonically down to `taperMinWidth` as `completedLegs` approaches `totalMaxLegs`.
   */
  recommendedConcurrency(completedLegs: number, totalMaxLegs: number): number {
    const { taperMinWidth, taperMaxWidth } = this.config;
    if (taperMinWidth === taperMaxWidth) return taperMinWidth;
    if (!Number.isFinite(totalMaxLegs) || totalMaxLegs <= 0) return taperMinWidth;

    const clampedCompleted = Number.isFinite(completedLegs)
      ? Math.max(0, Math.min(completedLegs, totalMaxLegs))
      : 0;
    const progress = clampedCompleted / totalMaxLegs;

    // Cosine taper: flat/wide early, smooth monotonic narrowing to taperMinWidth.
    const ratio = 0.5 * (1 + Math.cos(Math.PI * progress));
    const raw = taperMinWidth + (taperMaxWidth - taperMinWidth) * ratio;
    return Math.max(taperMinWidth, Math.min(taperMaxWidth, Math.round(raw)));
  }

  private getRankedAtRung(
    rung: number,
    bracket: number,
  ): Array<{ trialId: string; score: number }> {
    const entries: Array<{ trialId: string; score: number }> = [];
    for (const [trialId, record] of this.trials.entries()) {
      if (record.bracket !== bracket) continue;
      const score = record.scores.get(rung);
      if (score === undefined) continue;
      entries.push({ trialId, score });
    }
    entries.sort((a, b) => compareScoresBestFirst(a, b, this.config.direction));
    return entries;
  }

  private assertValidBracket(bracket: number): void {
    if (!Number.isInteger(bracket) || bracket < 0 || bracket >= this.config.brackets) {
      throw new Error(
        `bracket must be an integer in [0, ${this.config.brackets - 1}], got ${String(bracket)}`,
      );
    }
  }
}

/**
 * Exploration temperature tier assigned to each parallel worker leg.
 * - `cold`: conservative polishing near the current optimum
 * - `warm`: local structural refactoring
 * - `hot`: aggressive architectural exploration / barrier crossing
 */
export type TemperatureTier = 'cold' | 'warm' | 'hot';

export interface LadderSlot {
  workerId: number;
  tier: TemperatureTier;
  temperature: number;
  /** Inverse temperature beta = 1 / T. */
  beta: number;
}

export interface ParallelTemperingOptions {
  /** Lowest temperature assigned to slot 0 (default 0.25). */
  minTemp?: number;
  /** Highest temperature assigned to slot K-1 (default 4.0). */
  maxTemp?: number;
  /** Lower bound of optimal swap acceptance band (default 0.20). */
  targetAcceptLow?: number;
  /** Upper bound of optimal swap acceptance band (default 0.40). */
  targetAcceptHigh?: number;
  /** Target center of optimal swap acceptance band (default 0.23). */
  targetAcceptCenter?: number;
  /** Step size controlling adaptive spacing adjustment strength (default 0.5). */
  adaptRate?: number;
  /** Minimum adjacent temperature ratio T_{i+1}/T_i (default 1.05). */
  minSpacingFactor?: number;
  /** Maximum adjacent temperature ratio T_{i+1}/T_i (default 10.0). */
  maxSpacingFactor?: number;
}

export interface SwapResult {
  accepted: boolean;
  probability: number;
  lowTierIdx: number;
  highTierIdx: number;
  deltaE: number;
  deltaBeta: number;
  forcedByBetterScore: boolean;
}

export interface PairSwapStats {
  lowTierIdx: number;
  highTierIdx: number;
  attempts: number;
  accepted: number;
  acceptanceRate: number | null;
}

export interface AdaptLadderResult {
  adjusted: boolean;
  temperatures: number[];
  overallAcceptanceRate: number | null;
}

interface InternalPairStats {
  attempts: number;
  accepted: number;
}

function assignTier(index: number, count: number): TemperatureTier {
  if (count <= 1) return 'cold';
  if (count === 2) return index === 0 ? 'cold' : 'hot';
  const frac = index / (count - 1);
  if (frac < 1 / 3) return 'cold';
  if (frac < 2 / 3) return 'warm';
  return 'hot';
}

function pairKey(lowIdx: number, highIdx: number): string {
  return `${lowIdx}:${highIdx}`;
}

/**
 * Parallel Tempering temperature ladder for K concurrent worker legs.
 * Supports Metropolis replica-exchange swaps and adaptive temperature spacing
 * that drives acceptance rates toward the optimal band [0.20, 0.40] (center 0.23).
 */
export class ParallelTemperingLadder {
  readonly workerCount: number;
  readonly targetAcceptLow: number;
  readonly targetAcceptHigh: number;
  readonly targetAcceptCenter: number;
  readonly adaptRate: number;
  readonly minSpacingFactor: number;
  readonly maxSpacingFactor: number;

  private readonly minTemp: number;
  private temperatures: number[];
  private readonly pairStats = new Map<string, InternalPairStats>();
  private totalAttempts = 0;
  private totalAccepted = 0;

  constructor(workerCount: number, options: ParallelTemperingOptions = {}) {
    if (!Number.isInteger(workerCount) || workerCount < 1) {
      throw new Error(`workerCount must be an integer >= 1, got ${String(workerCount)}`);
    }

    const minTemp = options.minTemp ?? 0.25;
    const maxTemp = options.maxTemp ?? 4.0;
    const targetAcceptLow = options.targetAcceptLow ?? 0.20;
    const targetAcceptHigh = options.targetAcceptHigh ?? 0.40;
    const targetAcceptCenter = options.targetAcceptCenter ?? 0.23;
    const adaptRate = options.adaptRate ?? 0.5;
    const minSpacingFactor = options.minSpacingFactor ?? 1.05;
    const maxSpacingFactor = options.maxSpacingFactor ?? 10.0;

    if (!Number.isFinite(minTemp) || minTemp <= 0) {
      throw new Error(`minTemp must be a finite positive number, got ${String(minTemp)}`);
    }
    if (!Number.isFinite(maxTemp) || maxTemp < minTemp) {
      throw new Error(`maxTemp (${String(maxTemp)}) must be >= minTemp (${String(minTemp)})`);
    }
    if (
      !Number.isFinite(targetAcceptLow) ||
      !Number.isFinite(targetAcceptHigh) ||
      targetAcceptLow < 0 ||
      targetAcceptHigh > 1 ||
      targetAcceptLow >= targetAcceptHigh
    ) {
      throw new Error('targetAcceptLow/targetAcceptHigh must satisfy 0 <= low < high <= 1');
    }
    if (
      !Number.isFinite(targetAcceptCenter) ||
      targetAcceptCenter < targetAcceptLow ||
      targetAcceptCenter > targetAcceptHigh
    ) {
      throw new Error('targetAcceptCenter must lie within [targetAcceptLow, targetAcceptHigh]');
    }
    if (!Number.isFinite(adaptRate) || adaptRate <= 0) {
      throw new Error(`adaptRate must be a finite positive number, got ${String(adaptRate)}`);
    }
    if (!Number.isFinite(minSpacingFactor) || minSpacingFactor <= 1) {
      throw new Error(`minSpacingFactor must be > 1, got ${String(minSpacingFactor)}`);
    }
    if (!Number.isFinite(maxSpacingFactor) || maxSpacingFactor < minSpacingFactor) {
      throw new Error('maxSpacingFactor must be >= minSpacingFactor');
    }

    this.workerCount = workerCount;
    this.minTemp = minTemp;
    this.targetAcceptLow = targetAcceptLow;
    this.targetAcceptHigh = targetAcceptHigh;
    this.targetAcceptCenter = targetAcceptCenter;
    this.adaptRate = adaptRate;
    this.minSpacingFactor = minSpacingFactor;
    this.maxSpacingFactor = maxSpacingFactor;

    this.temperatures = this.buildInitialTemperatures(workerCount, minTemp, maxTemp);
  }

  /**
   * Returns a snapshot of all slots ordered from coldest (0) to hottest (K-1).
   */
  getSlots(): LadderSlot[] {
    return this.temperatures.map((temperature, workerId) => ({
      workerId,
      tier: assignTier(workerId, this.workerCount),
      temperature,
      beta: 1 / temperature,
    }));
  }

  /**
   * Returns the slot metadata for a single worker index.
   */
  getSlot(index: number): LadderSlot {
    this.assertValidIndex(index);
    const temperature = this.temperatures[index];
    if (temperature === undefined) {
      throw new Error(`Missing temperature for slot ${index}`);
    }
    return {
      workerId: index,
      tier: assignTier(index, this.workerCount),
      temperature,
      beta: 1 / temperature,
    };
  }

  /**
   * Returns the effective temperature T_i for worker `index`.
   */
  getTemperature(index: number): number {
    return this.getSlot(index).temperature;
  }

  /**
   * Returns the inverse temperature beta_i = 1 / T_i for worker `index`.
   */
  getBeta(index: number): number {
    return this.getSlot(index).beta;
  }

  /**
   * Returns the qualitative tier ('cold' | 'warm' | 'hot') for worker `index`.
   */
  getTier(index: number): TemperatureTier {
    this.assertValidIndex(index);
    return assignTier(index, this.workerCount);
  }

  /**
   * Computes the Metropolis replica-exchange acceptance probability in [0, 1].
   * When the higher-temperature replica is strictly better, returns 1.
   * Otherwise returns exp(-|Delta E| * |beta_low - beta_high|).
   */
  computeSwapProbability(
    lowTierIdx: number,
    highTierIdx: number,
    lowScore: number,
    highScore: number,
    direction: OptimizationDirection,
  ): { probability: number; deltaE: number; deltaBeta: number; forcedByBetterScore: boolean } {
    this.assertValidIndex(lowTierIdx);
    this.assertValidIndex(highTierIdx);

    const betaLow = this.getBeta(lowTierIdx);
    const betaHigh = this.getBeta(highTierIdx);
    const deltaBeta = Math.abs(betaLow - betaHigh);

    if (!Number.isFinite(highScore)) {
      return { probability: 0, deltaE: Number.NaN, deltaBeta, forcedByBetterScore: false };
    }
    if (!Number.isFinite(lowScore)) {
      return { probability: 1, deltaE: Number.NaN, deltaBeta, forcedByBetterScore: true };
    }

    if (isBetterScore(highScore, lowScore, direction)) {
      return {
        probability: 1,
        deltaE: Math.abs(highScore - lowScore),
        deltaBeta,
        forcedByBetterScore: true,
      };
    }

    const deltaE = Math.abs(highScore - lowScore);
    const rawProb = Math.exp(-deltaE * deltaBeta);
    const probability = Math.min(1, Math.max(0, Number.isFinite(rawProb) ? rawProb : 0));
    return { probability, deltaE, deltaBeta, forcedByBetterScore: false };
  }

  /**
   * Attempts a Metropolis replica exchange between `lowTierIdx` and `highTierIdx`
   * and records the attempt/outcome for adaptive spacing control.
   */
  attemptSwap(
    lowTierIdx: number,
    highTierIdx: number,
    lowScore: number,
    highScore: number,
    direction: OptimizationDirection,
    rng: () => number = Math.random,
  ): SwapResult {
    const evalResult = this.computeSwapProbability(
      lowTierIdx,
      highTierIdx,
      lowScore,
      highScore,
      direction,
    );

    const u = rng();
    const accepted = evalResult.probability >= 1 || u < evalResult.probability;

    const key = pairKey(lowTierIdx, highTierIdx);
    let stats = this.pairStats.get(key);
    if (!stats) {
      stats = { attempts: 0, accepted: 0 };
      this.pairStats.set(key, stats);
    }
    stats.attempts += 1;
    this.totalAttempts += 1;
    if (accepted) {
      stats.accepted += 1;
      this.totalAccepted += 1;
    }

    return {
      accepted,
      probability: evalResult.probability,
      lowTierIdx,
      highTierIdx,
      deltaE: evalResult.deltaE,
      deltaBeta: evalResult.deltaBeta,
      forcedByBetterScore: evalResult.forcedByBetterScore,
    };
  }

  /**
   * Returns acceptance rate stats for a specific pair or overall if omitted.
   */
  getAcceptanceRate(lowTierIdx?: number, highTierIdx?: number): number | null {
    if (lowTierIdx !== undefined && highTierIdx !== undefined) {
      const stats = this.pairStats.get(pairKey(lowTierIdx, highTierIdx));
      if (!stats || stats.attempts === 0) return null;
      return stats.accepted / stats.attempts;
    }
    if (this.totalAttempts === 0) return null;
    return this.totalAccepted / this.totalAttempts;
  }

  /**
   * Returns detailed tracking statistics for a specific tier pair.
   */
  getPairStats(lowTierIdx: number, highTierIdx: number): PairSwapStats {
    this.assertValidIndex(lowTierIdx);
    this.assertValidIndex(highTierIdx);
    const stats = this.pairStats.get(pairKey(lowTierIdx, highTierIdx));
    const attempts = stats?.attempts ?? 0;
    const accepted = stats?.accepted ?? 0;
    return {
      lowTierIdx,
      highTierIdx,
      attempts,
      accepted,
      acceptanceRate: attempts === 0 ? null : accepted / attempts,
    };
  }

  /**
   * Adaptively rescales adjacent temperature ratios toward the optimal
   * acceptance band [targetAcceptLow, targetAcceptHigh] (center 0.23).
   * - Acceptance rate below low bound -> shrink temperature gap.
   * - Acceptance rate above high bound -> widen temperature gap.
   */
  adaptLadder(): AdaptLadderResult {
    const overallAcceptanceRate = this.getAcceptanceRate();
    if (this.workerCount <= 1) {
      return {
        adjusted: false,
        temperatures: [...this.temperatures],
        overallAcceptanceRate,
      };
    }

    const ratios: number[] = [];
    let adjusted = false;

    for (let i = 0; i < this.workerCount - 1; i += 1) {
      const tLow = this.temperatures[i];
      const tHigh = this.temperatures[i + 1];
      if (tLow === undefined || tHigh === undefined) continue;

      let ratio = tHigh / tLow;
      const stats = this.pairStats.get(pairKey(i, i + 1));

      if (stats && stats.attempts > 0) {
        const acc = stats.accepted / stats.attempts;
        if (acc < this.targetAcceptLow) {
          // Acceptance too low: compress spacing closer to 1 without widening an already-tight ratio.
          const err = this.targetAcceptCenter - acc;
          const floorRatio = Math.min(this.minSpacingFactor, ratio);
          const nextRatio = Math.max(
            floorRatio,
            1 + (ratio - 1) * Math.exp(-this.adaptRate * err),
          );
          if (Math.abs(nextRatio - ratio) > 1e-12) {
            ratio = nextRatio;
            adjusted = true;
            this.totalAttempts = Math.max(0, this.totalAttempts - stats.attempts);
            this.totalAccepted = Math.max(0, this.totalAccepted - stats.accepted);
            stats.attempts = 0;
            stats.accepted = 0;
          }
        } else if (acc > this.targetAcceptHigh) {
          // Acceptance too high: widen spacing.
          const err = acc - this.targetAcceptCenter;
          const nextRatio = Math.min(
            this.maxSpacingFactor,
            ratio * Math.exp(this.adaptRate * err),
          );
          if (Math.abs(nextRatio - ratio) > 1e-12) {
            ratio = nextRatio;
            adjusted = true;
            this.totalAttempts = Math.max(0, this.totalAttempts - stats.attempts);
            this.totalAccepted = Math.max(0, this.totalAccepted - stats.accepted);
            stats.attempts = 0;
            stats.accepted = 0;
          }
        }
      }

      ratios.push(ratio);
    }

    if (adjusted) {
      const updated: number[] = [this.minTemp];
      for (let i = 0; i < ratios.length; i += 1) {
        const prev = updated[i];
        const ratio = ratios[i];
        if (prev !== undefined && ratio !== undefined) {
          updated.push(prev * ratio);
        }
      }
      this.temperatures = updated;
    }

    return {
      adjusted,
      temperatures: [...this.temperatures],
      overallAcceptanceRate,
    };
  }

  private buildInitialTemperatures(
    count: number,
    minTemp: number,
    maxTemp: number,
  ): number[] {
    if (count === 1) return [minTemp];
    const ratio = Math.pow(maxTemp / minTemp, 1 / (count - 1));
    const temps: number[] = [];
    for (let i = 0; i < count; i += 1) {
      temps.push(minTemp * Math.pow(ratio, i));
    }
    return temps;
  }

  private assertValidIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.workerCount) {
      throw new Error(
        `slot index must be an integer in [0, ${this.workerCount - 1}], got ${String(index)}`,
      );
    }
  }
}
