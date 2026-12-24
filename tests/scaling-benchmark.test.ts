import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LANDSCAPE_CONFIG,
  DEFAULT_SCALING_PARAMS,
  computeCompressedSlope,
  computeDeceptiveCost,
  computeMaxEffectiveWidth,
  computeNelsonCost,
  computeOptimalWidth,
  computeParadigmCost,
  computeParadigmCostDerivative,
  runBenchmark,
  runSingleTrial,
  type StrategySummary,
} from "../scripts/benchmark-scaling.ts";

function findStrategy(strategies: readonly StrategySummary[], name: StrategySummary["strategy"]): StrategySummary {
  const found = strategies.find((s) => s.strategy === name);
  if (!found) {
    throw new Error(`Missing strategy summary for ${name}`);
  }
  return found;
}

describe("Paradigm Scaling Law model", () => {
  test("K*(y) satisfies the first-order extremum condition and minimizes U-shaped C(y, K)", () => {
    const hardTargets = [860, 825, 810, 804];
    for (const y of hardTargets) {
      const kStar = computeOptimalWidth(y, DEFAULT_SCALING_PARAMS);
      expect(kStar).toBeGreaterThan(0);

      // First-order condition: dC/dK at K*(y) is approximately 0
      const derivative = computeParadigmCostDerivative(y, kStar, DEFAULT_SCALING_PARAMS);
      const scale = computeParadigmCost(y, kStar, DEFAULT_SCALING_PARAMS) / kStar;
      expect(Math.abs(derivative)).toBeLessThan(scale * 1e-9);

      // Central finite-difference check also matches ~0
      const eps = kStar * 1e-5;
      const fd =
        (computeParadigmCost(y, kStar + eps, DEFAULT_SCALING_PARAMS) -
          computeParadigmCost(y, kStar - eps, DEFAULT_SCALING_PARAMS)) /
        (2 * eps);
      expect(Math.abs(fd)).toBeLessThan(scale * 1e-5);

      // U-shape: strictly cheaper than both narrower and wider widths
      const cStar = computeParadigmCost(y, kStar, DEFAULT_SCALING_PARAMS);
      const cLeft = computeParadigmCost(y, kStar * 0.8, DEFAULT_SCALING_PARAMS);
      const cRight = computeParadigmCost(y, kStar * 1.25, DEFAULT_SCALING_PARAMS);
      expect(cStar).toBeLessThan(cLeft);
      expect(cStar).toBeLessThan(cRight);
    }
  });

  test("optimal width K*(y) increases as target approaches y* and compresses difficulty slope", () => {
    const kEasy = computeOptimalWidth(920, DEFAULT_SCALING_PARAMS);
    const kMedium = computeOptimalWidth(840, DEFAULT_SCALING_PARAMS);
    const kHard = computeOptimalWidth(805, DEFAULT_SCALING_PARAMS);

    expect(kMedium).toBeGreaterThan(kEasy);
    expect(kHard).toBeGreaterThan(kMedium);

    const compressed = computeCompressedSlope(DEFAULT_SCALING_PARAMS);
    expect(compressed).toBeGreaterThan(DEFAULT_SCALING_PARAMS.alpha);
    expect(compressed).toBeLessThan(DEFAULT_SCALING_PARAMS.beta);
  });

  test("Nelson tapering cost is strictly lower than fixed large K cost on very hard targets", () => {
    const fixedLargeK = 16;
    const veryHardTargets = [815, 810, 804, 801];

    for (const y of veryHardTargets) {
      const fixedCost = computeParadigmCost(y, fixedLargeK, DEFAULT_SCALING_PARAMS);
      const nelsonCost = computeNelsonCost(y, fixedLargeK, DEFAULT_SCALING_PARAMS);
      expect(nelsonCost).toBeLessThan(fixedCost);
    }
  });

  test("deceptive crowding-out cost penalizes widths beyond K_max = 1 / kappa", () => {
    const kMax = computeMaxEffectiveWidth(DEFAULT_SCALING_PARAMS);
    expect(kMax).toBeCloseTo(1 / DEFAULT_SCALING_PARAMS.kappa, 10);
    expect(computeMaxEffectiveWidth({ ...DEFAULT_SCALING_PARAMS, kappa: 0 })).toBe(Number.POSITIVE_INFINITY);

    const y = 810;
    const cAtMax = computeDeceptiveCost(y, kMax, DEFAULT_SCALING_PARAMS);
    const cWellBeyond = computeDeceptiveCost(y, kMax * 4, DEFAULT_SCALING_PARAMS);
    const cNoCrowding = computeParadigmCost(y, kMax * 4, DEFAULT_SCALING_PARAMS);

    expect(cWellBeyond).toBeGreaterThan(cAtMax);
    expect(cWellBeyond).toBeGreaterThan(cNoCrowding * 2.5);
    expect(computeDeceptiveCost(804, kMax * 4, DEFAULT_SCALING_PARAMS)).toBeGreaterThan(
      computeParadigmCost(804, kMax * 4, DEFAULT_SCALING_PARAMS) * 5,
    );
  });

  test("rejects invalid domain inputs", () => {
    expect(() => computeParadigmCost(DEFAULT_SCALING_PARAMS.yStar, 4)).toThrow(RangeError);
    expect(() => computeParadigmCost(850, 0)).toThrow(RangeError);
    expect(() => computeOptimalWidth(790)).toThrow(RangeError);
    expect(() => computeDeceptiveCost(850, 4, { ...DEFAULT_SCALING_PARAMS, kappa: -0.1 })).toThrow(RangeError);
  });
});

describe("Deceptive Multi-Basin Simulator", () => {
  test("alps_rephasing_taper consistently beats solo_long and greedy_best_only", () => {
    const seeds = [42, 1337, 2026];
    for (const seed of seeds) {
      const report = runBenchmark(seed, DEFAULT_LANDSCAPE_CONFIG, DEFAULT_SCALING_PARAMS);
      const solo = findStrategy(report.strategies, "solo_long");
      const greedy = findStrategy(report.strategies, "greedy_best_only");
      const alps = findStrategy(report.strategies, "alps_rephasing_taper");
      const island = findStrategy(report.strategies, "island_ring");

      // ALPS + Rephasing + Taper breaks through shallow ceiling reliably
      expect(alps.avgBestScore).toBeGreaterThan(DEFAULT_LANDSCAPE_CONFIG.shallow.ceiling);
      expect(alps.breakthroughRate).toBeGreaterThan(0.8);
      expect(alps.avgCostToTarget).not.toBeNull();
      expect(alps.avgCostToTarget ?? Infinity).toBeLessThan(DEFAULT_LANDSCAPE_CONFIG.totalBudget);

      // ALPS strictly beats solo_long and greedy_best_only
      expect(alps.avgBestScore).toBeGreaterThan(solo.avgBestScore + 15);
      expect(alps.avgBestScore).toBeGreaterThan(greedy.avgBestScore + 15);
      expect(alps.breakthroughRate).toBeGreaterThan(solo.breakthroughRate + 0.5);
      expect(alps.breakthroughRate).toBeGreaterThan(greedy.breakthroughRate + 0.5);

      // Island ring also protects deep basin relative to greedy best-only
      expect(island.avgBestScore).toBeGreaterThan(greedy.avgBestScore);
      expect(island.breakthroughRate).toBeGreaterThan(greedy.breakthroughRate);
    }
  });

  test("same seed produces 100% reproducible results", () => {
    const first = runBenchmark(42);
    const second = runBenchmark(42);
    expect(second).toEqual(first);

    const trialA = runSingleTrial("alps_rephasing_taper", 9999);
    const trialB = runSingleTrial("alps_rephasing_taper", 9999);
    expect(trialB).toEqual(trialA);
  });

  test("CLI --seed 42 --json emits valid deterministic JSON report", async () => {
    const proc = Bun.spawn(["bun", "./scripts/benchmark-scaling.ts", "--seed", "42", "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout) as {
      seed: number;
      config: { totalBudget: number; kMax: number };
      strategies: StrategySummary[];
    };
    expect(parsed.seed).toBe(42);
    expect(parsed.config.totalBudget).toBe(DEFAULT_LANDSCAPE_CONFIG.totalBudget);
    expect(parsed.config.kMax).toBeCloseTo(1 / DEFAULT_SCALING_PARAMS.kappa, 4);
    expect(parsed.strategies).toHaveLength(4);
  });
});
