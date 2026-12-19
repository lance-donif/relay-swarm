export interface Rng {
  next(): number; // [0, 1)
  int(minInclusive: number, maxInclusive: number): number;
  float(min: number, max: number): number;
  bool(trueProb?: number): boolean;
  pick<T>(items: readonly T[]): T;
  alphaNum(minLen: number, maxLen: number): string;
}

export const DEFAULT_PBT_SEED = 0x5eeda11;

export function resolveSeed(overrideSeed?: number): number {
  if (overrideSeed !== undefined && Number.isFinite(overrideSeed)) {
    return overrideSeed >>> 0;
  }
  const envSeed = process.env.PBT_SEED;
  if (envSeed !== undefined && envSeed.trim() !== '') {
    const parsed = Number(envSeed);
    if (Number.isFinite(parsed)) {
      return parsed >>> 0;
    }
  }
  return DEFAULT_PBT_SEED;
}

/**
 * Deterministic Mulberry32 PRNG keyed by a 32-bit unsigned seed.
 */
export function createMulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const int = (minInclusive: number, maxInclusive: number): number => {
    const lo = Math.ceil(Math.min(minInclusive, maxInclusive));
    const hi = Math.floor(Math.max(minInclusive, maxInclusive));
    return lo + Math.floor(next() * (hi - lo + 1));
  };

  const float = (min: number, max: number): number => {
    return min + next() * (max - min);
  };

  const bool = (trueProb = 0.5): boolean => next() < trueProb;

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    return items[Math.floor(next() * items.length)]!;
  };

  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const alphaNum = (minLen: number, maxLen: number): string => {
    const len = int(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) {
      out += chars[Math.floor(next() * chars.length)]!;
    }
    return out;
  };

  return { next, int, float, bool, pick, alphaNum };
}

function defaultShrinkValue(val: unknown): unknown[] {
  const candidates: unknown[] = [];

  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val === 0) return [];
    candidates.push(0);
    const truncated = Math.trunc(val);
    if (truncated !== val) candidates.push(truncated);
    const half = val / 2;
    if (half !== val && half !== 0) candidates.push(half);
    if (Math.abs(val) > 1) {
      candidates.push(val > 0 ? Math.floor(val - 1) : Math.ceil(val + 1));
    }
    return [...new Set(candidates)];
  }

  if (typeof val === 'string') {
    if (val.length === 0) return [];
    candidates.push('');
    const halfLen = Math.floor(val.length / 2);
    if (halfLen > 0) {
      candidates.push(val.slice(0, halfLen));
      candidates.push(val.slice(halfLen));
    }
    if (val.length > 1) {
      candidates.push(val.slice(0, val.length - 1));
    }
    return [...new Set(candidates)];
  }

  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    candidates.push([]);
    if (val.length > 1) {
      const mid = Math.floor(val.length / 2);
      candidates.push(val.slice(0, mid));
      candidates.push(val.slice(mid));
    }
    for (let i = 0; i < val.length; i++) {
      candidates.push([...val.slice(0, i), ...val.slice(i + 1)]);
    }
    return candidates;
  }

  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const subShrinks = defaultShrinkValue(obj[key]);
      for (const s of subShrinks) {
        candidates.push({ ...obj, [key]: s });
      }
    }
    return candidates;
  }

  return [];
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function safeStringify(val: unknown): string {
  try {
    return JSON.stringify(val, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        return String(value);
      }
      return value;
    });
  } catch {
    return String(val);
  }
}

export interface PropertyOptions<T> {
  numRuns?: number;
  seed?: number;
  shrink?: (val: T) => T[];
  maxShrinkSteps?: number;
}

/**
 * Runs a deterministic property-based test over `numRuns` generated inputs.
 * On failure, shrinks the failing input to a minimal counterexample and throws
 * an Error containing `{ property, seed, shrunkCounterexample, originalFailure }`.
 */
export function assertProperty<T>(
  name: string,
  gen: (rng: Rng, trialIndex: number) => T,
  predicate: (val: T) => boolean | void,
  opts?: PropertyOptions<T>,
): void {
  const seed = resolveSeed(opts?.seed);
  const numRuns = opts?.numRuns ?? 200;
  const maxShrinkSteps = opts?.maxShrinkSteps ?? 64;
  const shrinkFn =
    opts?.shrink ?? ((v: T): T[] => defaultShrinkValue(v) as T[]);
  const rng = createMulberry32(seed);

  const check = (val: T): { ok: boolean; error?: string } => {
    try {
      const res = predicate(val);
      if (res === false) {
        return { ok: false, error: 'Predicate returned false' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    }
  };

  for (let i = 0; i < numRuns; i++) {
    const sample = gen(rng, i);
    const initialCheck = check(sample);
    if (!initialCheck.ok) {
      let current = sample;
      let currentErr = initialCheck.error ?? 'Unknown failure';

      for (let step = 0; step < maxShrinkSteps; step++) {
        const candidates = shrinkFn(current);
        let shrank = false;
        for (const candidate of candidates) {
          const res = check(candidate);
          if (!res.ok) {
            current = candidate;
            currentErr = res.error ?? currentErr;
            shrank = true;
            break;
          }
        }
        if (!shrank) break;
      }

      const payload = {
        property: name,
        seed,
        trial: i,
        shrunkCounterexample: current,
        originalFailure: initialCheck.error ?? currentErr,
        shrunkFailure: currentErr,
      };
      throw new Error(`PBT failed: ${safeStringify(payload)}`);
    }
  }
}

export interface StatefulModelCheckOptions<Cmd, Sys> {
  numRuns?: number;
  seed?: number;
  maxShrinkSteps?: number;
  cleanup?: (system: Sys) => void;
}

/**
 * Deterministic stateful model checker with delta/binary command-sequence shrinking.
 * Executes randomly generated command lists against both an in-memory reference model
 * and the real system under test, asserting invariants at every step.
 */
export function runStatefulModelCheck<Model, Sys, Cmd>(
  name: string,
  commandsGen: (rng: Rng, trialIndex: number) => Cmd[],
  initialModel: () => Model,
  createSystem: (seed: number, trialIndex: number) => Sys,
  stepFn: (model: Model, system: Sys, cmd: Cmd, stepIndex: number) => void,
  opts?: StatefulModelCheckOptions<Cmd, Sys>,
): void {
  const seed = resolveSeed(opts?.seed);
  const numRuns = opts?.numRuns ?? 25;
  const maxShrinkSteps = opts?.maxShrinkSteps ?? 48;
  const rng = createMulberry32(seed);

  const runSequence = (
    commands: Cmd[],
    runId: number,
  ): { ok: boolean; error?: string } => {
    const model = initialModel();
    const system = createSystem(seed, runId);
    try {
      for (let i = 0; i < commands.length; i++) {
        stepFn(model, system, commands[i]!, i);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    } finally {
      if (opts?.cleanup) {
        opts.cleanup(system);
      }
    }
  };

  for (let t = 0; t < numRuns; t++) {
    const commands = commandsGen(rng, t);
    const initialRes = runSequence(commands, t);
    if (!initialRes.ok) {
      let current = commands;
      let currentErr = initialRes.error ?? 'Unknown failure';
      let shrinkId = 10000 + t * 1000;

      // Delta/binary sequence shrinking: remove largest possible chunks first.
      for (let step = 0; step < maxShrinkSteps && current.length > 0; step++) {
        let shrank = false;
        const candidates: Cmd[][] = [];

        if (current.length > 1) {
          const mid = Math.floor(current.length / 2);
          candidates.push(current.slice(0, mid));
          candidates.push(current.slice(mid));
        }
        for (let i = current.length - 1; i >= 0; i--) {
          candidates.push([...current.slice(0, i), ...current.slice(i + 1)]);
        }

        for (const candidate of candidates) {
          const res = runSequence(candidate, shrinkId++);
          if (!res.ok) {
            current = candidate;
            currentErr = res.error ?? currentErr;
            shrank = true;
            break;
          }
        }
        if (!shrank) break;
      }

      const payload = {
        property: name,
        seed,
        trial: t,
        shrunkCounterexample: current,
        originalFailure: initialRes.error ?? currentErr,
        shrunkFailure: currentErr,
      };
      throw new Error(`Stateful model check failed: ${safeStringify(payload)}`);
    }
  }
}
