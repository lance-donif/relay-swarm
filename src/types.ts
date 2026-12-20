export type OptimizationDirection = 'min' | 'max';

export interface JudgeConfig {
  enabled: boolean;
  /** Minimum number of observations required before the judge can trigger a wipe. */
  minObservations: number;
  /** Trailing observation window size evaluated for plateau or micro-tuning stalls. */
  patienceSteps: number;
  /** Minimum score delta required over the patience window to count as progress. */
  minImprovementEpsilon: number;
  /** Fraction of non-structural edits in the window triggering stall_micro_tuning when stagnant. */
  microTuneRatioThreshold: number;
  /** Optional judge backend ('heuristic' default, or 'cli' via createCliJudgeBackend). */
  backend?: 'heuristic' | 'cli';
  /** Optional CLI executable when backend === 'cli' (default 'agy'). */
  cliCommand?: string;
  /** Optional CLI arguments when backend === 'cli'. */
  cliArgs?: string[];
  /** Optional CLI timeout in ms when backend === 'cli'. */
  cliTimeoutMs?: number;
  /** Scale minImprovementEpsilon by max(1, |referenceScore|) when true. */
  relativeEpsilon?: boolean;
}

export interface RelaySwarmConfig {
  evalCommand: string;
  artifactPaths: string[];
  direction: OptimizationDirection;
  concurrency: number;
  allow_peer_chat: boolean;
  backtrackProb: number;
  topK: number;
  legTimeoutMs: number;
  /** Optional delay (ms) holding workers 1..K-1 behind worker 0 for prompt-cache warmup (default 0, range 0..300_000). */
  spawnHoldMs?: number;
  legBudgetUsd: number;
  globalBudgetUsd: number;
  maxTotalLegs: number;
  theoreticalOptimum?: number;
  targetAggressiveness: number;
  judge: JudgeConfig;
  dataDir: string;
  seed?: number;
  /** 'relay' (default) inherits/backtracks best snapshots; 'fleet' forks independently from the initial seed. */
  mode?: 'relay' | 'fleet';
  /** Optional read-only evaluation harness directory verified via SHA-256 before/after eval. */
  evalHarnessDir?: string;
  /** When true, strip credential/token environment variables before running evalCommand. */
  isolateEnv?: boolean;
  /** When true, verify seedDir by executing evalCommand during relay_init. */
  verifySeed?: boolean;
  /** Optional explicit snapshot retention count passed to pruneOldSnapshots after promotion. */
  pruneKeepCount?: number;
}

export interface ArtifactSnapshot {
  id: string;
  legId: string;
  workerId: number;
  parentArtifactId: string | null;
  score: number;
  createdAt: string;
  /** Relative paths of files included in this clean snapshot. */
  artifactPaths: string[];
  /** Map from relative artifact path to lowercase hex SHA-256 digest. */
  fileHashes: Record<string, string>;
  /** Absolute directory holding the read-only snapshot files. */
  snapshotDir: string;
  architectureTag?: string;
}

export interface EvalResult {
  score: number;
  rawOutput: string;
  stderr: string;
  durationMs: number;
  exitCode: number;
  tampered: boolean;
  error?: string;
}

export interface JudgeObservation {
  step: number;
  score: number;
  diffLines: number;
  isStructuralChange: boolean;
  actionSummary: string;
}

export type JudgeVerdict =
  | 'continue'
  | 'stall_micro_tuning'
  | 'stall_plateau'
  | 'budget_exhausted';

export interface JudgeDecision {
  verdict: JudgeVerdict;
  reason: string;
  confidence: number;
  shouldWipe: boolean;
}

export type TargetProfile =
  | 'conservative'
  | 'balanced'
  | 'aggressive'
  | 'moonshot';

export interface TargetAssignment {
  workerId: number;
  legIndex: number;
  baselineScore: number;
  targetScore: number;
  aggressiveness: number;
  profile: TargetProfile;
  direction: OptimizationDirection;
  theoreticalOptimum?: number;
  baselineKnown?: boolean;
  rationale: string;
}

export interface LegLogEntry {
  legId: string;
  legIndex: number;
  workerId: number;
  ownerConversationId?: string;
  workerConversationId?: string;
  parentArtifactId: string | null;
  publishedArtifactId: string | null;
  backtracked: boolean;
  peerChatEnabled: boolean;
  diffSummary?: string;
  rationale?: string;
  target: TargetAssignment;
  evalResult: EvalResult | null;
  judgeDecision: JudgeDecision | null;
  costUsd: number;
  finalScore: number | null;
  improved: boolean;
  wiped: boolean;
  tampered: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'running' | 'completed' | 'failed' | 'aborted' | 'timed_out';
}

export interface PeerMessage {
  id: string;
  fromWorkerId: number;
  toWorkerId: number | 'broadcast';
  legId: string;
  content: string;
  timestamp: string;
}

export interface SwarmState {
  status: 'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error';
  startedAt: string | null;
  updatedAt: string;
  completedLegs: number;
  totalSpentUsd: number;
  bestArtifactId: string | null;
  bestScore: number | null;
  consecutiveStalls: number;
  activeWorkerIds: number[];
  lastError?: string;
}

export interface WorkerHandle {
  workerId: number;
  legId: string;
  workspaceDir: string;
  startedAt: string;
  abort: (reason?: string) => void;
  done: Promise<LegLogEntry>;
}

/**
 * Returns true strictly when `candidate` is a better optimization score than
 * `baseline` under `direction`. Non-finite candidates are never better.
 */
export function isBetterScore(
  candidate: number,
  baseline: number,
  direction: OptimizationDirection,
): boolean {
  if (!Number.isFinite(candidate)) return false;
  if (!Number.isFinite(baseline)) return true;
  return direction === 'min' ? candidate < baseline : candidate > baseline;
}

/**
 * Returns signed improvement of `candidate` relative to `baseline` under
 * `direction`. Positive values always indicate improvement.
 */
export function scoreDelta(
  candidate: number,
  baseline: number,
  direction: OptimizationDirection,
): number {
  if (!Number.isFinite(candidate) || !Number.isFinite(baseline)) {
    return Number.NaN;
  }
  return direction === 'min' ? baseline - candidate : candidate - baseline;
}
