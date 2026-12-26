import type { OptimizationDirection } from './types.ts';
import { isBetterScore } from './types.ts';

/**
 * Kissat-inspired rephasing modes plus cross-niche crossover.
 * - `best`: intensify around the current best solution.
 * - `original`: return to the original seed / baseline orientation.
 * - `inverted`: explore the inverted/opposite architectural assumptions.
 * - `walk`: local random-walk perturbation.
 * - `crossover`: recombine two parents from distinct architecture niches.
 */
export type RephasingMode = 'best' | 'original' | 'inverted' | 'walk' | 'crossover';

/**
 * Default Kissat prefix sequence `OI`.
 */
export const KISSAT_DEFAULT_PREFIX: readonly RephasingMode[] = ['original', 'inverted'];

/**
 * Default Kissat repeating cycle `(BWOBWI)ω`.
 */
export const KISSAT_DEFAULT_CYCLE: readonly RephasingMode[] = [
  'best',
  'walk',
  'original',
  'best',
  'walk',
  'inverted',
];

/**
 * Deterministic 32-bit PRNG (Mulberry32) returning numbers in `[0, 1)`.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampUnitRng(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1 - Number.EPSILON;
  return value;
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be an integer >= 1, got ${String(value)}`);
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be an integer >= 0, got ${String(value)}`);
  }
}

/**
 * Minimal interface required for cross-niche crossover parent selection.
 */
export interface NicheTaggedEntry {
  id: string;
  architectureTag: string;
}

/**
 * Configuration options for {@link RephasingScheduler}.
 */
export interface RephasingSchedulerOptions {
  /** Initial non-repeating phase prefix (defaults to Kissat `OI`). */
  prefix?: readonly RephasingMode[];
  /** Repeating phase cycle (defaults to Kissat `(BWOBWI)ω`). */
  cycle?: readonly RephasingMode[];
  /**
   * Optional interval triggering `'crossover'` whenever
   * `(legIndex + 1) % crossoverEvery === 0`.
   * Set to `0` or omit to disable automatic crossover injection.
   */
  crossoverEvery?: number;
  /** Optional deterministic PRNG used by helper selection methods. */
  rng?: () => number;
}

/**
 * Schedules rephasing modes following Kissat's `OI(BWOBWI)ω` pattern by default,
 * with configurable prefix/cycle sequences and optional periodic crossover.
 */
export class RephasingScheduler {
  readonly prefix: readonly RephasingMode[];
  readonly cycle: readonly RephasingMode[];
  readonly crossoverEvery: number;
  private readonly defaultRng: () => number;
  private cursor = 0;

  constructor(options: RephasingSchedulerOptions = {}) {
    const prefix = options.prefix ?? KISSAT_DEFAULT_PREFIX;
    const cycle = options.cycle ?? KISSAT_DEFAULT_CYCLE;
    if (cycle.length === 0) {
      throw new Error('RephasingScheduler cycle must be a non-empty array');
    }
    const crossoverEvery = options.crossoverEvery ?? 0;
    if (!Number.isInteger(crossoverEvery) || crossoverEvery < 0) {
      throw new Error(
        `crossoverEvery must be an integer >= 0, got ${String(crossoverEvery)}`,
      );
    }
    this.prefix = [...prefix];
    this.cycle = [...cycle];
    this.crossoverEvery = crossoverEvery;
    this.defaultRng = options.rng ?? Math.random;
  }

  /**
   * Returns the rephasing mode for `legIndex` (0-based).
   * When `legIndex` is omitted, uses and advances the internal cursor.
   */
  nextMode(legIndex?: number): RephasingMode {
    const index = legIndex ?? this.cursor++;
    assertNonNegativeInt(index, 'legIndex');

    if (this.crossoverEvery > 0 && (index + 1) % this.crossoverEvery === 0) {
      return 'crossover';
    }

    if (index < this.prefix.length) {
      const mode = this.prefix[index];
      if (mode !== undefined) return mode;
    }

    const cycleOffset = (index - this.prefix.length) % this.cycle.length;
    const mode = this.cycle[cycleOffset];
    if (mode === undefined) {
      throw new Error('RephasingScheduler cycle unexpectedly empty');
    }
    return mode;
  }

  /**
   * Resets the internal leg cursor back to `0`.
   */
  reset(): void {
    this.cursor = 0;
  }

  /**
   * Selects two distinct parents from two distinct architecture niches.
   * Returns `null` if fewer than two distinct architecture tags exist.
   */
  selectCrossoverParents(
    archive: MapElitesArchive,
    rng?: () => number,
  ): [MapElitesEntry, MapElitesEntry] | null {
    return archive.selectCrossoverParents(rng ?? this.defaultRng);
  }
}

/**
 * Selects two distinct entries with different `architectureTag` values from a
 * generic list of niche-tagged entries. Returns `null` if fewer than two
 * distinct architecture tags are present.
 */
export function selectDistinctNichePair<T extends NicheTaggedEntry>(
  entries: readonly T[],
  rng: () => number = Math.random,
): [T, T] | null {
  const byTag = new Map<string, T[]>();
  for (const entry of entries) {
    const tag = entry.architectureTag.trim() || 'default';
    let bucket = byTag.get(tag);
    if (!bucket) {
      bucket = [];
      byTag.set(tag, bucket);
    }
    bucket.push(entry);
  }

  const tags = Array.from(byTag.keys());
  if (tags.length < 2) return null;

  const firstTagIdx = Math.floor(clampUnitRng(rng()) * tags.length);
  const firstTag = tags[firstTagIdx];
  if (firstTag === undefined) return null;

  const remainingTags = tags.filter((t) => t !== firstTag);
  const secondTagIdx = Math.floor(clampUnitRng(rng()) * remainingTags.length);
  const secondTag = remainingTags[secondTagIdx];
  if (secondTag === undefined) return null;

  const firstBucket = byTag.get(firstTag);
  const secondBucket = byTag.get(secondTag);
  if (!firstBucket || !secondBucket || firstBucket.length === 0 || secondBucket.length === 0) {
    return null;
  }

  const first = firstBucket[Math.floor(clampUnitRng(rng()) * firstBucket.length)];
  if (!first) return null;

  const secondCandidates = secondBucket.filter((candidate) => candidate.id !== first.id);
  if (secondCandidates.length === 0) return null;

  const second = secondCandidates[Math.floor(clampUnitRng(rng()) * secondCandidates.length)];
  if (!second) return null;

  return [first, second];
}

// ---------------------------------------------------------------------------
// ALPS (Age-Layered Population Structure)
// ---------------------------------------------------------------------------

/**
 * Supported age-limit growth schemes for ALPS layers.
 * - `polynomial`: maxAge = (layerIndex + 1)^2 * ageGap
 * - `exponential`: maxAge = 2^(layerIndex + 1) * ageGap
 */
export type AlpsAgingScheme = 'polynomial' | 'exponential';

/**
 * Entry stored inside an {@link AlpsAgeLayer}.
 */
export interface AlpsEntry {
  id: string;
  score: number;
  /** Cumulative generations since the original seed or last major refactor. */
  lineageAge: number;
  architectureTag?: string;
  parentId?: string | null;
  childrenCount?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Result returned by {@link AlpsAgeLayer.insert} and {@link AlpsArchive.insert}.
 */
export interface AlpsInsertResult {
  inserted: boolean;
  layerIndex: number;
  updated: boolean;
  evictedId?: string;
  reason?: 'invalid_score' | 'invalid_age' | 'not_better_than_layer' | 'not_better_than_existing';
}

/**
 * Record describing an entry aged out of a lower ALPS layer during promotion.
 */
export interface AlpsPromotionEvent {
  entryId: string;
  fromLayer: number;
  toLayer: number | null;
  promoted: boolean;
  evictedId?: string;
}

/**
 * Computes the inclusive maximum age for a 0-based ALPS layer.
 */
export function computeAlpsMaxAge(
  layerIndex: number,
  scheme: AlpsAgingScheme,
  ageGap: number,
): number {
  assertNonNegativeInt(layerIndex, 'layerIndex');
  assertPositiveInt(ageGap, 'ageGap');
  const n = layerIndex + 1;
  if (scheme === 'polynomial') {
    return n * n * ageGap;
  }
  return Math.pow(2, n) * ageGap;
}

/**
 * Single age-isolated layer within an {@link AlpsArchive}.
 * Competition occurs strictly against other entries in this layer using
 * `isBetterScore`.
 */
export class AlpsAgeLayer {
  readonly index: number;
  readonly minAge: number;
  readonly maxAge: number;
  readonly capacity: number;
  readonly direction: OptimizationDirection;
  private readonly items: AlpsEntry[] = [];

  constructor(options: {
    index: number;
    minAge: number;
    maxAge: number;
    capacity: number;
    direction: OptimizationDirection;
  }) {
    assertNonNegativeInt(options.index, 'layer.index');
    assertPositiveInt(options.capacity, 'layer.capacity');
    this.index = options.index;
    this.minAge = options.minAge;
    this.maxAge = options.maxAge;
    this.capacity = options.capacity;
    this.direction = options.direction;
  }

  /** Read-only snapshot of entries currently in this layer. */
  get entries(): readonly AlpsEntry[] {
    return this.items;
  }

  /** Number of entries currently stored in this layer. */
  size(): number {
    return this.items.length;
  }

  /** Returns true when `age` falls within this layer's maximum age bound. */
  acceptsAge(age: number): boolean {
    return Number.isFinite(age) && age >= 0 && age <= this.maxAge;
  }

  /**
   * Attempts to insert `entry` into this layer under isolated competition.
   */
  insert(entry: AlpsEntry): AlpsInsertResult {
    if (!Number.isFinite(entry.score)) {
      return {
        inserted: false,
        layerIndex: this.index,
        updated: false,
        reason: 'invalid_score',
      };
    }
    if (!Number.isFinite(entry.lineageAge) || entry.lineageAge < 0) {
      return {
        inserted: false,
        layerIndex: this.index,
        updated: false,
        reason: 'invalid_age',
      };
    }

    const existingIdx = this.items.findIndex((item) => item.id === entry.id);
    if (existingIdx !== -1) {
      const existing = this.items[existingIdx];
      if (existing && isBetterScore(entry.score, existing.score, this.direction)) {
        this.items[existingIdx] = { ...entry };
        return { inserted: true, layerIndex: this.index, updated: true };
      }
      return {
        inserted: false,
        layerIndex: this.index,
        updated: false,
        reason: 'not_better_than_existing',
      };
    }

    if (this.items.length < this.capacity) {
      this.items.push({ ...entry });
      return { inserted: true, layerIndex: this.index, updated: false };
    }

    // Find worst entry strictly within this layer.
    let worstIdx = 0;
    let worst = this.items[0];
    if (!worst) {
      this.items.push({ ...entry });
      return { inserted: true, layerIndex: this.index, updated: false };
    }
    for (let i = 1; i < this.items.length; i++) {
      const current = this.items[i];
      if (!current) continue;
      if (isBetterScore(worst.score, current.score, this.direction)) {
        worst = current;
        worstIdx = i;
      }
    }

    if (isBetterScore(entry.score, worst.score, this.direction)) {
      const evictedId = worst.id;
      this.items[worstIdx] = { ...entry };
      return {
        inserted: true,
        layerIndex: this.index,
        updated: false,
        evictedId,
      };
    }

    return {
      inserted: false,
      layerIndex: this.index,
      updated: false,
      reason: 'not_better_than_layer',
    };
  }

  /**
   * Removes and returns all entries whose `lineageAge` exceeds `this.maxAge`.
   */
  extractAged(): AlpsEntry[] {
    const aged: AlpsEntry[] = [];
    const retained: AlpsEntry[] = [];
    for (const item of this.items) {
      if (item.lineageAge > this.maxAge) {
        aged.push(item);
      } else {
        retained.push(item);
      }
    }
    this.items.length = 0;
    this.items.push(...retained);
    return aged;
  }

  /**
   * Increments every entry's `lineageAge` in this layer by `delta`.
   */
  incrementAges(delta = 1): void {
    assertNonNegativeInt(delta, 'delta');
    for (const item of this.items) {
      item.lineageAge += delta;
    }
  }

  /**
   * Returns the best-scoring entry strictly within this layer, or `null` if empty.
   */
  getBest(): AlpsEntry | null {
    let best: AlpsEntry | null = null;
    for (const item of this.items) {
      if (!best || isBetterScore(item.score, best.score, this.direction)) {
        best = item;
      }
    }
    return best ? { ...best } : null;
  }

  /**
   * Selects a parent strictly from this layer using the provided PRNG.
   */
  selectParent(rng: () => number = Math.random): AlpsEntry | null {
    if (this.items.length === 0) return null;
    const idx = Math.floor(clampUnitRng(rng()) * this.items.length);
    const chosen = this.items[idx];
    return chosen ? { ...chosen } : null;
  }
}

/**
 * Configuration options for {@link AlpsArchive}.
 */
export interface AlpsArchiveOptions {
  direction: OptimizationDirection;
  /** Number of age layers (default `5`). */
  layerCount?: number;
  /** Scaling multiplier for layer age bounds (default `1`). */
  ageGap?: number;
  /** Growth formula for age limits: `'polynomial'` (n^2) or `'exponential'` (2^n). */
  agingScheme?: AlpsAgingScheme;
  /** Maximum number of entries retained per layer (default `4`). */
  layerCapacity?: number;
  /**
   * When `false` (default), the highest layer has `maxAge = Infinity` so
   * ancient champions are preserved. When `true`, all layers use finite bounds.
   */
  capTopLayer?: boolean;
  /** Optional deterministic PRNG. */
  rng?: () => number;
}

/**
 * Age-Layered Population Structure (ALPS) archive enforcing strict
 * age-stratified competition so older champions cannot evict younger lineages.
 */
export class AlpsArchive {
  readonly direction: OptimizationDirection;
  readonly agingScheme: AlpsAgingScheme;
  readonly ageGap: number;
  readonly layerCapacity: number;
  private readonly layers: AlpsAgeLayer[] = [];
  private readonly defaultRng: () => number;

  constructor(options: AlpsArchiveOptions) {
    this.direction = options.direction;
    const layerCount = options.layerCount ?? 5;
    assertPositiveInt(layerCount, 'layerCount');
    this.ageGap = options.ageGap ?? 1;
    assertPositiveInt(this.ageGap, 'ageGap');
    this.agingScheme = options.agingScheme ?? 'polynomial';
    this.layerCapacity = options.layerCapacity ?? 4;
    assertPositiveInt(this.layerCapacity, 'layerCapacity');
    const capTopLayer = options.capTopLayer ?? false;
    this.defaultRng = options.rng ?? Math.random;

    let prevMax = -1;
    for (let i = 0; i < layerCount; i++) {
      const isTop = i === layerCount - 1;
      const maxAge =
        isTop && !capTopLayer
          ? Number.POSITIVE_INFINITY
          : computeAlpsMaxAge(i, this.agingScheme, this.ageGap);
      const minAge = prevMax + 1;
      this.layers.push(
        new AlpsAgeLayer({
          index: i,
          minAge,
          maxAge,
          capacity: this.layerCapacity,
          direction: this.direction,
        }),
      );
      prevMax = maxAge;
    }
  }

  /** Returns the read-only list of all age layers from youngest to oldest. */
  getLayers(): readonly AlpsAgeLayer[] {
    return this.layers;
  }

  /** Returns a specific age layer by 0-based index. */
  getLayer(index: number): AlpsAgeLayer | undefined {
    return this.layers[index];
  }

  /** Total number of entries across all layers. */
  size(): number {
    let total = 0;
    for (const layer of this.layers) {
      total += layer.size();
    }
    return total;
  }

  /** Resolves the target layer index for a given `lineageAge`. */
  findLayerIndex(lineageAge: number): number {
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i];
      if (layer && layer.acceptsAge(lineageAge)) {
        return i;
      }
    }
    return this.layers.length - 1;
  }

  /**
   * Inserts `entry` strictly into the layer matching its `lineageAge`.
   * Older entries are never placed into younger layers.
   */
  insert(entry: AlpsEntry): AlpsInsertResult {
    if (!Number.isFinite(entry.lineageAge) || entry.lineageAge < 0) {
      return {
        inserted: false,
        layerIndex: -1,
        updated: false,
        reason: 'invalid_age',
      };
    }
    const layerIndex = this.findLayerIndex(entry.lineageAge);
    const layer = this.layers[layerIndex];
    if (!layer) {
      return {
        inserted: false,
        layerIndex: -1,
        updated: false,
        reason: 'invalid_age',
      };
    }
    return layer.insert(entry);
  }

  /**
   * Increments `lineageAge` for all entries across every layer by `delta`.
   */
  ageAll(delta = 1): void {
    assertNonNegativeInt(delta, 'delta');
    for (const layer of this.layers) {
      layer.incrementAges(delta);
    }
  }

  /**
   * Promotes any entry whose `lineageAge` exceeds its current layer's `maxAge`
   * upward into the appropriate older layer (where it competes locally under
   * `isBetterScore`).
   */
  promoteAged(): AlpsPromotionEvent[] {
    const events: AlpsPromotionEvent[] = [];
    for (let i = 0; i < this.layers.length - 1; i++) {
      const layer = this.layers[i];
      if (!layer) continue;
      const aged = layer.extractAged();
      for (const entry of aged) {
        const targetIndex = this.findLayerIndex(entry.lineageAge);
        if (targetIndex <= i || targetIndex >= this.layers.length) {
          events.push({
            entryId: entry.id,
            fromLayer: i,
            toLayer: null,
            promoted: false,
          });
          continue;
        }
        const targetLayer = this.layers[targetIndex];
        if (!targetLayer) {
          events.push({
            entryId: entry.id,
            fromLayer: i,
            toLayer: null,
            promoted: false,
          });
          continue;
        }
        const res = targetLayer.insert(entry);
        events.push({
          entryId: entry.id,
          fromLayer: i,
          toLayer: targetIndex,
          promoted: res.inserted,
          evictedId: res.evictedId,
        });
      }
    }
    return events;
  }

  /**
   * Selects a parent strictly from the specified age layer.
   */
  selectParent(layerIndex: number, rng?: () => number): AlpsEntry | null {
    const layer = this.layers[layerIndex];
    if (!layer) return null;
    return layer.selectParent(rng ?? this.defaultRng);
  }

  /**
   * Returns the best-scoring entry across all layers, or `null` if empty.
   */
  getBestOverall(): AlpsEntry | null {
    let best: AlpsEntry | null = null;
    for (const layer of this.layers) {
      const candidate = layer.getBest();
      if (candidate && (!best || isBetterScore(candidate.score, best.score, this.direction))) {
        best = candidate;
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------------------
// MAP-Elites + ShinkaEvolve Parent Decay + MMAS Minimum Probability Floor
// ---------------------------------------------------------------------------

/**
 * Behavioral/architectural niche descriptor defining a MAP-Elites grid cell.
 */
export interface BehaviorDescriptor {
  architectureTag: string;
  complexityBucket: string | number;
  costBucket: string | number;
}

/**
 * Builds the canonical niche key for a {@link BehaviorDescriptor}.
 */
export function makeNicheKey(descriptor: BehaviorDescriptor): string {
  const arch = descriptor.architectureTag.trim() || 'default';
  const complexity = String(descriptor.complexityBucket).trim() || 'default';
  const cost = String(descriptor.costBucket).trim() || 'default';
  return JSON.stringify([arch, complexity, cost]);
}

/**
 * Entry stored inside a {@link MapElitesArchive} cell.
 */
export interface MapElitesEntry {
  id: string;
  score: number;
  descriptor: BehaviorDescriptor;
  /** Number of child legs spawned from this parent (used for decay weighting). */
  childrenCount?: number;
  lineageAge?: number;
  parentId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Result returned by {@link MapElitesArchive.insert}.
 */
export interface MapElitesInsertResult {
  inserted: boolean;
  nicheKey: string;
  replacedId?: string;
  reason?: 'invalid_score' | 'not_better_than_elite';
}

/**
 * Sampling probability entry computed by {@link MapElitesArchive.getSamplingProbabilities}.
 */
export interface SamplingProbability {
  nicheKey: string;
  entry: MapElitesEntry;
  weight: number;
  probability: number;
}

/**
 * ShinkaEvolve-style parent decay weight: `1 / (1 + childrenCount)`.
 * Strictly monotonically decreasing as `childrenCount` increases.
 */
export function computeParentDecayWeight(childrenCount = 0): number {
  const safeCount = Number.isFinite(childrenCount) && childrenCount > 0 ? childrenCount : 0;
  return 1 / (1 + safeCount);
}

/**
 * Configuration options for {@link MapElitesArchive}.
 */
export interface MapElitesArchiveOptions {
  direction: OptimizationDirection;
  /**
   * MMAS minimum sampling probability floor per occupied niche (`tauMin > 0`,
   * default `0.05`). If `occupiedCount * tauMin > 1`, probabilities degrade
   * smoothly to uniform `1 / occupiedCount` so they remain a valid distribution.
   */
  tauMin?: number;
  /** Optional deterministic PRNG. */
  rng?: () => number;
}

/**
 * MAP-Elites niche archive with local per-cell competition, ShinkaEvolve
 * parent decay weighting, and MMAS minimum sampling probability floor.
 */
export class MapElitesArchive {
  readonly direction: OptimizationDirection;
  readonly tauMin: number;
  private readonly cells = new Map<string, MapElitesEntry>();
  private readonly defaultRng: () => number;

  constructor(options: MapElitesArchiveOptions) {
    this.direction = options.direction;
    const tauMin = options.tauMin ?? 0.05;
    if (!Number.isFinite(tauMin) || tauMin <= 0 || tauMin >= 1) {
      throw new Error(`tauMin must be a finite number in (0, 1), got ${String(tauMin)}`);
    }
    this.tauMin = tauMin;
    this.defaultRng = options.rng ?? Math.random;
  }

  /** Number of occupied niche cells. */
  size(): number {
    return this.cells.size;
  }

  /** Number of distinct `architectureTag` values represented in the archive. */
  distinctArchitectureCount(): number {
    const tags = new Set<string>();
    for (const entry of this.cells.values()) {
      tags.add(entry.descriptor.architectureTag.trim() || 'default');
    }
    return tags.size;
  }

  /**
   * Inserts `entry` into its behavior/architecture niche cell. Competition is
   * strictly local to that cell using `isBetterScore`.
   */
  insert(entry: MapElitesEntry): MapElitesInsertResult {
    const nicheKey = makeNicheKey(entry.descriptor);
    if (!Number.isFinite(entry.score)) {
      return { inserted: false, nicheKey, reason: 'invalid_score' };
    }

    const existing = this.cells.get(nicheKey);
    const normalized: MapElitesEntry = {
      ...entry,
      descriptor: { ...entry.descriptor },
      childrenCount:
        typeof entry.childrenCount === 'number' &&
        Number.isFinite(entry.childrenCount) &&
        entry.childrenCount > 0
          ? Math.floor(entry.childrenCount)
          : 0,
    };

    if (!existing) {
      this.cells.set(nicheKey, normalized);
      return { inserted: true, nicheKey };
    }

    if (isBetterScore(entry.score, existing.score, this.direction)) {
      this.cells.set(nicheKey, normalized);
      return { inserted: true, nicheKey, replacedId: existing.id };
    }

    return { inserted: false, nicheKey, reason: 'not_better_than_elite' };
  }

  /** Returns a copy of the elite occupying `descriptorOrKey`, if any. */
  getCell(descriptorOrKey: BehaviorDescriptor | string): MapElitesEntry | undefined {
    const key =
      typeof descriptorOrKey === 'string'
        ? descriptorOrKey
        : makeNicheKey(descriptorOrKey);
    const entry = this.cells.get(key);
    return entry ? { ...entry, descriptor: { ...entry.descriptor } } : undefined;
  }

  /** Returns copies of all elites currently in the archive. */
  entries(): MapElitesEntry[] {
    return Array.from(this.cells.values()).map((entry) => ({
      ...entry,
      descriptor: { ...entry.descriptor },
    }));
  }

  /**
   * Increments `childrenCount` for the cell matching `entryId` so future parent
   * sampling decays its selection probability.
   */
  recordChildSpawned(entryId: string, delta = 1): boolean {
    assertNonNegativeInt(delta, 'delta');
    for (const entry of this.cells.values()) {
      if (entry.id === entryId) {
        entry.childrenCount = (entry.childrenCount ?? 0) + delta;
        return true;
      }
    }
    return false;
  }

  /**
   * Computes ShinkaEvolve decay weights with MMAS minimum probability floor
   * `tauMin` for every occupied cell.
   *
   * When `M * tauMin <= 1`, each cell receives:
   * `p_i = tauMin + (1 - M * tauMin) * (w_i / sum(w))`.
   * When `M * tauMin > 1`, each cell receives uniform `1 / M` so probabilities
   * remain strictly positive and sum to `1`.
   */
  getSamplingProbabilities(): SamplingProbability[] {
    const all = Array.from(this.cells.entries());
    const count = all.length;
    if (count === 0) return [];

    const weighted = all.map(([nicheKey, entry]) => ({
      nicheKey,
      entry: { ...entry, descriptor: { ...entry.descriptor } },
      weight: computeParentDecayWeight(entry.childrenCount ?? 0),
    }));

    const floorTotal = count * this.tauMin;
    if (floorTotal >= 1) {
      const uniform = 1 / count;
      return weighted.map((item) => ({
        ...item,
        probability: uniform,
      }));
    }

    let totalWeight = 0;
    for (const item of weighted) {
      totalWeight += item.weight;
    }

    const residual = 1 - floorTotal;
    return weighted.map((item) => ({
      ...item,
      probability:
        totalWeight > 0
          ? this.tauMin + residual * (item.weight / totalWeight)
          : 1 / count,
    }));
  }

  /**
   * Samples a single parent according to {@link getSamplingProbabilities}.
   */
  selectParent(rng?: () => number): MapElitesEntry | null {
    const dist = this.getSamplingProbabilities();
    if (dist.length === 0) return null;

    const u = clampUnitRng((rng ?? this.defaultRng)());
    let cumulative = 0;
    for (const item of dist) {
      cumulative += item.probability;
      if (u < cumulative) {
        return item.entry;
      }
    }
    const last = dist[dist.length - 1];
    return last ? last.entry : null;
  }

  /**
   * Selects two distinct parents from two different `architectureTag` niches
   * for crossover recombination. Returns `null` if fewer than two distinct
   * architecture tags exist in the archive.
   */
  selectCrossoverParents(rng?: () => number): [MapElitesEntry, MapElitesEntry] | null {
    const tagged = this.entries().map((entry) => ({
      entry,
      id: entry.id,
      architectureTag: entry.descriptor.architectureTag,
    }));
    const pair = selectDistinctNichePair(tagged, rng ?? this.defaultRng);
    if (!pair) return null;
    return [pair[0].entry, pair[1].entry];
  }

  /**
   * Returns the globally best elite across all niches, or `null` if empty.
   */
  getBestOverall(): MapElitesEntry | null {
    let best: MapElitesEntry | null = null;
    for (const entry of this.cells.values()) {
      if (!best || isBetterScore(entry.score, best.score, this.direction)) {
        best = entry;
      }
    }
    return best ? { ...best, descriptor: { ...best.descriptor } } : null;
  }
}
