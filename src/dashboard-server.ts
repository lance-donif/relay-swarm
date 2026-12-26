/**
 * Zero-dependency loopback HTTP + SSE server and standalone HTML writer
 * for the Relay Swarm dashboard panel. Strict TypeScript, no external deps.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  POOL_BACKUP_FILENAME,
  POOL_INDEX_FILENAME,
  STORE_DIRNAME,
  getStoreDir,
  getStorePoolBackupPath,
  getStorePoolPath,
} from './artifact-store.ts';
import {
  renderDashboardHtml,
  type RenderDashboardOptions,
} from './dashboard.ts';
import {
  buildSnapshotFromState,
  type ArtifactPool,
  type DashboardSnapshot,
} from './dashboard-types.ts';
import { RelayLogger, type ScalingMetrics } from './logger.ts';
import type { LegLogEntry, OptimizationDirection } from './types.ts';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4173;
const DEFAULT_WATCH_INTERVAL_MS = 1000;
const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const WATCH_DEBOUNCE_MS = 50;

export const ACTIVE_RUN_POINTER_FILENAME = 'active-run.json';
const ACTIVE_RUN_POINTER_MAX_BYTES = 64 * 1024;
const UNEXPANDED_PLACEHOLDER_RE = /\$\{[^}]+\}|%[^%]+%/;

export interface ActiveRunPointer {
  version: 1;
  dataDir: string;
  updatedAt: string;
  ownerPid?: number;
  ownerConversationId?: string;
}

export interface ResolvedActiveDataDir {
  defaultDataDir: string;
  activeDataDir: string;
  redirected: boolean;
  pointer: ActiveRunPointer | null;
}

function sameDirPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedLeft = platform === 'win32' ? resolve(left).toLowerCase() : resolve(left);
  const normalizedRight = platform === 'win32' ? resolve(right).toLowerCase() : resolve(right);
  return normalizedLeft === normalizedRight;
}

function dirWatchKey(dir: string): string {
  const resolved = resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isValidPointerConversationId(value: unknown): string | undefined {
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

function hasWindowsDrivePrefix(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value);
}

function isValidPointerDirString(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.trim() !== raw) return false;
  if (/[\0\r\n,;]/.test(raw)) return false;
  if (UNEXPANDED_PLACEHOLDER_RE.test(raw)) return false;
  const winDrive = hasWindowsDrivePrefix(raw);
  if (winDrive && process.platform !== 'win32') return false;
  const posixAbs = raw.startsWith('/');
  if (!winDrive && !posixAbs && !isAbsolute(raw)) return false;
  const rest = winDrive ? raw.slice(2) : raw;
  if (rest.includes(':')) return false;
  return true;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function getFileMtimeMs(filePath: string): number | null {
  try {
    const stat = statSync(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function getLatestStateMtimeMs(dataDir: string): number | null {
  const candidates = [
    join(dataDir, 'config.json'),
    getStorePoolPath(dataDir),
    getStorePoolBackupPath(dataDir),
    join(dataDir, POOL_INDEX_FILENAME),
  ];
  let latest: number | null = null;
  for (const candidate of candidates) {
    const mtime = getFileMtimeMs(candidate);
    if (mtime !== null && (latest === null || mtime > latest)) {
      latest = mtime;
    }
  }
  const logsDir = join(dataDir, 'logs');
  try {
    for (const entry of readdirSync(logsDir)) {
      if (!entry.endsWith('.jsonl')) continue;
      const mtime = getFileMtimeMs(join(logsDir, entry));
      if (mtime !== null && (latest === null || mtime > latest)) {
        latest = mtime;
      }
    }
  } catch {
    // Missing or unreadable logs directory means no JSONL mtime.
  }
  return latest;
}

export function getActiveRunPointerPath(defaultDataDir: string): string {
  return join(resolve(defaultDataDir), ACTIVE_RUN_POINTER_FILENAME);
}

/**
 * Reads and strictly validates `<defaultDataDir>/active-run.json`.
 * Returns `null` when missing, oversized, non-file, malformed, or invalid.
 */
export function readActiveRunPointer(defaultDataDir: string): ActiveRunPointer | null {
  const pointerPath = getActiveRunPointerPath(defaultDataDir);
  let stat;
  try {
    stat = statSync(pointerPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > ACTIVE_RUN_POINTER_MAX_BYTES) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(pointerPath, 'utf8');
  } catch {
    return null;
  }
  if (raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (!isValidPointerDirString(obj.dataDir)) return null;
  if (typeof obj.updatedAt !== 'string' || obj.updatedAt.trim().length === 0) return null;
  if (!Number.isFinite(Date.parse(obj.updatedAt))) return null;

  const ownerPid =
    obj.ownerPid === undefined
      ? undefined
      : typeof obj.ownerPid === 'number' &&
          Number.isSafeInteger(obj.ownerPid) &&
          obj.ownerPid > 0 &&
          obj.ownerPid <= 0x7fffffff
        ? obj.ownerPid
        : null;
  if (ownerPid === null) return null;

  const ownerConversationId =
    obj.ownerConversationId === undefined
      ? undefined
      : isValidPointerConversationId(obj.ownerConversationId) ?? null;
  if (ownerConversationId === null) return null;

  return {
    version: 1,
    dataDir: resolve(obj.dataDir),
    updatedAt: obj.updatedAt,
    ...(ownerPid !== undefined ? { ownerPid } : {}),
    ...(ownerConversationId !== undefined ? { ownerConversationId } : {}),
  };
}

/**
 * Resolves which data directory the dashboard/sidecar should display for a
 * given `defaultDataDir`:
 *   1. If `<defaultDataDir>/active-run.json` is missing, malformed, points to
 *      an invalid/non-existent/non-directory path, or points back to
 *      `defaultDataDir`, return `defaultDataDir` (`redirected: false`).
 *   2. If `defaultDataDir` itself has persisted state (`config.json`,
 *      `store/pool.json(.bak)`, legacy `pool.json`, or `logs/*.jsonl`) whose
 *      mtime is strictly newer than `pointer.updatedAt`, prefer
 *      `defaultDataDir` (`redirected: false`) so direct runs in the default
 *      directory are never shadowed by a stale pointer.
 *   3. Otherwise follow `pointer.dataDir` (`redirected: true`).
 *
 * Never chains pointers inside `pointer.dataDir`, preventing redirect loops.
 */
export function resolveActiveDataDir(defaultDataDir: string): ResolvedActiveDataDir {
  const resolvedDefault = resolve(defaultDataDir);
  const pointer = readActiveRunPointer(resolvedDefault);
  if (!pointer) {
    return {
      defaultDataDir: resolvedDefault,
      activeDataDir: resolvedDefault,
      redirected: false,
      pointer: null,
    };
  }
  const targetDir = resolve(pointer.dataDir);
  if (sameDirPath(targetDir, resolvedDefault)) {
    return {
      defaultDataDir: resolvedDefault,
      activeDataDir: resolvedDefault,
      redirected: false,
      pointer,
    };
  }
  if (!isExistingDirectory(targetDir)) {
    return {
      defaultDataDir: resolvedDefault,
      activeDataDir: resolvedDefault,
      redirected: false,
      pointer: null,
    };
  }
  const pointerUpdatedMs = Date.parse(pointer.updatedAt);
  const defaultStateMtimeMs = getLatestStateMtimeMs(resolvedDefault);
  // pointer.updatedAt is an ISO string (integer ms); floor mtimeMs to avoid NTFS 100ns sub-ms false positives.
  if (defaultStateMtimeMs !== null && Math.floor(defaultStateMtimeMs) > pointerUpdatedMs) {
    return {
      defaultDataDir: resolvedDefault,
      activeDataDir: resolvedDefault,
      redirected: false,
      pointer,
    };
  }
  return {
    defaultDataDir: resolvedDefault,
    activeDataDir: targetDir,
    redirected: true,
    pointer,
  };
}

/**
 * Removes `<defaultDataDir>/active-run.json` if present. Never touches `store/`.
 */
export function clearActiveRunPointer(defaultDataDir: string): void {
  const pointerPath = getActiveRunPointerPath(defaultDataDir);
  rmSync(pointerPath, { force: true });
}

/**
 * Atomically writes `<defaultDataDir>/active-run.json` pointing at
 * `targetDataDir` (outside `store/`). If both paths resolve to the same
 * directory, clears the pointer instead and returns `false`.
 */
export function writeActiveRunPointer(
  defaultDataDir: string,
  targetDataDir: string,
  meta?: { ownerPid?: number; ownerConversationId?: string },
): boolean {
  const resolvedDefault = resolve(defaultDataDir);
  const resolvedTarget = resolve(targetDataDir);
  if (sameDirPath(resolvedDefault, resolvedTarget)) {
    clearActiveRunPointer(resolvedDefault);
    return false;
  }
  if (!isValidPointerDirString(resolvedTarget)) {
    throw new Error(`Refusing to write invalid active-run pointer dataDir: ${targetDataDir}`);
  }
  mkdirSync(resolvedDefault, { recursive: true });
  const ownerConversationId = isValidPointerConversationId(meta?.ownerConversationId);
  const ownerPid =
    typeof meta?.ownerPid === 'number' &&
    Number.isSafeInteger(meta.ownerPid) &&
    meta.ownerPid > 0 &&
    meta.ownerPid <= 0x7fffffff
      ? meta.ownerPid
      : process.pid;
  const payload: ActiveRunPointer = {
    version: 1,
    dataDir: resolvedTarget,
    updatedAt: new Date().toISOString(),
    ownerPid,
    ...(ownerConversationId ? { ownerConversationId } : {}),
  };
  const pointerPath = getActiveRunPointerPath(resolvedDefault);
  const tmpPath = `${pointerPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, pointerPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
  return true;
}

export const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; child-src 'none'";

export interface ReadSnapshotOptions {
  title?: string;
  goal?: string;
  isLive?: boolean;
  connected?: boolean;
  direction?: OptimizationDirection;
  allowPeerChat?: boolean;
  coordinatorConversationId?: string;
}

export interface DashboardServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
  snapshot?: DashboardSnapshot;
  title?: string;
  goal?: string;
  watchIntervalMs?: number;
  coordinatorConversationId?: string;
  followActiveRun?: boolean;
}

export interface DashboardServerHandle {
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

export interface DashboardStateTrackerOptions {
  dataDir?: string;
  snapshot?: DashboardSnapshot;
  title?: string;
  goal?: string;
  isLive?: boolean;
  connected?: boolean;
  watchIntervalMs?: number;
  coordinatorConversationId?: string;
  followActiveRun?: boolean;
}

export interface DashboardStateTracker {
  getSnapshot: () => DashboardSnapshot;
  getJson: () => string;
  getEtag: () => string;
  getActiveDataDir: () => string | undefined;
  isRedirected: () => boolean;
  refreshIfChanged: () => boolean;
  subscribe: (listener: (jsonPayload: string, snapshot: DashboardSnapshot, etag: string) => void) => () => void;
  close: () => void;
}

function parsePoolFile(poolPath: string): ArtifactPool | null {
  if (!existsSync(poolPath)) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(poolPath, 'utf8');
  } catch {
    return null;
  }
  if (raw.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const direction =
    obj.direction === 'min' || obj.direction === 'max'
      ? obj.direction
      : undefined;
  const topK =
    typeof obj.topK === 'number' && Number.isFinite(obj.topK)
      ? obj.topK
      : undefined;
  const bestArtifactId =
    typeof obj.bestArtifactId === 'string' || obj.bestArtifactId === null
      ? obj.bestArtifactId
      : undefined;
  const topKIds = Array.isArray(obj.topKIds)
    ? obj.topKIds.filter((id): id is string => typeof id === 'string')
    : undefined;
  const history = Array.isArray(obj.history)
    ? (obj.history as ArtifactPool['history'])
    : [];

  return {
    direction,
    topK,
    bestArtifactId,
    topKIds,
    history,
  };
}

function readPoolJson(dataDir: string): ArtifactPool | null {
  const candidates = [
    getStorePoolPath(dataDir),
    getStorePoolBackupPath(dataDir),
    join(dataDir, POOL_INDEX_FILENAME),
  ];
  for (const poolPath of candidates) {
    const parsed = parsePoolFile(poolPath);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/**
 * Reads `<dataDir>/store/pool.json` (with backup recovery and legacy
 * `<dataDir>/pool.json` fallback) plus JSONL audit logs via `RelayLogger`,
 * computes `ScalingMetrics`, and builds a serializable `DashboardSnapshot`.
 */
export function readSnapshotFromDataDir(
  dataDir: string,
  options?: ReadSnapshotOptions,
): DashboardSnapshot {
  const resolvedDir = resolve(dataDir);
  const pool = readPoolJson(resolvedDir);

  let logs: LegLogEntry[] = [];
  let metrics: ScalingMetrics | null = null;
  const direction: OptimizationDirection =
    options?.direction ?? pool?.direction ?? 'max';

  const logger = new RelayLogger(resolvedDir);
  if (existsSync(logger.getLogPath())) {
    try {
      logs = logger.readAll();
      metrics = logger.getScalingMetrics(direction);
    } catch {
      logs = [];
      metrics = null;
    }
  }

  return buildSnapshotFromState({
    title: options?.title,
    goal: options?.goal,
    isLive: options?.isLive,
    connected: options?.connected,
    pool,
    logs,
    metrics,
    direction,
    allowPeerChat: options?.allowPeerChat,
    coordinatorConversationId: options?.coordinatorConversationId,
  });
}

/**
 * Writes a standalone dashboard HTML file atomically (temp file in the same
 * directory followed by `renameSync`). Returns the resolved absolute path.
 */
export function writeDashboardHtmlFile(
  outputPath: string,
  snapshot: DashboardSnapshot,
  options?: RenderDashboardOptions,
): string {
  const resolvedPath = resolve(outputPath);
  const parentDir = dirname(resolvedPath);
  mkdirSync(parentDir, { recursive: true });

  const html = renderDashboardHtml(snapshot, options);
  const tmpPath = `${resolvedPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    writeFileSync(tmpPath, html, 'utf8');
    renameSync(tmpPath, resolvedPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }

  return resolvedPath;
}

function formatHostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function snapshotSignature(snapshot: DashboardSnapshot): string {
  return JSON.stringify({
    ...snapshot,
    generatedAt: '',
  });
}

function computeEtag(sig: string): string {
  return createHash('sha256').update(sig).digest('hex').slice(0, 32);
}

const defaultRootWatchFilter = (name: string | null): boolean =>
  name === null ||
  name === ACTIVE_RUN_POINTER_FILENAME ||
  name === POOL_INDEX_FILENAME ||
  name === STORE_DIRNAME ||
  name === 'logs' ||
  name === 'config.json';

const redirectedRootWatchFilter = (name: string | null): boolean =>
  name === null ||
  name === POOL_INDEX_FILENAME ||
  name === STORE_DIRNAME ||
  name === 'logs';

const storeWatchFilter = (name: string | null): boolean =>
  name === null ||
  name === POOL_INDEX_FILENAME ||
  name === POOL_BACKUP_FILENAME;

const logsWatchFilter = (name: string | null): boolean =>
  name === null || name.endsWith('.jsonl');

/**
 * Tracks a live `DashboardSnapshot`, caches its serialized JSON and 32-hex
 * SHA-256 ETag, watches `<dataDir>`, `<dataDir>/store`, and `<dataDir>/logs`
 * (re-attaching watchers automatically as directories appear), and notifies
 * subscribers whenever the state signature changes.
 */
export function createDashboardStateTracker(
  options?: DashboardStateTrackerOptions,
): DashboardStateTracker {
  const watchIntervalMs = options?.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
  const defaultDataDir = options?.dataDir ? resolve(options.dataDir) : undefined;
  const followActiveRun = options?.followActiveRun ?? true;
  const isLive = options?.isLive ?? true;
  const connected = options?.connected ?? isLive;

  let currentActiveDir: string | undefined = defaultDataDir;
  let currentRedirected = false;

  const syncActiveDir = (): { dir: string | undefined; redirected: boolean; changed: boolean } => {
    if (!defaultDataDir) {
      return { dir: undefined, redirected: false, changed: false };
    }
    if (!followActiveRun) {
      const changed = currentActiveDir === undefined || !sameDirPath(currentActiveDir, defaultDataDir) || currentRedirected;
      currentActiveDir = defaultDataDir;
      currentRedirected = false;
      return { dir: currentActiveDir, redirected: false, changed };
    }
    const resolved = resolveActiveDataDir(defaultDataDir);
    const changed =
      currentActiveDir === undefined ||
      !sameDirPath(resolved.activeDataDir, currentActiveDir) ||
      resolved.redirected !== currentRedirected;
    currentActiveDir = resolved.activeDataDir;
    currentRedirected = resolved.redirected;
    return { dir: currentActiveDir, redirected: currentRedirected, changed };
  };

  syncActiveDir();

  const loadSnapshot = (targetDir: string | undefined = currentActiveDir): DashboardSnapshot => {
    if (targetDir) {
      return readSnapshotFromDataDir(targetDir, {
        title: options?.title,
        goal: options?.goal,
        isLive,
        connected,
        coordinatorConversationId: options?.coordinatorConversationId,
      });
    }
    if (options?.snapshot) {
      return options.snapshot;
    }
    return buildSnapshotFromState({
      title: options?.title,
      goal: options?.goal,
      isLive,
      connected,
      pool: null,
      logs: [],
      metrics: null,
      coordinatorConversationId: options?.coordinatorConversationId,
    });
  };

  let currentSnapshot: DashboardSnapshot = loadSnapshot();
  let currentJson = JSON.stringify(currentSnapshot);
  let currentSig = snapshotSignature(currentSnapshot);
  let currentEtag = computeEtag(currentSig);

  const listeners = new Set<
    (jsonPayload: string, snapshot: DashboardSnapshot, etag: string) => void
  >();
  const activeWatchers = new Map<string, FSWatcher>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let isClosed = false;

  const notifyListeners = (): void => {
    for (const listener of listeners) {
      try {
        listener(currentJson, currentSnapshot, currentEtag);
      } catch {
        // Isolate subscriber failures so other listeners keep receiving updates
      }
    }
  };

  const refreshIfChanged = (): boolean => {
    if (isClosed || !defaultDataDir) return false;
    const dirState = syncActiveDir();
    attachMissingWatchers();
    let nextSnapshot: DashboardSnapshot;
    try {
      nextSnapshot = loadSnapshot(dirState.dir);
    } catch {
      return false;
    }
    const nextSig = snapshotSignature(nextSnapshot);
    if (nextSig === currentSig) return false;
    currentSnapshot = nextSnapshot;
    currentJson = JSON.stringify(nextSnapshot);
    currentSig = nextSig;
    currentEtag = computeEtag(nextSig);
    notifyListeners();
    return true;
  };

  const scheduleRefresh = (): void => {
    if (isClosed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refreshIfChanged();
    }, WATCH_DEBOUNCE_MS);
    debounceTimer.unref?.();
  };

  const tryWatch = (
    targetDir: string,
    filter: (filename: string | null) => boolean,
  ): void => {
    const key = dirWatchKey(targetDir);
    if (isClosed || activeWatchers.has(key) || !isExistingDirectory(targetDir)) return;
    try {
      const watcher = watch(targetDir, { persistent: false }, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : null;
        if (filter(name)) {
          scheduleRefresh();
        }
      });
      watcher.on('error', () => {
        if (activeWatchers.get(key) === watcher) {
          activeWatchers.delete(key);
        }
        try {
          watcher.close();
        } catch {
          // Ignore close errors after watch failure
        }
      });
      activeWatchers.set(key, watcher);
    } catch {
      // Fall back to polling interval if fs.watch is unavailable
    }
  };

  const attachMissingWatchers = (): void => {
    if (!defaultDataDir || isClosed) return;
    const desired = new Map<string, { dir: string; filter: (name: string | null) => boolean }>();
    const addDesired = (dir: string, filter: (name: string | null) => boolean): void => {
      const key = dirWatchKey(dir);
      if (!desired.has(key)) {
        desired.set(key, { dir: resolve(dir), filter });
      }
    };

    // Always watch defaultDataDir (plus its store/logs) so pointer creation/removal
    // and newer direct writes into defaultDataDir are observed immediately.
    addDesired(defaultDataDir, defaultRootWatchFilter);
    addDesired(getStoreDir(defaultDataDir), storeWatchFilter);
    addDesired(join(defaultDataDir, 'logs'), logsWatchFilter);

    if (currentActiveDir && !sameDirPath(currentActiveDir, defaultDataDir)) {
      addDesired(currentActiveDir, redirectedRootWatchFilter);
      addDesired(getStoreDir(currentActiveDir), storeWatchFilter);
      addDesired(join(currentActiveDir, 'logs'), logsWatchFilter);
    }

    for (const [key, existing] of activeWatchers) {
      const entry = desired.get(key);
      if (!entry || !isExistingDirectory(entry.dir)) {
        activeWatchers.delete(key);
        try {
          existing.close();
        } catch {
          // Ignore close errors for removed or superseded directories
        }
      }
    }

    for (const { dir, filter } of desired.values()) {
      tryWatch(dir, filter);
    }
  };

  if (defaultDataDir) {
    attachMissingWatchers();
    if (watchIntervalMs > 0) {
      pollTimer = setInterval(refreshIfChanged, watchIntervalMs);
      if (typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    }
  }

  return {
    getSnapshot: () => currentSnapshot,
    getJson: () => currentJson,
    getEtag: () => currentEtag,
    getActiveDataDir: () => currentActiveDir,
    isRedirected: () => currentRedirected,
    refreshIfChanged,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      if (isClosed) return;
      isClosed = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const watcher of activeWatchers.values()) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
      }
      activeWatchers.clear();
      listeners.clear();
    },
  };
}

/**
 * Starts a loopback-only HTTP server serving the live Relay Swarm dashboard,
 * JSON state endpoint (`/api/state` with `?etag=` negotiation), and SSE update
 * stream (`/api/stream`).
 */
export async function startDashboardServer(
  options?: DashboardServerOptions,
): Promise<DashboardServerHandle> {
  const host = options?.host ?? DEFAULT_HOST;
  const requestedPort = options?.port ?? DEFAULT_PORT;
  const tracker = createDashboardStateTracker({
    dataDir: options?.dataDir,
    snapshot: options?.snapshot,
    title: options?.title,
    goal: options?.goal,
    isLive: true,
    connected: true,
    watchIntervalMs: options?.watchIntervalMs,
    coordinatorConversationId: options?.coordinatorConversationId,
    followActiveRun: options?.followActiveRun,
  });

  const sseClients = new Set<ServerResponse>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closingPromise: Promise<void> | null = null;
  let isClosed = false;
  let boundPort = requestedPort;

  const broadcastState = (jsonPayload: string): void => {
    const chunk = `data: ${jsonPayload}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const unsubscribe = tracker.subscribe((jsonPayload) => {
    broadcastState(jsonPayload);
  });

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== 'GET') {
      res.writeHead(405, {
        Allow: 'GET',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end('405 Method Not Allowed\n');
      return;
    }

    let pathname = '/';
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(
        req.url ?? '/',
        `http://${formatHostForUrl(host)}:${boundPort}`,
      );
      pathname = parsedUrl.pathname;
    } catch {
      pathname = req.url ?? '/';
    }

    if (pathname === '/' || pathname === '/index.html') {
      tracker.refreshIfChanged();
      const html = renderDashboardHtml(tracker.getSnapshot(), {
        sseUrl: '/api/stream',
        stateUrl: '/api/state',
        pollIntervalMs: 2000,
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': DASHBOARD_CSP,
      });
      res.end(html);
      return;
    }

    if (pathname === '/api/state') {
      tracker.refreshIfChanged();
      const etag = tracker.getEtag();
      const clientEtag = parsedUrl?.searchParams.get('etag');
      if (clientEtag && clientEtag === etag) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ unchanged: true, etag }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      });
      res.end(
        JSON.stringify({
          ...tracker.getSnapshot(),
          etag,
        }),
      );
      return;
    }

    if (pathname === '/api/stream') {
      if (isClosed) {
        res.writeHead(503, {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end('503 Server Closing\n');
        return;
      }
      tracker.refreshIfChanged();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }
      sseClients.add(res);

      const cleanupClient = (): void => {
        sseClients.delete(res);
      };
      req.on('close', cleanupClient);
      res.on('close', cleanupClient);
      res.on('error', cleanupClient);

      try {
        res.write(`data: ${tracker.getJson()}\n\n`);
      } catch {
        cleanupClient();
      }
      return;
    }

    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end('404 Not Found\n');
  };

  const server: Server = createServer(handleRequest);

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address() as AddressInfo | null;
  boundPort = address?.port ?? requestedPort;
  const url = `http://${formatHostForUrl(host)}:${boundPort}/`;

  heartbeatTimer = setInterval(() => {
    if (isClosed) return;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const close = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    isClosed = true;

    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    unsubscribe();
    tracker.close();

    for (const client of sseClients) {
      try {
        client.end();
        client.destroy();
      } catch {
        // Ignore destroy errors
      }
    }
    sseClients.clear();

    closingPromise = new Promise<void>((resolveClose) => {
      try {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      } catch {
        // Ignore closeAllConnections errors
      }
      server.close(() => {
        resolveClose();
      });
    });

    return closingPromise;
  };

  return {
    url,
    host,
    port: boundPort,
    close,
  };
}
