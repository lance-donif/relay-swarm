/**
 * Zero-dependency loopback HTTP + SSE server and standalone HTML writer
 * for the Relay Swarm dashboard panel. Strict TypeScript, no external deps.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
import { dirname, join, resolve } from 'node:path';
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
}

export interface DashboardStateTracker {
  getSnapshot: () => DashboardSnapshot;
  getJson: () => string;
  getEtag: () => string;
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
  const dataDir = options?.dataDir ? resolve(options.dataDir) : undefined;
  const isLive = options?.isLive ?? true;
  const connected = options?.connected ?? isLive;

  const loadSnapshot = (): DashboardSnapshot => {
    if (dataDir) {
      return readSnapshotFromDataDir(dataDir, {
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
    if (isClosed || !dataDir) return false;
    attachMissingWatchers();
    let nextSnapshot: DashboardSnapshot;
    try {
      nextSnapshot = loadSnapshot();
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
  };

  const tryWatch = (
    targetDir: string,
    filter: (filename: string | null) => boolean,
  ): void => {
    if (isClosed || activeWatchers.has(targetDir) || !existsSync(targetDir)) return;
    try {
      const watcher = watch(targetDir, { persistent: false }, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : null;
        if (filter(name)) {
          scheduleRefresh();
        }
      });
      watcher.on('error', () => {
        activeWatchers.delete(targetDir);
        try {
          watcher.close();
        } catch {
          // Ignore close errors after watch failure
        }
      });
      activeWatchers.set(targetDir, watcher);
    } catch {
      // Fall back to polling interval if fs.watch is unavailable
    }
  };

  const attachMissingWatchers = (): void => {
    if (!dataDir || isClosed) return;
    const storeDir = getStoreDir(dataDir);
    const logsDir = join(dataDir, 'logs');
    for (const [dir, existing] of activeWatchers) {
      if (!existsSync(dir)) {
        activeWatchers.delete(dir);
        try {
          existing.close();
        } catch {
          // Ignore close errors for removed directories
        }
      }
    }
    tryWatch(
      dataDir,
      (name) =>
        name === null ||
        name === POOL_INDEX_FILENAME ||
        name === STORE_DIRNAME ||
        name === 'logs',
    );
    tryWatch(
      storeDir,
      (name) =>
        name === null ||
        name === POOL_INDEX_FILENAME ||
        name === POOL_BACKUP_FILENAME,
    );
    tryWatch(
      logsDir,
      (name) => name === null || name.endsWith('.jsonl'),
    );
  };

  if (dataDir) {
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
