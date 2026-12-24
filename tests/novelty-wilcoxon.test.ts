import { describe, expect, test } from './test-compat.ts';
import {
  NoveltyRejectionGate,
  PatientPruner,
  WilcoxonPruner,
  type PairwisePruner,
  type PruneDecision,
} from '../src/novelty-wilcoxon.ts';

describe('NoveltyRejectionGate', () => {
  const baselineCode = `
export function scoreCandidates(items: number[], alpha: number, beta: number): number {
  let total = 0;
  let penalty = 0;
  for (let i = 0; i < items.length; i += 1) {
    const value = items[i] ?? 0;
    const weighted = value * alpha + Math.sqrt(Math.abs(value)) * beta;
    if (weighted > 10) {
      total += weighted * 0.95;
    } else {
      penalty += Math.abs(weighted) * 0.15;
    }
  }
  const normalized = items.length > 0 ? (total - penalty) / items.length : 0;
  return Number.isFinite(normalized) ? normalized : 0;
}
`;

  test('accepts any candidate when archive is empty', () => {
    const gate = new NoveltyRejectionGate();
    const res = gate.evaluateNovelty(baselineCode, []);
    expect(res.accepted).toBe(true);
    expect(res.maxSimilarity).toBe(0);
    expect(res.nearestIndex).toBe(-1);
    expect(res.noveltyScore).toBe(1);
    expect(res.reason.length).toBeGreaterThan(0);
  });

  test('rejects exact duplicate and whitespace-only reformats', () => {
    const gate = new NoveltyRejectionGate();
    const dup = gate.evaluateNovelty(baselineCode, [baselineCode]);
    expect(dup.accepted).toBe(false);
    expect(dup.maxSimilarity).toBe(1);
    expect(dup.nearestIndex).toBe(0);
    expect(dup.noveltyScore).toBe(0);

    const reformatted = baselineCode.replace(/\n+/g, '   ').replace(/  /g, '\t');
    const reformatRes = gate.evaluateNovelty(reformatted, [baselineCode]);
    expect(reformatRes.accepted).toBe(false);
    expect(reformatRes.maxSimilarity).toBe(1);
    expect(reformatRes.noveltyScore).toBe(0);
  });

  test('rejects micro-tuning edits (single constant tweak)', () => {
    const gate = new NoveltyRejectionGate({ similarityThreshold: 0.94, shingleK: 3 });
    const microTuned = baselineCode.replace('0.95', '0.96');
    const res = gate.evaluateNovelty(microTuned, [baselineCode]);
    expect(res.accepted).toBe(false);
    expect(res.maxSimilarity).toBeGreaterThanOrEqual(0.94);
    expect(res.nearestIndex).toBe(0);
    expect(res.noveltyScore).toBeCloseTo(1 - res.maxSimilarity, 10);
  });

  test('accepts substantially refactored implementation', () => {
    const gate = new NoveltyRejectionGate({ similarityThreshold: 0.94, shingleK: 3 });
    const refactored = `
export class StreamingQuantileEstimator {
  private readonly buckets: Map<string, number> = new Map();

  observe(sample: number, label: string): void {
    const prev = this.buckets.get(label) ?? 0;
    this.buckets.set(label, prev + Math.log1p(Math.abs(sample)));
  }

  estimateMedian(): number {
    const sorted = Array.from(this.buckets.values()).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted[mid] ?? 0;
  }
}
`;
    const res = gate.evaluateNovelty(refactored, [baselineCode]);
    expect(res.accepted).toBe(true);
    expect(res.maxSimilarity).toBeLessThan(0.5);
    expect(res.noveltyScore).toBeGreaterThan(0.5);
  });

  test('identifies nearest archive index across multiple entries', () => {
    const gate = new NoveltyRejectionGate();
    const otherCode = 'function sortMatrixRows(grid: number[][]) { return grid.map(r => r.sort()); }';
    const microTuned = baselineCode.replace('0.15', '0.16');
    const res = gate.evaluateNovelty(microTuned, [otherCode, baselineCode]);
    expect(res.nearestIndex).toBe(1);
    expect(res.accepted).toBe(false);
  });

  test('handles empty text and single-line very short code without NaN or division by zero', () => {
    const gate = new NoveltyRejectionGate();

    const emptyVsNonEmpty = gate.evaluateNovelty('', [baselineCode]);
    expect(Number.isFinite(emptyVsNonEmpty.maxSimilarity)).toBe(true);
    expect(emptyVsNonEmpty.maxSimilarity).toBe(0);
    expect(emptyVsNonEmpty.accepted).toBe(true);

    const emptyVsEmpty = gate.evaluateNovelty('   \n\t  ', ['']);
    expect(Number.isFinite(emptyVsEmpty.maxSimilarity)).toBe(true);
    expect(emptyVsEmpty.maxSimilarity).toBe(1);
    expect(emptyVsEmpty.accepted).toBe(false);

    const shortA = gate.evaluateNovelty('x', ['y']);
    expect(Number.isFinite(shortA.maxSimilarity)).toBe(true);
    expect(shortA.accepted).toBe(true);

    const shortSame = gate.evaluateNovelty('return 1;', ['return 1;']);
    expect(shortSame.maxSimilarity).toBe(1);
    expect(shortSame.accepted).toBe(false);

    const punctOnly = gate.evaluateNovelty('+++', ['---']);
    expect(Number.isFinite(punctOnly.maxSimilarity)).toBe(true);
    expect(punctOnly.accepted).toBe(true);
  });

  test('validates constructor configuration bounds', () => {
    expect(() => new NoveltyRejectionGate({ similarityThreshold: 1.5 })).toThrow(RangeError);
    expect(() => new NoveltyRejectionGate({ similarityThreshold: -0.1 })).toThrow(RangeError);
    expect(() => new NoveltyRejectionGate({ shingleK: 0 })).toThrow(RangeError);
    expect(() => new NoveltyRejectionGate({ cosineWeight: 1.2 })).toThrow(RangeError);
  });
});

describe('WilcoxonPruner', () => {
  test('exact p-value matches theoretical 1/2^n when all differences are strictly worse', () => {
    const pruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.05, minStartupSteps: 2 });
    // n = 6, distinct positive diffs => W+ = 21, exact P(W+ >= 21) = 1/64 = 0.015625
    const best = { i1: 1, i2: 2, i3: 3, i4: 4, i5: 5, i6: 6 };
    const cand = { i1: 2, i2: 4, i3: 6, i4: 8, i5: 10, i6: 12 };
    const res = pruner.shouldPrune(cand, best);
    expect(res.shouldPrune).toBe(true);
    expect(res.nPaired).toBe(6);
    expect(res.nEffective).toBe(6);
    expect(res.statistic).toBe(21);
    expect(res.rawPValue).toBeCloseTo(1 / 64, 10);
    expect(res.pValue).toBeCloseTo(1 / 64, 10);
  });

  test('prunes obviously worse candidate under both min and max directions', () => {
    const minPruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.1, minStartupSteps: 4 });
    const maxPruner = new WilcoxonPruner({ direction: 'max', pThreshold: 0.1, minStartupSteps: 4 });

    const bestMin = { a: 10, b: 12, c: 11, d: 13, e: 14, f: 15 };
    const worseMin = { a: 20, b: 23, c: 25, d: 28, e: 30, f: 35 };
    expect(minPruner.shouldPrune(worseMin, bestMin).shouldPrune).toBe(true);
    expect(minPruner.shouldPrune(bestMin, worseMin).shouldPrune).toBe(false);

    const bestMax = { a: 90, b: 92, c: 91, d: 93, e: 94, f: 95 };
    const worseMax = { a: 70, b: 71, c: 69, d: 68, e: 67, f: 66 };
    expect(maxPruner.shouldPrune(worseMax, bestMax).shouldPrune).toBe(true);
    expect(maxPruner.shouldPrune(bestMax, worseMax).shouldPrune).toBe(false);
  });

  test('does not prune when candidate equals best (all zero differences)', () => {
    const pruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.1, minStartupSteps: 2 });
    const scores = { a: 1.5, b: 2.5, c: 3.5, d: 4.5, e: 5.5 };
    const res = pruner.shouldPrune(scores, scores);
    expect(res.shouldPrune).toBe(false);
    expect(res.nPaired).toBe(5);
    expect(res.nEffective).toBe(0);
    expect(res.pValue).toBe(1);
  });

  test('handles ties via tie-averaged ranks and normal approximation with tie correction', () => {
    const pruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.05, minStartupSteps: 2 });
    // All diffs = +1 (8-way tie, avg rank = 4.5, W+ = 36)
    const best = { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1 };
    const worse = { a: 2, b: 2, c: 2, d: 2, e: 2, f: 2, g: 2, h: 2 };
    const res = pruner.shouldPrune(worse, best);
    expect(res.shouldPrune).toBe(true);
    expect(res.statistic).toBe(36);
    expect(res.pValue).toBeLessThan(0.05);
  });

  test('handles large sample size (n > 20) via normal approximation', () => {
    const pruner = new WilcoxonPruner({ direction: 'max', pThreshold: 0.01, minStartupSteps: 5 });
    const best: Record<string, number> = {};
    const worse: Record<string, number> = {};
    for (let i = 1; i <= 25; i += 1) {
      best[`inst_${i}`] = 100;
      worse[`inst_${i}`] = 100 - i;
    }
    const res = pruner.shouldPrune(worse, best);
    expect(res.shouldPrune).toBe(true);
    expect(res.nPaired).toBe(25);
    expect(res.nEffective).toBe(25);
    expect(res.pValue).toBeLessThan(0.001);
  });

  test('strictly refuses to prune on NaN, Infinity, or -Infinity', () => {
    const pruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.5, minStartupSteps: 2 });
    const best = { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 };

    const withNaN = { a: 10, b: 10, c: 10, d: 10, e: 10, f: Number.NaN };
    expect(pruner.shouldPrune(withNaN, best).shouldPrune).toBe(false);

    const withInf = { a: 10, b: 10, c: 10, d: 10, e: 10, f: Number.POSITIVE_INFINITY };
    expect(pruner.shouldPrune(withInf, best).shouldPrune).toBe(false);

    const withNegInfBest = { a: Number.NEGATIVE_INFINITY, b: 1, c: 1, d: 1, e: 1, f: 1 };
    const cand = { a: 10, b: 10, c: 10, d: 10, e: 10, f: 10 };
    expect(pruner.shouldPrune(cand, withNegInfBest).shouldPrune).toBe(false);
  });

  test('does not prune when paired instances are below minStartupSteps', () => {
    const pruner = new WilcoxonPruner({ direction: 'min', pThreshold: 0.5, minStartupSteps: 5 });
    const best = { a: 1, b: 2, c: 3, d: 4 };
    const cand = { a: 100, b: 200, c: 300, d: 400, extra_unpaired: 999 };
    const res = pruner.shouldPrune(cand, best);
    expect(res.shouldPrune).toBe(false);
    expect(res.nPaired).toBe(4);
  });

  test('applies optional Pocock sequential testing correction factor', () => {
    const best = { i1: 1, i2: 2, i3: 3, i4: 4, i5: 5 };
    const cand = { i1: 2, i2: 4, i3: 6, i4: 8, i5: 10 }; // exact rawP = 1/32 = 0.03125

    const uncorrected = new WilcoxonPruner({
      direction: 'min',
      pThreshold: 0.05,
      minStartupSteps: 2,
      pocockFactor: 1,
    });
    const corrected = new WilcoxonPruner({
      direction: 'min',
      pThreshold: 0.05,
      minStartupSteps: 2,
      pocockFactor: 2,
    });

    const r1 = uncorrected.shouldPrune(cand, best);
    const r2 = corrected.shouldPrune(cand, best);
    expect(r1.shouldPrune).toBe(true);
    expect(r2.shouldPrune).toBe(false);
    expect(r2.rawPValue).toBeCloseTo(1 / 32, 10);
    expect(r2.pValue).toBeCloseTo(1 / 16, 10);
    expect(r2.pocockFactor).toBe(2);
  });

  test('validates constructor configuration bounds', () => {
    expect(() => new WilcoxonPruner({ direction: 'min', pThreshold: 0 })).toThrow(RangeError);
    expect(() => new WilcoxonPruner({ direction: 'min', minStartupSteps: 0 })).toThrow(RangeError);
    expect(() => new WilcoxonPruner({ direction: 'min', pocockFactor: 0.5 })).toThrow(RangeError);
  });
});

describe('PatientPruner', () => {
  class StubPruner implements PairwisePruner {
    resetCalls = 0;
    private signals: boolean[];
    private idx = 0;

    constructor(signals: boolean[]) {
      this.signals = signals;
    }

    shouldPrune(): PruneDecision {
      const sig = this.signals[this.idx] ?? false;
      this.idx += 1;
      return {
        shouldPrune: sig,
        reason: sig ? 'stub prune' : 'stub continue',
      };
    }

    reset(): void {
      this.resetCalls += 1;
      this.idx = 0;
    }
  }

  test('requires consecutive prune signals equal to patience and resets on continue', () => {
    const stub = new StubPruner([true, true, false, true, true, true]);
    const patient = new PatientPruner(stub, 3);

    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(1);

    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(2);

    // Non-prune resets counter
    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(0);

    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(1);

    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(2);

    const triggered = patient.shouldPrune({}, {});
    expect(triggered.shouldPrune).toBe(true);
    expect(triggered.consecutivePruneCount).toBe(3);
  });

  test('reset() clears counter and delegates to wrapped pruner', () => {
    const stub = new StubPruner([true, true]);
    const patient = new PatientPruner(stub, 2);

    expect(patient.shouldPrune({}, {}).shouldPrune).toBe(false);
    expect(patient.getConsecutiveCount()).toBe(1);

    patient.reset();
    expect(patient.getConsecutiveCount()).toBe(0);
    expect(stub.resetCalls).toBe(1);
  });

  test('integrates cleanly with WilcoxonPruner', () => {
    const wilcoxon = new WilcoxonPruner({ direction: 'min', pThreshold: 0.05, minStartupSteps: 3 });
    const patient = new PatientPruner(wilcoxon, 2);

    const best = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
    const worse = { a: 10, b: 12, c: 14, d: 16, e: 18, f: 20 };

    const first = patient.shouldPrune(worse, best);
    expect(first.shouldPrune).toBe(false);
    expect(first.consecutivePruneCount).toBe(1);

    const second = patient.shouldPrune(worse, best);
    expect(second.shouldPrune).toBe(true);
    expect(second.consecutivePruneCount).toBe(2);
  });

  test('validates patience argument', () => {
    const stub = new StubPruner([]);
    expect(() => new PatientPruner(stub, 0)).toThrow(RangeError);
    expect(() => new PatientPruner(stub, 1.5)).toThrow(RangeError);
  });
});
