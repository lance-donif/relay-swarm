import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { ArtifactSnapshot, OptimizationDirection } from './types.ts';
import { isBetterScore } from './types.ts';

export const STORE_DIRNAME = 'store';
export const POOL_INDEX_FILENAME = 'pool.json';
export const POOL_BACKUP_FILENAME = 'pool.json.bak';
const SNAPSHOTS_DIRNAME = 'snapshots';

export function getStoreDir(dataDir: string): string {
  return join(resolve(dataDir), STORE_DIRNAME);
}

export function getStorePoolPath(dataDir: string): string {
  return join(getStoreDir(dataDir), POOL_INDEX_FILENAME);
}

export function getStorePoolBackupPath(dataDir: string): string {
  return join(getStoreDir(dataDir), POOL_BACKUP_FILENAME);
}

const FORBIDDEN_PATH_SEGMENTS = new Set([
  '.git',
  '.agents',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  '.venv',
  'venv',
  '.nanoclimb',
  '.claude',
  '.nanocode',
]);

const SUSPICIOUS_TUNING_FILE_RE = /(?:\.tsv$|(?:^|[-_./])(?:sweep|tune|tuning)(?:$|[-_./]))/i;

/**
 * Non-destructively identifies potential sweep/tuning debris paths (e.g. *.tsv, *sweep*, *tune*).
 */
export function detectSuspiciousTuningFiles(files: readonly string[]): string[] {
  const matched: string[] = [];
  for (const raw of files) {
    const normalized = raw.replaceAll('\\', '/');
    if (SUSPICIOUS_TUNING_FILE_RE.test(normalized)) {
      matched.push(normalized);
    }
  }
  return matched.toSorted((a, b) => a.localeCompare(b));
}

interface PoolIndex {
  direction: OptimizationDirection;
  topK: number;
  bestArtifactId: string | null;
  topKIds: string[];
  history: ArtifactSnapshot[];
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EPERM' && code !== 'EROFS' && code !== 'ENOTSUP') {
      throw err;
    }
  }
}

function makeTreeWritable(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const stat = lstatSync(rootDir);
  if (stat.isDirectory()) {
    safeChmod(rootDir, 0o755);
    for (const entry of readdirSync(rootDir)) {
      makeTreeWritable(join(rootDir, entry));
    }
  } else if (stat.isFile()) {
    safeChmod(rootDir, 0o644);
  }
}

function makeTreeReadOnly(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const stat = lstatSync(rootDir);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(rootDir)) {
      makeTreeReadOnly(join(rootDir, entry));
    }
    safeChmod(rootDir, 0o555);
  } else if (stat.isFile()) {
    safeChmod(rootDir, 0o444);
  }
}

function isContainedInDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function withStoreLock<T>(storeDir: string, fn: () => T): T {
  mkdirSync(storeDir, { recursive: true });
  const lockPath = join(storeDir, '.pool.lock');
  const deadline = Date.now() + 5000;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, String(process.pid), 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs > 10_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out acquiring ArtifactStore lock at ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function parsePoolIndex(raw: string): PoolIndex | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { history?: unknown }).history)
  ) {
    return null;
  }
  const history = (parsed as { history: unknown[] }).history;
  for (const item of history) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }
    const entry = item as {
      id?: unknown;
      score?: unknown;
      artifactPaths?: unknown;
      fileHashes?: unknown;
      snapshotDir?: unknown;
      createdAt?: unknown;
    };
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      return null;
    }
    if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) {
      return null;
    }
    if (
      !Array.isArray(entry.artifactPaths) ||
      !entry.artifactPaths.every((ap) => typeof ap === 'string')
    ) {
      return null;
    }
    if (typeof entry.fileHashes !== 'object' || entry.fileHashes === null || Array.isArray(entry.fileHashes)) {
      return null;
    }
    if (typeof entry.snapshotDir !== 'string' || typeof entry.createdAt !== 'string') {
      return null;
    }
    entry.score = normalizeZero(entry.score);
  }
  return parsed as PoolIndex;
}

function atomicWriteJson(filePath: string, value: unknown, backupPath?: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  if (backupPath && existsSync(filePath)) {
    try {
      const existingRaw = readFileSync(filePath, 'utf8');
      if (parsePoolIndex(existingRaw) !== null) {
        const bakTmp = `${backupPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(bakTmp, existingRaw, 'utf8');
        renameSync(bakTmp, backupPath);
      }
    } catch {
      // Preserve the previous valid backup if the current file cannot be read or validated.
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/** Deterministic Mulberry32 PRNG when a seed is supplied. */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeArtifactRelPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('Artifact path must be a non-empty string');
  }
  if (isAbsolute(rawPath)) {
    throw new Error(`Artifact path must be relative, got absolute path: ${rawPath}`);
  }
  const normalized = normalize(rawPath).replace(/\\/g, '/');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Artifact path escapes source directory: ${rawPath}`);
  }
  return normalized;
}

function hasForbiddenSegment(relPath: string): string | null {
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      return seg;
    }
  }
  return null;
}

function collectFilesRecursively(
  sourceRoot: string,
  relDir: string,
  out: string[],
  allowExplicitForbidden: boolean,
): void {
  const absDir = resolve(sourceRoot, relDir);
  for (const entry of readdirSync(absDir)) {
    const childRel = `${relDir}/${entry}`;
    if (!allowExplicitForbidden && FORBIDDEN_PATH_SEGMENTS.has(entry)) {
      continue;
    }
    const childAbs = resolve(sourceRoot, childRel);
    const stat = lstatSync(childAbs);
    if (stat.isDirectory()) {
      collectFilesRecursively(sourceRoot, childRel, out, allowExplicitForbidden);
    } else if (stat.isFile()) {
      out.push(childRel);
    }
  }
}

export class ArtifactStore {
  private readonly storeDir: string;
  private readonly snapshotsDir: string;
  private readonly poolPath: string;
  private readonly poolBackupPath: string;
  private readonly direction: OptimizationDirection;
  private readonly topK: number;
  private readonly defaultRng: () => number;

  private bestArtifactId: string | null = null;
  private topKIds: string[] = [];
  private history: ArtifactSnapshot[] = [];

  constructor(
    storeDir: string,
    direction: OptimizationDirection,
    topK = 5,
    seed?: number,
  ) {
    if (direction !== 'min' && direction !== 'max') {
      throw new Error(`Invalid optimization direction: ${String(direction)}`);
    }
    if (!Number.isInteger(topK) || topK < 1) {
      throw new Error(`topK must be an integer >= 1, got ${String(topK)}`);
    }

    this.storeDir = resolve(storeDir);
    this.snapshotsDir = join(this.storeDir, SNAPSHOTS_DIRNAME);
    this.poolPath = join(this.storeDir, POOL_INDEX_FILENAME);
    this.poolBackupPath = join(this.storeDir, POOL_BACKUP_FILENAME);
    this.direction = direction;
    this.topK = topK;
    this.defaultRng = seed !== undefined ? createSeededRng(seed) : Math.random;

    mkdirSync(this.snapshotsDir, { recursive: true });
    if (existsSync(this.poolPath) || existsSync(this.poolBackupPath)) {
      this.reload();
    }
  }

  /**
   * Publishes a clean, immutable snapshot of ONLY `artifactPaths` from
   * `sourceDir`. Refuses caches, `.git`, and `node_modules` unless explicitly
   * named in `artifactPaths`.
   */
  publish(params: {
    legId: string;
    workerId: number;
    parentArtifactId: string | null;
    score: number;
    sourceDir: string;
    artifactPaths: string[];
    architectureTag?: string;
  }): ArtifactSnapshot {
    if (!Number.isFinite(params.score)) {
      throw new Error(`Cannot publish non-finite score: ${String(params.score)}`);
    }
    if (!params.legId || typeof params.legId !== 'string') {
      throw new Error('legId must be a non-empty string');
    }
    if (!Array.isArray(params.artifactPaths) || params.artifactPaths.length === 0) {
      throw new Error('artifactPaths must be a non-empty array');
    }

    const absSourceDir = resolve(params.sourceDir);
    if (!existsSync(absSourceDir)) {
      throw new Error(`sourceDir does not exist: ${absSourceDir}`);
    }

    const resolvedFiles = new Set<string>();
    for (const rawEntry of params.artifactPaths) {
      const rel = normalizeArtifactRelPath(rawEntry);
      const abs = resolve(absSourceDir, rel);
      const relCheck = relative(absSourceDir, abs);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        throw new Error(`Artifact path escapes sourceDir: ${rawEntry}`);
      }
      if (!existsSync(abs)) {
        throw new Error(`Artifact path not found in sourceDir: ${rel}`);
      }
      if (!isContainedInDir(realpathSync(absSourceDir), realpathSync(abs))) {
        throw new Error(`Artifact path escapes sourceDir via symlink: ${rawEntry}`);
      }
      const stat = lstatSync(abs);
      if (stat.isFile()) {
        resolvedFiles.add(rel);
      } else if (stat.isDirectory()) {
        const allowExplicitForbidden = hasForbiddenSegment(rel) !== null;
        const collected: string[] = [];
        collectFilesRecursively(absSourceDir, rel, collected, allowExplicitForbidden);
        for (const f of collected) resolvedFiles.add(f);
      } else {
        throw new Error(`Unsupported artifact entry type (not file/dir): ${rel}`);
      }
    }

    const orderedPaths = [...resolvedFiles].toSorted();
    if (orderedPaths.length === 0) {
      throw new Error('No files matched artifactPaths to publish');
    }
    const suspicious = detectSuspiciousTuningFiles(orderedPaths);
    if (suspicious.length > 0) {
      process.stderr.write(
        `[ArtifactStore] Warning: suspicious tuning/sweep files detected in publish: ${suspicious.join(', ')}\n`,
      );
    }

    const id = `art-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const snapshotDir = join(this.snapshotsDir, id);
    mkdirSync(snapshotDir, { recursive: true });

    const fileHashes: Record<string, string> = {};
    const realSourceRoot = realpathSync(absSourceDir);
    for (const relPath of orderedPaths) {
      const srcFile = resolve(absSourceDir, relPath);
      if (!isContainedInDir(realSourceRoot, realpathSync(srcFile))) {
        throw new Error(`Artifact path escapes sourceDir via symlink: ${relPath}`);
      }
      const dstFile = resolve(snapshotDir, relPath);
      if (!isContainedInDir(snapshotDir, dstFile)) {
        throw new Error(`Artifact destination escapes snapshotDir: ${relPath}`);
      }
      mkdirSync(dirname(dstFile), { recursive: true });
      copyFileSync(srcFile, dstFile);
      fileHashes[relPath] = sha256File(dstFile);
    }

    makeTreeReadOnly(snapshotDir);

    const snapshot: ArtifactSnapshot = {
      id,
      legId: params.legId,
      workerId: params.workerId,
      parentArtifactId: params.parentArtifactId,
      score: normalizeZero(params.score),
      createdAt: new Date().toISOString(),
      artifactPaths: orderedPaths,
      fileHashes,
      snapshotDir,
      ...(params.architectureTag !== undefined
        ? { architectureTag: params.architectureTag }
        : {}),
    };

    // Reload disk state before mutating history so concurrent ArtifactStore instances
    // sharing storeDir do not overwrite each other's published snapshots.
    // Only merge prior in-memory entries whose snapshotDir still exists on disk so
    // snapshots deleted by a concurrent pruneOldSnapshots() are never resurrected.
    withStoreLock(this.storeDir, () => {
      const priorInMemory = [...this.history];
      if (existsSync(this.poolPath) || existsSync(this.poolBackupPath)) {
        this.reload();
      }
      const seenIds = new Set(this.history.map((s) => s.id));
      for (const existing of priorInMemory) {
        if (
          !seenIds.has(existing.id) &&
          typeof existing.snapshotDir === 'string' &&
          existing.snapshotDir.length > 0 &&
          existsSync(existing.snapshotDir)
        ) {
          this.history.push(existing);
          seenIds.add(existing.id);
        }
      }
      if (!seenIds.has(snapshot.id)) {
        this.history.push(snapshot);
      }
      this.recomputeIndex();
      this.persistIndex();
    });
    return snapshot;
  }

  getBest(): ArtifactSnapshot | null {
    if (!this.bestArtifactId) return null;
    return this.history.find((s) => s.id === this.bestArtifactId) ?? null;
  }

  getById(id: string): ArtifactSnapshot | null {
    return this.history.find((s) => s.id === id) ?? null;
  }

  getHistoryCount(): number {
    return this.history.length;
  }

  getTopK(k?: number): ArtifactSnapshot[] {
    const limit = k ?? this.topK;
    if (!Number.isInteger(limit) || limit < 1) return [];
    const sorted = this.sortedHistory();
    return sorted.slice(0, limit);
  }

  /**
   * With probability `1 - backtrackProb`, selects the global best snapshot.
   * With probability `backtrackProb`, samples a non-best historical snapshot
   * from Top-K (falling back to full history if Top-K has only 1 entry) to
   * prevent plasticity decay and premature lock-in.
   */
  sampleForNextLeg(
    backtrackProb: number,
    rng?: () => number,
  ): { snapshot: ArtifactSnapshot | null; backtracked: boolean } {
    const best = this.getBest();
    if (!best) {
      return { snapshot: null, backtracked: false };
    }
    const clampedProb = Number.isFinite(backtrackProb)
      ? Math.min(1, Math.max(0, backtrackProb))
      : 0;
    const roll = (rng ?? this.defaultRng)();

    if (roll >= clampedProb) {
      return { snapshot: best, backtracked: false };
    }

    const topKCandidates = this.getTopK(this.topK).filter((s) => s.id !== best.id);
    const pool =
      topKCandidates.length > 0
        ? topKCandidates
        : this.history.filter((s) => s.id !== best.id);

    if (pool.length === 0) {
      return { snapshot: best, backtracked: false };
    }

    const idx = Math.floor((rng ?? this.defaultRng)() * pool.length) % pool.length;
    const chosen = pool[idx] ?? best;
    return { snapshot: chosen, backtracked: chosen.id !== best.id };
  }

  /**
   * Wipes `targetWorkspaceDir` completely and materializes ONLY the clean
   * files of `snapshot` with writable (`0o644`) permissions, verifying SHA-256
   * integrity before and after copy.
   */
  materializeCleanWorkspace(
    snapshot: ArtifactSnapshot | null,
    targetWorkspaceDir: string,
  ): void {
    const absTarget = resolve(targetWorkspaceDir);
    if (existsSync(absTarget)) {
      makeTreeWritable(absTarget);
      for (const entry of readdirSync(absTarget)) {
        rmSync(join(absTarget, entry), { recursive: true, force: true });
      }
    } else {
      mkdirSync(absTarget, { recursive: true });
    }

    if (!snapshot) return;

    if (!this.verifyIntegrity(snapshot)) {
      throw new Error(
        `Artifact integrity check failed before materialization: ${snapshot.id}`,
      );
    }

    const suspicious = detectSuspiciousTuningFiles(snapshot.artifactPaths);
    if (suspicious.length > 0) {
      process.stderr.write(
        `[ArtifactStore] Warning: suspicious tuning/sweep files in materialized snapshot ${snapshot.id}: ${suspicious.join(', ')}\n`,
      );
    }

    for (const relPath of snapshot.artifactPaths) {
      const srcFile = resolve(snapshot.snapshotDir, relPath);
      const dstFile = resolve(absTarget, relPath);
      if (!isContainedInDir(snapshot.snapshotDir, srcFile)) {
        throw new Error(`Artifact source escapes snapshotDir: ${relPath}`);
      }
      if (!isContainedInDir(absTarget, dstFile)) {
        throw new Error(`Artifact destination escapes targetDir: ${relPath}`);
      }
      mkdirSync(dirname(dstFile), { recursive: true });
      copyFileSync(srcFile, dstFile);
      safeChmod(dstFile, 0o644);

      const expectedHash = snapshot.fileHashes[relPath];
      const actualHash = sha256File(dstFile);
      if (actualHash !== expectedHash) {
        throw new Error(
          `SHA-256 mismatch after materializing ${relPath} for snapshot ${snapshot.id}`,
        );
      }
    }
  }

  /**
   * Verifies that every file listed in `snapshot` exists inside
   * `snapshot.snapshotDir` and matches its recorded SHA-256 hash.
   */
  verifyIntegrity(snapshot: ArtifactSnapshot): boolean {
    if (!snapshot || !existsSync(snapshot.snapshotDir)) return false;
    for (const relPath of snapshot.artifactPaths) {
      const expectedHash = snapshot.fileHashes[relPath];
      if (!expectedHash) return false;
      const filePath = resolve(snapshot.snapshotDir, relPath);
      if (!isContainedInDir(snapshot.snapshotDir, filePath)) return false;
      if (!existsSync(filePath)) return false;
      try {
        if (!lstatSync(filePath).isFile()) return false;
        if (sha256File(filePath) !== expectedHash) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Deletes non-Top-K, non-best historical snapshot directories from
   * `<storeDir>/snapshots/` (restoring writable permissions before removal),
   * updates `pool.json` when any snapshots are pruned, and returns the count
   * of pruned snapshots.
   */
  pruneOldSnapshots(keepCount?: number): number {
    const limit = keepCount ?? this.topK;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`keepCount must be an integer >= 1, got ${String(limit)}`);
    }

    const toPrune = withStoreLock(this.storeDir, () => {
      if (existsSync(this.poolPath) || existsSync(this.poolBackupPath)) {
        this.reload();
      }

      const keepIds = new Set<string>();
      if (this.bestArtifactId) {
        keepIds.add(this.bestArtifactId);
      }
      for (const snap of this.getTopK(limit)) {
        keepIds.add(snap.id);
      }

      const kept: ArtifactSnapshot[] = [];
      const pruned: ArtifactSnapshot[] = [];
      for (const snap of this.history) {
        if (keepIds.has(snap.id)) {
          kept.push(snap);
        } else {
          pruned.push(snap);
        }
      }

      if (pruned.length === 0) {
        return pruned;
      }

      // Persist the pruned index BEFORE deleting snapshot directories so concurrent
      // reload()/publish() calls never observe dangling references.
      this.history = kept;
      this.recomputeIndex();
      this.persistIndex();
      return pruned;
    });

    if (toPrune.length === 0) {
      return 0;
    }

    for (const snap of toPrune) {
      const targetDir = resolve(snap.snapshotDir || join(this.snapshotsDir, snap.id));
      const relCheck = relative(this.snapshotsDir, targetDir);
      if (
        relCheck === '' ||
        relCheck.startsWith('..') ||
        isAbsolute(relCheck)
      ) {
        continue;
      }
      if (existsSync(targetDir)) {
        makeTreeWritable(targetDir);
        rmSync(targetDir, { recursive: true, force: true });
      }
    }

    return toPrune.length;
  }

  /** Reloads persisted `pool.json` (recovering from `pool.json.bak` if corrupt) and recomputes best/Top-K consistency. */
  reload(): void {
    const hasPool = existsSync(this.poolPath);
    const hasBackup = existsSync(this.poolBackupPath);

    if (!hasPool && !hasBackup) {
      this.history = [];
      this.bestArtifactId = null;
      this.topKIds = [];
      return;
    }

    if (hasPool) {
      try {
        const raw = readFileSync(this.poolPath, 'utf8');
        const parsed = parsePoolIndex(raw);
        if (parsed !== null) {
          this.history = parsed.history;
          this.recomputeIndex();
          return;
        }
      } catch {
        // Fall through to backup recovery below.
      }

      process.stderr.write(
        `[ArtifactStore] Warning: corrupt pool index at ${this.poolPath}; attempting recovery from ${this.poolBackupPath}\n`,
      );
    }

    if (hasBackup) {
      try {
        const backupRaw = readFileSync(this.poolBackupPath, 'utf8');
        const backupParsed = parsePoolIndex(backupRaw);
        if (backupParsed !== null) {
          this.history = backupParsed.history;
          this.recomputeIndex();
          return;
        }
      } catch {
        // Fall through to error below.
      }
    }

    throw new Error(`Corrupt pool index at ${this.poolPath}`);
  }

  /** Restores writable permissions across snapshots for safe store teardown. */
  makeWritableForCleanup(): void {
    makeTreeWritable(this.snapshotsDir);
  }

  private sortedHistory(): ArtifactSnapshot[] {
    return [...this.history].sort((a, b) => {
      if (isBetterScore(a.score, b.score, this.direction)) return -1;
      if (isBetterScore(b.score, a.score, this.direction)) return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  private recomputeIndex(): void {
    const sorted = this.sortedHistory();
    this.bestArtifactId = sorted[0]?.id ?? null;
    this.topKIds = sorted.slice(0, this.topK).map((s) => s.id);
  }

  private persistIndex(): void {
    const index: PoolIndex = {
      direction: this.direction,
      topK: this.topK,
      bestArtifactId: this.bestArtifactId,
      topKIds: this.topKIds,
      history: this.history,
    };
    atomicWriteJson(this.poolPath, index, this.poolBackupPath);
  }
}
