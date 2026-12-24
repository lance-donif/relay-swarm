import { describe, expect, test } from './test-compat.ts';
import {
  AshaTaperScheduler,
  ParallelTemperingLadder,
  normalizeAshaConfig,
} from '../src/asha-tempering.ts';

describe('AshaTaperScheduler', () => {
  test('applies defaults and validates config invariants', () => {
    const normalized = normalizeAshaConfig({
      minResource: 1,
      maxResource: 27,
      gracePeriod: 3,
      taperMaxWidth: 6,
    });
    expect(normalized.reductionFactor).toBe(3);
    expect(normalized.brackets).toBe(3);
    expect(normalized.taperMinWidth).toBe(1);
    expect(normalized.direction).toBe('min');

    expect(() =>
      normalizeAshaConfig({
        minResource: 0,
        maxResource: 10,
        gracePeriod: 1,
        taperMaxWidth: 4,
      }),
    ).toThrow();

    expect(() =>
      normalizeAshaConfig({
        minResource: 10,
        maxResource: 5,
        gracePeriod: 1,
        taperMaxWidth: 4,
      }),
    ).toThrow();

    expect(() =>
      normalizeAshaConfig({
        minResource: 1,
        maxResource: 9,
        gracePeriod: 1,
        taperMinWidth: 5,
        taperMaxWidth: 4,
      }),
    ).toThrow();
  });

  test('computes geometric rung schedule', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 27,
      reductionFactor: 3,
      gracePeriod: 3,
      taperMaxWidth: 6,
    });
    expect(scheduler.getRungSchedule()).toEqual([1, 3, 9, 27]);
  });

  test('promotes asynchronously using top 1/eta without waiting for slow trials (min)', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 27,
      reductionFactor: 3,
      gracePeriod: 1,
      brackets: 3,
      taperMaxWidth: 6,
      direction: 'min',
    });

    // Place 6 completed trials in bracket 1 (pruning enabled), leaving a 7th slow trial unrecorded.
    scheduler.registerTrial('slow-trial', 1);
    scheduler.recordTrialResult('t1', 3, 1.0, 1);
    scheduler.recordTrialResult('t2', 3, 2.0, 1);
    scheduler.recordTrialResult('t3', 3, 3.0, 1);
    scheduler.recordTrialResult('t4', 3, 4.0, 1);
    scheduler.recordTrialResult('t5', 3, 5.0, 1);
    scheduler.recordTrialResult('t6', 3, 6.0, 1);

    // Top 1/3 of 6 completed = 2 promoted (t1, t2); t3..t6 pruned.
    expect(scheduler.shouldPromote('t1', 3)).toBe(true);
    expect(scheduler.shouldPromote('t2', 3)).toBe(true);
    expect(scheduler.shouldPromote('t3', 3)).toBe(false);
    expect(scheduler.shouldPromote('t4', 3)).toBe(false);
    expect(scheduler.shouldPromote('t5', 3)).toBe(false);
    expect(scheduler.shouldPromote('t6', 3)).toBe(false);
    expect(scheduler.shouldPromote('slow-trial', 3)).toBe(false);

    const stats = scheduler.getRungStats(3, 1);
    expect(stats.completedCount).toBe(6);
    expect(stats.keepCount).toBe(2);
    expect(stats.bestScore).toBe(1.0);
    expect(stats.cutoffScore).toBe(2.0);
  });

  test('supports max optimization direction for rung ranking', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 9,
      reductionFactor: 3,
      gracePeriod: 1,
      brackets: 2,
      taperMaxWidth: 4,
      direction: 'max',
    });

    scheduler.recordTrialResult('low', 3, 0.1, 1);
    scheduler.recordTrialResult('mid', 3, 0.5, 1);
    scheduler.recordTrialResult('high', 3, 0.9, 1);

    expect(scheduler.shouldPromote('high', 3)).toBe(true);
    expect(scheduler.shouldPromote('mid', 3)).toBe(false);
    expect(scheduler.shouldPromote('low', 3)).toBe(false);
  });

  test('enforces gracePeriod unconditional promotion below threshold', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 27,
      reductionFactor: 3,
      gracePeriod: 9,
      brackets: 3,
      taperMaxWidth: 6,
      direction: 'min',
    });

    // At rung 3 (< gracePeriod 9), even the worst trial is promoted.
    scheduler.recordTrialResult('best', 3, 1.0, 2);
    scheduler.recordTrialResult('mid', 3, 5.0, 2);
    scheduler.recordTrialResult('worst', 3, 99.0, 2);

    expect(scheduler.shouldPromote('best', 3)).toBe(true);
    expect(scheduler.shouldPromote('mid', 3)).toBe(true);
    expect(scheduler.shouldPromote('worst', 3)).toBe(true);

    // At rung 9 (>= gracePeriod 9), pruning applies normally.
    scheduler.recordTrialResult('best', 9, 1.0, 2);
    scheduler.recordTrialResult('mid', 9, 5.0, 2);
    scheduler.recordTrialResult('worst', 9, 99.0, 2);

    expect(scheduler.shouldPromote('best', 9)).toBe(true);
    expect(scheduler.shouldPromote('mid', 9)).toBe(false);
    expect(scheduler.shouldPromote('worst', 9)).toBe(false);
  });

  test('protects late-blooming architectures in bracket 0 (zero elimination)', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 27,
      reductionFactor: 3,
      gracePeriod: 1,
      brackets: 3,
      taperMaxWidth: 6,
      direction: 'min',
    });

    // In bracket 0, all trials survive even with poor early scores.
    scheduler.recordTrialResult('early-winner', 3, 0.5, 0);
    scheduler.recordTrialResult('middle', 3, 10.0, 0);
    scheduler.recordTrialResult('late-bloomer', 3, 50.0, 0);

    expect(scheduler.shouldPromote('early-winner', 3)).toBe(true);
    expect(scheduler.shouldPromote('middle', 3)).toBe(true);
    expect(scheduler.shouldPromote('late-bloomer', 3)).toBe(true);

    // Late bloomer later overtakes at rung 9.
    scheduler.recordTrialResult('early-winner', 9, 0.49, 0);
    scheduler.recordTrialResult('late-bloomer', 9, 0.1, 0);
    expect(scheduler.getRungStats(9, 0).bestScore).toBe(0.1);
  });

  test('recommendedConcurrency tapers monotonically from taperMaxWidth to taperMinWidth', () => {
    const scheduler = new AshaTaperScheduler({
      minResource: 1,
      maxResource: 27,
      gracePeriod: 3,
      taperMinWidth: 1,
      taperMaxWidth: 8,
    });

    const total = 20;
    const widths: number[] = [];
    for (let completed = 0; completed <= total; completed += 1) {
      widths.push(scheduler.recommendedConcurrency(completed, total));
    }

    expect(widths[0]).toBe(8);
    expect(widths[total]).toBe(1);

    for (let i = 1; i < widths.length; i += 1) {
      const prev = widths[i - 1]!;
      const curr = widths[i]!;
      expect(curr).toBeLessThanOrEqual(prev);
      expect(curr).toBeGreaterThanOrEqual(1);
      expect(curr).toBeLessThanOrEqual(8);
    }

    // Out-of-range inputs clamp safely.
    expect(scheduler.recommendedConcurrency(-5, total)).toBe(8);
    expect(scheduler.recommendedConcurrency(100, total)).toBe(1);
    expect(scheduler.recommendedConcurrency(0, 0)).toBe(1);
  });
});

describe('ParallelTemperingLadder', () => {
  test('assigns cold/warm/hot tiers and strictly increasing geometric temperatures', () => {
    const ladder = new ParallelTemperingLadder(6, { minTemp: 0.25, maxTemp: 4.0 });
    const slots = ladder.getSlots();

    expect(slots).toHaveLength(6);
    expect(slots[0]!.tier).toBe('cold');
    expect(slots[2]!.tier).toBe('warm');
    expect(slots[5]!.tier).toBe('hot');

    for (let i = 1; i < slots.length; i += 1) {
      expect(slots[i]!.temperature).toBeGreaterThan(slots[i - 1]!.temperature);
      expect(slots[i]!.beta).toBeLessThan(slots[i - 1]!.beta);
    }

    expect(new ParallelTemperingLadder(1).getTier(0)).toBe('cold');
    const pair = new ParallelTemperingLadder(2);
    expect(pair.getTier(0)).toBe('cold');
    expect(pair.getTier(1)).toBe('hot');
  });

  test('accepts strictly better high-temp score with probability 1 (min and max)', () => {
    const ladder = new ParallelTemperingLadder(4, { minTemp: 0.5, maxTemp: 4.0 });

    // Even with rng returning 0.999999, strictly better score MUST be accepted.
    const minSwap = ladder.attemptSwap(0, 1, 10.0, 8.0, 'min', () => 0.999999);
    expect(minSwap.probability).toBe(1);
    expect(minSwap.accepted).toBe(true);
    expect(minSwap.forcedByBetterScore).toBe(true);

    const maxSwap = ladder.attemptSwap(1, 2, 0.4, 0.9, 'max', () => 0.999999);
    expect(maxSwap.probability).toBe(1);
    expect(maxSwap.accepted).toBe(true);
    expect(maxSwap.forcedByBetterScore).toBe(true);
  });

  test('computes exact Metropolis probability within [0, 1] for worse high-temp score', () => {
    const ladder = new ParallelTemperingLadder(3, { minTemp: 0.5, maxTemp: 2.0 });
    const beta0 = ladder.getBeta(0);
    const beta1 = ladder.getBeta(1);
    const expectedProb = Math.exp(-Math.abs(1.5 - 1.0) * Math.abs(beta0 - beta1));

    const resAccept = ladder.attemptSwap(0, 1, 1.0, 1.5, 'min', () => expectedProb - 0.01);
    expect(resAccept.probability).toBeCloseTo(expectedProb, 10);
    expect(resAccept.probability).toBeGreaterThanOrEqual(0);
    expect(resAccept.probability).toBeLessThanOrEqual(1);
    expect(resAccept.accepted).toBe(true);
    expect(resAccept.forcedByBetterScore).toBe(false);

    const resReject = ladder.attemptSwap(0, 1, 1.0, 1.5, 'min', () => expectedProb + 0.01);
    expect(resReject.probability).toBeCloseTo(expectedProb, 10);
    expect(resReject.accepted).toBe(false);

    // Extreme deltaE stays safely within [0, 1].
    const extreme = ladder.computeSwapProbability(0, 2, 0, 1e9, 'min');
    expect(extreme.probability).toBe(0);
    expect(extreme.probability).toBeGreaterThanOrEqual(0);
    expect(extreme.probability).toBeLessThanOrEqual(1);
  });

  test('handles non-finite scores gracefully', () => {
    const ladder = new ParallelTemperingLadder(2);
    expect(ladder.computeSwapProbability(0, 1, 1.0, Number.NaN, 'min').probability).toBe(0);
    expect(ladder.computeSwapProbability(0, 1, Number.NaN, 1.0, 'min').probability).toBe(1);
  });

  test('adaptLadder shrinks gap when acceptance < 0.20 and widens gap when acceptance > 0.40', () => {
    // Case 1: acceptance rate = 0 (< 0.20) -> temperature ratio shrinks.
    const coldLadder = new ParallelTemperingLadder(3, { minTemp: 0.5, maxTemp: 4.5 });
    const initialRatio01 = coldLadder.getTemperature(1) / coldLadder.getTemperature(0);
    for (let i = 0; i < 10; i += 1) {
      coldLadder.attemptSwap(0, 1, 1.0, 5.0, 'min', () => 0.99);
    }
    expect(coldLadder.getAcceptanceRate(0, 1)).toBe(0);
    const shrinkRes = coldLadder.adaptLadder();
    expect(shrinkRes.adjusted).toBe(true);
    const shrunkRatio01 = coldLadder.getTemperature(1) / coldLadder.getTemperature(0);
    expect(shrunkRatio01).toBeLessThan(initialRatio01);

    // Case 2: acceptance rate = 1.0 (> 0.40) -> temperature ratio widens.
    const hotLadder = new ParallelTemperingLadder(3, { minTemp: 0.5, maxTemp: 2.0 });
    const initialHotRatio01 = hotLadder.getTemperature(1) / hotLadder.getTemperature(0);
    for (let i = 0; i < 10; i += 1) {
      hotLadder.attemptSwap(0, 1, 1.0, 0.5, 'min', () => 0.5);
    }
    expect(hotLadder.getAcceptanceRate(0, 1)).toBe(1);
    const widenRes = hotLadder.adaptLadder();
    expect(widenRes.adjusted).toBe(true);
    const widenedRatio01 = hotLadder.getTemperature(1) / hotLadder.getTemperature(0);
    expect(widenedRatio01).toBeGreaterThan(initialHotRatio01);

    // Case 3: acceptance rate inside [0.20, 0.40] (3/10 = 0.30) -> no adjustment.
    const balancedLadder = new ParallelTemperingLadder(2, { minTemp: 0.5, maxTemp: 2.0 });
    for (let i = 0; i < 3; i += 1) {
      balancedLadder.attemptSwap(0, 1, 1.0, 0.5, 'min', () => 0.5); // accepted
    }
    for (let i = 0; i < 7; i += 1) {
      balancedLadder.attemptSwap(0, 1, 1.0, 100.0, 'min', () => 0.99); // rejected
    }
    expect(balancedLadder.getAcceptanceRate(0, 1)).toBeCloseTo(0.3, 10);
    const balancedRes = balancedLadder.adaptLadder();
    expect(balancedRes.adjusted).toBe(false);
  });
});
