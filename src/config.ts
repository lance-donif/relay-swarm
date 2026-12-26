import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { JudgeConfig, RelaySwarmConfig } from './types.ts';

export const DEFAULT_JUDGE_CONFIG: JudgeConfig = {
  enabled: true,
  minObservations: 3,
  patienceSteps: 3,
  minImprovementEpsilon: 0.005,
  microTuneRatioThreshold: 0.75,
};

export const MAX_SPAWN_HOLD_MS = 300_000;

export const DEFAULT_CONFIG: RelaySwarmConfig = {
  evalCommand: '',
  artifactPaths: [],
  direction: 'min',
  concurrency: 4,
  allow_peer_chat: false,
  backtrackProb: 0.15,
  topK: 5,
  legTimeoutMs: 120_000,
  spawnHoldMs: 0,
  legBudgetUsd: 10,
  globalBudgetUsd: 100,
  maxTotalLegs: 20,
  targetAggressiveness: 0.15,
  judge: { ...DEFAULT_JUDGE_CONFIG },
  dataDir: '.relay-swarm',
  isolateEnv: true,
};

function mergeConfig(
  base: RelaySwarmConfig,
  patch: Partial<RelaySwarmConfig>,
): RelaySwarmConfig {
  const merged: RelaySwarmConfig = {
    ...base,
    ...patch,
    artifactPaths: patch.artifactPaths
      ? [...patch.artifactPaths]
      : [...base.artifactPaths],
    judge: {
      ...base.judge,
      ...patch.judge,
    },
  };

  if (patch.spawnHoldMs === undefined) {
    merged.spawnHoldMs = base.spawnHoldMs;
  }
  if (patch.theoreticalOptimum === undefined && base.theoreticalOptimum === undefined) {
    delete merged.theoreticalOptimum;
  }
  if (patch.seed === undefined && base.seed === undefined) {
    delete merged.seed;
  }
  return merged;
}

/**
 * Validates all RelaySwarmConfig invariants. Throws a descriptive Error on the
 * first violated invariant.
 */
export function validateConfig(config: RelaySwarmConfig): void {
  const errors: string[] = [];

  if (typeof config.evalCommand !== 'string' || config.evalCommand.trim() === '') {
    errors.push('evalCommand must be a non-empty string');
  }

  if (
    !Array.isArray(config.artifactPaths) ||
    config.artifactPaths.length === 0 ||
    config.artifactPaths.some((p) => typeof p !== 'string' || p.trim() === '')
  ) {
    errors.push('artifactPaths must be a non-empty array of non-empty strings');
  }

  if (config.direction !== 'min' && config.direction !== 'max') {
    errors.push(`direction must be 'min' or 'max', got ${String(config.direction)}`);
  }

  if (
    !Number.isInteger(config.concurrency) ||
    config.concurrency < 1 ||
    config.concurrency > 10
  ) {
    errors.push(
      `concurrency must be an integer between 1 and 10, got ${String(config.concurrency)}`,
    );
  }

  if (typeof config.allow_peer_chat !== 'boolean') {
    errors.push('allow_peer_chat must be a boolean');
  }

  if (
    typeof config.backtrackProb !== 'number' ||
    !Number.isFinite(config.backtrackProb) ||
    config.backtrackProb < 0 ||
    config.backtrackProb > 1
  ) {
    errors.push(
      `backtrackProb must be a finite number in [0, 1], got ${String(config.backtrackProb)}`,
    );
  }

  if (!Number.isInteger(config.topK) || config.topK < 1) {
    errors.push(`topK must be an integer >= 1, got ${String(config.topK)}`);
  }

  if (
    typeof config.legTimeoutMs !== 'number' ||
    !Number.isFinite(config.legTimeoutMs) ||
    config.legTimeoutMs <= 0
  ) {
    errors.push(
      `legTimeoutMs must be a finite positive number, got ${String(config.legTimeoutMs)}`,
    );
  }

  if (
    config.spawnHoldMs !== undefined &&
    (typeof config.spawnHoldMs !== 'number' ||
      !Number.isFinite(config.spawnHoldMs) ||
      config.spawnHoldMs < 0 ||
      config.spawnHoldMs > MAX_SPAWN_HOLD_MS)
  ) {
    errors.push(
      `spawnHoldMs must be a finite number in [0, ${MAX_SPAWN_HOLD_MS}] if provided, got ${String(config.spawnHoldMs)}`,
    );
  }

  if (
    typeof config.legBudgetUsd !== 'number' ||
    !Number.isFinite(config.legBudgetUsd) ||
    config.legBudgetUsd < 0
  ) {
    errors.push(
      `legBudgetUsd must be a finite number >= 0, got ${String(config.legBudgetUsd)}`,
    );
  }

  if (
    typeof config.globalBudgetUsd !== 'number' ||
    !Number.isFinite(config.globalBudgetUsd) ||
    config.globalBudgetUsd < 0
  ) {
    errors.push(
      `globalBudgetUsd must be a finite number >= 0, got ${String(config.globalBudgetUsd)}`,
    );
  }

  if (
    Number.isFinite(config.legBudgetUsd) &&
    Number.isFinite(config.globalBudgetUsd) &&
    config.legBudgetUsd > config.globalBudgetUsd
  ) {
    errors.push(
      `legBudgetUsd (${config.legBudgetUsd}) cannot exceed globalBudgetUsd (${config.globalBudgetUsd})`,
    );
  }

  if (!Number.isInteger(config.maxTotalLegs) || config.maxTotalLegs < 1) {
    errors.push(
      `maxTotalLegs must be an integer >= 1, got ${String(config.maxTotalLegs)}`,
    );
  }

  if (
    config.theoreticalOptimum !== undefined &&
    (typeof config.theoreticalOptimum !== 'number' ||
      !Number.isFinite(config.theoreticalOptimum))
  ) {
    errors.push(
      `theoreticalOptimum must be a finite number if provided, got ${String(config.theoreticalOptimum)}`,
    );
  }

  if (
    typeof config.targetAggressiveness !== 'number' ||
    !Number.isFinite(config.targetAggressiveness) ||
    config.targetAggressiveness <= 0 ||
    config.targetAggressiveness >= 1
  ) {
    errors.push(
      `targetAggressiveness must be a finite number in (0, 1), got ${String(config.targetAggressiveness)}`,
    );
  }

  if (typeof config.dataDir !== 'string' || config.dataDir.trim() === '') {
    errors.push('dataDir must be a non-empty string');
  }

  if (
    config.seed !== undefined &&
    (!Number.isInteger(config.seed) || !Number.isFinite(config.seed))
  ) {
    errors.push(`seed must be a finite integer if provided, got ${String(config.seed)}`);
  }

  if (config.mode !== undefined && config.mode !== 'relay' && config.mode !== 'fleet') {
    errors.push(`mode must be 'relay' or 'fleet' if provided, got ${String(config.mode)}`);
  }

  if (
    config.evalHarnessDir !== undefined &&
    (typeof config.evalHarnessDir !== 'string' || config.evalHarnessDir.trim() === '')
  ) {
    errors.push('evalHarnessDir must be a non-empty string if provided');
  }

  if (config.isolateEnv !== undefined && typeof config.isolateEnv !== 'boolean') {
    errors.push('isolateEnv must be a boolean if provided');
  }

  if (config.verifySeed !== undefined && typeof config.verifySeed !== 'boolean') {
    errors.push('verifySeed must be a boolean if provided');
  }

  if (
    config.pruneKeepCount !== undefined &&
    (!Number.isInteger(config.pruneKeepCount) || config.pruneKeepCount < 1)
  ) {
    errors.push(
      `pruneKeepCount must be an integer >= 1 if provided, got ${String(config.pruneKeepCount)}`,
    );
  }

  if (!config.judge || typeof config.judge !== 'object') {
    errors.push('judge configuration must be an object');
  } else {
    if (typeof config.judge.enabled !== 'boolean') {
      errors.push('judge.enabled must be a boolean');
    }
    if (
      !Number.isInteger(config.judge.minObservations) ||
      config.judge.minObservations < 1
    ) {
      errors.push(
        `judge.minObservations must be an integer >= 1, got ${String(config.judge.minObservations)}`,
      );
    }
    if (
      !Number.isInteger(config.judge.patienceSteps) ||
      config.judge.patienceSteps < 1
    ) {
      errors.push(
        `judge.patienceSteps must be an integer >= 1, got ${String(config.judge.patienceSteps)}`,
      );
    }
    if (
      typeof config.judge.minImprovementEpsilon !== 'number' ||
      !Number.isFinite(config.judge.minImprovementEpsilon) ||
      config.judge.minImprovementEpsilon < 0
    ) {
      errors.push(
        `judge.minImprovementEpsilon must be a finite number >= 0, got ${String(config.judge.minImprovementEpsilon)}`,
      );
    }
    if (
      typeof config.judge.microTuneRatioThreshold !== 'number' ||
      !Number.isFinite(config.judge.microTuneRatioThreshold) ||
      config.judge.microTuneRatioThreshold < 0 ||
      config.judge.microTuneRatioThreshold > 1
    ) {
      errors.push(
        `judge.microTuneRatioThreshold must be a finite number in [0, 1], got ${String(config.judge.microTuneRatioThreshold)}`,
      );
    }
    if (
      config.judge.backend !== undefined &&
      config.judge.backend !== 'heuristic' &&
      config.judge.backend !== 'cli'
    ) {
      errors.push(
        `judge.backend must be 'heuristic' or 'cli' if provided, got ${String(config.judge.backend)}`,
      );
    }
    if (
      config.judge.cliCommand !== undefined &&
      (typeof config.judge.cliCommand !== 'string' || config.judge.cliCommand.trim() === '')
    ) {
      errors.push('judge.cliCommand must be a non-empty string if provided');
    }
    if (
      config.judge.cliArgs !== undefined &&
      (!Array.isArray(config.judge.cliArgs) || config.judge.cliArgs.some((a) => typeof a !== 'string'))
    ) {
      errors.push('judge.cliArgs must be an array of strings if provided');
    }
    if (
      config.judge.cliTimeoutMs !== undefined &&
      (typeof config.judge.cliTimeoutMs !== 'number' ||
        !Number.isFinite(config.judge.cliTimeoutMs) ||
        config.judge.cliTimeoutMs <= 0)
    ) {
      errors.push(
        `judge.cliTimeoutMs must be a finite positive number if provided, got ${String(config.judge.cliTimeoutMs)}`,
      );
    }
    if (
      config.judge.relativeEpsilon !== undefined &&
      typeof config.judge.relativeEpsilon !== 'boolean'
    ) {
      errors.push('judge.relativeEpsilon must be a boolean if provided');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid RelaySwarmConfig:\n- ${errors.join('\n- ')}`);
  }
}

/**
 * Serializes a RelaySwarmConfig to stable, human-readable JSON for exact
 * round-trip conservation.
 */
export function serializeConfig(config: RelaySwarmConfig): string {
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * Deserializes a JSON string into a RelaySwarmConfig merged over DEFAULT_CONFIG.
 * Throws if JSON is malformed or not a plain object.
 */
export function deserializeConfig(raw: string): RelaySwarmConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse RelaySwarmConfig JSON: ${message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Failed to parse RelaySwarmConfig JSON: root must be an object');
  }
  return mergeConfig(DEFAULT_CONFIG, parsed as Partial<RelaySwarmConfig>);
}

/**
 * Loads configuration from optional `configPath` (if present), applies
 * `overrides` on top of `DEFAULT_CONFIG`, and validates invariants.
 */
export function loadConfig(
  overrides?: Partial<RelaySwarmConfig>,
  configPath?: string,
): RelaySwarmConfig {
  let config: RelaySwarmConfig = mergeConfig(DEFAULT_CONFIG, {});

  if (configPath) {
    const absPath = resolve(configPath);
    if (existsSync(absPath)) {
      const raw = readFileSync(absPath, 'utf8');
      config = deserializeConfig(raw);
    }
  }

  if (overrides) {
    config = mergeConfig(config, overrides);
  }

  validateConfig(config);
  return config;
}

/**
 * Atomically writes a validated RelaySwarmConfig to `configPath` using a
 * temp file in the same directory followed by rename.
 */
export function saveConfig(config: RelaySwarmConfig, configPath: string): void {
  validateConfig(config);
  const absPath = resolve(configPath);
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });

  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, serializeConfig(config), 'utf8');
  renameSync(tmpPath, absPath);
}
