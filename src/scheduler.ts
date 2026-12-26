import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';

import type {
  ArtifactSnapshot,
  EvalResult,
  JudgeDecision,
  JudgeObservation,
  LegLogEntry,
  OptimizationDirection,
  PeerMessage,
  RelaySwarmConfig,
  TargetAssignment,
} from './types.ts';
import { isBetterScore } from './types.ts';
import { DEFAULT_CONFIG, validateConfig } from './config.ts';
import type { ArtifactStore } from './artifact-store.ts';
import { generateTarget } from './target-generator.ts';
import { runIsolatedEval } from './evaluator.ts';
import type { JudgeBackend } from './judge.ts';
import { HeuristicStallJudge } from './judge.ts';
import { computeSimpleDiffSummary, type RelayLogger } from './logger.ts';

function readArtifactFiles(rootDir: string, artifactPaths: string[]): Record<string, string> {
  const files: Record<string, string> = {};
  const resolvedRoot = path.resolve(rootDir);

  const collectDir = (absDir: string, relDir: string): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(absDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const childAbs = path.join(absDir, entry);
      const childRel = path.posix.join(relDir, entry);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        collectDir(childAbs, childRel);
      } else if (stat.isFile()) {
        try {
          files[childRel] = fs.readFileSync(childAbs, 'utf8');
        } catch {
          // Ignore unreadable files
        }
      }
    }
  };

  for (const rawPath of artifactPaths) {
    const normalized = path.posix.normalize(rawPath.replace(/\\/g, '/'));
    const absPath = path.resolve(resolvedRoot, normalized);
    const rel = path.relative(resolvedRoot, absPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (stat.isFile()) {
      try {
        files[normalized] = fs.readFileSync(absPath, 'utf8');
      } catch {
        // Ignore unreadable files
      }
    } else if (stat.isDirectory()) {
      collectDir(absPath, normalized);
    }
  }

  return files;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface WorkerContext {
  legId: string;
  workerId: number;
  legIndex: number;
  workspaceDir: string; // clean wiped dir containing ONLY artifact files
  target: TargetAssignment;
  baselineScore: number | null;
  peerMessages: PeerMessage[]; // ALWAYS empty when config.allow_peer_chat === false
  budgetUsd: number;
  timeoutMs: number;
  recordObservation: (obs: Omit<JudgeObservation, 'step'>) => Promise<JudgeDecision>;
}

export interface WorkerOutcome {
  costUsd: number;
  architectureTag?: string;
  observations?: JudgeObservation[];
  abortedReason?: string;
}

export type WorkerRunner = (ctx: WorkerContext, signal: AbortSignal) => Promise<WorkerOutcome>;

export interface SwarmRunResult {
  legs: LegLogEntry[];
  totalLegs: number;
  spentBudgetUsd: number;
  remainingBudgetUsd: number;
  bestArtifact: ArtifactSnapshot | null;
  topKCount: number;
  stoppedReason: 'max_legs' | 'budget_exhausted' | 'stopped' | 'error';
}

export interface SchedulerStatus {
  totalLegs: number;
  spentBudgetUsd: number;
  remainingBudgetUsd: number;
  bestArtifact: ArtifactSnapshot | null;
  topKCount: number;
  allow_peer_chat: boolean;
  direction: OptimizationDirection;
  concurrency: number;
}

export interface RelaySwarmSchedulerOptions {
  judge?: JudgeBackend;
  rng?: () => number;
  evalFn?: typeof runIsolatedEval;
}

export class RelaySwarmScheduler {
  private config: RelaySwarmConfig;
  private readonly store: ArtifactStore;
  private readonly logger: RelayLogger;
  private readonly judge: JudgeBackend;
  private readonly rng: () => number;
  private readonly evalFn: typeof runIsolatedEval;

  private totalLegs = 0;
  private legCounter = 0;
  private spentBudgetUsd = 0;
  private reservedBudgetUsd = 0;
  private peerMessages: PeerMessage[] = [];
  private readonly maxPeerMessages = 50;
  private stopRequested = false;
  private stopReason: string | undefined;
  private initialSeedId: string | null = null;
  private activeControllers = new Set<AbortController>();

  constructor(
    config: Partial<RelaySwarmConfig>,
    store: ArtifactStore,
    logger: RelayLogger,
    options?: RelaySwarmSchedulerOptions,
  ) {
    const merged: RelaySwarmConfig = {
      ...DEFAULT_CONFIG,
      ...config,
      artifactPaths: config.artifactPaths ? [...config.artifactPaths] : [...DEFAULT_CONFIG.artifactPaths],
      judge: {
        ...DEFAULT_CONFIG.judge,
        ...config.judge,
      },
      allow_peer_chat: config.allow_peer_chat ?? false,
    };
    validateConfig(merged);
    this.config = merged;
    this.store = store;
    this.logger = logger;
    this.judge = options?.judge ?? new HeuristicStallJudge();
    this.rng = options?.rng ?? Math.random;
    this.evalFn = options?.evalFn ?? runIsolatedEval;
    this.initialSeedId = this.store.getBest()?.id ?? null;
  }

  public getConfig(): RelaySwarmConfig {
    return {
      ...this.config,
      artifactPaths: [...this.config.artifactPaths],
      judge: { ...this.config.judge },
    };
  }

  public updateConfig(patch: Partial<RelaySwarmConfig>): RelaySwarmConfig {
    const merged: RelaySwarmConfig = {
      ...this.config,
      ...patch,
      artifactPaths: patch.artifactPaths ? [...patch.artifactPaths] : [...this.config.artifactPaths],
      judge: {
        ...this.config.judge,
        ...patch.judge,
      },
    };
    validateConfig(merged);
    this.config = merged;
    if (!this.config.allow_peer_chat) {
      this.peerMessages = [];
    }
    return this.getConfig();
  }

  public requestStop(reason = 'stop_requested'): void {
    this.stopRequested = true;
    this.stopReason = reason;
    for (const controller of this.activeControllers) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`relay_stop: ${reason}`));
      }
    }
  }

  public resetStop(): void {
    this.stopRequested = false;
    this.stopReason = undefined;
  }

  public isStopRequested(): boolean {
    return this.stopRequested;
  }

  public getStatus(): SchedulerStatus {
    const bestArtifact = this.store.getBest();
    const topK = this.store.getTopK(this.config.topK);
    const remainingBudgetUsd = Math.max(0, this.config.globalBudgetUsd - this.spentBudgetUsd);

    return {
      totalLegs: this.totalLegs,
      spentBudgetUsd: this.spentBudgetUsd,
      remainingBudgetUsd,
      bestArtifact,
      topKCount: topK.length,
      allow_peer_chat: this.config.allow_peer_chat,
      direction: this.config.direction,
      concurrency: this.config.concurrency,
    };
  }

  private resolveWorkspaceRoot(): string {
    const baseDir = this.config.dataDir
      ? path.resolve(this.config.dataDir)
      : path.join(os.tmpdir(), 'relay-swarm');
    const root = path.join(baseDir, 'workspaces');
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  private makeTreeWritable(targetPath: string): void {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(targetPath);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      return;
    }
    if (stat.isDirectory()) {
      try {
        fs.chmodSync(targetPath, 0o700);
      } catch {
        // Best effort before listing/removing
      }
      let entries: string[];
      try {
        entries = fs.readdirSync(targetPath);
      } catch {
        return;
      }
      for (const entry of entries) {
        this.makeTreeWritable(path.join(targetPath, entry));
      }
    } else if (stat.isFile()) {
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // Best effort before removing
      }
    }
  }

  private safeWipeDir(dirPath: string): void {
    try {
      if (fs.existsSync(dirPath)) {
        this.makeTreeWritable(dirPath);
      }
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[relay-swarm] Warning: failed to wipe workspace ${dirPath}: ${msg}\n`);
    }
  }

  private createIsolatedWorkspace(legId: string): string {
    const root = this.resolveWorkspaceRoot();
    const workspaceDir = path.join(root, legId);
    this.safeWipeDir(workspaceDir);
    fs.mkdirSync(workspaceDir, { recursive: true });
    return workspaceDir;
  }

  private canReserveNextLeg(): boolean {
    if (this.stopRequested) {
      return false;
    }
    if (this.totalLegs >= this.config.maxTotalLegs) {
      return false;
    }
    const availableBudget = this.config.globalBudgetUsd - (this.spentBudgetUsd + this.reservedBudgetUsd);
    return availableBudget > 0 && this.config.legBudgetUsd > 0;
  }

  private reserveBudget(): { legBudget: number; legIndex: number } | null {
    if (!this.canReserveNextLeg()) {
      return null;
    }
    const availableBudget = this.config.globalBudgetUsd - (this.spentBudgetUsd + this.reservedBudgetUsd);
    const legBudget = Math.min(this.config.legBudgetUsd, availableBudget);
    if (legBudget <= 0) {
      return null;
    }
    this.reservedBudgetUsd += legBudget;
    const legIndex = this.legCounter++;
    this.totalLegs++;
    return { legBudget, legIndex };
  }

  private settleBudget(reservedAmount: number, actualCost: number): void {
    this.reservedBudgetUsd = Math.max(0, this.reservedBudgetUsd - reservedAmount);
    const sanitizedCost = Number.isFinite(actualCost) && actualCost > 0 ? actualCost : 0;
    this.spentBudgetUsd += sanitizedCost;
  }

  private pushPeerMessage(msg: PeerMessage): void {
    if (!this.config.allow_peer_chat) {
      return;
    }
    this.peerMessages.push(msg);
    if (this.peerMessages.length > this.maxPeerMessages) {
      this.peerMessages.splice(0, this.peerMessages.length - this.maxPeerMessages);
    }
  }

  public async runSingleLeg(workerId: number, runner: WorkerRunner): Promise<LegLogEntry> {
    if (this.stopRequested) {
      throw new Error(`Cannot launch leg: stop requested (${this.stopReason ?? 'stop_requested'})`);
    }
    const reservation = this.reserveBudget();
    if (!reservation) {
      throw new Error('Cannot launch leg: budget exhausted or maxTotalLegs reached');
    }

    const { legBudget, legIndex } = reservation;
    const legId = `leg-${legIndex}-w${workerId}-${crypto.randomUUID().slice(0, 8)}`;
    const workspaceDir = this.createIsolatedWorkspace(legId);

    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    let settled = false;
    let outcome: WorkerOutcome = { costUsd: 0 };
    let wiped = false;
    let timedOut = false;
    let wipeReason: string | undefined;
    let lastJudgeDecision: JudgeDecision | null = null;
    let stepCounter = 0;
    const recordedObservations: JudgeObservation[] = [];
    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      const bestBefore = this.store.getBest();
      if (this.initialSeedId === null && bestBefore !== null) {
        this.initialSeedId = bestBefore.id;
      }
      let sampled: ArtifactSnapshot | null;
      let backtracked: boolean;
      if ((this.config.mode ?? 'relay') === 'fleet' && this.initialSeedId !== null) {
        sampled = this.store.getById(this.initialSeedId) ?? bestBefore;
        backtracked = false;
      } else {
        const sampledResult = this.store.sampleForNextLeg(this.config.backtrackProb, this.rng);
        sampled = sampledResult.snapshot ?? bestBefore;
        backtracked = sampledResult.backtracked;
      }

      this.store.materializeCleanWorkspace(sampled, workspaceDir);
      const baselineFiles = readArtifactFiles(workspaceDir, this.config.artifactPaths);

      const baselineScore = sampled ? sampled.score : null;
      const targetBaseline = baselineScore !== null && Number.isFinite(baselineScore) ? baselineScore : 0;
      const target: TargetAssignment = generateTarget({
        baselineScore: targetBaseline,
        direction: this.config.direction,
        workerId,
        legIndex,
        totalWorkers: Math.max(1, this.config.concurrency),
        theoreticalOptimum: this.config.theoreticalOptimum,
        baseAggressiveness: this.config.targetAggressiveness,
      });

      const peerMessages: PeerMessage[] = this.config.allow_peer_chat
        ? this.peerMessages.map((m) => ({ ...m }))
        : [];

      const recordObservation = async (
        obs: Omit<JudgeObservation, 'step'>,
      ): Promise<JudgeDecision> => {
        const fullObs: JudgeObservation = {
          ...obs,
          step: stepCounter++,
        };
        recordedObservations.push(fullObs);

        if (!this.config.judge.enabled) {
          const disabledDecision: JudgeDecision = {
            verdict: 'continue',
            reason: 'Judge disabled by configuration.',
            confidence: 0,
            shouldWipe: false,
          };
          lastJudgeDecision = disabledDecision;
          return disabledDecision;
        }

        const decision = await this.judge.evaluate(
          recordedObservations,
          this.config.judge,
          this.config.direction,
        );
        lastJudgeDecision = decision;

        if (decision.shouldWipe && !controller.signal.aborted) {
          wiped = true;
          wipeReason = decision.reason || 'judge_wipe';
          controller.abort(new Error(`judge_wipe: ${wipeReason}`));
        }
        return decision;
      };

      const ctx: WorkerContext = {
        legId,
        workerId,
        legIndex,
        workspaceDir,
        target,
        baselineScore,
        peerMessages,
        budgetUsd: legBudget,
        timeoutMs: this.config.legTimeoutMs,
        recordObservation,
      };

      timeoutHandle = setTimeout(() => {
        if (!controller.signal.aborted) {
          timedOut = true;
          wiped = true;
          wipeReason = wipeReason ?? 'leg_timeout';
          controller.abort(new Error('leg_timeout'));
        }
      }, this.config.legTimeoutMs);

      try {
        outcome = await runner(ctx, controller.signal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.stopRequested && !wipeReason) {
          wipeReason = this.stopReason ?? 'stop_requested';
          wiped = true;
        }
        if (!outcome.abortedReason) {
          outcome = {
            ...outcome,
            abortedReason: controller.signal.aborted ? (wipeReason ?? msg) : msg,
          };
        }
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      }

      this.settleBudget(legBudget, outcome.costUsd);
      settled = true;

      if (outcome.observations && outcome.observations.length > 0 && recordedObservations.length === 0) {
        for (const obs of outcome.observations) {
          recordedObservations.push(obs);
        }
        if (this.config.judge.enabled && !wiped && !timedOut && !controller.signal.aborted) {
          const decision = await this.judge.evaluate(
            recordedObservations,
            this.config.judge,
            this.config.direction,
          );
          lastJudgeDecision = decision;
          if (decision.shouldWipe && !controller.signal.aborted) {
            wiped = true;
            wipeReason = decision.reason || 'judge_wipe';
            controller.abort(new Error(`judge_wipe: ${wipeReason}`));
          }
        }
      }

      const candidateFiles = readArtifactFiles(workspaceDir, this.config.artifactPaths);
      const diffSummary = computeSimpleDiffSummary(baselineFiles, candidateFiles);

      const abortedOrWiped = wiped || timedOut || controller.signal.aborted;

      // Isolated objective evaluation outside the worker workspace
      let evalResult: EvalResult | null = null;
      let tampered = false;
      let evalValid = false;
      let publishedArtifact: ArtifactSnapshot | null = null;

      if (!abortedOrWiped) {
        try {
          evalResult = await this.evalFn({
            evalCommand: this.config.evalCommand,
            workspaceDir,
            artifactPaths: this.config.artifactPaths,
            timeoutMs: this.config.legTimeoutMs,
            evalHarnessDir: this.config.evalHarnessDir,
            isolateEnv: this.config.isolateEnv,
            signal: controller.signal,
          });
        } catch (err) {
          evalResult = {
            score: Number.NaN,
            rawOutput: '',
            stderr: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startMs,
            exitCode: -1,
            tampered: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        tampered = evalResult.tampered;
        const currentBest = this.store.getBest();
        evalValid =
          evalResult.exitCode === 0 &&
          !tampered &&
          Number.isFinite(evalResult.score);

        const abortedAfterEval = this.stopRequested || controller.signal.aborted;
        const improved =
          !abortedAfterEval &&
          evalValid &&
          (currentBest === null || isBetterScore(evalResult.score, currentBest.score, this.config.direction));

        if (improved) {
          try {
            publishedArtifact = this.store.publish({
              legId,
              workerId,
              parentArtifactId: sampled?.id ?? null,
              score: evalResult.score,
              sourceDir: workspaceDir,
              artifactPaths: this.config.artifactPaths,
              architectureTag: outcome.architectureTag,
            });
            if (this.config.pruneKeepCount !== undefined) {
              this.store.pruneOldSnapshots(this.config.pruneKeepCount);
            }

            if (this.config.allow_peer_chat) {
              this.pushPeerMessage({
                id: crypto.randomUUID(),
                fromWorkerId: workerId,
                toWorkerId: 'broadcast',
                legId,
                content: `New best score ${evalResult.score} (tag: ${outcome.architectureTag ?? 'default'})`,
                timestamp: new Date().toISOString(),
              });
            }
          } catch (err) {
            process.stderr.write(
              `[relay-swarm] Warning: failed to publish improved artifact for ${legId}: ${
                err instanceof Error ? err.message : String(err)
              }\n`,
            );
          }
        }
      }

      const finishedAt = new Date().toISOString();
      const costUsd = Number.isFinite(outcome.costUsd) && outcome.costUsd > 0 ? outcome.costUsd : 0;
      const status: LegLogEntry['status'] = timedOut
        ? 'timed_out'
        : wiped || this.stopRequested || controller.signal.aborted
          ? 'aborted'
          : tampered || !evalValid
            ? 'failed'
            : 'completed';

      const entry: LegLogEntry = {
        legId,
        legIndex,
        workerId,
        parentArtifactId: sampled?.id ?? null,
        publishedArtifactId: publishedArtifact?.id ?? null,
        backtracked,
        peerChatEnabled: this.config.allow_peer_chat,
        diffSummary,
        target,
        evalResult,
        judgeDecision: lastJudgeDecision,
        costUsd,
        finalScore: evalValid && evalResult !== null ? evalResult.score : null,
        improved: publishedArtifact !== null,
        wiped,
        tampered,
        startedAt,
        finishedAt,
        durationMs: Date.now() - startMs,
        status,
      };

      this.logger.append(entry);
      return entry;
    } finally {
      this.activeControllers.delete(controller);
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (!settled) {
        this.settleBudget(legBudget, outcome.costUsd);
      }
      // ALWAYS wipe isolated workspace directory on leg exit
      this.safeWipeDir(workspaceDir);
    }
  }

  public async runSwarm(runner: WorkerRunner): Promise<SwarmRunResult> {
    const concurrency = Math.max(1, Math.floor(this.config.concurrency));
    const spawnHoldMs = Math.max(0, this.config.spawnHoldMs ?? 0);
    const legs: LegLogEntry[] = [];
    let stoppedReason: SwarmRunResult['stoppedReason'] = 'max_legs';
    let fatalError: unknown = null;
    const holdController = new AbortController();
    this.activeControllers.add(holdController);

    const workerLoop = async (workerId: number): Promise<void> => {
      if (concurrency > 1 && workerId > 0 && spawnHoldMs > 0) {
        if (this.stopRequested) {
          stoppedReason = 'stopped';
          return;
        }
        const completed = await sleepAbortable(spawnHoldMs, holdController.signal);
        if (!completed || this.stopRequested || fatalError) {
          if (this.stopRequested) {
            stoppedReason = 'stopped';
          }
          return;
        }
      }

      while (!fatalError) {
        if (this.stopRequested) {
          stoppedReason = 'stopped';
          break;
        }
        if (!this.canReserveNextLeg()) {
          if (
            this.config.legBudgetUsd <= 0 ||
            this.spentBudgetUsd + this.reservedBudgetUsd >= this.config.globalBudgetUsd
          ) {
            stoppedReason = 'budget_exhausted';
          } else {
            stoppedReason = 'max_legs';
          }
          break;
        }

        try {
          const entry = await this.runSingleLeg(workerId, runner);
          legs.push(entry);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (this.stopRequested || msg.includes('stop requested')) {
            stoppedReason = 'stopped';
            break;
          }
          if (msg.includes('budget exhausted') || msg.includes('maxTotalLegs')) {
            stoppedReason = this.spentBudgetUsd >= this.config.globalBudgetUsd
              ? 'budget_exhausted'
              : 'max_legs';
            break;
          }
          fatalError = err;
          stoppedReason = 'error';
          if (!holdController.signal.aborted) {
            holdController.abort(err);
          }
          break;
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(workerLoop(i));
    }

    try {
      await Promise.all(workers);
    } finally {
      this.activeControllers.delete(holdController);
    }

    try {
      this.logger.writeMarkdownReport(this.config.direction);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[relay-swarm] Warning: failed to write run report: ${msg}\n`);
    }

    if (fatalError) {
      throw fatalError;
    }

    if (this.stopRequested) {
      stoppedReason = 'stopped';
    }

    const status = this.getStatus();
    return {
      legs,
      totalLegs: status.totalLegs,
      spentBudgetUsd: status.spentBudgetUsd,
      remainingBudgetUsd: status.remainingBudgetUsd,
      bestArtifact: status.bestArtifact,
      topKCount: status.topKCount,
      stoppedReason,
    };
  }
}
