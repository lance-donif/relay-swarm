/**
 * Read-only Antigravity sidecar serving the live Relay Swarm dashboard.
 *
 * Designed to run under AGY's sidecar host:
 *   node --import <sidecar_sdk>/register_loader.js main.mjs
 *
 * Zero external dependencies. Dynamically imports `sidecar_sdk` only when
 * started as the main entrypoint so unit tests can import pure helpers safely.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  POOL_INDEX_FILENAME,
  getStorePoolBackupPath,
  getStorePoolPath,
} from '../../src/artifact-store.ts';
import { renderDashboardHtml } from '../../src/dashboard.ts';
import { createDashboardStateTracker } from '../../src/dashboard-server.ts';

export const PLUGIN_NAME = 'relay-swarm';
export const DEFAULT_POLL_INTERVAL_MS = 1500;

export const SIDECAR_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const HTML_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': SIDECAR_CSP,
};

const JSON_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};

function hasWindowsDrivePrefix(value) {
  return /^[A-Za-z]:[\\/]/.test(value);
}

function isValidAbsoluteDir(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.trim() !== raw) return false;
  if (/[\0\r\n,;]/.test(raw)) return false;
  if (/\$\{[^}]+\}/.test(raw) || /%[^%]+%/.test(raw)) return false;
  const winDrive = hasWindowsDrivePrefix(raw);
  const posixAbs = raw.startsWith('/');
  if (!winDrive && !posixAbs && !isAbsolute(raw)) return false;
  const rest = winDrive ? raw.slice(2) : raw;
  if (rest.includes(':')) return false;
  return true;
}

function pathImplFor(raw) {
  if (hasWindowsDrivePrefix(raw) || raw.includes('\\')) {
    return win32;
  }
  if (raw.startsWith('/')) {
    return posix;
  }
  return { basename, dirname, isAbsolute, join, resolve };
}

function derivePluginDataFromSidecarData(executableDataDir) {
  const pathImpl = pathImplFor(executableDataDir);
  let current = pathImpl.resolve(executableDataDir);
  for (;;) {
    if (pathImpl.basename(current).toLowerCase() === 'sidecar_data') {
      const appData = pathImpl.dirname(current);
      if (appData && appData !== current) {
        return pathImpl.join(appData, 'plugin_data', PLUGIN_NAME);
      }
      return null;
    }
    const parent = pathImpl.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Resolve the shared Relay Swarm data directory in strict priority order:
 *   1. RELAY_SWARM_DATA_DIR
 *   2. PLUGIN_DATA
 *   3. <ANTIGRAVITY_SIDECAR_APP_DATA_DIR>/plugin_data/relay-swarm
 *   4. Derived <appData>/plugin_data/relay-swarm from ANTIGRAVITY_EXECUTABLE_DATA_DIR
 *   5. <homeDir>/.relay-swarm
 *
 * Rejects blank, untrimmed, relative, unexpanded placeholder (`${...}` / `%...%`),
 * NUL/comma/semicolon, and extra-colon paths at every level.
 */
export function resolveRelayDataDir(env = process.env, homeDir = homedir()) {
  const e = env ?? {};

  for (const key of ['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']) {
    const raw = e[key];
    if (isValidAbsoluteDir(raw)) {
      return pathImplFor(raw).resolve(raw);
    }
  }

  const appDataOverride = e.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (isValidAbsoluteDir(appDataOverride)) {
    const p = pathImplFor(appDataOverride);
    return p.join(p.resolve(appDataOverride), 'plugin_data', PLUGIN_NAME);
  }

  const execDataDir = e.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (isValidAbsoluteDir(execDataDir)) {
    const derived = derivePluginDataFromSidecarData(execDataDir);
    if (derived) {
      return derived;
    }
  }

  const homePathImpl = pathImplFor(homeDir);
  return homePathImpl.join(homeDir, `.${PLUGIN_NAME}`);
}

export function resolveCoordinatorConversationId(env = process.env) {
  const raw = env?.ANTIGRAVITY_CONVERSATION_ID;
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > 128 ||
    raw.trim() !== raw ||
    raw.includes('..') ||
    /[\0\r\n]/.test(raw)
  ) {
    return undefined;
  }
  return raw;
}

function hasPersistedState(dataDir) {
  return (
    existsSync(getStorePoolPath(dataDir)) ||
    existsSync(getStorePoolBackupPath(dataDir)) ||
    existsSync(join(dataDir, POOL_INDEX_FILENAME)) ||
    existsSync(join(dataDir, 'logs'))
  );
}

export function buildHealthzPayload(tracker, fallbackDataDir) {
  tracker.refreshIfChanged();
  const activeDataDir = tracker.getActiveDataDir() ?? fallbackDataDir;
  return {
    ok: true,
    dataDirBasename: basename(activeDataDir),
    hasData: hasPersistedState(activeDataDir),
    etag: tracker.getEtag(),
    redirected: tracker.isRedirected(),
  };
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function startParentExitWatchdog(
  onParentExit,
  { parentPid = process.ppid, intervalMs = 5000, checkAlive = isPidAlive } = {},
) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1) {
    return () => {};
  }
  const timer = setInterval(() => {
    if (!checkAlive(parentPid)) {
      clearInterval(timer);
      onParentExit();
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function startRelayBoardSidecar() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const defaultDataDir = resolveRelayDataDir(process.env, homedir());
  console.log(`[relay_board] data dir: ${defaultDataDir}`);

  const tracker = createDashboardStateTracker({
    dataDir: defaultDataDir,
    isLive: true,
    connected: true,
    watchIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    coordinatorConversationId: resolveCoordinatorConversationId(process.env),
  });
  let lastLoggedActiveDir = tracker.getActiveDataDir() ?? defaultDataDir;
  if (tracker.isRedirected()) {
    console.log(`[relay_board] following active run pointer: ${lastLoggedActiveDir}`);
  }

  const syncAndLogActiveDir = () => {
    tracker.refreshIfChanged();
    const activeDir = tracker.getActiveDataDir() ?? defaultDataDir;
    const comparable = process.platform === 'win32' ? activeDir.toLowerCase() : activeDir;
    const prevComparable =
      process.platform === 'win32' ? lastLoggedActiveDir.toLowerCase() : lastLoggedActiveDir;
    if (comparable !== prevComparable) {
      lastLoggedActiveDir = activeDir;
      console.log(
        `[relay_board] active data dir switched (${tracker.isRedirected() ? 'redirected' : 'default'}): ${activeDir}`,
      );
    }
    return activeDir;
  };

  const app = new SidecarApp();

  // `/preload.js` is registered automatically by SidecarApp.run(); do not override it.
  app.page('/', () => {
    syncAndLogActiveDir();
    const html = renderDashboardHtml(tracker.getSnapshot(), {
      preloadJs: true,
      stateUrl: '/api/state',
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      cspMeta: SIDECAR_CSP,
    });
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: HTML_SECURITY_HEADERS,
    });
  });

  app.api(
    '/api/state',
    (data) => {
      syncAndLogActiveDir();
      const etag = tracker.getEtag();
      const clientEtag = typeof data?.etag === 'string' ? data.etag : '';
      if (clientEtag && clientEtag === etag) {
        return new Response(JSON.stringify({ unchanged: true, etag }), {
          contentType: 'application/json; charset=utf-8',
          headers: JSON_SECURITY_HEADERS,
        });
      }
      return new Response(
        JSON.stringify({
          ...tracker.getSnapshot(),
          etag,
        }),
        {
          contentType: 'application/json; charset=utf-8',
          headers: JSON_SECURITY_HEADERS,
        },
      );
    },
    'GET',
  );

  app.api(
    '/healthz',
    () => {
      const activeDataDir = syncAndLogActiveDir();
      const payload = {
        ok: true,
        dataDirBasename: basename(activeDataDir),
        hasData: hasPersistedState(activeDataDir),
        etag: tracker.getEtag(),
        redirected: tracker.isRedirected(),
      };
      return new Response(JSON.stringify(payload), {
        contentType: 'application/json; charset=utf-8',
        headers: JSON_SECURITY_HEADERS,
      });
    },
    'GET',
  );

  let shuttingDown = false;
  let stopParentWatchdog = () => {};
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopParentWatchdog();
    tracker.close();
    void app.close().catch(() => {}).finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.run();
  if (!shuttingDown) {
    stopParentWatchdog = startParentExitWatchdog(shutdown);
  }

  return { app, tracker, dataDir: defaultDataDir };
}

function isDirectMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const resolvedSelf = realpathSync(resolve(selfPath));
    const resolvedEntry = realpathSync(resolve(entry));
    return process.platform === 'win32'
      ? resolvedSelf.toLowerCase() === resolvedEntry.toLowerCase()
      : resolvedSelf === resolvedEntry;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  startRelayBoardSidecar().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[relay_board] fatal: ${message}`);
    process.exit(1);
  });
}
