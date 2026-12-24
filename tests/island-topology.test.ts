import { describe, expect, test } from './test-compat.ts';
import {
  DEFAULT_EVAPORATION_RATE,
  DEFAULT_MIGRATION_INTERVAL,
  DEFAULT_MIGRATION_POLICY,
  DEFAULT_TAU_MIN,
  IslandSwarmTopology,
} from '../src/island-topology.ts';
import type { IslandTopologyKind, MigrationPolicy } from '../src/island-topology.ts';

/** Deterministic linear congruential generator returning values in [0, 1). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Asserts symmetry, uniqueness, validity, and self-loop freedom for any topology. */
function assertGraphInvariants(
  swarm: IslandSwarmTopology,
  maxDegree: number,
): void {
  for (let i = 0; i < swarm.islandCount; i++) {
    const neighbors = swarm.getNeighbors(i);
    expect(neighbors.length).toBeLessThanOrEqual(maxDegree);
    expect(new Set(neighbors).size).toBe(neighbors.length);
    expect(neighbors).not.toContain(i);
    for (const n of neighbors) {
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(swarm.islandCount);
      expect(swarm.getNeighbors(n)).toContain(i);
    }
  }
}

function runMigrationPolicy(policy: MigrationPolicy, rngValues: number[]) {
  const swarm = new IslandSwarmTopology({
    concurrency: 2,
    islandCount: 2,
    topology: 'ring',
    direction: 'min',
    eliteCapacity: 3,
    migrationInterval: 1,
    migrationRate: 1.0,
    migrationPolicy: policy,
  });

  // Island 0 has the migrant; island 1 is full with best=10, mid=20, worst=50
  swarm.recordElite(0, 'migrant-best', 1, 0);
  swarm.recordElite(1, 'best-10', 10, 0);
  swarm.recordElite(1, 'mid-20', 20, 0);
  swarm.recordElite(1, 'worst-50', 50, 0);

  let cursor = 0;
  const rng = () => rngValues[cursor++ % rngValues.length] ?? 0;

  const events = swarm.maybeMigrate(1, rng);
  const intoOne = events.find((e) => e.targetIslandId === 1);
  return { intoOne, elitesOne: swarm.getElites(1).map((e) => e.id) };
}

describe('IslandSwarmTopology', () => {
  test('partitions K >= 8 workers evenly across islands with local elite isolation', () => {
    const swarm = new IslandSwarmTopology({
      concurrency: 10,
      islandCount: 4,
      topology: 'ring',
      direction: 'min',
    });

    const sizes = Array.from({ length: 4 }, (_, id) => swarm.getIslandWorkers(id).length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(10);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);

    const seenWorkers = new Set<number>();
    for (let id = 0; id < 4; id++) {
      for (const w of swarm.getIslandWorkers(id)) {
        expect(swarm.getWorkerIsland(w)).toBe(id);
        expect(seenWorkers.has(w)).toBe(false);
        seenWorkers.add(w);
      }
    }
    expect(seenWorkers.size).toBe(10);

    // No gbest broadcast: recording in island 0 must leave islands 1..3 empty
    swarm.recordElite(0, 'art-0', 0.5, 0);
    expect(swarm.getBestElite(0)?.id).toBe('art-0');
    expect(swarm.getBestElite(1)).toBeNull();
    expect(swarm.getBestElite(2)).toBeNull();
    expect(swarm.getBestElite(3)).toBeNull();
  });

  test('ring topology is symmetric, deduplicated, self-loop free, with degree 2', () => {
    const kind: IslandTopologyKind = 'ring';
    for (const islandCount of [2, 3, 4, 8, 12]) {
      const swarm = new IslandSwarmTopology({
        concurrency: islandCount * 2,
        islandCount,
        topology: kind,
        direction: 'min',
      });
      assertGraphInvariants(swarm, 2);
      for (let i = 0; i < islandCount; i++) {
        const expectedDegree = islandCount === 2 ? 1 : 2;
        expect(swarm.getNeighbors(i).length).toBe(expectedDegree);
      }
    }
  });

  test('von_neumann 2D torus topology is symmetric, deduplicated, degree <= 4', () => {
    // Includes exact rectangles (4, 6, 9, 12) and partial last rows (5, 7, 8)
    for (const islandCount of [4, 5, 6, 7, 8, 9, 12]) {
      const swarm = new IslandSwarmTopology({
        concurrency: islandCount,
        islandCount,
        topology: 'von_neumann',
        direction: 'max',
      });
      assertGraphInvariants(swarm, 4);
      if (islandCount === 9 || islandCount === 12) {
        for (let i = 0; i < islandCount; i++) {
          expect(swarm.getNeighbors(i).length).toBe(4);
        }
      }
    }
  });

  test('isolated topology has zero neighbors and zero cross-island propagation', () => {
    const swarm = new IslandSwarmTopology({
      concurrency: 8,
      islandCount: 4,
      topology: 'isolated',
      direction: 'min',
      migrationInterval: 1,
      migrationRate: 1.0,
    });

    for (let i = 0; i < 4; i++) {
      expect(swarm.getNeighbors(i)).toEqual([]);
      swarm.recordElite(i, `local-${i}`, 10 - i, 0);
    }

    const rng = createSeededRng(42);
    for (let round = 0; round < 12; round++) {
      const events = swarm.maybeMigrate(round, rng);
      expect(events).toEqual([]);
    }

    for (let i = 0; i < 4; i++) {
      const elites = swarm.getElites(i);
      expect(elites.map((e) => e.id)).toEqual([`local-${i}`]);
      expect(elites[0]?.originIslandId).toBe(i);
    }
  });

  test('enforces sparse migration interval, rate limit, and never self-migrates', () => {
    const islandCount = 8;
    const migrationRate = 0.25; // max 2 migrations per migration round
    const swarm = new IslandSwarmTopology({
      concurrency: 16,
      islandCount,
      topology: 'von_neumann',
      direction: 'min',
      migrationRate,
    });

    expect(swarm.migrationInterval).toBe(DEFAULT_MIGRATION_INTERVAL);
    expect(swarm.migrationPolicy).toBe(DEFAULT_MIGRATION_POLICY);
    expect(swarm.evaporationRate).toBe(DEFAULT_EVAPORATION_RATE);
    expect(swarm.tauMin).toBe(DEFAULT_TAU_MIN);

    for (let i = 0; i < islandCount; i++) {
      swarm.recordElite(i, `seed-${i}`, i + 1, 0);
    }

    const rng = createSeededRng(2026);
    const maxExpected = Math.max(1, Math.floor(islandCount * migrationRate));

    for (let round = 0; round <= 12; round++) {
      const events = swarm.maybeMigrate(round, rng);
      if (round === 0 || round % 3 !== 0) {
        expect(events.length).toBe(0);
      } else {
        expect(events.length).toBeGreaterThan(0);
        expect(events.length).toBeLessThanOrEqual(maxExpected);
        for (const ev of events) {
          expect(ev.targetIslandId).not.toBe(ev.sourceIslandId);
          expect(swarm.getNeighbors(ev.sourceIslandId)).toContain(ev.targetIslandId);
          expect(ev.roundIndex).toBe(round);
        }
      }
    }
  });

  test('BRW replaces worst elite while BRR replaces a randomly chosen elite', () => {
    // With rng returning 0.0: BRR picks index 0 ('best-10') to replace,
    // whereas BRW deterministically replaces index 2 ('worst-50').
    const brw = runMigrationPolicy('brw', [0.0]);
    expect(brw.intoOne).toBeDefined();
    expect(brw.intoOne?.policy).toBe('brw');
    expect(brw.intoOne?.replacedArtifactId).toBe('worst-50');
    expect(brw.elitesOne).toContain('best-10');
    expect(brw.elitesOne).toContain('migrant-best');
    expect(brw.elitesOne).not.toContain('worst-50');

    const brr = runMigrationPolicy('brr', [0.0]);
    expect(brr.intoOne).toBeDefined();
    expect(brr.intoOne?.policy).toBe('brr');
    expect(brr.intoOne?.replacedArtifactId).toBe('best-10');
    expect(brr.elitesOne).toContain('worst-50');
    expect(brr.elitesOne).toContain('migrant-best');
    expect(brr.elitesOne).not.toContain('best-10');
  });

  test('MMAS pheromone evaporation decays weights every round and clamps at tauMin', () => {
    const swarm = new IslandSwarmTopology({
      concurrency: 4,
      islandCount: 2,
      topology: 'ring',
      direction: 'max',
      evaporationRate: 0.2,
      tauMin: 0.15,
      tauMax: 1.0,
      migrationInterval: 10,
    });

    swarm.recordElite(0, 'old-champ', 100, 0, 1.0);
    const rng = createSeededRng(7);

    // Round 0: 1.0 * (1 - 0.2) = 0.8
    swarm.maybeMigrate(0, rng);
    expect(swarm.getElites(0)[0]?.weight).toBeCloseTo(0.8, 10);

    // Round 1: 0.8 * 0.8 = 0.64
    swarm.maybeMigrate(1, rng);
    expect(swarm.getElites(0)[0]?.weight).toBeCloseTo(0.64, 10);

    // After many rounds, must clamp cleanly at tauMin (never reach 0)
    for (let r = 2; r < 80; r++) {
      swarm.maybeMigrate(r, rng);
    }
    const finalWeight = swarm.getElites(0)[0]?.weight ?? 0;
    expect(finalWeight).toBeCloseTo(0.15, 10);
    expect(finalWeight).toBeGreaterThanOrEqual(0.15);

    // Fresh elite added with tauMax dominates sampling over decayed old-champ
    swarm.recordElite(0, 'fresh-contender', 99, 80, 1.0);
    const counts = { old: 0, fresh: 0 };
    for (let i = 0; i < 1000; i++) {
      const picked = swarm.sampleElite(0, rng);
      if (picked?.id === 'old-champ') counts.old++;
      if (picked?.id === 'fresh-contender') counts.fresh++;
    }
    expect(counts.fresh).toBeGreaterThan(counts.old * 4);
  });

  test('validates invariants including allow_peer_chat=false', () => {
    expect(
      () =>
        new IslandSwarmTopology({
          concurrency: 8,
          islandCount: 4,
          direction: 'min',
          allowPeerChat: true,
        }),
    ).toThrow(/allow_peer_chat=false/);

    expect(
      () =>
        new IslandSwarmTopology({
          concurrency: 2,
          islandCount: 4,
          direction: 'min',
        }),
    ).toThrow(/cannot exceed concurrency/);

    expect(
      () =>
        new IslandSwarmTopology({
          concurrency: 4,
          islandCount: 2,
          direction: 'min',
          evaporationRate: 1.0,
        }),
    ).toThrow(/evaporationRate/);

    expect(
      () =>
        new IslandSwarmTopology({
          concurrency: 4,
          islandCount: 2,
          direction: 'min',
          tauMin: 0,
        }),
    ).toThrow(/tauMin/);
  });
});
