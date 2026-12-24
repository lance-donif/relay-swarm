import { describe, expect, test } from "./test-compat.ts";
import {
  DEFAULT_DUAL_EMA_CONFIG,
  DualEmaStallJudge,
  computeDualEmaMetrics,
  computeLubyLegBudget,
  computeLubyLegTimeout,
  lubySequenceValue,
} from "../src/luby-ema-judge.ts";
import type { JudgeConfig, JudgeObservation } from "../src/types.ts";

const BASE_JUDGE_CONFIG: JudgeConfig = {
  enabled: true,
  minObservations: 4,
  patienceSteps: 3,
  minImprovementEpsilon: 1e-4,
  microTuneRatioThreshold: 0.75,
};

function makeObs(
  step: number,
  score: number,
  diffLines: number,
  isStructuralChange = false,
  actionSummary = `step ${step}`,
): JudgeObservation {
  return { step, score, diffLines, isStructuralChange, actionSummary };
}

describe("lubySequenceValue", () => {
  test("matches the exact first 31 values (1-indexed)", () => {
    const expected = [
      1, 1, 2, 1, 1, 2, 4,
      1, 1, 2, 1, 1, 2, 4, 8,
      1, 1, 2, 1, 1, 2, 4,
      1, 1, 2, 1, 1, 2, 4, 8, 16,
    ];
    const actual = Array.from({ length: 31 }, (_, i) => lubySequenceValue(i + 1));
    expect(actual).toEqual(expected);
  });

  test("always returns a positive power of 2", () => {
    for (let i = 1; i <= 255; i++) {
      const value = lubySequenceValue(i);
      expect(value).toBeGreaterThanOrEqual(1);
      expect(Math.log2(value) % 1).toBe(0);
    }
    expect(lubySequenceValue(1023)).toBe(512);
    expect(lubySequenceValue(1024)).toBe(1);
  });

  test("throws RangeError for invalid indices", () => {
    expect(() => lubySequenceValue(0)).toThrow(RangeError);
    expect(() => lubySequenceValue(-3)).toThrow(RangeError);
    expect(() => lubySequenceValue(1.5)).toThrow(RangeError);
    expect(() => lubySequenceValue(Number.NaN)).toThrow(RangeError);
    expect(() => lubySequenceValue(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("computeLubyLegBudget and computeLubyLegTimeout", () => {
  test("scales budget by Luby sequence and clamps to maxBudgetUsd", () => {
    const base = 1.5;
    const max = 6.0;
    const budgets = Array.from({ length: 15 }, (_, legIndex) =>
      computeLubyLegBudget(legIndex, base, max),
    );
    expect(budgets).toEqual([
      1.5, 1.5, 3.0, 1.5, 1.5, 3.0, 6.0,
      1.5, 1.5, 3.0, 1.5, 1.5, 3.0, 6.0, 6.0,
    ]);
  });

  test("scales timeout by Luby sequence and clamps to maxTimeoutMs", () => {
    const base = 60_000;
    const max = 240_000;
    const timeouts = Array.from({ length: 15 }, (_, legIndex) =>
      computeLubyLegTimeout(legIndex, base, max),
    );
    expect(timeouts).toEqual([
      60_000, 60_000, 120_000, 60_000, 60_000, 120_000, 240_000,
      60_000, 60_000, 120_000, 60_000, 60_000, 120_000, 240_000, 240_000,
    ]);
  });

  test("rejects negative or non-finite arguments", () => {
    expect(() => computeLubyLegBudget(-1, 1, 10)).toThrow(RangeError);
    expect(() => computeLubyLegBudget(0, -1, 10)).toThrow(RangeError);
    expect(() => computeLubyLegBudget(0, 1, Number.NaN)).toThrow(RangeError);
    expect(() => computeLubyLegTimeout(-1, 1000, 5000)).toThrow(RangeError);
    expect(() => computeLubyLegTimeout(0, Number.POSITIVE_INFINITY, 5000)).toThrow(RangeError);
    expect(() => computeLubyLegTimeout(0, 1000, -1)).toThrow(RangeError);
  });
});

describe("DualEmaStallJudge", () => {
  test("exports expected default dual-EMA configuration", () => {
    expect(DEFAULT_DUAL_EMA_CONFIG).toEqual({
      fastAlpha: 0.35,
      slowAlpha: 0.08,
      gainCollapseRatio: 0.25,
      diffShrinkRatio: 0.20,
      minObservations: 4,
    });
  });

  test("continues when judge is disabled or observations are below minObservations", async () => {
    const judge = new DualEmaStallJudge();
    const flat = [
      makeObs(0, 10, 50, true),
      makeObs(1, 10, 50, false),
      makeObs(2, 10, 50, false),
    ];

    const disabledDecision = await judge.evaluate(
      [...flat, makeObs(3, 10, 50, false), makeObs(4, 10, 50, false)],
      { ...BASE_JUDGE_CONFIG, enabled: false },
      "max",
    );
    expect(disabledDecision.verdict).toBe("continue");
    expect(disabledDecision.shouldWipe).toBe(false);

    const shortDecision = await judge.evaluate(flat, BASE_JUDGE_CONFIG, "max");
    expect(shortDecision.verdict).toBe("continue");
    expect(shortDecision.shouldWipe).toBe(false);
  });

  test("continues on steady progress for both max and min directions", async () => {
    const judge = new DualEmaStallJudge();

    const maxObs = [
      makeObs(0, 10, 100, true),
      makeObs(1, 12, 95, true),
      makeObs(2, 14, 90, true),
      makeObs(3, 16, 105, true),
      makeObs(4, 18, 88, true),
      makeObs(5, 20, 92, true),
    ];
    const maxDecision = await judge.evaluate(maxObs, BASE_JUDGE_CONFIG, "max");
    expect(maxDecision.verdict).toBe("continue");
    expect(maxDecision.shouldWipe).toBe(false);

    const minObs = [
      makeObs(0, 100, 100, true),
      makeObs(1, 95, 95, true),
      makeObs(2, 90, 90, true),
      makeObs(3, 85, 105, true),
      makeObs(4, 80, 88, true),
      makeObs(5, 75, 92, true),
    ];
    const minDecision = await judge.evaluate(minObs, BASE_JUDGE_CONFIG, "min");
    expect(minDecision.verdict).toBe("continue");
    expect(minDecision.shouldWipe).toBe(false);
  });

  test("triggers stall_plateau when score gain EMA collapses (max & min)", async () => {
    const judge = new DualEmaStallJudge();

    const maxPlateau = [
      makeObs(0, 10, 80, true),
      makeObs(1, 12, 85, true),
      makeObs(2, 15, 75, true),
      makeObs(3, 15, 70, false),
      makeObs(4, 15, 65, false),
      makeObs(5, 15, 60, false),
      makeObs(6, 15, 55, false),
      makeObs(7, 15, 50, false),
    ];
    const maxDecision = await judge.evaluate(maxPlateau, BASE_JUDGE_CONFIG, "max");
    expect(maxDecision.verdict).toBe("stall_plateau");
    expect(maxDecision.shouldWipe).toBe(true);

    const minPlateau = [
      makeObs(0, 50, 80, true),
      makeObs(1, 48, 85, true),
      makeObs(2, 45, 75, true),
      makeObs(3, 45, 70, false),
      makeObs(4, 45, 65, false),
      makeObs(5, 45, 60, false),
      makeObs(6, 45, 55, false),
      makeObs(7, 45, 50, false),
    ];
    const minDecision = await judge.evaluate(minPlateau, BASE_JUDGE_CONFIG, "min");
    expect(minDecision.verdict).toBe("stall_plateau");
    expect(minDecision.shouldWipe).toBe(true);
  });

  test("triggers stall_micro_tuning when diffLines shrinks dramatically", async () => {
    const judge = new DualEmaStallJudge();

    const shrinkingEdits = [
      makeObs(0, 10, 120, true, "major rewrite"),
      makeObs(1, 14, 110, true, "architecture refactor"),
      makeObs(2, 16, 95, true, "algorithm swap"),
      makeObs(3, 16.01, 10, false, "tweak constant"),
      makeObs(4, 16.01, 5, false, "adjust threshold"),
      makeObs(5, 16.01, 3, false, "tiny patch"),
      makeObs(6, 16.01, 2, false, "micro edit"),
      makeObs(7, 16.01, 2, false, "comment tweak"),
      makeObs(8, 16.01, 1, false, "one-liner"),
    ];
    const metrics = computeDualEmaMetrics(shrinkingEdits, "max", undefined, BASE_JUDGE_CONFIG);
    expect(metrics.diffShrunk).toBe(true);
    expect(metrics.gainCollapsed).toBe(true);

    const decision = await judge.evaluate(shrinkingEdits, BASE_JUDGE_CONFIG, "max");
    expect(decision.verdict).toBe("stall_micro_tuning");
    expect(decision.shouldWipe).toBe(true);
  });

  test("handles step 0 NaN and non-finite scores without false wipes", async () => {
    const judge = new DualEmaStallJudge();

    const nanStartProgress = [
      makeObs(0, Number.NaN, 100, true, "initial broken build"),
      makeObs(1, 10, 90, true),
      makeObs(2, 12, 85, true),
      makeObs(3, 14, 95, true),
      makeObs(4, Number.POSITIVE_INFINITY, 80, false, "bad eval"),
      makeObs(5, 16, 90, true),
    ];
    const decision = await judge.evaluate(nanStartProgress, BASE_JUDGE_CONFIG, "max");
    expect(decision.verdict).toBe("continue");
    expect(decision.shouldWipe).toBe(false);

    const allNan = [
      makeObs(0, Number.NaN, 50, true),
      makeObs(1, Number.NaN, 50, false),
      makeObs(2, Number.NEGATIVE_INFINITY, 50, false),
      makeObs(3, Number.NaN, 50, false),
      makeObs(4, Number.NaN, 50, false),
    ];
    const allNanDecision = await judge.evaluate(allNan, BASE_JUDGE_CONFIG, "min");
    expect(allNanDecision.verdict).toBe("continue");
    expect(allNanDecision.shouldWipe).toBe(false);
  });

  test("does not trigger stall_plateau when a recent structural breakthrough occurred", async () => {
    const judge = new DualEmaStallJudge();

    const breakthrough = [
      makeObs(0, 10, 80, true),
      makeObs(1, 20, 80, true),
      makeObs(2, 20, 80, false),
      makeObs(3, 20, 80, false),
      makeObs(4, 20, 80, false),
      makeObs(5, 20, 80, false),
      makeObs(6, 20, 80, false),
      makeObs(7, 21, 90, true, "structural breakthrough"),
    ];
    const metrics = computeDualEmaMetrics(breakthrough, "max", undefined, BASE_JUDGE_CONFIG);
    expect(metrics.hasRecentStructuralBreakthrough).toBe(true);

    const decision = await judge.evaluate(breakthrough, BASE_JUDGE_CONFIG, "max");
    expect(decision.verdict).toBe("continue");
    expect(decision.shouldWipe).toBe(false);
  });

  test("validates DualEmaConfig bounds", () => {
    expect(() => new DualEmaStallJudge({ fastAlpha: 0 })).toThrow(RangeError);
    expect(() => new DualEmaStallJudge({ fastAlpha: 1.5 })).toThrow(RangeError);
    expect(() => new DualEmaStallJudge({ slowAlpha: -0.1 })).toThrow(RangeError);
    expect(() => new DualEmaStallJudge({ gainCollapseRatio: -1 })).toThrow(RangeError);
    expect(() => new DualEmaStallJudge({ diffShrinkRatio: Number.NaN })).toThrow(RangeError);
    expect(() => new DualEmaStallJudge({ minObservations: 0 })).toThrow(RangeError);
  });
});
