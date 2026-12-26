#!/usr/bin/env node

/**
 * Zero-dependency, deterministic Paradigm Scaling Law & Deceptive Multi-Basin
 * benchmark and simulation script.
 *
 * Implements:
 * 1. Paradigm cost scaling model: C(y, K), K*(y), Nelson tapering, deceptive
 *    crowding-out cost, and effective greedy width cap K_max = 1 / kappa.
 * 2. Deceptive Multi-Basin Simulator comparing 4 strategies under a fixed
 *    total budget:
 *      - solo_long
 *      - greedy_best_only
 *      - alps_rephasing_taper
 *      - island_ring
 * 3. CLI supporting `--seed <n>` and `--json`.
 */

// ---------------------------------------------------------------------------
// 1. Paradigm Scaling Law Model
// ---------------------------------------------------------------------------

export interface ScalingParams {
  /** Theoretical floor / optimal value y_* (lower is better). */
  readonly yStar: number;
  /** Base polishing cost scale constant c_p (> 0). */
  readonly cP: number;
  /** Suboptimal architecture excess cost scale constant c_i (> 0). */
  readonly cI: number;
  /** Base polishing difficulty exponent alpha (> 0). */
  readonly alpha: number;
  /** Architecture quality difficulty exponent beta (> alpha). */
  readonly beta: number;
  /** Parallel speedup exponent lambda in [0, 1). */
  readonly lambda: number;
  /** Fixed startup/screening cost per exploration leg c_0 for Nelson tapering (>= 0). */
  readonly c0: number;
  /** Deceptive crowding-out penalty parameter kappa (>= 0). */
  readonly kappa: number;
}

export const DEFAULT_SCALING_PARAMS: ScalingParams = {
  yStar: 800,
  cP: 1200,
  cI: 45000,
  alpha: 0.65,
  beta: 1.55,
  lambda: 0.35,
  c0: 8,
  kappa: 0.25,
};

function assertValidScalingInput(y: number, K: number, params: ScalingParams): number {
  const gap = y - params.yStar;
  if (!Number.isFinite(gap) || gap <= 0) {
    throw new RangeError(`Target y (${y}) must be strictly greater than yStar (${params.yStar}).`);
  }
  if (!Number.isFinite(K) || K <= 0) {
    throw new RangeError(`Width K (${K}) must be a positive finite number.`);
  }
  if (params.lambda < 0 || params.lambda >= 1) {
    throw new RangeError(`Parallel exponent lambda (${params.lambda}) must be in [0, 1).`);
  }
  if (params.cP <= 0 || params.cI <= 0) {
    throw new RangeError("Cost constants cP and cI must be strictly positive.");
  }
  if (params.kappa < 0) {
    throw new RangeError(`Crowding-out parameter kappa (${params.kappa}) must be >= 0.`);
  }
  return gap;
}

/**
 * Paradigm cost scaling model:
 *   C(y, K) = c_p * (y - y_*)^{-alpha} * K^{1 - lambda}
 *           + c_i * (y - y_*)^{-beta} / K
 */
export function computeParadigmCost(y: number, K: number, params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  const gap = assertValidScalingInput(y, K, params);
  const polishTerm = params.cP * Math.pow(gap, -params.alpha) * Math.pow(K, 1 - params.lambda);
  const archTerm = (params.cI * Math.pow(gap, -params.beta)) / K;
  return polishTerm + archTerm;
}

/**
 * Analytic first derivative dC(y, K) / dK for verifying first-order extremum.
 */
export function computeParadigmCostDerivative(
  y: number,
  K: number,
  params: ScalingParams = DEFAULT_SCALING_PARAMS,
): number {
  const gap = assertValidScalingInput(y, K, params);
  const dPolish = (1 - params.lambda) * params.cP * Math.pow(gap, -params.alpha) * Math.pow(K, -params.lambda);
  const dArch = -(params.cI * Math.pow(gap, -params.beta)) / (K * K);
  return dPolish + dArch;
}

/**
 * Unique unconstrained cost-minimizing width K*(y):
 *   K*(y) = (c_i / ((1 - lambda) * c_p))^{1 / (2 - lambda)}
 *           * (y - y_*)^{-(beta - alpha) / (2 - lambda)}
 */
export function computeOptimalWidth(y: number, params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  const gap = y - params.yStar;
  if (!Number.isFinite(gap) || gap <= 0) {
    throw new RangeError(`Target y (${y}) must be strictly greater than yStar (${params.yStar}).`);
  }
  if (params.lambda < 0 || params.lambda >= 1) {
    throw new RangeError(`Parallel exponent lambda (${params.lambda}) must be in [0, 1).`);
  }
  const exponent = 1 / (2 - params.lambda);
  const scaleFactor = Math.pow(params.cI / ((1 - params.lambda) * params.cP), exponent);
  const difficultyFactor = Math.pow(gap, -(params.beta - params.alpha) * exponent);
  return scaleFactor * difficultyFactor;
}

/**
 * Compressed log-cost difficulty slope when dynamically choosing K*(y):
 *   (alpha + (1 - lambda) * beta) / (2 - lambda)
 */
export function computeCompressedSlope(params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  return (params.alpha + (1 - params.lambda) * params.beta) / (2 - params.lambda);
}

/**
 * Nelson tapering cost (wide exploration wave, narrow polishing phase):
 *   C_Nelson(y, K) = c_0 * K + c_p * (y - y_*)^{-alpha} + c_i * (y - y_*)^{-beta} / K
 */
export function computeNelsonCost(y: number, K: number, params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  const gap = assertValidScalingInput(y, K, params);
  return (
    params.c0 * K +
    params.cP * Math.pow(gap, -params.alpha) +
    (params.cI * Math.pow(gap, -params.beta)) / K
  );
}

/**
 * Effective maximum greedy width cap under crowding-out parameter kappa:
 *   K_max = 1 / kappa  (Infinity when kappa === 0)
 */
export function computeMaxEffectiveWidth(params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  if (params.kappa < 0) {
    throw new RangeError(`Crowding-out parameter kappa (${params.kappa}) must be >= 0.`);
  }
  return params.kappa === 0 ? Number.POSITIVE_INFINITY : 1 / params.kappa;
}

/**
 * Deceptive landscape crowding-out cost:
 *   C_deceptive(y, K) = c_p * (y - y_*)^{-alpha} * K^{1 - lambda}
 *                     + c_i * (y - y_*)^{-beta} * exp(kappa * (K - 1)) / K
 */
export function computeDeceptiveCost(y: number, K: number, params: ScalingParams = DEFAULT_SCALING_PARAMS): number {
  const gap = assertValidScalingInput(y, K, params);
  const polishTerm = params.cP * Math.pow(gap, -params.alpha) * Math.pow(K, 1 - params.lambda);
  const archTerm = (params.cI * Math.pow(gap, -params.beta) * Math.exp(params.kappa * (K - 1))) / K;
  return polishTerm + archTerm;
}

export interface ScalingCurveSample {
  readonly targetY: number;
  readonly gap: number;
  readonly optimalK: number;
  readonly optimalParadigmCost: number;
  readonly fixedLargeK: number;
  readonly fixedLargeParadigmCost: number;
  readonly nelsonCostAtLargeK: number;
  readonly deceptiveCostAtLargeK: number;
  readonly kMax: number;
}

export function buildScalingCurveReport(
  targets: readonly number[],
  fixedLargeK: number = 16,
  params: ScalingParams = DEFAULT_SCALING_PARAMS,
): ScalingCurveSample[] {
  const kMax = computeMaxEffectiveWidth(params);
  return targets.map((targetY) => {
    const optimalK = computeOptimalWidth(targetY, params);
    const effectiveOptK = Math.max(1, optimalK);
    return {
      targetY,
      gap: round(targetY - params.yStar, 4),
      optimalK: round(optimalK, 4),
      optimalParadigmCost: round(computeParadigmCost(targetY, effectiveOptK, params), 2),
      fixedLargeK,
      fixedLargeParadigmCost: round(computeParadigmCost(targetY, fixedLargeK, params), 2),
      nelsonCostAtLargeK: round(computeNelsonCost(targetY, fixedLargeK, params), 2),
      deceptiveCostAtLargeK: round(computeDeceptiveCost(targetY, fixedLargeK, params), 2),
      kMax: round(kMax, 4),
    };
  });
}

// ---------------------------------------------------------------------------
// 2. Deterministic PRNG (Mulberry32)
// ---------------------------------------------------------------------------

export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// 3. Deceptive Multi-Basin Simulator
// ---------------------------------------------------------------------------

export type BasinId = "shallow" | "deep";

export type StrategyName =
  | "solo_long"
  | "greedy_best_only"
  | "alps_rephasing_taper"
  | "island_ring";

export interface BasinSpec {
  readonly id: BasinId;
  readonly initialScore: number;
  readonly ceiling: number;
  /** Number of refactor steps required before deep basin unlocks high ceiling. */
  readonly unlockSteps: number;
  /** Per-step score gain rate toward ceiling (once unlocked). */
  readonly polishRate: number;
  /** Score gain per refactor step while still locked. */
  readonly lockedGain: number;
}

export interface LandscapeConfig {
  readonly shallow: BasinSpec;
  readonly deep: BasinSpec;
  /** Score threshold that strictly requires escaping the shallow basin. */
  readonly breakthroughTarget: number;
  /** Fixed budget (agent evaluation steps) per simulation trial. */
  readonly totalBudget: number;
  /** Crowding-out parameter kappa used by greedy_best_only. */
  readonly kappa: number;
  /** Probability a fresh exploration probe lands in the deep basin. */
  readonly deepDiscoveryProb: number;
  /** Number of trials to average per strategy. */
  readonly trials: number;
}

export const DEFAULT_LANDSCAPE_CONFIG: LandscapeConfig = {
  shallow: {
    id: "shallow",
    initialScore: 46,
    ceiling: 72,
    unlockSteps: 0,
    polishRate: 0.24,
    lockedGain: 0,
  },
  deep: {
    id: "deep",
    initialScore: 22,
    ceiling: 96,
    unlockSteps: 4,
    polishRate: 0.34,
    lockedGain: 4.5,
  },
  breakthroughTarget: 85,
  totalBudget: 120,
  kappa: 0.25,
  deepDiscoveryProb: 0.28,
  trials: 60,
};

interface Candidate {
  basin: BasinId;
  score: number;
  age: number;
  refactorProgress: number;
  unlocked: boolean;
  temperature: number;
}

export interface TrialResult {
  readonly seed: number;
  readonly strategy: StrategyName;
  readonly bestScore: number;
  readonly costToTarget: number | null;
  readonly totalBudget: number;
  readonly breakthrough: boolean;
  readonly finalBasin: BasinId;
  readonly stepsUsed: number;
}

export interface StrategySummary {
  readonly strategy: StrategyName;
  readonly trials: number;
  readonly avgBestScore: number;
  readonly medianBestScore: number;
  readonly avgCostToTarget: number | null;
  readonly totalBudget: number;
  readonly breakthroughRate: number;
  readonly breakthroughs: number;
}

export interface BenchmarkReport {
  readonly seed: number;
  readonly config: {
    readonly totalBudget: number;
    readonly breakthroughTarget: number;
    readonly shallowCeiling: number;
    readonly deepCeiling: number;
    readonly deepUnlockSteps: number;
    readonly kappa: number;
    readonly kMax: number;
    readonly trials: number;
  };
  readonly scalingParams: ScalingParams;
  readonly scalingCurve: readonly ScalingCurveSample[];
  readonly strategies: readonly StrategySummary[];
}

function cloneCandidate(c: Candidate): Candidate {
  return {
    basin: c.basin,
    score: c.score,
    age: c.age,
    refactorProgress: c.refactorProgress,
    unlocked: c.unlocked,
    temperature: c.temperature,
  };
}

function createCandidate(basin: BasinId, cfg: LandscapeConfig, temperature: number = 0.5): Candidate {
  const spec = basin === "deep" ? cfg.deep : cfg.shallow;
  return {
    basin,
    score: spec.initialScore,
    age: 0,
    refactorProgress: 0,
    unlocked: spec.unlockSteps === 0,
    temperature,
  };
}

/**
 * Advances a candidate by 1 unit of budget step on the deceptive landscape.
 * Returns a new mutated candidate representing the post-step artifact.
 */
function stepCandidate(
  parent: Candidate,
  cfg: LandscapeConfig,
  rng: () => number,
  options?: {
    allowJump?: boolean;
    plasticityMultiplier?: number;
  },
): Candidate {
  const next = cloneCandidate(parent);
  next.age += 1;
  const allowJump = options?.allowJump ?? true;
  const plasticity = options?.plasticityMultiplier ?? 1;

  // Chance to attempt an architectural jump from shallow to deep basin.
  if (allowJump && next.basin === "shallow") {
    const jumpProb = cfg.deepDiscoveryProb * plasticity * (0.25 + 0.9 * next.temperature);
    if (rng() < jumpProb) {
      const freshDeep = createCandidate("deep", cfg, next.temperature);
      freshDeep.age = 1;
      freshDeep.refactorProgress = 1;
      freshDeep.score = cfg.deep.initialScore + cfg.deep.lockedGain + (rng() - 0.5) * 2.0;
      return freshDeep;
    }
  }

  const spec = next.basin === "deep" ? cfg.deep : cfg.shallow;
  const noise = (rng() - 0.45) * (1.2 + 1.8 * next.temperature);

  if (next.basin === "deep" && !next.unlocked) {
    // Deep basin refactor valley: progress takes several steps before payoff.
    const progressStep = rng() < 0.78 + 0.16 * next.temperature ? 1 : 0;
    next.refactorProgress += progressStep;
    const valleyScore =
      cfg.deep.initialScore + next.refactorProgress * cfg.deep.lockedGain + noise;
    next.score = Math.max(0, Math.min(cfg.deep.ceiling * 0.55, valleyScore));
    if (next.refactorProgress >= cfg.deep.unlockSteps) {
      next.unlocked = true;
      // Phase transition jump once architectural refactor completes.
      next.score = Math.max(next.score, 62 + rng() * 5);
    }
    return next;
  }

  // Polishing regime with diminishing returns toward basin ceiling.
  const headroom = Math.max(0, spec.ceiling - next.score);
  const effectiveRate = spec.polishRate * (0.7 + 0.55 * (1 - Math.min(1, next.temperature * 0.4)));
  const gain = headroom * effectiveRate + noise * 0.5;
  next.score = Math.max(0, Math.min(spec.ceiling, next.score + Math.max(-0.5, gain)));
  return next;
}

/**
 * Strategy 1: solo_long
 * Single continuous agent lineage. Suffers plasticity decay as cumulative age
 * increases, causing it to polish the shallow basin and lock in below ceiling.
 */
function runSoloLong(seed: number, cfg: LandscapeConfig): TrialResult {
  const rng = createRng(seed);
  let current = createCandidate("shallow", cfg, 0.3);
  let best = cloneCandidate(current);
  let costToTarget: number | null = null;

  for (let step = 1; step <= cfg.totalBudget; step++) {
    // Exponential plasticity decay with age traps a single long run.
    const plasticity = Math.exp(-current.age / 12);
    const proposal = stepCandidate(current, cfg, rng, {
      allowJump: true,
      plasticityMultiplier: plasticity * 0.25,
    });

    // Greedy acceptance on immediate score discards temporary deep dips.
    if (proposal.score >= current.score) {
      current = proposal;
    } else {
      current.age += 1;
    }

    if (current.score > best.score) {
      best = cloneCandidate(current);
    }
    if (costToTarget === null && best.score >= cfg.breakthroughTarget) {
      costToTarget = step;
    }
  }

  return {
    seed,
    strategy: "solo_long",
    bestScore: round(best.score, 3),
    costToTarget,
    totalBudget: cfg.totalBudget,
    breakthrough: best.score >= cfg.breakthroughTarget,
    finalBasin: best.basin,
    stepsUsed: cfg.totalBudget,
  };
}

/**
 * Strategy 2: greedy_best_only
 * Parallel swarm of width K = 8 (> K_max = 1 / kappa) that selects strictly
 * the single highest immediate score as seed for every leg in the next wave.
 * Demonstrates crowding-out under kappa > 0.
 */
function runGreedyBestOnly(seed: number, cfg: LandscapeConfig): TrialResult {
  const rng = createRng(seed);
  const waveWidth = 8;
  const legLength = 2;
  let globalBest = createCandidate("shallow", cfg, 0.45);
  let spent = 0;
  let costToTarget: number | null = null;

  // Crowding-out survival factor for unpolished deep discoveries: exp(-kappa * (K - 1))
  const deepSurvivalFactor = Math.exp(-cfg.kappa * (waveWidth - 1));

  while (spent < cfg.totalBudget) {
    const waveLegs = Math.min(waveWidth, Math.floor((cfg.totalBudget - spent) / legLength));
    if (waveLegs <= 0) break;

    let waveWinner: Candidate = cloneCandidate(globalBest);
    for (let i = 0; i < waveLegs; i++) {
      let leg = cloneCandidate(globalBest);
      leg.temperature = 0.45;
      for (let t = 0; t < legLength; t++) {
        leg = stepCandidate(leg, cfg, rng, {
          allowJump: true,
          plasticityMultiplier: 0.6,
        });
        spent += 1;
        if (costToTarget === null && leg.score >= cfg.breakthroughTarget) {
          costToTarget = spent;
        }
      }

      // Under greedy best-only with crowding-out, an unpolished deep candidate
      // is evicted by polished shallow siblings with high probability.
      if (leg.basin === "deep" && !leg.unlocked && rng() > deepSurvivalFactor) {
        continue;
      }
      if (leg.score > waveWinner.score) {
        waveWinner = cloneCandidate(leg);
      }
    }

    if (waveWinner.score > globalBest.score) {
      globalBest = cloneCandidate(waveWinner);
    }
  }

  return {
    seed,
    strategy: "greedy_best_only",
    bestScore: round(globalBest.score, 3),
    costToTarget,
    totalBudget: cfg.totalBudget,
    breakthrough: globalBest.score >= cfg.breakthroughTarget,
    finalBasin: globalBest.basin,
    stepsUsed: spent,
  };
}

/**
 * Strategy 3: alps_rephasing_taper
 * Combines:
 *  - ALPS age-layered population (protects young unpolished deep lineages)
 *  - Periodic Rephasing (re-injects fresh exploration when layers stall)
 *  - ASHA-style wide-to-narrow tapering (Nelson tapering: wide early, K=2 polish)
 *  - Heterogeneous temperatures (hot exploration legs, cool polishing legs)
 */
function runAlpsRephasingTaper(seed: number, cfg: LandscapeConfig): TrialResult {
  const rng = createRng(seed);
  // Age layers:
  //   0: young/nursery (protects age <= 4 deep refactors from shallow eviction)
  //   1: mid/developing
  //   2: mature/unlocked elites
  const layers: (Candidate | null)[] = [
    createCandidate("shallow", cfg, 0.85),
    null,
    null,
  ];
  let best: Candidate = createCandidate("shallow", cfg, 0.5);
  let spent = 0;
  let costToTarget: number | null = null;
  let wave = 0;
  let lastUnlockedImproveWave = 0;

  while (spent < cfg.totalBudget) {
    wave += 1;
    const elite = layers[2] ?? null;
    const inTaperPolish = elite !== null && elite.unlocked && elite.basin === "deep";

    // Nelson tapering: wide exploration (6 legs) early, narrow polishing (2 legs) once unlocked.
    const plannedWidth = inTaperPolish ? 2 : 6;
    const remaining = cfg.totalBudget - spent;
    const activeLegs = Math.min(plannedWidth, remaining);
    if (activeLegs <= 0) break;

    if (inTaperPolish && elite !== null) {
      // Narrow cool polishing phase (K = 2) on the unlocked high-ceiling lineage.
      let improved = false;
      for (let i = 0; i < activeLegs; i++) {
        const temp = i === 0 ? 0.15 : 0.35;
        const candidate = cloneCandidate(elite);
        candidate.temperature = temp;
        const next = stepCandidate(candidate, cfg, rng, {
          allowJump: false,
          plasticityMultiplier: 1.0,
        });
        spent += 1;
        const currentEliteScore = layers[2]?.score ?? elite.score;
        if (next.score > currentEliteScore) {
          layers[2] = next;
          improved = true;
          if (next.score > best.score) {
            best = cloneCandidate(next);
          }
        }
        if (costToTarget === null && best.score >= cfg.breakthroughTarget) {
          costToTarget = spent;
        }
      }
      if (improved) {
        lastUnlockedImproveWave = wave;
      } else if (wave - lastUnlockedImproveWave >= 4) {
        // Rephase if mature elite stalls.
        layers[0] = createCandidate(rng() < cfg.deepDiscoveryProb ? "deep" : "shallow", cfg, 0.9);
      }
      continue;
    }

    // Wide exploration wave with heterogeneous temperatures and ALPS protection.
    const rephaseNow = wave % 3 === 1;
    const layer0 = layers[0] ?? null;
    if (rephaseNow && (layer0 === null || layer0.age >= cfg.deep.unlockSteps + 1)) {
      const startBasin: BasinId = rng() < Math.max(0.45, cfg.deepDiscoveryProb) ? "deep" : "shallow";
      layers[0] = createCandidate(startBasin, cfg, 0.9);
    }

    for (let i = 0; i < activeLegs; i++) {
      // Heterogeneous temperatures: hot explorer vs warm refiner.
      const legTemp = i < 2 ? 0.95 : i < 4 ? 0.65 : 0.25;
      let parent: Candidate;

      if (i < 2) {
        // Exploration legs always draw from young nursery layer (or fresh probe).
        const nursery = layers[0] ?? null;
        if (nursery !== null && (nursery.basin === "deep" || !rephaseNow)) {
          parent = cloneCandidate(nursery);
        } else {
          parent = createCandidate(rng() < cfg.deepDiscoveryProb ? "deep" : "shallow", cfg, legTemp);
        }
      } else if (i < 4) {
        // Developing legs advance layer 1 or promote nursery.
        const mid = layers[1] ?? layers[0] ?? null;
        parent = mid !== null ? cloneCandidate(mid) : createCandidate("shallow", cfg, legTemp);
      } else {
        // Exploitation legs advance best known mature/nursery candidate.
        parent = cloneCandidate(layers[2] ?? layers[1] ?? best);
      }

      parent.temperature = legTemp;
      const next = stepCandidate(parent, cfg, rng, {
        allowJump: true,
        plasticityMultiplier: legTemp > 0.6 ? 1.4 : 0.7,
      });
      spent += 1;

      // ALPS layer placement: protect young deep lineages regardless of immediate score.
      if (next.basin === "deep" && !next.unlocked) {
        const cur0 = layers[0] ?? null;
        if (cur0 === null || cur0.basin !== "deep" || next.refactorProgress >= cur0.refactorProgress) {
          layers[0] = next;
        }
      } else if (next.basin === "deep" && next.unlocked) {
        const cur2 = layers[2] ?? null;
        if (cur2 === null || cur2.basin !== "deep" || next.score > cur2.score) {
          layers[2] = next;
          lastUnlockedImproveWave = wave;
        }
      } else if (next.age <= cfg.deep.unlockSteps + 1) {
        const cur1 = layers[1] ?? null;
        if (cur1 === null || (cur1.basin !== "deep" && next.score > cur1.score)) {
          layers[1] = next;
        }
      } else {
        const cur2 = layers[2] ?? null;
        if (cur2 === null || (!cur2.unlocked && next.score > cur2.score) || next.score > cur2.score) {
          layers[2] = next;
        }
      }

      if (next.score > best.score) {
        best = cloneCandidate(next);
      }
      if (costToTarget === null && best.score >= cfg.breakthroughTarget) {
        costToTarget = spent;
      }
    }
  }

  return {
    seed,
    strategy: "alps_rephasing_taper",
    bestScore: round(best.score, 3),
    costToTarget,
    totalBudget: cfg.totalBudget,
    breakthrough: best.score >= cfg.breakthroughTarget,
    finalBasin: best.basin,
    stepsUsed: spent,
  };
}

/**
 * Strategy 4: island_ring
 * Sparse ring topology of 4 independent islands (each width = 1 per round).
 * Periodic ring migration occurs every 8 rounds, preserving multi-basin
 * diversity so a deep lineage can traverse its refactor valley before
 * competing globally.
 */
function runIslandRing(seed: number, cfg: LandscapeConfig): TrialResult {
  const rng = createRng(seed);
  const numIslands = 4;
  const migrationInterval = 8;

  const islands: Candidate[] = [];
  for (let i = 0; i < numIslands; i++) {
    const startBasin: BasinId = rng() < cfg.deepDiscoveryProb ? "deep" : "shallow";
    islands.push(createCandidate(startBasin, cfg, i % 2 === 0 ? 0.7 : 0.35));
  }

  let best: Candidate = cloneCandidate(islands[1] ?? islands[0] ?? createCandidate("shallow", cfg));
  for (const isl of islands) {
    if (isl.score > best.score) best = cloneCandidate(isl);
  }

  let spent = 0;
  let roundIdx = 0;
  let costToTarget: number | null = null;

  while (spent < cfg.totalBudget) {
    roundIdx += 1;
    for (let i = 0; i < numIslands && spent < cfg.totalBudget; i++) {
      const current = islands[i];
      if (!current) continue;
      const next = stepCandidate(current, cfg, rng, {
        allowJump: true,
        plasticityMultiplier: current.basin === "shallow" ? 0.65 : 1.0,
      });
      spent += 1;

      // Within an island, protect deep refactor progress locally instead of reverting.
      if (current.basin === "deep" && !current.unlocked && next.basin === "deep") {
        islands[i] = next;
      } else if (next.basin === "deep" && next.unlocked) {
        islands[i] = next.score >= current.score || current.basin !== "deep" ? next : current;
      } else if (next.score >= current.score || (next.basin === "deep" && current.basin === "shallow" && current.age > 5)) {
        islands[i] = next;
      } else {
        current.age += 1;
      }

      const updated = islands[i];
      if (updated && updated.score > best.score) {
        best = cloneCandidate(updated);
      }
      if (costToTarget === null && best.score >= cfg.breakthroughTarget) {
        costToTarget = spent;
      }
    }

    // Sparse unidirectional ring migration: i -> (i + 1) % numIslands
    if (roundIdx % migrationInterval === 0) {
      const snapshots = islands.map(cloneCandidate);
      for (let i = 0; i < numIslands; i++) {
        const donor = snapshots[i];
        const targetIdx = (i + 1) % numIslands;
        const receiver = islands[targetIdx];
        if (!donor || !receiver) continue;
        // Migrate only unlocked superior solutions or diversify stagnant shallow islands.
        if (donor.unlocked && donor.score > receiver.score + 4) {
          islands[targetIdx] = cloneCandidate(donor);
        }
      }
    }
  }

  return {
    seed,
    strategy: "island_ring",
    bestScore: round(best.score, 3),
    costToTarget,
    totalBudget: cfg.totalBudget,
    breakthrough: best.score >= cfg.breakthroughTarget,
    finalBasin: best.basin,
    stepsUsed: spent,
  };
}

export function runSingleTrial(
  strategy: StrategyName,
  seed: number,
  cfg: LandscapeConfig = DEFAULT_LANDSCAPE_CONFIG,
): TrialResult {
  switch (strategy) {
    case "solo_long":
      return runSoloLong(seed, cfg);
    case "greedy_best_only":
      return runGreedyBestOnly(seed, cfg);
    case "alps_rephasing_taper":
      return runAlpsRephasingTaper(seed, cfg);
    case "island_ring":
      return runIslandRing(seed, cfg);
  }
}

function summarizeTrials(strategy: StrategyName, results: readonly TrialResult[], totalBudget: number): StrategySummary {
  const scores = results.map((r) => r.bestScore).sort((a, b) => a - b);
  const avgBestScore =
    scores.length === 0 ? 0 : scores.reduce((sum, s) => sum + s, 0) / scores.length;
  const mid = Math.floor(scores.length / 2);
  const medianBestScore =
    scores.length === 0
      ? 0
      : scores.length % 2 === 1
        ? (scores[mid] ?? 0)
        : ((scores[mid - 1] ?? 0) + (scores[mid] ?? 0)) / 2;

  const breakthroughs = results.filter((r) => r.breakthrough);
  const breakthroughRate = results.length === 0 ? 0 : breakthroughs.length / results.length;
  const costs = breakthroughs
    .map((r) => r.costToTarget)
    .filter((c): c is number => c !== null);
  const avgCostToTarget =
    costs.length > 0 ? round(costs.reduce((sum, c) => sum + c, 0) / costs.length, 2) : null;

  return {
    strategy,
    trials: results.length,
    avgBestScore: round(avgBestScore, 2),
    medianBestScore: round(medianBestScore, 2),
    avgCostToTarget,
    totalBudget,
    breakthroughRate: round(breakthroughRate, 4),
    breakthroughs: breakthroughs.length,
  };
}

export const ALL_STRATEGIES: readonly StrategyName[] = [
  "solo_long",
  "greedy_best_only",
  "alps_rephasing_taper",
  "island_ring",
];

export function runBenchmark(
  seed: number = 42,
  landscapeConfig: LandscapeConfig = DEFAULT_LANDSCAPE_CONFIG,
  scalingParams: ScalingParams = DEFAULT_SCALING_PARAMS,
): BenchmarkReport {
  const targets = [920, 860, 825, 810, 804];
  const scalingCurve = buildScalingCurveReport(targets, 16, scalingParams);

  const strategies: StrategySummary[] = ALL_STRATEGIES.map((strategy) => {
    const trialResults: TrialResult[] = [];
    for (let i = 0; i < landscapeConfig.trials; i++) {
      // Derive deterministic per-trial seed from base seed + trial index.
      const trialSeed = (seed * 10007 + i * 7919) >>> 0;
      trialResults.push(runSingleTrial(strategy, trialSeed, landscapeConfig));
    }
    return summarizeTrials(strategy, trialResults, landscapeConfig.totalBudget);
  });

  return {
    seed,
    config: {
      totalBudget: landscapeConfig.totalBudget,
      breakthroughTarget: landscapeConfig.breakthroughTarget,
      shallowCeiling: landscapeConfig.shallow.ceiling,
      deepCeiling: landscapeConfig.deep.ceiling,
      deepUnlockSteps: landscapeConfig.deep.unlockSteps,
      kappa: landscapeConfig.kappa,
      kMax: round(computeMaxEffectiveWidth(scalingParams), 4),
      trials: landscapeConfig.trials,
    },
    scalingParams,
    scalingCurve,
    strategies,
  };
}

// ---------------------------------------------------------------------------
// 4. CLI Entrypoint
// ---------------------------------------------------------------------------

interface CliOptions {
  seed: number;
  json: boolean;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let seed = 42;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--seed") {
      const next = argv[i + 1];
      if (next !== undefined) {
        const parsed = Number.parseInt(next, 10);
        if (!Number.isNaN(parsed)) {
          seed = parsed;
        }
        i += 1;
      }
    } else if (arg !== undefined && arg.startsWith("--seed=")) {
      const parsed = Number.parseInt(arg.slice("--seed=".length), 10);
      if (!Number.isNaN(parsed)) {
        seed = parsed;
      }
    }
  }

  return { seed, json };
}

function formatTextReport(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`Paradigm Scaling Law & Deceptive Multi-Basin Benchmark (seed=${report.seed})`);
  lines.push(
    `Budget=${report.config.totalBudget} | Target=${report.config.breakthroughTarget} | ` +
      `ShallowCap=${report.config.shallowCeiling} | DeepCap=${report.config.deepCeiling} | ` +
      `UnlockSteps=${report.config.deepUnlockSteps} | kappa=${report.config.kappa} | K_max=${report.config.kMax} | ` +
      `Trials=${report.config.trials}`,
  );
  lines.push("");
  lines.push("1) Scaling Curve (fixedLargeK=16):");
  lines.push("  targetY |   gap  |   K*(y) | C(y,K*) | C(y,16) | Nelson(16) | Deceptive(16)");
  lines.push("  --------+--------+---------+---------+---------+------------+--------------");
  for (const row of report.scalingCurve) {
    lines.push(
      `  ${String(row.targetY).padStart(7)} | ` +
        `${row.gap.toFixed(1).padStart(6)} | ` +
        `${row.optimalK.toFixed(2).padStart(7)} | ` +
        `${row.optimalParadigmCost.toFixed(1).padStart(7)} | ` +
        `${row.fixedLargeParadigmCost.toFixed(1).padStart(7)} | ` +
        `${row.nelsonCostAtLargeK.toFixed(1).padStart(10)} | ` +
        `${row.deceptiveCostAtLargeK.toFixed(1).padStart(13)}`,
    );
  }

  lines.push("");
  lines.push("2) Deceptive Multi-Basin Strategy Comparison:");
  lines.push("  strategy             | avgBest | medBest | avgCostToTarget | budget | breakthroughRate");
  lines.push("  ---------------------+---------+---------+-----------------+--------+-----------------");
  for (const s of report.strategies) {
    const costStr = s.avgCostToTarget === null ? "N/A" : s.avgCostToTarget.toFixed(2);
    lines.push(
      `  ${s.strategy.padEnd(20)} | ` +
        `${s.avgBestScore.toFixed(2).padStart(7)} | ` +
        `${s.medianBestScore.toFixed(2).padStart(7)} | ` +
        `${costStr.padStart(15)} | ` +
        `${String(s.totalBudget).padStart(6)} | ` +
        `${(s.breakthroughRate * 100).toFixed(1).padStart(15)}%`,
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const options = parseCliArgs(process.argv.slice(2));
  const report = runBenchmark(options.seed);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }
}
