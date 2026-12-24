import { describe, expect, test } from './test-compat.ts';
import * as fc from 'fast-check';
import {
  AlpsAgeLayer,
  AlpsArchive,
  KISSAT_DEFAULT_CYCLE,
  KISSAT_DEFAULT_PREFIX,
  MapElitesArchive,
  RephasingScheduler,
  computeAlpsMaxAge,
  computeParentDecayWeight,
  createSeededRng,
  makeNicheKey,
  selectDistinctNichePair,
  type RephasingMode,
} from '../src/rephasing-archive.ts';

describe('createSeededRng', () => {
  test('is deterministic for identical seeds and stays in [0, 1)', () => {
    const a = createSeededRng(42);
    const b = createSeededRng(42);
    for (let i = 0; i < 100; i++) {
      const va = a();
      const vb = b();
      expect(va).toBe(vb);
      expect(va).toBeGreaterThanOrEqual(0);
      expect(va).toBeLessThan(1);
    }
  });

  test('produces distinct sequences for different seeds', () => {
    const a = createSeededRng(1);
    const b = createSeededRng(2);
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    expect(seqA).not.toEqual(seqB);
  });
});

describe('RephasingScheduler', () => {
  test('follows default Kissat OI(BWOBWI)ω sequence across multiple cycles', () => {
    const scheduler = new RephasingScheduler();
    const expected: RephasingMode[] = [
      ...KISSAT_DEFAULT_PREFIX,
      ...KISSAT_DEFAULT_CYCLE,
      ...KISSAT_DEFAULT_CYCLE,
    ];
    for (let i = 0; i < expected.length; i++) {
      expect(scheduler.nextMode(i)).toBe(expected[i]!);
    }
  });

  test('advances internal cursor when legIndex is omitted and resets cleanly', () => {
    const scheduler = new RephasingScheduler();
    const firstPass = Array.from({ length: 8 }, () => scheduler.nextMode());
    expect(firstPass).toEqual([
      'original',
      'inverted',
      'best',
      'walk',
      'original',
      'best',
      'walk',
      'inverted',
    ]);
    scheduler.reset();
    expect(scheduler.nextMode()).toBe('original');
    expect(scheduler.nextMode()).toBe('inverted');
  });

  test('supports custom prefix, cycle, and periodic crossover injection', () => {
    const scheduler = new RephasingScheduler({
      prefix: ['original'],
      cycle: ['best', 'walk'],
      crossoverEvery: 3,
    });
    expect(scheduler.nextMode(0)).toBe('original');
    expect(scheduler.nextMode(1)).toBe('best');
    expect(scheduler.nextMode(2)).toBe('crossover'); // (2 + 1) % 3 === 0
    expect(scheduler.nextMode(3)).toBe('best');
    expect(scheduler.nextMode(4)).toBe('walk');
    expect(scheduler.nextMode(5)).toBe('crossover');
  });

  test('rejects invalid cycle and negative legIndex', () => {
    expect(() => new RephasingScheduler({ cycle: [] })).toThrow();
    const scheduler = new RephasingScheduler();
    expect(() => scheduler.nextMode(-1)).toThrow();
  });

  test('selectCrossoverParents returns two distinct parents from different architecture niches', () => {
    const archive = new MapElitesArchive({ direction: 'min', rng: createSeededRng(7) });
    archive.insert({
      id: 'a1',
      score: 10,
      descriptor: { architectureTag: 'hash', complexityBucket: 'low', costBucket: 'low' },
    });
    archive.insert({
      id: 'a2',
      score: 9,
      descriptor: { architectureTag: 'hash', complexityBucket: 'high', costBucket: 'low' },
    });
    archive.insert({
      id: 'b1',
      score: 12,
      descriptor: { architectureTag: 'trie', complexityBucket: 'low', costBucket: 'mid' },
    });

    const scheduler = new RephasingScheduler({ rng: createSeededRng(99) });
    for (let i = 0; i < 50; i++) {
      const pair = scheduler.selectCrossoverParents(archive);
      expect(pair).not.toBeNull();
      const [p1, p2] = pair!;
      expect(p1.id).not.toBe(p2.id);
      expect(p1.descriptor.architectureTag).not.toBe(p2.descriptor.architectureTag);
    }
  });

  test('selectCrossoverParents returns null when fewer than two distinct architectures exist', () => {
    const archive = new MapElitesArchive({ direction: 'max' });
    archive.insert({
      id: 'only-1',
      score: 1,
      descriptor: { architectureTag: 'mono', complexityBucket: 1, costBucket: 1 },
    });
    archive.insert({
      id: 'only-2',
      score: 2,
      descriptor: { architectureTag: 'mono', complexityBucket: 2, costBucket: 1 },
    });
    expect(archive.selectCrossoverParents(createSeededRng(5))).toBeNull();
    expect(
      selectDistinctNichePair(
        [
          { id: 'x', architectureTag: 'same' },
          { id: 'y', architectureTag: 'same' },
        ],
        createSeededRng(5),
      ),
    ).toBeNull();
  });
});

describe('AlpsAgeLayer & AlpsArchive', () => {
  test('computes polynomial (n^2) and exponential (2^n) age limits', () => {
    expect([0, 1, 2, 3].map((i) => computeAlpsMaxAge(i, 'polynomial', 1))).toEqual([1, 4, 9, 16]);
    expect([0, 1, 2, 3].map((i) => computeAlpsMaxAge(i, 'polynomial', 2))).toEqual([2, 8, 18, 32]);
    expect([0, 1, 2, 3].map((i) => computeAlpsMaxAge(i, 'exponential', 1))).toEqual([2, 4, 8, 16]);
    expect([0, 1, 2, 3].map((i) => computeAlpsMaxAge(i, 'exponential', 3))).toEqual([6, 12, 24, 48]);
  });

  test('strictly isolates young high-potential architecture from old champions (min direction)', () => {
    const archive = new AlpsArchive({
      direction: 'min',
      layerCount: 4,
      ageGap: 1,
      agingScheme: 'polynomial',
      layerCapacity: 2,
      rng: createSeededRng(123),
    });

    // Old champion with dramatically better score (lower is better).
    const champRes = archive.insert({
      id: 'old-champ',
      score: 0.01,
      lineageAge: 50,
      architectureTag: 'legacy-tuned',
    });
    expect(champRes.inserted).toBe(true);
    expect(champRes.layerIndex).toBe(3);

    // Young refactored architectures with worse initial scores.
    const young1 = archive.insert({
      id: 'young-refactor-a',
      score: 50,
      lineageAge: 0,
      architectureTag: 'new-simd',
    });
    const young2 = archive.insert({
      id: 'young-refactor-b',
      score: 40,
      lineageAge: 1,
      architectureTag: 'new-radix',
    });
    expect(young1.inserted).toBe(true);
    expect(young1.layerIndex).toBe(0);
    expect(young2.inserted).toBe(true);
    expect(young2.layerIndex).toBe(0);

    // Another old champion cannot enter or evict layer 0.
    const champ2 = archive.insert({
      id: 'old-champ-2',
      score: 0.005,
      lineageAge: 30,
    });
    expect(champ2.layerIndex).toBe(3);

    const layer0Ids = archive.getLayer(0)!.entries.map((e) => e.id);
    expect(layer0Ids).toEqual(['young-refactor-a', 'young-refactor-b']);
    expect(archive.getBestOverall()?.id).toBe('old-champ-2');
    expect(archive.selectParent(0, createSeededRng(1))?.lineageAge).toBeLessThanOrEqual(1);
  });

  test('enforces max direction for both layer eviction and best selection', () => {
    const layer = new AlpsAgeLayer({
      index: 0,
      minAge: 0,
      maxAge: 2,
      capacity: 2,
      direction: 'max',
    });
    expect(layer.insert({ id: 'a', score: 10, lineageAge: 0 }).inserted).toBe(true);
    expect(layer.insert({ id: 'b', score: 20, lineageAge: 0 }).inserted).toBe(true);
    expect(layer.insert({ id: 'c', score: 5, lineageAge: 0 }).inserted).toBe(false);
    const rep = layer.insert({ id: 'd', score: 30, lineageAge: 0 });
    expect(rep.inserted).toBe(true);
    expect(rep.evictedId).toBe('a');
    expect(layer.getBest()?.id).toBe('d');
  });

  test('promoteAged moves aged entries upward and respects isolated competition in target layer', () => {
    const archive = new AlpsArchive({
      direction: 'max',
      layerCount: 3,
      ageGap: 1,
      agingScheme: 'polynomial', // maxAges: 1, 4, Infinity
      layerCapacity: 2,
    });

    archive.insert({ id: 'young-star', score: 100, lineageAge: 1 });
    archive.insert({ id: 'mid-weak', score: 10, lineageAge: 2 });
    archive.insert({ id: 'mid-ok', score: 50, lineageAge: 3 });

    archive.ageAll(1); // young-star becomes age 2 -> promotes from layer 0 to layer 1
    const events = archive.promoteAged();
    const starEvent = events.find((e) => e.entryId === 'young-star');
    expect(starEvent).toEqual({
      entryId: 'young-star',
      fromLayer: 0,
      toLayer: 1,
      promoted: true,
      evictedId: 'mid-weak',
    });
    expect(archive.getLayer(0)!.size()).toBe(0);
    expect(archive.getLayer(1)!.entries.map((e) => e.id).sort()).toEqual(['mid-ok', 'young-star']);
  });
});

describe('MapElitesArchive', () => {
  test('replaces only within the same niche cell for min and max directions', () => {
    const minArchive = new MapElitesArchive({ direction: 'min' });
    const d1 = { architectureTag: 'bfs', complexityBucket: 'low', costBucket: 'low' };
    const d2 = { architectureTag: 'dfs', complexityBucket: 'low', costBucket: 'low' };

    expect(makeNicheKey(d1)).not.toBe(makeNicheKey(d2));
    expect(minArchive.insert({ id: 'b1', score: 10, descriptor: d1 }).inserted).toBe(true);
    expect(minArchive.insert({ id: 'd1', score: 50, descriptor: d2 }).inserted).toBe(true); // different niche
    expect(minArchive.insert({ id: 'b-worse', score: 12, descriptor: d1 }).inserted).toBe(false);
    const bBetter = minArchive.insert({ id: 'b-better', score: 7, descriptor: d1 });
    expect(bBetter.inserted).toBe(true);
    expect(bBetter.replacedId).toBe('b1');
    expect(minArchive.size()).toBe(2);
    expect(minArchive.getCell(d1)?.id).toBe('b-better');
    expect(minArchive.getCell(d2)?.id).toBe('d1');

    const maxArchive = new MapElitesArchive({ direction: 'max' });
    expect(maxArchive.insert({ id: 'm1', score: 10, descriptor: d1 }).inserted).toBe(true);
    expect(maxArchive.insert({ id: 'm-worse', score: 8, descriptor: d1 }).inserted).toBe(false);
    expect(maxArchive.insert({ id: 'm-better', score: 15, descriptor: d1 }).replacedId).toBe('m1');
    expect(maxArchive.getBestOverall()?.id).toBe('m-better');
  });

  test('ShinkaEvolve decay weight is strictly monotonically decreasing in childrenCount', () => {
    let prev = computeParentDecayWeight(0);
    expect(prev).toBe(1);
    for (let c = 1; c <= 20; c++) {
      const next = computeParentDecayWeight(c);
      expect(next).toBeCloseTo(1 / (1 + c), 12);
      expect(next).toBeLessThan(prev);
      prev = next;
    }
  });

  test('MMAS floor guarantees probability >= tauMin when M * tauMin <= 1 and sums to 1', () => {
    const archive = new MapElitesArchive({ direction: 'min', tauMin: 0.05 });
    for (let i = 0; i < 5; i++) {
      archive.insert({
        id: `n${i}`,
        score: i,
        descriptor: { architectureTag: `arch-${i}`, complexityBucket: 1, costBucket: 1 },
        childrenCount: i === 0 ? 1000 : 0,
      });
    }

    const dist = archive.getSamplingProbabilities();
    const sum = dist.reduce((acc, item) => acc + item.probability, 0);
    expect(sum).toBeCloseTo(1, 12);
    for (const item of dist) {
      expect(item.probability).toBeGreaterThanOrEqual(0.05 - 1e-12);
    }

    const heavilyExploited = dist.find((d) => d.entry.id === 'n0')!;
    const fresh = dist.find((d) => d.entry.id === 'n1')!;
    expect(heavilyExploited.probability).toBeGreaterThanOrEqual(0.05 - 1e-12);
    expect(fresh.probability).toBeGreaterThan(heavilyExploited.probability);
  });

  test('MMAS degrades smoothly to uniform > 0 when M * tauMin > 1', () => {
    const archive = new MapElitesArchive({ direction: 'min', tauMin: 0.25 });
    for (let i = 0; i < 6; i++) {
      archive.insert({
        id: `n${i}`,
        score: i,
        descriptor: { architectureTag: `arch-${i}`, complexityBucket: 1, costBucket: 1 },
      });
    }
    const dist = archive.getSamplingProbabilities();
    const sum = dist.reduce((acc, item) => acc + item.probability, 0);
    expect(sum).toBeCloseTo(1, 12);
    for (const item of dist) {
      expect(item.probability).toBeCloseTo(1 / 6, 12);
      expect(item.probability).toBeGreaterThan(0);
    }
  });

  test('selectParent is deterministic with injected PRNG and reflects recordChildSpawned', () => {
    const build = (): MapElitesArchive => {
      const a = new MapElitesArchive({ direction: 'min', tauMin: 0.05 });
      a.insert({
        id: 'p1',
        score: 1,
        descriptor: { architectureTag: 'a', complexityBucket: 1, costBucket: 1 },
      });
      a.insert({
        id: 'p2',
        score: 2,
        descriptor: { architectureTag: 'b', complexityBucket: 1, costBucket: 1 },
      });
      return a;
    };

    const a1 = build();
    const a2 = build();
    const rng1 = createSeededRng(2026);
    const rng2 = createSeededRng(2026);
    const picks1 = Array.from({ length: 20 }, () => a1.selectParent(rng1)?.id);
    const picks2 = Array.from({ length: 20 }, () => a2.selectParent(rng2)?.id);
    expect(picks1).toEqual(picks2);

    const before = a1.getSamplingProbabilities().find((p) => p.entry.id === 'p1')!.probability;
    expect(a1.recordChildSpawned('p1', 5)).toBe(true);
    const after = a1.getSamplingProbabilities().find((p) => p.entry.id === 'p1')!.probability;
    expect(after).toBeLessThan(before);
    expect(a1.recordChildSpawned('missing', 1)).toBe(false);
  });
});

describe('Property-based tests', () => {
  test('RephasingScheduler always returns valid RephasingMode values', () => {
    const valid = new Set<RephasingMode>(['best', 'original', 'inverted', 'walk', 'crossover']);
    const scheduler = new RephasingScheduler({ crossoverEvery: 5 });
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1000 }), (legIndex) => {
        expect(valid.has(scheduler.nextMode(legIndex))).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  test('MAP-Elites probabilities always sum to 1 and stay strictly positive', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 1, maxLength: 30 }),
        fc.double({ min: 0.001, max: 0.4, noNaN: true }),
        (childCounts, tauMin) => {
          const archive = new MapElitesArchive({ direction: 'min', tauMin });
          childCounts.forEach((childrenCount, idx) => {
            archive.insert({
              id: `e-${idx}`,
              score: idx,
              descriptor: {
                architectureTag: `arch-${idx}`,
                complexityBucket: 0,
                costBucket: 0,
              },
              childrenCount,
            });
          });
          const dist = archive.getSamplingProbabilities();
          const total = dist.reduce((acc, item) => acc + item.probability, 0);
          expect(Math.abs(total - 1)).toBeLessThan(1e-9);
          const expectedFloor = Math.min(tauMin, 1 / dist.length);
          for (const item of dist) {
            expect(item.probability).toBeGreaterThanOrEqual(expectedFloor - 1e-12);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  test('ALPS never places an entry with age > layer.maxAge in that layer', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'min' | 'max'>('min', 'max'),
        fc.constantFrom<'polynomial' | 'exponential'>('polynomial', 'exponential'),
        fc.array(
          fc.record({
            id: fc.string({ minLength: 1, maxLength: 8 }),
            score: fc.double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true }),
            lineageAge: fc.integer({ min: 0, max: 40 }),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        (direction, agingScheme, entries) => {
          const archive = new AlpsArchive({ direction, agingScheme, layerCount: 5, layerCapacity: 4 });
          for (const entry of entries) {
            archive.insert(entry);
          }
          for (const layer of archive.getLayers()) {
            for (const item of layer.entries) {
              expect(item.lineageAge).toBeLessThanOrEqual(layer.maxAge);
            }
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});
