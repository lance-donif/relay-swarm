import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as readline from 'node:readline';
import * as crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type {
  ArtifactSnapshot,
  EvalResult,
  JudgeDecision,
  JudgeObservation,
  LegLogEntry,
  PeerMessage,
  RelaySwarmConfig,
  TargetAssignment,
} from './types.ts';
import { isBetterScore } from './types.ts';
import { DEFAULT_CONFIG, loadConfig, saveConfig, validateConfig } from './config.ts';
import {
  ArtifactStore,
  detectSuspiciousTuningFiles,
  getStoreDir,
} from './artifact-store.ts';
import { generateTarget } from './target-generator.ts';
import { runIsolatedEval } from './evaluator.ts';
import type { JudgeBackend } from './judge.ts';
import { HeuristicStallJudge, createCliJudgeBackend } from './judge.ts';
import { RelayLogger, computeSimpleDiffSummary } from './logger.ts';
import {
  clearActiveRunPointer,
  readSnapshotFromDataDir,
  writeActiveRunPointer,
  writeDashboardHtmlFile,
} from './dashboard-server.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface ActiveLegRecord {
  legId: string;
  workerId: number;
  legIndex: number;
  workspaceDir: string;
  parentArtifactId: string | null;
  baselineScore: number | null;
  baselineFiles: Record<string, string>;
  backtracked: boolean;
  target: TargetAssignment;
  reservedBudgetUsd: number;
  ownerConversationId?: string;
  workerConversationId?: string;
  startedAt: string;
  startMs: number;
}

function normalizeConversationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    trimmed.includes('..') ||
    /[\0\r\n]/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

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

export const MCP_SERVER_VERSION = '0.1.0';

export interface DataDirEnvironment {
  [key: string]: string | undefined;
  RELAY_SWARM_DATA_DIR?: string | undefined;
  PLUGIN_DATA?: string | undefined;
}

const UNEXPANDED_VAR_RE = /\$\{[^}]+\}|%[^%]+%/;

/**
 * Resolve persistent relay state in host-neutral priority order:
 * RELAY_SWARM_DATA_DIR > PLUGIN_DATA > ~/.relay-swarm.
 * Empty strings and unexpanded placeholders (${...} or %...%) are skipped.
 */
export function resolveDataDir(
  env: DataDirEnvironment = process.env,
  homeDir: string = os.homedir(),
): string {
  for (const candidate of [env.RELAY_SWARM_DATA_DIR, env.PLUGIN_DATA]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed !== '' && !UNEXPANDED_VAR_RE.test(trimmed)) {
        return path.resolve(trimmed);
      }
    }
  }
  return path.resolve(homeDir, '.relay-swarm');
}

/** Compare two entry paths with host-appropriate case and separator semantics. */
export function sameEntryPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normalizedLeft = pathImpl.resolve(left);
  const normalizedRight = pathImpl.resolve(right);
  return platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function fileUrlToPlatformPath(url: string, platform: NodeJS.Platform): string {
  const converted = platform === 'win32'
    ? fileURLToPath(url, { windows: true })
    : fileURLToPath(url);
  if (platform !== 'win32') {
    return converted;
  }
  // Bun on POSIX may ignore `{ windows: true }` and return `/C:/...` with forward slashes.
  const withoutLeadingSlash = /^\/[A-Za-z]:[\\/]/.test(converted)
    ? converted.slice(1)
    : converted;
  return withoutLeadingSlash.replaceAll('/', '\\');
}

/**
 * Detect direct execution without URL.pathname: fileURLToPath preserves
 * Windows drive letters and decodes percent-encoded characters correctly.
 */
export function isDirectEntrypoint(
  metaUrl: string,
  argvEntry: string | undefined,
  bunMain?: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!argvEntry && bunMain === undefined) {
      return false;
    }
    if (bunMain === metaUrl) {
      return true;
    }
    const modulePath = fileUrlToPlatformPath(metaUrl, platform);
    if (argvEntry && sameEntryPath(modulePath, argvEntry, platform)) {
      return true;
    }
    if (bunMain) {
      const bunPath = bunMain.startsWith('file://')
        ? fileUrlToPlatformPath(bunMain, platform)
        : bunMain;
      if (sameEntryPath(modulePath, bunPath, platform)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Validate explicit JudgeObservation inputs. Returns null when observations are
 * absent or an empty array (meaning the server should derive them automatically).
 */
export function validateJudgeObservations(value: unknown): JudgeObservation[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new Error('Invalid observations: expected an array of JudgeObservation objects.');
  }
  if (value.length === 0) return null;

  return value.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Invalid observations[${index}]: expected an object.`);
    }
    const item = raw as Record<string, unknown>;
    if (
      typeof item.step !== 'number' ||
      !Number.isFinite(item.step) ||
      !Number.isInteger(item.step) ||
      item.step < 0
    ) {
      throw new Error(`Invalid observations[${index}].step: expected a finite integer >= 0.`);
    }
    if (typeof item.score !== 'number' || !Number.isFinite(item.score)) {
      throw new Error(`Invalid observations[${index}].score: expected a finite number.`);
    }
    if (
      typeof item.diffLines !== 'number' ||
      !Number.isFinite(item.diffLines) ||
      !Number.isInteger(item.diffLines) ||
      item.diffLines < 0
    ) {
      throw new Error(`Invalid observations[${index}].diffLines: expected a finite integer >= 0.`);
    }
    if (typeof item.isStructuralChange !== 'boolean') {
      throw new Error(`Invalid observations[${index}].isStructuralChange: expected a boolean.`);
    }
    if (typeof item.actionSummary !== 'string') {
      throw new Error(`Invalid observations[${index}].actionSummary: expected a string.`);
    }
    return {
      step: item.step,
      score: item.score,
      diffLines: item.diffLines,
      isStructuralChange: item.isStructuralChange,
      actionSummary: item.actionSummary,
    };
  });
}

/** Extract added + removed line count from computeSimpleDiffSummary output. */
export function countDiffLines(diffSummary: string): number {
  const match = /\(\+(\d+)\/-(\d+) lines/.exec(diffSummary);
  if (!match) return 0;
  return Number(match[1] ?? 0) + Number(match[2] ?? 0);
}

/**
 * Changes below this threshold are treated as micro-tuning rather than a
 * structural rewrite. A one-line replacement counts as 2 diff lines
 * (+1/-1), so single-line parameter tweaks are intentionally non-structural.
 */
export const STRUCTURAL_DIFF_LINE_THRESHOLD = 4;

export function isStructuralDiffLineCount(diffLines: number): boolean {
  return Number.isFinite(diffLines) && diffLines >= STRUCTURAL_DIFF_LINE_THRESHOLD;
}

export const ACTIVE_LEG_STATE_FILENAME = 'active-legs.json';

function logError(message: string): void {
  process.stderr.write(`[relay-swarm-mcp] ${message}\n`);
}

function writeResponse(response: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function makeTreeWritable(targetPath: string): void {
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
      makeTreeWritable(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Best effort before removing
    }
  }
}

function safeWipeDir(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath)) {
      makeTreeWritable(dirPath);
    }
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (err) {
    logError(`Failed to wipe workspace ${dirPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface RelayMcpServerStateOptions {
  evalFn?: typeof runIsolatedEval;
  judge?: JudgeBackend;
}

export class RelayMcpServerState {
  private readonly defaultDataDir: string;
  private dataDir: string;
  private config: RelaySwarmConfig;
  private store: ArtifactStore;
  private logger: RelayLogger;
  private readonly evalFn: typeof runIsolatedEval;
  private readonly injectedJudge: JudgeBackend | undefined;
  private activeJudge: JudgeBackend;
  private totalLegs = 0;
  private legCounter = 0;
  private spentBudgetUsd = 0;
  private reservedBudgetUsd = 0;
  private peerMessages: PeerMessage[] = [];
  private readonly maxPeerMessages = 50;
  private initialSeedScore: number | null = null;
  private initialSeedArtifactId: string | null = null;
  private activeLegs = new Map<string, ActiveLegRecord>();
  private committingLegs = new Set<string>();
  private commitControllers = new Map<string, AbortController>();
  // A Stop hint belongs to this server, not to the entire shared data directory.
  private activeMarker?: string;
  private observationFloor = 0;
  private runEpoch = 0;

  constructor(initialDataDir?: string, options?: RelayMcpServerStateOptions) {
    this.defaultDataDir = initialDataDir && initialDataDir.trim()
      ? path.resolve(initialDataDir.trim())
      : resolveDataDir();
    this.dataDir = this.defaultDataDir;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.config = this.safeLoadConfig(this.dataDir);
    this.store = new ArtifactStore(
      getStoreDir(this.dataDir),
      this.config.direction,
      this.config.topK,
      this.config.seed,
    );
    this.logger = new RelayLogger(this.dataDir);
    this.evalFn = options?.evalFn ?? runIsolatedEval;
    this.injectedJudge = options?.judge;
    this.activeJudge = this.resolveJudgeBackend();
  }

  private resolveJudgeBackend(): JudgeBackend {
    if (this.injectedJudge) {
      return this.injectedJudge;
    }
    if (this.config.judge.backend === 'cli') {
      return createCliJudgeBackend({
        command: this.config.judge.cliCommand,
        args: this.config.judge.cliArgs,
        timeoutMs: this.config.judge.cliTimeoutMs,
        isolateEnv: this.config.isolateEnv,
      });
    }
    return new HeuristicStallJudge();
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

  private safeLoadConfig(dir: string): RelaySwarmConfig {
    const configPath = path.join(dir, 'config.json');
    if (fs.existsSync(configPath)) {
      try {
        return loadConfig({ dataDir: dir }, configPath);
      } catch (err) {
        logError(`Falling back to DEFAULT_CONFIG: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return {
      ...DEFAULT_CONFIG,
      dataDir: dir,
      artifactPaths: [...DEFAULT_CONFIG.artifactPaths],
      judge: { ...DEFAULT_CONFIG.judge },
    };
  }

  private rebindDataDir(newDir: string): void {
    this.dispose();
    this.runEpoch += 1;
    this.dataDir = path.resolve(newDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.store = new ArtifactStore(
      getStoreDir(this.dataDir),
      this.config.direction,
      this.config.topK,
      this.config.seed,
    );
    this.logger = new RelayLogger(this.dataDir);
    this.observationFloor = this.logger.readAll().length;
    this.totalLegs = 0;
    this.legCounter = 0;
    this.spentBudgetUsd = 0;
    this.reservedBudgetUsd = 0;
    this.peerMessages = [];
    this.initialSeedScore = null;
    this.initialSeedArtifactId = null;
    this.activeJudge = this.resolveJudgeBackend();
  }

  /** Atomically publish only this instance's legs; never overwrite a peer's marker. */
  private persistActiveLegState(): void {
    if (this.activeLegs.size === 0) {
      if (this.activeMarker) fs.rmSync(this.activeMarker, { force: true });
      this.activeMarker = undefined;
      return;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload = {
      version: 1,
      ownerPid: process.pid,
      updatedAt: new Date().toISOString(),
      legs: [...this.activeLegs.values()].map((leg) => ({
        legId: leg.legId,
        workerId: leg.workerId,
        legIndex: leg.legIndex,
        workspaceDir: leg.workspaceDir,
        ...(leg.ownerConversationId ? { ownerConversationId: leg.ownerConversationId } : {}),
        ...(leg.workerConversationId ? { workerConversationId: leg.workerConversationId } : {}),
        startedAt: leg.startedAt,
      })),
    };
    const target = this.activeMarker ?? path.join(this.dataDir, `active-legs.${crypto.randomUUID()}.json`);
    const tmpPath = `${target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      if (!this.activeMarker) {
        // Claim the legacy name only if vacant. A hard link publishes the complete
        // file atomically, unlike checking existsSync before a replacing rename.
        const legacy = path.join(this.dataDir, ACTIVE_LEG_STATE_FILENAME);
        try {
          fs.linkSync(tmpPath, legacy);
          this.activeMarker = legacy;
          return;
        } catch (err) {
          // Occupied slot or a filesystem without hard links: use our private name.
          const code = (err as NodeJS.ErrnoException).code;
          if (!['EEXIST', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(code ?? '')) throw err;
        }
      }
      fs.renameSync(tmpPath, target);
      this.activeMarker = target;
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  /** Best-effort state update for lifecycle cleanup paths. */
  private syncActiveLegState(): void {
    try {
      this.persistActiveLegState();
    } catch (err) {
      logError(
        `Failed to persist active leg state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private abortInFlightCommits(reason: string): void {
    for (const controller of this.commitControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`relay_stop: ${reason}`));
      }
    }
  }

  public dispose(): void {
    this.abortInFlightCommits('server_disposed');
    this.activeLegs.clear();
    this.reservedBudgetUsd = 0;
    this.syncActiveLegState();
    this.activeMarker = undefined;
  }

  private isOwnedWorkspaceDir(workspaceDir: string): boolean {
    const workspacesRoot = path.resolve(this.dataDir, 'workspaces');
    const resolvedTarget = path.resolve(workspaceDir);
    const rel = path.relative(workspacesRoot, resolvedTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  private getStopFlagPath(dir: string = this.dataDir): string {
    return path.join(dir, 'stop.flag');
  }

  private isStopRequested(dir: string = this.dataDir): boolean {
    return fs.existsSync(this.getStopFlagPath(dir));
  }

  private clearStopFlag(): void {
    try {
      fs.rmSync(this.getStopFlagPath(), { force: true });
    } catch (err) {
      logError(`Failed to clear stop.flag: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private syncActiveRunPointer(ownerConversationId?: string): void {
    try {
      if (sameEntryPath(this.dataDir, this.defaultDataDir)) {
        clearActiveRunPointer(this.defaultDataDir);
      } else {
        writeActiveRunPointer(this.defaultDataDir, this.dataDir, {
          ownerPid: process.pid,
          ...(ownerConversationId ? { ownerConversationId } : {}),
        });
      }
    } catch (err) {
      logError(
        `Failed to sync active-run pointer: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public async handleInit(args: Record<string, unknown>): Promise<unknown> {
    if (typeof args.dataDir === 'string' && args.dataDir.trim() !== '') {
      const trimmedDataDir = args.dataDir.trim();
      if (trimmedDataDir.includes('\0')) {
        throw new Error('Invalid dataDir: must not contain NUL bytes');
      }
      if (UNEXPANDED_VAR_RE.test(trimmedDataDir)) {
        throw new Error(`Invalid dataDir: contains unexpanded variable placeholder "${trimmedDataDir}"`);
      }
    }
    const targetDataDir = typeof args.dataDir === 'string' && args.dataDir.trim()
      ? path.resolve(args.dataDir.trim())
      : this.defaultDataDir;
    const ownerConversationId = normalizeConversationId(args.ownerConversationId);

    const configPatch = (args.config && typeof args.config === 'object')
      ? (args.config as Partial<RelaySwarmConfig>)
      : (args as Partial<RelaySwarmConfig>);

    const merged: RelaySwarmConfig = {
      ...DEFAULT_CONFIG,
      ...this.config,
      ...configPatch,
      artifactPaths: configPatch.artifactPaths
        ? [...configPatch.artifactPaths]
        : [...this.config.artifactPaths],
      judge: {
        ...DEFAULT_CONFIG.judge,
        ...this.config.judge,
        ...configPatch.judge,
      },
      dataDir: targetDataDir,
      allow_peer_chat:
        typeof configPatch.allow_peer_chat === 'boolean'
          ? configPatch.allow_peer_chat
          : false,
    };
    validateConfig(merged);
    this.config = merged;

    this.rebindDataDir(targetDataDir);
    this.clearStopFlag();
    const configPath = path.join(this.dataDir, 'config.json');
    saveConfig(this.config, configPath);
    this.syncActiveRunPointer(ownerConversationId);

    let seededArtifact: ArtifactSnapshot | null = null;
    let initialScoreVerified = false;
    if (typeof args.seedDir === 'string' && args.seedDir.trim()) {
      const seedDir = path.resolve(args.seedDir.trim());
      const hasExplicitScore = typeof args.initialScore === 'number' && Number.isFinite(args.initialScore);
      let initialScore = hasExplicitScore ? (args.initialScore as number) : 0;
      if (this.config.verifySeed === true || !hasExplicitScore) {
        const seedEval = await this.evalFn({
          evalCommand: this.config.evalCommand,
          workspaceDir: seedDir,
          artifactPaths: this.config.artifactPaths,
          timeoutMs: this.config.legTimeoutMs,
          evalHarnessDir: this.config.evalHarnessDir,
          isolateEnv: this.config.isolateEnv,
        });
        if (seedEval.exitCode !== 0 || seedEval.tampered || !Number.isFinite(seedEval.score)) {
          throw new Error(
            `Seed verification failed: ${seedEval.error ?? `exit ${seedEval.exitCode}`}`,
          );
        }
        initialScore = seedEval.score;
        initialScoreVerified = true;
      }
      const archTag = typeof args.architectureTag === 'string' ? args.architectureTag : 'seed';
      const publishedSeed = this.store.publish({
        legId: 'seed-0',
        workerId: 0,
        parentArtifactId: null,
        score: initialScore,
        sourceDir: seedDir,
        artifactPaths: this.config.artifactPaths,
        architectureTag: archTag,
      });
      seededArtifact = publishedSeed;
      this.initialSeedScore = publishedSeed.score;
      this.initialSeedArtifactId = publishedSeed.id;
    }

    return {
      initialized: true,
      dataDir: this.dataDir,
      configPath,
      config: this.config,
      seededArtifact,
      initialScoreVerified,
    };
  }

  public handleConfigure(args: Record<string, unknown>): unknown {
    if (Object.keys(args).length === 0) {
      return { config: this.config };
    }

    const patch = args as Partial<RelaySwarmConfig>;
    const merged: RelaySwarmConfig = {
      ...this.config,
      ...patch,
      artifactPaths: patch.artifactPaths ? [...patch.artifactPaths] : [...this.config.artifactPaths],
      judge: {
        ...this.config.judge,
        ...patch.judge,
      },
      dataDir: this.dataDir,
    };
    validateConfig(merged);
    const storeNeedsRebuild =
      merged.direction !== this.config.direction ||
      merged.topK !== this.config.topK ||
      merged.seed !== this.config.seed;
    this.config = merged;
    if (storeNeedsRebuild) {
      this.store = new ArtifactStore(
        getStoreDir(this.dataDir),
        this.config.direction,
        this.config.topK,
        this.config.seed,
      );
    }
    if (!this.config.allow_peer_chat) {
      this.peerMessages = [];
    }
    this.activeJudge = this.resolveJudgeBackend();

    const configPath = path.join(this.dataDir, 'config.json');
    saveConfig(this.config, configPath);

    return { updated: true, config: this.config };
  }

  public handleStop(args: Record<string, unknown>): unknown {
    const reason = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim()
      : 'stop_requested';
    const stopFlagPath = this.getStopFlagPath();
    const payload = {
      stoppedAt: new Date().toISOString(),
      reason,
      activeLegsCount: this.activeLegs.size,
    };
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(stopFlagPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    this.abortInFlightCommits(reason);
    this.syncActiveLegState();
    this.tryWriteRunReport();

    return {
      stopped: true,
      dataDir: this.dataDir,
      stopFlagPath,
      reason,
      activeLegsCount: this.activeLegs.size,
    };
  }

  private tryWriteRunReport(): void {
    try {
      this.logger.writeMarkdownReport(this.config.direction);
    } catch (err) {
      logError(`Failed to write run report: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public handleStatus(): unknown {
    const best = this.store.getBest();
    const topK = this.store.getTopK(this.config.topK);
    const remainingBudgetUsd = Math.max(
      0,
      this.config.globalBudgetUsd - this.spentBudgetUsd - this.reservedBudgetUsd,
    );

    return {
      dataDir: this.dataDir,
      bestArtifact: best,
      bestScore: best ? best.score : null,
      topKCount: topK.length,
      totalLegs: this.totalLegs,
      maxTotalLegs: this.config.maxTotalLegs,
      spentBudgetUsd: this.spentBudgetUsd,
      reservedBudgetUsd: this.reservedBudgetUsd,
      remainingBudgetUsd,
      activeLegsCount: this.activeLegs.size,
      stopRequested: this.isStopRequested(),
      allow_peer_chat: this.config.allow_peer_chat,
      peerMessagesCount: this.peerMessages.length,
      direction: this.config.direction,
      concurrency: this.config.concurrency,
      activeMode: this.config.mode ?? 'relay',
      evalHarnessConfigured: Boolean(this.config.evalHarnessDir),
      isolateEnv: Boolean(this.config.isolateEnv),
      plasticityWarning:
        this.totalLegs >= 15
          ? 'High leg count (totalLegs >= 15): Paradigm plasticity decay h(ℓ) ∝ ℓ^-1.55 increases lock-in risk; consider backtracking or restarting from a fresh structural seed.'
          : null,
    };
  }

  public handleGetLogs(args: Record<string, unknown>): unknown {
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : undefined;
    const entries = this.logger.readAll();
    const sliced = limit ? entries.slice(-limit) : entries;
    const trajectory = this.logger.getScoreTrajectory();
    const summary = this.logger.getSummary(this.config.direction);

    return { summary, trajectory, entries: sliced };
  }

  public handleReport(args: Record<string, unknown> = {}): unknown {
    const defaultReportPath = path.join(path.dirname(this.logger.getLogPath()), 'run-report.md');
    let reportPath: string | null = null;
    if (args.write === true) {
      reportPath = this.logger.writeMarkdownReport(this.config.direction);
    } else if (fs.existsSync(defaultReportPath)) {
      reportPath = defaultReportPath;
    }
    const report = this.logger.generateMarkdownReport(this.config.direction);

    return { report, reportPath };
  }

  public handlePanel(args: Record<string, unknown> = {}): unknown {
    const rawOutputPath = args.outputPath;
    let targetPath = path.join(this.dataDir, 'logs', 'relay-panel.html');
    if (rawOutputPath !== undefined) {
      if (typeof rawOutputPath !== 'string' || !rawOutputPath.trim()) {
        throw new Error('outputPath must be a non-empty string when provided');
      }
      if (rawOutputPath.includes('\0')) {
        throw new Error('outputPath must not contain NUL bytes');
      }
      targetPath = path.resolve(rawOutputPath.trim());
    }

    const title = typeof args.title === 'string' && args.title.trim()
      ? args.title.trim()
      : undefined;
    const goal = typeof args.goal === 'string' && args.goal.trim()
      ? args.goal.trim()
      : undefined;

    const snapshot = readSnapshotFromDataDir(this.dataDir, {
      title,
      goal,
      direction: this.config.direction,
      allowPeerChat: this.config.allow_peer_chat,
    });

    const panelPath = writeDashboardHtmlFile(targetPath, snapshot);

    return {
      panelPath,
      title: snapshot.title,
      totalLegs: snapshot.totalLegs,
      promotedLegs: snapshot.promotedLegs,
      alertsCount: snapshot.alerts.length,
    };
  }

  public async handleNextLegSpec(args: Record<string, unknown>): Promise<unknown> {
    if (this.isStopRequested()) {
      throw new Error('Stop requested: stop.flag is present. Call relay_init to clear and start a new run.');
    }
    if (this.totalLegs >= this.config.maxTotalLegs) {
      throw new Error(`Max total legs reached (${this.config.maxTotalLegs})`);
    }
    if (this.activeLegs.size >= this.config.concurrency) {
      throw new Error(
        `Concurrency limit reached (${this.activeLegs.size}/${this.config.concurrency})`,
      );
    }
    const remainingBudgetUsd =
      this.config.globalBudgetUsd - this.spentBudgetUsd - this.reservedBudgetUsd;
    if (remainingBudgetUsd <= 0) {
      throw new Error(`Global budget exhausted ($${this.config.globalBudgetUsd})`);
    }

    const reservedBudgetUsd = Math.min(this.config.legBudgetUsd, remainingBudgetUsd);
    const workerId =
      typeof args.workerId === 'number' && Number.isFinite(args.workerId)
        ? Math.floor(args.workerId)
        : 0;
    const ownerConversationId = normalizeConversationId(args.ownerConversationId);
    const workerConversationId = normalizeConversationId(args.workerConversationId);
    const legIndex = this.legCounter++;
    this.totalLegs++;
    const legId = `leg-${legIndex}-w${workerId}-${crypto.randomUUID().slice(0, 8)}`;

    const workspacesRoot = path.join(this.dataDir, 'workspaces');
    const workspaceDir = path.join(workspacesRoot, legId);
    let baselineFiles: Record<string, string>;
    let sampled: ArtifactSnapshot | null = null;
    let backtracked = false;
    let baselineScore: number | null = null;
    let target: TargetAssignment;
    try {
      fs.mkdirSync(workspacesRoot, { recursive: true });
      safeWipeDir(workspaceDir);
      fs.mkdirSync(workspaceDir, { recursive: true });

      const bestBefore = this.store.getBest();
      if ((this.config.mode ?? 'relay') === 'fleet' && this.initialSeedArtifactId) {
        sampled = this.store.getById(this.initialSeedArtifactId) ?? bestBefore;
        backtracked = false;
      } else {
        const sampledResult = this.store.sampleForNextLeg(this.config.backtrackProb);
        sampled = sampledResult.snapshot ?? bestBefore;
        backtracked = sampledResult.backtracked;
      }
      this.store.materializeCleanWorkspace(sampled, workspaceDir);
      baselineFiles = readArtifactFiles(workspaceDir, this.config.artifactPaths);

      baselineScore = sampled ? sampled.score : null;
      if (
        this.initialSeedScore === null &&
        typeof baselineScore === 'number' &&
        Number.isFinite(baselineScore)
      ) {
        this.initialSeedScore = baselineScore;
      }
      const baselineKnown = baselineScore !== null && Number.isFinite(baselineScore);
      const targetBaseline = baselineScore !== null && Number.isFinite(baselineScore) ? baselineScore : 0;
      target = generateTarget({
        baselineScore: targetBaseline,
        direction: this.config.direction,
        workerId,
        legIndex,
        totalWorkers: Math.max(1, this.config.concurrency),
        theoreticalOptimum: this.config.theoreticalOptimum,
        baseAggressiveness: this.config.targetAggressiveness,
        baselineKnown,
      });
    } catch (err) {
      this.legCounter = Math.max(0, this.legCounter - 1);
      this.totalLegs = Math.max(0, this.totalLegs - 1);
      safeWipeDir(workspaceDir);
      throw err;
    }

    const record: ActiveLegRecord = {
      legId,
      workerId,
      legIndex,
      workspaceDir,
      parentArtifactId: sampled?.id ?? null,
      baselineScore,
      baselineFiles,
      backtracked,
      target,
      reservedBudgetUsd,
      ...(ownerConversationId ? { ownerConversationId } : {}),
      ...(workerConversationId ? { workerConversationId } : {}),
      startedAt: new Date().toISOString(),
      startMs: Date.now(),
    };
    this.activeLegs.set(legId, record);
    this.reservedBudgetUsd += reservedBudgetUsd;
    try {
      this.persistActiveLegState();
    } catch (err) {
      this.activeLegs.delete(legId);
      this.reservedBudgetUsd = Math.max(0, this.reservedBudgetUsd - reservedBudgetUsd);
      this.legCounter = Math.max(0, this.legCounter - 1);
      this.totalLegs = Math.max(0, this.totalLegs - 1);
      this.syncActiveLegState();
      safeWipeDir(workspaceDir);
      throw new Error(
        `Failed to persist active leg state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const suspiciousFiles = detectSuspiciousTuningFiles(Object.keys(baselineFiles));
    return {
      legId,
      workerId,
      legIndex,
      workspaceDir,
      parentArtifactId: record.parentArtifactId,
      baselineScore,
      target,
      budgetUsd: reservedBudgetUsd,
      timeoutMs: this.config.legTimeoutMs,
      peerMessages: this.config.allow_peer_chat
        ? this.peerMessages.map((m) => ({ ...m }))
        : [],
      ...(suspiciousFiles.length > 0 ? { suspiciousFiles } : {}),
    };
  }

  /** Build a legal JudgeObservation trajectory from current-run history and this evaluation. */
  private buildAutoJudgeObservations(input: {
    legId: string;
    record: ActiveLegRecord | undefined;
    diffSummary: string;
    evalResult: EvalResult;
    evalValid: boolean;
    architectureTag: string | undefined;
  }): JudgeObservation[] {
    const { legId, record, diffSummary, evalResult, evalValid, architectureTag } = input;
    const observations: JudgeObservation[] = [];
    const allPriorEntries = this.logger.readAll().slice(this.observationFloor);
    // Failed, timed-out, canceled, tampered, or judge-wiped legs are not valid
    // score observations and must never masquerade as stagnant progress.
    const priorEntries = allPriorEntries.filter((entry) => {
      if (entry.status !== 'completed' || entry.wiped || entry.tampered) return false;
      if (
        !entry.evalResult ||
        entry.evalResult.exitCode !== 0 ||
        entry.evalResult.tampered
      ) {
        return false;
      }
      const score = entry.finalScore ?? entry.evalResult.score;
      return typeof score === 'number' && Number.isFinite(score);
    });
    let lastFiniteScore = 0;

    const initialBaseline = this.initialSeedScore ?? record?.baselineScore;
    if (
      typeof initialBaseline === 'number' &&
      Number.isFinite(initialBaseline)
    ) {
      observations.push({
        step: 0,
        score: initialBaseline,
        diffLines: 0,
        isStructuralChange: false,
        actionSummary: `baseline for run before ${legId || 'external'}`,
      });
      lastFiniteScore = initialBaseline;
    }

    for (const entry of priorEntries) {
      const summary = typeof entry.diffSummary === 'string' ? entry.diffSummary : 'no changes';
      const diffLines = countDiffLines(summary);
      const score = entry.finalScore ?? entry.evalResult?.score ?? lastFiniteScore;
      lastFiniteScore = score;
      observations.push({
        step: observations.length,
        score,
        diffLines,
        isStructuralChange: isStructuralDiffLineCount(diffLines),
        actionSummary: `${entry.legId}: ${entry.status}${entry.improved ? ' improved' : ''}; ${summary}`,
      });
    }

    const bestScore = this.store.getBest()?.score;
    const fallbackScore =
      typeof record?.baselineScore === 'number' && Number.isFinite(record.baselineScore)
        ? record.baselineScore
        : typeof bestScore === 'number' && Number.isFinite(bestScore)
          ? bestScore
          : lastFiniteScore;
    const currentScore = evalValid && Number.isFinite(evalResult.score)
      ? evalResult.score
      : fallbackScore;
    const currentDiffLines = countDiffLines(diffSummary);
    const outcomeSummary = evalValid
      ? `score=${evalResult.score}`
      : `eval_failed=${evalResult.error ?? `exit ${evalResult.exitCode}`}`;
    observations.push({
      step: observations.length,
      score: Number.isFinite(currentScore) ? currentScore : 0,
      diffLines: currentDiffLines,
      isStructuralChange: isStructuralDiffLineCount(currentDiffLines),
      actionSummary:
        `${legId || 'external'}${architectureTag ? ` [${architectureTag}]` : ''}: ${outcomeSummary}; ${diffSummary}`,
    });
    return observations;
  }

  public async handleCommitLeg(args: Record<string, unknown>): Promise<unknown> {
    const legId = typeof args.legId === 'string' ? args.legId : '';
    if (legId && this.committingLegs.has(legId)) {
      throw new Error(`Commit already in progress for legId "${legId}"`);
    }
    const record = this.activeLegs.get(legId);
    const workspaceDir = typeof args.workspaceDir === 'string' && args.workspaceDir.trim()
      ? path.resolve(args.workspaceDir)
      : record?.workspaceDir;

    if (!workspaceDir) {
      throw new Error(`Unknown legId "${legId}" and no workspaceDir provided`);
    }

    const boundEpoch = this.runEpoch;
    const boundDataDir = this.dataDir;
    const boundStore = this.store;

    const hasExplicitValidCost =
      typeof args.costUsd === 'number' && Number.isFinite(args.costUsd) && args.costUsd >= 0;
    const costUsd = hasExplicitValidCost ? (args.costUsd as number) : 0;
    const costWarning = hasExplicitValidCost
      ? undefined
      : 'costUsd was not reported; defaulting to 0 and host spend is not metered.';
    const architectureTag = typeof args.architectureTag === 'string' ? args.architectureTag : undefined;
    const rationale =
      typeof args.rationale === 'string' && args.rationale.trim()
        ? args.rationale.trim().slice(0, 500)
        : undefined;
    const rawPeerMessage =
      typeof args.peerMessage === 'string' && args.peerMessage.trim()
        ? args.peerMessage.trim().slice(0, 500)
        : undefined;
    if (rawPeerMessage !== undefined && !this.config.allow_peer_chat) {
      throw new Error('peerMessage is rejected while allow_peer_chat is false.');
    }
    const explicitObservations = validateJudgeObservations(args.observations);
    if (record) {
      this.committingLegs.add(record.legId);
    }
    const ownerConversationId = record?.ownerConversationId;
    const workerConversationId =
      normalizeConversationId(args.workerConversationId) ?? record?.workerConversationId;

    let wiped = false;
    let judgeDecision: JudgeDecision | null = null;
    const isOwnedWorkspace = record !== undefined || this.isOwnedWorkspaceDir(workspaceDir);

    const buildStoppedResult = (evalResult: EvalResult | null): unknown => {
      const entry: LegLogEntry = {
        legId: legId || 'external',
        legIndex: record?.legIndex ?? this.legCounter,
        workerId: record?.workerId ?? 0,
        ...(ownerConversationId ? { ownerConversationId } : {}),
        ...(workerConversationId ? { workerConversationId } : {}),
        parentArtifactId: record?.parentArtifactId ?? null,
        publishedArtifactId: null,
        backtracked: record?.backtracked ?? false,
        peerChatEnabled: this.config.allow_peer_chat,
        diffSummary: currentDiffSummary,
        target: currentTarget,
        evalResult,
        judgeDecision: null,
        costUsd,
        finalScore: null,
        improved: false,
        wiped: true,
        tampered: evalResult?.tampered ?? false,
        startedAt: record?.startedAt ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: record ? Date.now() - record.startMs : 0,
        status: 'aborted',
      };
      if (this.runEpoch === boundEpoch) {
        this.logger.append(entry);
        this.tryWriteRunReport();
      }
      return {
        entry,
        evalResult,
        publishedArtifact: null,
        improved: false,
        error: 'stop_requested',
      };
    };

    const currentTarget: TargetAssignment = record?.target ?? {
      workerId: 0,
      legIndex: this.legCounter,
      baselineScore: 0,
      targetScore: 0,
      aggressiveness: this.config.targetAggressiveness,
      profile: 'balanced',
      direction: this.config.direction,
      rationale: 'external leg commit',
    };
    let currentDiffSummary = 'no changes';

    const commitToken = crypto.randomUUID();
    const commitController = new AbortController();
    this.commitControllers.set(commitToken, commitController);

    try {
      const baselineFiles = record
        ? record.baselineFiles
        : (() => {
            const best = boundStore.getBest();
            return best ? readArtifactFiles(best.snapshotDir, best.artifactPaths) : {};
          })();
      const candidateFiles = readArtifactFiles(workspaceDir, this.config.artifactPaths);
      currentDiffSummary = computeSimpleDiffSummary(baselineFiles, candidateFiles);

      if (this.isStopRequested(boundDataDir)) {
        this.spentBudgetUsd += costUsd;
        return buildStoppedResult(null);
      }

      const evalResult = await this.evalFn({
        evalCommand: this.config.evalCommand,
        workspaceDir,
        artifactPaths: this.config.artifactPaths,
        timeoutMs: this.config.legTimeoutMs,
        evalHarnessDir: this.config.evalHarnessDir,
        isolateEnv: this.config.isolateEnv,
        signal: commitController.signal,
      });

      if (this.runEpoch === boundEpoch) {
        this.spentBudgetUsd += costUsd;
      }
      if (this.runEpoch !== boundEpoch || this.isStopRequested(boundDataDir)) {
        return buildStoppedResult(evalResult);
      }

      const tampered = evalResult.tampered;
      const currentBest = boundStore.getBest();
      const evalValid =
        evalResult.exitCode === 0 &&
        !tampered &&
        Number.isFinite(evalResult.score);
      const wouldImprove =
        evalValid &&
        (currentBest === null || isBetterScore(evalResult.score, currentBest.score, this.config.direction));

      // Invalid evaluations (tamper, non-zero exit, timeout, cancellation) are
      // terminal failures. Do not fabricate a score observation or let the
      // stall judge reclassify them as an aborted/wiped leg.
      if (evalValid && this.config.judge.enabled) {
        const effectiveObservations = explicitObservations ?? this.buildAutoJudgeObservations({
          legId,
          record,
          diffSummary: currentDiffSummary,
          evalResult,
          evalValid,
          architectureTag,
        });
        judgeDecision = await this.activeJudge.evaluate(
          effectiveObservations,
          this.config.judge,
          this.config.direction,
        );
        if (this.runEpoch !== boundEpoch || this.isStopRequested(boundDataDir)) {
          return buildStoppedResult(evalResult);
        }
        if (judgeDecision.shouldWipe) {
          wiped = true;
        }
      } else {
        judgeDecision = null;
      }

      let publishedArtifact = null;
      if (wouldImprove && !wiped) {
        publishedArtifact = boundStore.publish({
          legId: legId || 'external',
          workerId: record?.workerId ?? 0,
          parentArtifactId: record?.parentArtifactId ?? null,
          score: evalResult.score,
          sourceDir: workspaceDir,
          artifactPaths: this.config.artifactPaths,
          architectureTag,
        });
        if (this.config.allow_peer_chat) {
          this.pushPeerMessage({
            id: crypto.randomUUID(),
            fromWorkerId: record?.workerId ?? 0,
            toWorkerId: 'broadcast',
            legId: legId || 'external',
            content: `New best score ${evalResult.score} (tag: ${architectureTag ?? 'default'})`,
            timestamp: new Date().toISOString(),
          });
        }
        if (this.config.pruneKeepCount !== undefined) {
          boundStore.pruneOldSnapshots(this.config.pruneKeepCount);
        } else if (
          (this.config.mode ?? 'relay') !== 'fleet' &&
          boundStore.getHistoryCount() > Math.max(this.config.topK * 4, 24)
        ) {
          boundStore.pruneOldSnapshots(Math.max(this.config.topK, 5));
        }
      }

      if (rawPeerMessage !== undefined && this.config.allow_peer_chat) {
        this.pushPeerMessage({
          id: crypto.randomUUID(),
          fromWorkerId: record?.workerId ?? 0,
          toWorkerId: 'broadcast',
          legId: legId || 'external',
          content: rawPeerMessage,
          timestamp: new Date().toISOString(),
        });
      }

      const suspiciousFiles = detectSuspiciousTuningFiles(Object.keys(candidateFiles));
      const entry: LegLogEntry = {
        legId: legId || 'external',
        legIndex: record?.legIndex ?? this.legCounter,
        workerId: record?.workerId ?? 0,
        ...(ownerConversationId ? { ownerConversationId } : {}),
        ...(workerConversationId ? { workerConversationId } : {}),
        parentArtifactId: record?.parentArtifactId ?? null,
        publishedArtifactId: publishedArtifact?.id ?? null,
        backtracked: record?.backtracked ?? false,
        peerChatEnabled: this.config.allow_peer_chat,
        diffSummary: currentDiffSummary,
        ...(rationale !== undefined ? { rationale } : {}),
        target: currentTarget,
        evalResult,
        judgeDecision,
        costUsd,
        finalScore: evalValid ? evalResult.score : null,
        improved: publishedArtifact !== null,
        wiped,
        tampered,
        startedAt: record?.startedAt ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: record ? Date.now() - record.startMs : 0,
        // Failure/tamper takes precedence over any wipe state so failed
        // evaluations can never be reported as aborted stalls.
        status: tampered || !evalValid ? 'failed' : wiped ? 'aborted' : 'completed',
      };

      this.logger.append(entry);
      this.tryWriteRunReport();
      return {
        entry,
        evalResult,
        publishedArtifact,
        judgeDecision,
        ...(costWarning ? { costWarning } : {}),
        ...(suspiciousFiles.length > 0 ? { suspiciousFiles } : {}),
      };
    } finally {
      if (record) {
        this.committingLegs.delete(record.legId);
      }
      this.commitControllers.delete(commitToken);
      if (record && this.runEpoch === boundEpoch) {
        this.activeLegs.delete(record.legId);
        this.reservedBudgetUsd = Math.max(0, this.reservedBudgetUsd - record.reservedBudgetUsd);
        this.syncActiveLegState();
      }
      if (isOwnedWorkspace) {
        safeWipeDir(workspaceDir);
      }
    }
  }
}

const JUDGE_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    minObservations: { type: 'integer', minimum: 1 },
    patienceSteps: { type: 'integer', minimum: 1 },
    minImprovementEpsilon: { type: 'number', minimum: 0 },
    microTuneRatioThreshold: { type: 'number', minimum: 0, maximum: 1 },
    backend: { type: 'string', enum: ['heuristic', 'cli'] },
    cliCommand: { type: 'string' },
    cliArgs: { type: 'array', items: { type: 'string' } },
    cliTimeoutMs: { type: 'number' },
    relativeEpsilon: { type: 'boolean' },
  },
};

const CONFIG_PROPERTIES_SCHEMA = {
  evalCommand: {
    type: 'string',
    description:
      'Deterministic evaluation command. Runs via sh -c on POSIX and cmd.exe /d /s /c "<cmd>" on Windows (keep quoting compatible with host shell).',
  },
  artifactPaths: { type: 'array', items: { type: 'string' } },
  direction: { type: 'string', enum: ['min', 'max'] },
  concurrency: { type: 'integer', minimum: 1, maximum: 10 },
  allow_peer_chat: { type: 'boolean' },
  backtrackProb: { type: 'number', minimum: 0, maximum: 1 },
  topK: { type: 'integer', minimum: 1 },
  legTimeoutMs: { type: 'number' },
  spawnHoldMs: { type: 'number', minimum: 0, maximum: 300000 },
  legBudgetUsd: { type: 'number', minimum: 0 },
  globalBudgetUsd: { type: 'number', minimum: 0 },
  maxTotalLegs: { type: 'integer', minimum: 1 },
  theoreticalOptimum: { type: 'number' },
  targetAggressiveness: { type: 'number' },
  seed: { type: 'integer' },
  mode: { type: 'string', enum: ['relay', 'fleet'] },
  evalHarnessDir: { type: 'string' },
  isolateEnv: { type: 'boolean' },
  verifySeed: { type: 'boolean' },
  pruneKeepCount: { type: 'integer', minimum: 1 },
  judge: JUDGE_CONFIG_SCHEMA,
};

const TOOL_DEFINITIONS = [
  {
    name: 'relay_init',
    description: 'Initialize/save relay-swarm config and optionally seed an initial clean artifact snapshot into the read-only Artifact Store.',
    inputSchema: {
      type: 'object',
      properties: {
        dataDir: {
          type: 'string',
          description:
            'Directory for config, artifact store, workspaces, and logs. Omit by default so state stays in PLUGIN_DATA and the relay_board panel updates automatically. Only override when strict isolation is required; doing so writes an active-run.json pointer in the default dataDir so relay_board follows the run (omitting dataDir on a later relay_init clears the pointer and returns to default).',
        },
        ownerConversationId: {
          type: 'string',
          description:
            'Optional caller conversation ID recorded in active-run.json when redirecting to a custom dataDir.',
        },
        seedDir: { type: 'string', description: 'Optional directory containing initial clean artifact files.' },
        initialScore: { type: 'number', description: 'Baseline score for seeded artifact (when omitted or verifySeed=true, evalCommand is run to verify it).' },
        architectureTag: { type: 'string', description: 'Optional architecture tag for seeded artifact.' },
        config: {
          type: 'object',
          description: 'Partial RelaySwarmConfig overrides.',
          properties: CONFIG_PROPERTIES_SCHEMA,
        },
      },
    },
  },
  {
    name: 'relay_configure',
    description: 'Read or update relay-swarm configuration (allow_peer_chat, concurrency, direction, backtrackProb, mode, evalHarnessDir, isolateEnv, verifySeed, pruneKeepCount, judge, etc.).',
    inputSchema: {
      type: 'object',
      properties: CONFIG_PROPERTIES_SCHEMA,
    },
  },
  {
    name: 'relay_status',
    description: 'Return current best artifact, score, Top-K count, spent/reserved/remaining budget, mode, isolation status, plasticity warning, and total legs.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'relay_get_logs',
    description: 'Return score trajectory and summary stats from RelayLogger.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Optional max number of most recent entries to return.' },
      },
    },
  },
  {
    name: 'relay_next_leg_spec',
    description: 'Prepare the next clean isolated leg spec (workspace materialized from sampled Top-K/best or fleet seed artifact + dynamic aggressive target score).',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'number', description: 'Optional worker slot ID.' },
        ownerConversationId: { type: 'string', description: 'Optional caller conversation ID used to scope Stop-hook reminders to the owning conversation.' },
        workerConversationId: {
          type: 'string',
          description:
            'Optional subagent conversation ID returned by invoke_subagent for this worker leg. Pass it so clicking this bee in the relay_board panel opens its real conversation.',
        },
      },
    },
  },
  {
    name: 'relay_commit_leg',
    description: 'Evaluate a finished leg workspace via runIsolatedEval, run the configured stall judge (when judge.enabled is true; auto-deriving observations from run history when omitted), publish improved artifacts unless stalled, wipe workspace, append a log entry, and return judgeDecision.',
    inputSchema: {
      type: 'object',
      properties: {
        legId: { type: 'string', description: 'Leg ID returned by relay_next_leg_spec.' },
        workspaceDir: { type: 'string', description: 'Optional explicit workspace dir fallback.' },
        workerConversationId: {
          type: 'string',
          description:
            'Optional subagent conversation ID returned by invoke_subagent recorded on the leg log entry (falls back to the ID passed at relay_next_leg_spec). Pass it so clicking this bee in the relay_board panel opens its real conversation.',
        },
        costUsd: { type: 'number', description: 'Actual cost spent during this leg (emits costWarning when omitted).' },
        architectureTag: { type: 'string', description: 'Optional tag describing the approach tried.' },
        rationale: { type: 'string', description: 'Optional short rationale recorded in leg logs.' },
        peerMessage: { type: 'string', description: 'Optional peer broadcast message (accepted only when allow_peer_chat is true; truncated to 500 chars).' },
        observations: {
          type: 'array',
          description: 'Optional explicit JudgeObservation trajectory. When omitted or empty, the server derives observations from current-run logs and this evaluation.',
          items: {
            type: 'object',
            properties: {
              step: { type: 'integer', minimum: 0 },
              score: { type: 'number' },
              diffLines: { type: 'integer', minimum: 0 },
              isStructuralChange: { type: 'boolean' },
              actionSummary: { type: 'string' },
            },
            required: ['step', 'score', 'diffLines', 'isStructuralChange', 'actionSummary'],
          },
        },
      },
      required: ['legId'],
    },
  },
  {
    name: 'relay_stop',
    description: 'Request a graceful stop of the active relay swarm by writing <dataDir>/stop.flag so external runners and relay_next_leg_spec halt launching new legs.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Optional reason for requesting stop.' },
      },
    },
  },
  {
    name: 'relay_report',
    description: 'Return the live Markdown run report generated from RelayLogger (and its on-disk reportPath if written).',
    inputSchema: {
      type: 'object',
      properties: {
        write: { type: 'boolean', description: 'Optional: write/refresh run-report.md on disk before returning.' },
      },
    },
  },
  {
    name: 'relay_panel',
    description: 'Generate the standalone Swarm/Hive visual dashboard HTML file with pixel-art bee avatars (default: <dataDir>/logs/relay-panel.html).',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: 'Optional output HTML file path (default: <dataDir>/logs/relay-panel.html).' },
        title: { type: 'string', description: 'Optional dashboard title override.' },
        goal: { type: 'string', description: 'Optional dashboard goal description override.' },
      },
    },
  },
];

export function startMcpServer(initialDataDir?: string): void {
  const state = new RelayMcpServerState(initialDataDir);
  const inFlight = new Set<Promise<void>>();

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const hasId = req.id !== undefined && req.id !== null;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized') {
      return;
    }

    if (req.method === 'initialize') {
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: 'relay-swarm',
              version: MCP_SERVER_VERSION,
            },
          },
        });
      }
      return;
    }

    if (req.method === 'tools/list') {
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS },
        });
      }
      return;
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args = (params.arguments && typeof params.arguments === 'object')
        ? (params.arguments as Record<string, unknown>)
        : {};

      try {
        let result: unknown;
        switch (toolName) {
          case 'relay_init':
            result = await state.handleInit(args);
            break;
          case 'relay_configure':
            result = state.handleConfigure(args);
            break;
          case 'relay_status':
            result = state.handleStatus();
            break;
          case 'relay_get_logs':
            result = state.handleGetLogs(args);
            break;
          case 'relay_next_leg_spec':
            result = await state.handleNextLegSpec(args);
            break;
          case 'relay_commit_leg':
            result = await state.handleCommitLeg(args);
            break;
          case 'relay_stop':
            result = state.handleStop(args);
            break;
          case 'relay_report':
            result = state.handleReport(args);
            break;
          case 'relay_panel':
            result = state.handlePanel(args);
            break;
          default:
            if (hasId) {
              writeResponse({
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Unknown tool: ${toolName}` },
              });
            }
            return;
        }

        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logError(`Tool ${toolName} failed: ${msg}`);
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
            },
          });
        }
      }
      return;
    }

    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(trimmed);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (
      parsedUnknown === null ||
      typeof parsedUnknown !== 'object' ||
      Array.isArray(parsedUnknown) ||
      typeof (parsedUnknown as Record<string, unknown>).method !== 'string'
    ) {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const parsed = parsedUnknown as JsonRpcRequest;
    const task = handleRequest(parsed).catch((err) => {
      logError(`Unhandled request error: ${err instanceof Error ? err.message : String(err)}`);
    });
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  });

  rl.on('close', () => {
    void (async () => {
      state.dispose();
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight);
      }
      process.exit(0);
    })();
  });

  process.on('SIGINT', () => {
    rl.close();
  });
  process.on('SIGTERM', () => {
    rl.close();
  });
}

// Direct entrypoint detection for both Bun and Node (cross-platform, including Windows drive paths).
const isMain = (() => {
  try {
    const bunRuntime = (globalThis as { Bun?: { main?: string } }).Bun;
    return isDirectEntrypoint(import.meta.url, process.argv[1], bunRuntime?.main);
  } catch {
    return false;
  }
})();

if (isMain) {
  startMcpServer();
}
