/**
 * Zero-dependency loopback HTTP + SSE server and standalone HTML writer
 * for the Relay Swarm dashboard panel. Strict TypeScript, no external deps.
 */

import { randomBytes } from 'node:crypto';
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
  renderDashboardHtml,
  type RenderDashboardOptions,
} from './dashboard.ts';
import {
  buildSnapshotFromState,
  createDemoSnapshot,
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

const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'";

export interface ReadSnapshotOptions {
  title?: string;
  goal?: string;
  isLive?: boolean;
  direction?: OptimizationDirection;
  allowPeerChat?: boolean;
  useDemoIfEmpty?: boolean;
}

export interface DashboardServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
  snapshot?: DashboardSnapshot;
  title?: string;
  goal?: string;
  useDemoIfEmpty?: boolean;
  watchIntervalMs?: number;
}

export interface DashboardServerHandle {
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

function readPoolJson(dataDir: string): ArtifactPool | null {
  const poolPath = join(dataDir, 'pool.json');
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

/**
 * Reads `<dataDir>/pool.json` and JSONL audit logs via `RelayLogger`, computes
 * `ScalingMetrics`, and builds a serializable `DashboardSnapshot`.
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

  const hasArtifacts = (pool?.history?.length ?? 0) > 0;
  if (options?.useDemoIfEmpty && logs.length === 0 && !hasArtifacts) {
    return createDemoSnapshot();
  }

  return buildSnapshotFromState({
    title: options?.title,
    goal: options?.goal,
    isLive: options?.isLive,
    pool,
    logs,
    metrics,
    direction,
    allowPeerChat: options?.allowPeerChat,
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

/**
 * Starts a loopback-only HTTP server serving the live Relay Swarm dashboard,
 * JSON state endpoint (`/api/state`), and SSE update stream (`/api/stream`).
 */
export async function startDashboardServer(
  options?: DashboardServerOptions,
): Promise<DashboardServerHandle> {
  const host = options?.host ?? DEFAULT_HOST;
  const requestedPort = options?.port ?? DEFAULT_PORT;
  const watchIntervalMs = options?.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
  const dataDir = options?.dataDir ? resolve(options.dataDir) : undefined;

  const loadSnapshot = (): DashboardSnapshot => {
    if (dataDir) {
      return readSnapshotFromDataDir(dataDir, {
        title: options?.title,
        goal: options?.goal,
        isLive: true,
        useDemoIfEmpty: options?.useDemoIfEmpty,
      });
    }
    if (options?.snapshot) {
      return options.snapshot;
    }
    if (options?.useDemoIfEmpty) {
      return createDemoSnapshot();
    }
    return buildSnapshotFromState({
      title: options?.title,
      goal: options?.goal,
      isLive: true,
      pool: null,
      logs: [],
      metrics: null,
    });
  };

  let currentSnapshot: DashboardSnapshot = loadSnapshot();
  let currentJson = JSON.stringify(currentSnapshot);
  let currentSig = snapshotSignature(currentSnapshot);

  const sseClients = new Set<ServerResponse>();
  const watchers: FSWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let closingPromise: Promise<void> | null = null;
  let isClosed = false;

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

  const refreshIfChanged = (): void => {
    if (isClosed || !dataDir) return;
    let nextSnapshot: DashboardSnapshot;
    try {
      nextSnapshot = loadSnapshot();
    } catch {
      return;
    }
    const nextSig = snapshotSignature(nextSnapshot);
    if (nextSig === currentSig) return;
    currentSnapshot = nextSnapshot;
    currentJson = JSON.stringify(nextSnapshot);
    currentSig = nextSig;
    broadcastState(currentJson);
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
    if (!existsSync(targetDir)) return;
    try {
      const watcher = watch(targetDir, { persistent: false }, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : null;
        if (filter(name)) {
          scheduleRefresh();
        }
      });
      watcher.on('error', () => {
        // Ignore transient watch errors on deleted/replaced directories
      });
      watchers.push(watcher);
    } catch {
      // Fall back to polling interval if fs.watch is unavailable
    }
  };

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
    try {
      const parsedUrl = new URL(
        req.url ?? '/',
        `http://${formatHostForUrl(host)}:${requestedPort}`,
      );
      pathname = parsedUrl.pathname;
    } catch {
      pathname = req.url ?? '/';
    }

    if (pathname === '/' || pathname === '/index.html') {
      const html = renderDashboardHtml(currentSnapshot, {
        sseUrl: '/api/stream',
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
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(currentJson);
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
        res.write(`data: ${currentJson}\n\n`);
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
  const boundPort = address?.port ?? requestedPort;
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

  if (dataDir) {
    tryWatch(dataDir, (name) => name === null || name === 'pool.json' || name === 'logs');
    tryWatch(
      join(dataDir, 'logs'),
      (name) => name === null || name.endsWith('.jsonl'),
    );
    if (watchIntervalMs > 0) {
      pollTimer = setInterval(refreshIfChanged, watchIntervalMs);
      if (typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    }
  }

  const close = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    isClosed = true;

    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    watchers.length = 0;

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
