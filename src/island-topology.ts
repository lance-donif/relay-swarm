import { isBetterScore } from './types.ts';
import type { OptimizationDirection } from './types.ts';

export type IslandTopologyKind = 'ring' | 'von_neumann' | 'isolated';

/**
 * Replacement strategy used when a migrating elite enters a full target island pool.
 * - `'brr'`: Best-Replace-Random (default) — lowers selection pressure and preserves diversity.
 * - `'brw'`: Best-Replace-Worst — higher selection pressure, accelerates exploitation.
 */
export type MigrationPolicy = 'brr' | 'brw';

export interface IslandElite {
  id: string;
  score: number;
  weight: number;
  originIslandId: number;
  addedRound: number;
}

export interface IslandMigrationEvent {
  roundIndex: number;
  sourceIslandId: number;
  targetIslandId: number;
  artifactId: string;
  score: number;
  replacedArtifactId: string | null;
  policy: MigrationPolicy;
}

export interface IslandTopologyConfig {
  /** Total number of parallel workers to partition across islands. */
  concurrency: number;
  /** Number of semi-isolated islands (`1 <= islandCount <= concurrency`). */
  islandCount: number;
  /** Inter-island connectivity graph. Defaults to `'ring'`. */
  topology?: IslandTopologyKind;
  /** Score optimization direction (`'min'` or `'max'`). */
  direction: OptimizationDirection;
  /** Maximum number of elites retained per island pool. Defaults to `4`. */
  eliteCapacity?: number;
  /** Rounds between sparse migrations. Defaults to `3`. */
  migrationInterval?: number;
  /** Fraction of islands allowed to migrate per migration round in `[0, 1]`. Defaults to `0.25`. */
  migrationRate?: number;
  /** Target pool replacement policy. Defaults to `'brr'`. */
  migrationPolicy?: MigrationPolicy;
  /** Per-round MMAS pheromone evaporation rate in `[0, 1)`. Defaults to `0.15`. */
  evaporationRate?: number;
  /** Minimum pheromone weight floor (`tauMin > 0`). Defaults to `0.1`. */
  tauMin?: number;
  /** Maximum pheromone weight ceiling (`tauMax >= tauMin`). Defaults to `1.0`. */
  tauMax?: number;
  /** Initial weight assigned to newly recorded elites. Defaults to `tauMax`. */
  initialWeight?: number;
  /** Strictly enforces `allow_peer_chat=false` (artifact-only migration). */
  allowPeerChat?: boolean;
}

export interface IslandSnapshot {
  islandId: number;
  workerIds: number[];
  neighbors: number[];
  elites: IslandElite[];
}

export const DEFAULT_ISLAND_TOPOLOGY: IslandTopologyKind = 'ring';
export const DEFAULT_MIGRATION_POLICY: MigrationPolicy = 'brr';
export const DEFAULT_ELITE_CAPACITY = 4;
export const DEFAULT_MIGRATION_INTERVAL = 3;
export const DEFAULT_MIGRATION_RATE = 0.25;
export const DEFAULT_EVAPORATION_RATE = 0.15;
export const DEFAULT_TAU_MIN = 0.1;
export const DEFAULT_TAU_MAX = 1.0;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function validateConfig(config: IslandTopologyConfig): {
  concurrency: number;
  islandCount: number;
  topology: IslandTopologyKind;
  direction: OptimizationDirection;
  eliteCapacity: number;
  migrationInterval: number;
  migrationRate: number;
  migrationPolicy: MigrationPolicy;
  evaporationRate: number;
  tauMin: number;
  tauMax: number;
  initialWeight: number;
} {
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1) {
    throw new Error(`concurrency must be an integer >= 1, got ${String(config.concurrency)}`);
  }
  if (!Number.isInteger(config.islandCount) || config.islandCount < 1) {
    throw new Error(`islandCount must be an integer >= 1, got ${String(config.islandCount)}`);
  }
  if (config.islandCount > config.concurrency) {
    throw new Error(
      `islandCount (${config.islandCount}) cannot exceed concurrency (${config.concurrency})`,
    );
  }
  if (config.allowPeerChat === true) {
    throw new Error('IslandSwarmTopology requires allow_peer_chat=false (artifact-only migration)');
  }

  const topology = config.topology ?? DEFAULT_ISLAND_TOPOLOGY;
  if (topology !== 'ring' && topology !== 'von_neumann' && topology !== 'isolated') {
    throw new Error(`Unsupported topology: ${String(topology)}`);
  }

  const direction = config.direction;
  if (direction !== 'min' && direction !== 'max') {
    throw new Error(`direction must be 'min' or 'max', got ${String(direction)}`);
  }

  const eliteCapacity = config.eliteCapacity ?? DEFAULT_ELITE_CAPACITY;
  if (!Number.isInteger(eliteCapacity) || eliteCapacity < 1) {
    throw new Error(`eliteCapacity must be an integer >= 1, got ${String(eliteCapacity)}`);
  }

  const migrationInterval = config.migrationInterval ?? DEFAULT_MIGRATION_INTERVAL;
  if (!Number.isInteger(migrationInterval) || migrationInterval < 1) {
    throw new Error(
      `migrationInterval must be an integer >= 1, got ${String(migrationInterval)}`,
    );
  }

  const migrationRate = config.migrationRate ?? DEFAULT_MIGRATION_RATE;
  if (!Number.isFinite(migrationRate) || migrationRate < 0 || migrationRate > 1) {
    throw new Error(
      `migrationRate must be a finite number in [0, 1], got ${String(migrationRate)}`,
    );
  }

  const migrationPolicy = config.migrationPolicy ?? DEFAULT_MIGRATION_POLICY;
  if (migrationPolicy !== 'brr' && migrationPolicy !== 'brw') {
    throw new Error(`Unsupported migrationPolicy: ${String(migrationPolicy)}`);
  }

  const evaporationRate = config.evaporationRate ?? DEFAULT_EVAPORATION_RATE;
  if (!Number.isFinite(evaporationRate) || evaporationRate < 0 || evaporationRate >= 1) {
    throw new Error(
      `evaporationRate must be a finite number in [0, 1), got ${String(evaporationRate)}`,
    );
  }

  const tauMin = config.tauMin ?? DEFAULT_TAU_MIN;
  if (!Number.isFinite(tauMin) || tauMin <= 0) {
    throw new Error(`tauMin must be a finite number > 0, got ${String(tauMin)}`);
  }

  const tauMax = config.tauMax ?? DEFAULT_TAU_MAX;
  if (!Number.isFinite(tauMax) || tauMax < tauMin) {
    throw new Error(`tauMax (${String(tauMax)}) must be a finite number >= tauMin (${tauMin})`);
  }

  const rawInitial = config.initialWeight ?? tauMax;
  if (!Number.isFinite(rawInitial)) {
    throw new Error(`initialWeight must be a finite number, got ${String(rawInitial)}`);
  }
  const initialWeight = clamp(rawInitial, tauMin, tauMax);

  return {
    concurrency: config.concurrency,
    islandCount: config.islandCount,
    topology,
    direction,
    eliteCapacity,
    migrationInterval,
    migrationRate,
    migrationPolicy,
    evaporationRate,
    tauMin,
    tauMax,
    initialWeight,
  };
}

/**
 * Sparse island swarm topology with MMAS pheromone evaporation for large-scale
 * parallel optimization (`K >= 8`). Prevents premature `gbest` star convergence
 * by restricting workers to local island elite pools and performing periodic,
 * rate-limited artifact-only migrations (`allow_peer_chat=false`).
 */
export class IslandSwarmTopology {
  readonly concurrency: number;
  readonly islandCount: number;
  readonly topology: IslandTopologyKind;
  readonly direction: OptimizationDirection;
  readonly eliteCapacity: number;
  readonly migrationInterval: number;
  readonly migrationRate: number;
  readonly migrationPolicy: MigrationPolicy;
  readonly evaporationRate: number;
  readonly tauMin: number;
  readonly tauMax: number;
  readonly initialWeight: number;

  private readonly workerToIsland: number[];
  private readonly islandWorkers: number[][];
  private readonly islandElites: IslandElite[][];
  private readonly neighborCache: number[][];

  constructor(config: IslandTopologyConfig) {
    const validated = validateConfig(config);
    this.concurrency = validated.concurrency;
    this.islandCount = validated.islandCount;
    this.topology = validated.topology;
    this.direction = validated.direction;
    this.eliteCapacity = validated.eliteCapacity;
    this.migrationInterval = validated.migrationInterval;
    this.migrationRate = validated.migrationRate;
    this.migrationPolicy = validated.migrationPolicy;
    this.evaporationRate = validated.evaporationRate;
    this.tauMin = validated.tauMin;
    this.tauMax = validated.tauMax;
    this.initialWeight = validated.initialWeight;

    this.workerToIsland = Array.from({ length: this.concurrency }, () => 0);
    this.islandWorkers = Array.from({ length: this.islandCount }, () => []);
    this.islandElites = Array.from({ length: this.islandCount }, () => []);

    for (let workerId = 0; workerId < this.concurrency; workerId++) {
      const islandId = workerId % this.islandCount;
      this.workerToIsland[workerId] = islandId;
      const workers = this.islandWorkers[islandId];
      if (workers) {
        workers.push(workerId);
      }
    }

    this.neighborCache = Array.from({ length: this.islandCount }, (_, islandId) =>
      this.computeNeighbors(islandId),
    );
  }

  private assertValidIslandId(islandId: number): void {
    if (!Number.isInteger(islandId) || islandId < 0 || islandId >= this.islandCount) {
      throw new Error(
        `islandId must be an integer in [0, ${this.islandCount - 1}], got ${String(islandId)}`,
      );
    }
  }

  private computeNeighbors(islandId: number): number[] {
    if (this.topology === 'isolated' || this.islandCount <= 1) {
      return [];
    }

    const seen = new Set<number>();
    const add = (candidate: number): void => {
      if (candidate !== islandId && candidate >= 0 && candidate < this.islandCount) {
        seen.add(candidate);
      }
    };

    if (this.topology === 'ring') {
      add((islandId - 1 + this.islandCount) % this.islandCount);
      add((islandId + 1) % this.islandCount);
      return Array.from(seen);
    }

    // von_neumann: 2D torus grid with degree <= 4 and exact symmetry
    const cols = Math.ceil(Math.sqrt(this.islandCount));
    const rows = Math.ceil(this.islandCount / cols);
    const row = Math.floor(islandId / cols);
    const col = islandId % cols;

    const directions: ReadonlyArray<readonly [number, number]> = [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ];

    for (const [dr, dc] of directions) {
      let r = row;
      let c = col;
      // Step along the wrapped line until hitting a populated cell so partial
      // last rows remain strictly symmetric and self-loop free.
      const maxSteps = Math.max(rows, cols);
      for (let step = 0; step < maxSteps; step++) {
        r = (r + dr + rows) % rows;
        c = (c + dc + cols) % cols;
        const candidate = r * cols + c;
        if (candidate < this.islandCount) {
          add(candidate);
          break;
        }
      }
    }

    return Array.from(seen);
  }

  /**
   * Returns a copy of the neighbor island IDs for `islandId`.
   * - `ring`: degree 2 for `islandCount >= 3` (1 for `islandCount === 2`).
   * - `von_neumann`: 2D torus grid with degree `<= 4`.
   * - `isolated`: always `[]`.
   */
  getNeighbors(islandId: number): number[] {
    this.assertValidIslandId(islandId);
    const cached = this.neighborCache[islandId];
    return cached ? [...cached] : [];
  }

  /** Returns the island ID that owns `workerId`. */
  getWorkerIsland(workerId: number): number {
    if (!Number.isInteger(workerId) || workerId < 0 || workerId >= this.concurrency) {
      throw new Error(
        `workerId must be an integer in [0, ${this.concurrency - 1}], got ${String(workerId)}`,
      );
    }
    return this.workerToIsland[workerId] ?? 0;
  }

  /** Returns a copy of the worker IDs assigned to `islandId`. */
  getIslandWorkers(islandId: number): number[] {
    this.assertValidIslandId(islandId);
    const workers = this.islandWorkers[islandId];
    return workers ? [...workers] : [];
  }

  /** Returns a shallow copy of the local elite pool for `islandId`. */
  getElites(islandId: number): IslandElite[] {
    this.assertValidIslandId(islandId);
    const elites = this.islandElites[islandId];
    return elites
      ? elites.map((e) => ({
          id: e.id,
          score: e.score,
          weight: e.weight,
          originIslandId: e.originIslandId,
          addedRound: e.addedRound,
        }))
      : [];
  }

  /** Returns the best-scoring local elite in `islandId`, or `null` if empty. */
  getBestElite(islandId: number): IslandElite | null {
    this.assertValidIslandId(islandId);
    const elites = this.islandElites[islandId];
    if (!elites || elites.length === 0) return null;
    const best = this.findBestIndex(elites);
    const entry = elites[best];
    return entry ? { ...entry } : null;
  }

  /**
   * Records or refreshes an artifact inside `islandId`'s local elite pool.
   * Never broadcasts globally to other islands.
   */
  recordElite(
    islandId: number,
    artifactId: string,
    score: number,
    roundIndex: number,
    weight?: number,
  ): void {
    this.assertValidIslandId(islandId);
    if (typeof artifactId !== 'string' || artifactId.trim() === '') {
      throw new Error('artifactId must be a non-empty string');
    }
    if (!Number.isFinite(score)) {
      throw new Error(`score must be finite, got ${String(score)}`);
    }
    if (!Number.isInteger(roundIndex) || roundIndex < 0) {
      throw new Error(`roundIndex must be an integer >= 0, got ${String(roundIndex)}`);
    }

    const pool = this.islandElites[islandId];
    if (!pool) return;

    const assignedWeight = clamp(
      weight === undefined ? this.initialWeight : weight,
      this.tauMin,
      this.tauMax,
    );

    const existing = pool.find((entry) => entry.id === artifactId);
    if (existing) {
      if (isBetterScore(score, existing.score, this.direction)) {
        existing.score = score;
        existing.weight = assignedWeight;
        existing.addedRound = roundIndex;
      }
      return;
    }

    const entry: IslandElite = {
      id: artifactId,
      score,
      weight: assignedWeight,
      originIslandId: islandId,
      addedRound: roundIndex,
    };

    if (pool.length < this.eliteCapacity) {
      pool.push(entry);
      return;
    }

    const worstIdx = this.findWorstIndex(pool);
    const worst = pool[worstIdx];
    if (worst && isBetterScore(score, worst.score, this.direction)) {
      pool[worstIdx] = entry;
    }
  }

  /**
   * Samples one elite from `islandId`'s local pool proportionally to its MMAS
   * pheromone weight. Returns `null` if the island pool is empty.
   */
  sampleElite(islandId: number, rng: () => number = Math.random): IslandElite | null {
    this.assertValidIslandId(islandId);
    const pool = this.islandElites[islandId];
    if (!pool || pool.length === 0) return null;

    let totalWeight = 0;
    for (const entry of pool) {
      totalWeight += entry.weight;
    }

    if (totalWeight <= 0) {
      const idx = Math.floor(rng() * pool.length);
      const fallback = pool[clamp(idx, 0, pool.length - 1)];
      return fallback ? { ...fallback } : null;
    }

    const threshold = rng() * totalWeight;
    let cumulative = 0;
    for (const entry of pool) {
      cumulative += entry.weight;
      if (cumulative >= threshold) {
        return { ...entry };
      }
    }

    const last = pool[pool.length - 1];
    return last ? { ...last } : null;
  }

  /**
   * Applies MMAS pheromone evaporation across all island elite pools:
   * `weight = Math.max(tauMin, weight * (1 - evaporationRate))`.
   */
  evaporateWeights(): void {
    const retention = 1 - this.evaporationRate;
    for (const pool of this.islandElites) {
      for (const entry of pool) {
        entry.weight = Math.max(this.tauMin, entry.weight * retention);
      }
    }
  }

  /**
   * Advances one optimization round:
   * 1. Always applies MMAS pheromone evaporation across all islands.
   * 2. On migration rounds (`roundIndex > 0 && roundIndex % migrationInterval === 0`),
   *    executes sparse cross-island artifact migration bounded by `migrationRate`.
   *    Strictly guarantees `targetIslandId !== sourceIslandId`.
   */
  maybeMigrate(
    roundIndex: number,
    rng: () => number = Math.random,
  ): IslandMigrationEvent[] {
    if (!Number.isInteger(roundIndex) || roundIndex < 0) {
      throw new Error(`roundIndex must be an integer >= 0, got ${String(roundIndex)}`);
    }

    this.evaporateWeights();

    if (
      this.topology === 'isolated' ||
      this.islandCount < 2 ||
      this.migrationRate <= 0 ||
      roundIndex === 0 ||
      roundIndex % this.migrationInterval !== 0
    ) {
      return [];
    }

    const maxMigrations = Math.max(1, Math.floor(this.islandCount * this.migrationRate));

    const sourceCandidates: number[] = [];
    for (let islandId = 0; islandId < this.islandCount; islandId++) {
      const pool = this.islandElites[islandId];
      const neighbors = this.neighborCache[islandId];
      if (pool && pool.length > 0 && neighbors && neighbors.length > 0) {
        sourceCandidates.push(islandId);
      }
    }

    this.shuffleInPlace(sourceCandidates, rng);

    const events: IslandMigrationEvent[] = [];
    for (const sourceIslandId of sourceCandidates) {
      if (events.length >= maxMigrations) break;

      const sourcePool = this.islandElites[sourceIslandId];
      const neighbors = this.neighborCache[sourceIslandId];
      if (!sourcePool || sourcePool.length === 0 || !neighbors || neighbors.length === 0) {
        continue;
      }

      const bestIdx = this.findBestIndex(sourcePool);
      const best = sourcePool[bestIdx];
      if (!best) continue;

      const validNeighbors = neighbors.filter((n) => n !== sourceIslandId);
      if (validNeighbors.length === 0) continue;

      const targetIdx = clamp(Math.floor(rng() * validNeighbors.length), 0, validNeighbors.length - 1);
      const targetIslandId = validNeighbors[targetIdx];
      if (targetIslandId === undefined || targetIslandId === sourceIslandId) continue;

      const targetPool = this.islandElites[targetIslandId];
      if (!targetPool) continue;

      if (targetPool.some((entry) => entry.id === best.id)) {
        continue;
      }

      const migrant: IslandElite = {
        id: best.id,
        score: best.score,
        weight: clamp(best.weight, this.tauMin, this.tauMax),
        originIslandId: best.originIslandId,
        addedRound: roundIndex,
      };

      let replacedArtifactId: string | null = null;
      if (targetPool.length < this.eliteCapacity) {
        targetPool.push(migrant);
      } else if (this.migrationPolicy === 'brr') {
        const replaceIdx = clamp(Math.floor(rng() * targetPool.length), 0, targetPool.length - 1);
        const evicted = targetPool[replaceIdx];
        replacedArtifactId = evicted ? evicted.id : null;
        targetPool[replaceIdx] = migrant;
      } else {
        const worstIdx = this.findWorstIndex(targetPool);
        const evicted = targetPool[worstIdx];
        if (evicted && !isBetterScore(migrant.score, evicted.score, this.direction)) {
          continue;
        }
        replacedArtifactId = evicted ? evicted.id : null;
        targetPool[worstIdx] = migrant;
      }

      events.push({
        roundIndex,
        sourceIslandId,
        targetIslandId,
        artifactId: migrant.id,
        score: migrant.score,
        replacedArtifactId,
        policy: this.migrationPolicy,
      });
    }

    return events;
  }

  /** Returns a snapshot of all islands for inspection or telemetry. */
  getSnapshot(): IslandSnapshot[] {
    return Array.from({ length: this.islandCount }, (_, islandId) => ({
      islandId,
      workerIds: this.getIslandWorkers(islandId),
      neighbors: this.getNeighbors(islandId),
      elites: this.getElites(islandId),
    }));
  }

  private findBestIndex(pool: IslandElite[]): number {
    let bestIdx = 0;
    let bestEntry = pool[0];
    for (let i = 1; i < pool.length; i++) {
      const candidate = pool[i];
      if (candidate && bestEntry && isBetterScore(candidate.score, bestEntry.score, this.direction)) {
        bestIdx = i;
        bestEntry = candidate;
      }
    }
    return bestIdx;
  }

  private findWorstIndex(pool: IslandElite[]): number {
    let worstIdx = 0;
    let worstEntry = pool[0];
    for (let i = 1; i < pool.length; i++) {
      const candidate = pool[i];
      if (candidate && worstEntry && isBetterScore(worstEntry.score, candidate.score, this.direction)) {
        worstIdx = i;
        worstEntry = candidate;
      }
    }
    return worstIdx;
  }

  private shuffleInPlace(items: number[], rng: () => number): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = clamp(Math.floor(rng() * (i + 1)), 0, i);
      const tmp = items[i];
      const swap = items[j];
      if (tmp !== undefined && swap !== undefined) {
        items[i] = swap;
        items[j] = tmp;
      }
    }
  }
}
