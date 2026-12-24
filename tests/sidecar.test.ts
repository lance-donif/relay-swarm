import { describe, expect, test } from './test-compat.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ACTIVE_RUN_POINTER_FILENAME,
  clearActiveRunPointer,
  createDashboardStateTracker,
  getActiveRunPointerPath,
  readActiveRunPointer,
  resolveActiveDataDir,
  writeActiveRunPointer,
} from '../src/dashboard-server.ts';
import { RelayMcpServerState } from '../src/mcp-server.ts';

interface SidecarMainModule {
  DEFAULT_POLL_INTERVAL_MS: number;
  PLUGIN_NAME: string;
  SIDECAR_CSP: string;
  buildHealthzPayload: (
    tracker: ReturnType<typeof createDashboardStateTracker>,
    fallbackDataDir: string,
  ) => {
    ok: boolean;
    dataDirBasename: string;
    hasData: boolean;
    etag: string;
    redirected: boolean;
  };
  resolveCoordinatorConversationId: (
    env?: Record<string, string | undefined>,
  ) => string | undefined;
  resolveRelayDataDir: (
    env?: Record<string, string | undefined>,
    homeDir?: string,
  ) => string;
  startParentExitWatchdog: (
    onParentExit: () => void,
    options?: { parentPid?: number; intervalMs?: number; checkAlive?: (pid: number) => boolean },
  ) => () => void;
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SIDECAR_DIR = path.join(REPO_ROOT, 'sidecars', 'relay_board');
const SIDECAR_JSON_PATH = path.join(SIDECAR_DIR, 'sidecar.json');
const SIDECAR_PKG_PATH = path.join(SIDECAR_DIR, 'package.json');
const SIDECAR_MAIN_PATH = path.join(SIDECAR_DIR, 'main.mjs');

const {
  DEFAULT_POLL_INTERVAL_MS,
  PLUGIN_NAME,
  SIDECAR_CSP,
  buildHealthzPayload,
  startParentExitWatchdog,
  resolveCoordinatorConversationId,
  resolveRelayDataDir,
} = (await import(pathToFileURL(SIDECAR_MAIN_PATH).href)) as SidecarMainModule;

describe('sidecars/relay_board manifests & security contract', () => {
  test('sidecar.json matches AGY schema and avoids unexpanded ${PLUGIN_DATA}', () => {
    const raw = fs.readFileSync(SIDECAR_JSON_PATH, 'utf8');
    expect(raw).not.toContain('${PLUGIN_DATA}');
    expect(raw).not.toContain('${');

    const manifest = JSON.parse(raw) as {
      command: string;
      args: string[];
      restart_policy: string;
      display_name: string;
      description: string;
      has_web_ui: boolean;
      agent_permissions: { allows_user_interactions: boolean };
      ui_config: {
        display_name: string;
        views: Array<{ path: string; entrypoint: string; title: string }>;
      };
    };

    expect(manifest.command).toBe('node');
    expect(manifest.args).toEqual(['main.mjs']);
    expect(manifest.restart_policy).toBe('always');
    expect(manifest.display_name).toBe('Relay Swarm');
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.has_web_ui).toBe(true);
    expect(manifest.agent_permissions).toEqual({ allows_user_interactions: false });
    expect(manifest.ui_config.views).toEqual([
      {
        path: '/',
        entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
        title: 'Relay Swarm',
      },
    ]);
  });

  test('package.json is a private zero-dependency ESM manifest', () => {
    const pkg = JSON.parse(fs.readFileSync(SIDECAR_PKG_PATH, 'utf8')) as Record<string, unknown>;
    expect(pkg.name).toBe('relay_board');
    expect(pkg.type).toBe('module');
    expect(pkg.private).toBe(true);
    expect(pkg.dependencies).toBeUndefined();
  });

  test('SIDECAR_CSP permits /preload.js while locking down dangerous directives', () => {
    expect(SIDECAR_CSP).toContain("default-src 'none'");
    expect(SIDECAR_CSP).toContain("script-src 'self' 'unsafe-inline'");
    expect(SIDECAR_CSP).toContain("style-src 'unsafe-inline'");
    expect(SIDECAR_CSP).toContain("img-src data: blob:");
    expect(SIDECAR_CSP).toContain("font-src data:");
    expect(SIDECAR_CSP).toContain("connect-src 'self'");
    expect(SIDECAR_CSP).toContain("frame-src 'none'");
    expect(SIDECAR_CSP).toContain("child-src 'none'");
    expect(SIDECAR_CSP).toContain("object-src 'none'");
    expect(SIDECAR_CSP).toContain("base-uri 'none'");
    expect(SIDECAR_CSP).toContain("form-action 'none'");
    expect(SIDECAR_CSP).not.toContain('frame-ancestors');
  });

  test('main.mjs imports safely without launching SidecarApp and keeps read-only invariants', () => {
    expect(PLUGIN_NAME).toBe('relay-swarm');
    expect(DEFAULT_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(250);

    const src = fs.readFileSync(SIDECAR_MAIN_PATH, 'utf8');
    expect(src).not.toContain('dataDir=');
    expect(src).not.toContain('data?.dataDir');
    expect(src).not.toContain('active-data-dir.json');
    expect(src).toContain('connected: true');
    expect(src).toContain('resolveCoordinatorConversationId(process.env)');
    expect(src).not.toContain('conversationId=');
    expect(src).not.toContain('data?.conversationId');
    expect(src).not.toContain('data?.coordinatorConversationId');
    expect(src).not.toContain('useDemoIfEmpty');
    expect(src).not.toMatch(/app\.(?:page|api)\(\s*['"]\/preload\.js['"]/);
  });
});

describe('resolveRelayDataDir', () => {
  const home = 'C:\\Users\\tester';
  const relayAbs = path.win32.resolve('C:\\custom\\relay-data');
  const pluginAbs = path.win32.resolve('C:\\custom\\plugin-data');
  const appDataAbs = 'C:\\Users\\tester\\.gemini\\antigravity';
  const execDataWin = 'C:\\Users\\tester\\.gemini\\antigravity\\SIDECAR_DATA\\relay-swarm\\relay_board\\data';
  const execDataPosix = '/home/tester/.gemini/antigravity/sidecar_data/relay-swarm/relay_board/data';

  test('enforces strict 5-level priority order', () => {
    // 1. RELAY_SWARM_DATA_DIR beats everything
    expect(
      resolveRelayDataDir(
        {
          RELAY_SWARM_DATA_DIR: relayAbs,
          PLUGIN_DATA: pluginAbs,
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: appDataAbs,
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataWin,
        },
        home,
      ),
    ).toBe(relayAbs);

    // 2. PLUGIN_DATA beats AGY vars
    expect(
      resolveRelayDataDir(
        {
          PLUGIN_DATA: pluginAbs,
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: appDataAbs,
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataWin,
        },
        home,
      ),
    ).toBe(pluginAbs);

    // 3. ANTIGRAVITY_SIDECAR_APP_DATA_DIR -> <appData>/plugin_data/relay-swarm
    expect(
      resolveRelayDataDir(
        {
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: appDataAbs,
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\other\\sidecar_data\\relay-swarm\\relay_board\\data',
        },
        home,
      ),
    ).toBe('C:\\Users\\tester\\.gemini\\antigravity\\plugin_data\\relay-swarm');

    // 4a. Windows ANTIGRAVITY_EXECUTABLE_DATA_DIR (case-insensitive sidecar_data)
    expect(
      resolveRelayDataDir(
        {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataWin,
        },
        home,
      ),
    ).toBe('C:\\Users\\tester\\.gemini\\antigravity\\plugin_data\\relay-swarm');

    // 4b. POSIX ANTIGRAVITY_EXECUTABLE_DATA_DIR
    expect(
      resolveRelayDataDir(
        {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataPosix,
        },
        '/home/tester',
      ),
    ).toBe('/home/tester/.gemini/antigravity/plugin_data/relay-swarm');

    // 5. Fallback to <homeDir>/.relay-swarm
    expect(resolveRelayDataDir({}, home)).toBe('C:\\Users\\tester\\.relay-swarm');
    expect(resolveRelayDataDir({}, '/home/tester')).toBe('/home/tester/.relay-swarm');
  });

  test('rejects invalid candidates at every level and falls through cleanly', () => {
    const invalidValues: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      ' C:\\padded\\path',
      'C:\\padded\\path ',
      'relative/path',
      'C:drive-relative',
      '${PLUGIN_DATA}',
      'C:\\data\\${UNEXPANDED}',
      '%APPDATA%\\relay-swarm',
      'C:\\bad\0null',
      'C:\\bad,comma',
      'C:\\bad;semi',
      'C:\\bad:colon',
      '/posix/bad:colon',
    ];

    for (const bad of invalidValues) {
      expect(
        resolveRelayDataDir(
          {
            RELAY_SWARM_DATA_DIR: bad,
            PLUGIN_DATA: bad,
            ANTIGRAVITY_SIDECAR_APP_DATA_DIR: bad,
            ANTIGRAVITY_EXECUTABLE_DATA_DIR: bad,
          },
          home,
        ),
      ).toBe('C:\\Users\\tester\\.relay-swarm');
    }

    // Valid lower-priority value still wins when higher-priority values are rejected
    expect(
      resolveRelayDataDir(
        {
          RELAY_SWARM_DATA_DIR: '${PLUGIN_DATA}',
          PLUGIN_DATA: 'C:\\bad;dir',
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/path',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataWin,
        },
        home,
      ),
    ).toBe('C:\\Users\\tester\\.gemini\\antigravity\\plugin_data\\relay-swarm');

    // Executable data dir without any sidecar_data segment falls back to home
    expect(
      resolveRelayDataDir(
        {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\tester\\other\\data',
        },
        home,
      ),
    ).toBe('C:\\Users\\tester\\.relay-swarm');
  });
});

describe('resolveCoordinatorConversationId', () => {
  test('accepts valid conversation IDs from host env only', () => {
    expect(
      resolveCoordinatorConversationId({
        ANTIGRAVITY_CONVERSATION_ID: '5c36e3ab-6dd6-4845-9376-70d29ed1b491',
      }),
    ).toBe('5c36e3ab-6dd6-4845-9376-70d29ed1b491');
    expect(
      resolveCoordinatorConversationId({
        ANTIGRAVITY_CONVERSATION_ID: 'conv_abc-123',
      }),
    ).toBe('conv_abc-123');
    expect(
      resolveCoordinatorConversationId({
        ANTIGRAVITY_CONVERSATION_ID: 'a'.repeat(128),
      }),
    ).toBe('a'.repeat(128));
  });

  test('rejects empty, untrimmed, traversal, control, and overlong IDs', () => {
    const badValues: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      ' leading',
      'trailing ',
      'bad..id',
      'bad\0id',
      'bad\nid',
      'bad\rid',
      'x'.repeat(129),
    ];
    for (const bad of badValues) {
      expect(
        resolveCoordinatorConversationId({
          ANTIGRAVITY_CONVERSATION_ID: bad,
        }),
      ).toBeUndefined();
    }
  });
});

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMinimalPool(dataDir: string, score: number, id = 'art-1'): void {
  const storeDir = path.join(dataDir, 'store');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, 'pool.json'),
    JSON.stringify({
      direction: 'max',
      topK: 2,
      bestArtifactId: id,
      topKIds: [id],
      history: [
        {
          id,
          legId: 'leg-1',
          workerId: 0,
          parentArtifactId: null,
          score,
          snapshotDir: path.join(storeDir, 'snapshots', id),
          artifactPaths: ['solution.ts'],
          fileHashes: {},
          createdAt: new Date().toISOString(),
        },
      ],
    }),
    'utf8',
  );
}

describe('custom dataDir auto-discovery (active-run.json)', () => {
  test('RelayMcpServerState writes pointer outside store/, preserves on stop, clears on return to default, and rejects NUL', async () => {
    const defaultDir = makeTempDir('rs-default-');
    const customDir = makeTempDir('rs-custom-');
    const server = new RelayMcpServerState(defaultDir);
    const pointerPath = getActiveRunPointerPath(defaultDir);

    try {
      // Redirecting to a custom dataDir writes <defaultDir>/active-run.json atomically
      await server.handleInit({
        dataDir: customDir,
        ownerConversationId: 'conv-owner-123',
        config: { evalCommand: 'node -e "console.log(JSON.stringify({score:1}))"', artifactPaths: ['a.ts'] },
      });

      expect(fs.existsSync(pointerPath)).toBe(true);
      expect(fs.existsSync(path.join(defaultDir, 'store', ACTIVE_RUN_POINTER_FILENAME))).toBe(false);
      expect(fs.readdirSync(defaultDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      const pointer = readActiveRunPointer(defaultDir);
      expect(pointer).not.toBeNull();
      expect(pointer!.version).toBe(1);
      expect(pointer!.dataDir).toBe(path.resolve(customDir));
      expect(pointer!.ownerPid).toBe(process.pid);
      expect(pointer!.ownerConversationId).toBe('conv-owner-123');

      // relay_stop keeps the pointer so the panel still shows the finished run
      server.handleStop({ reason: 'done' });
      expect(fs.existsSync(pointerPath)).toBe(true);

      // Rejects NUL bytes in dataDir without touching pointer
      await expect(server.handleInit({ dataDir: `${customDir}\0evil` })).rejects.toThrow(/NUL/i);
      expect(fs.existsSync(pointerPath)).toBe(true);

      // Calling relay_init without dataDir returns to defaultDataDir and clears active-run.json
      const resetRes = (await server.handleInit({
        config: { evalCommand: 'node -e "console.log(JSON.stringify({score:1}))"', artifactPaths: ['a.ts'] },
      })) as { dataDir: string };
      expect(path.resolve(resetRes.dataDir)).toBe(path.resolve(defaultDir));
      expect(fs.existsSync(pointerPath)).toBe(false);

      // Re-redirect, then return explicitly using defaultDir (testing case-insensitivity on Windows)
      await server.handleInit({
        dataDir: customDir,
        config: { evalCommand: 'node -e "console.log(JSON.stringify({score:1}))"', artifactPaths: ['a.ts'] },
      });
      expect(fs.existsSync(pointerPath)).toBe(true);

      const sameDefault =
        process.platform === 'win32'
          ? defaultDir.replace(/^[a-z]:/, (m) => m.toUpperCase()).replace(/\\([^\\]+)$/, (_m, seg: string) => `\\${seg.toUpperCase()}`)
          : defaultDir;
      await server.handleInit({
        dataDir: sameDefault,
        config: { evalCommand: 'node -e "console.log(JSON.stringify({score:1}))"', artifactPaths: ['a.ts'] },
      });
      expect(fs.existsSync(pointerPath)).toBe(false);
    } finally {
      server.dispose();
      fs.rmSync(defaultDir, { recursive: true, force: true });
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  test('resolveActiveDataDir validates strictly, avoids chaining, and prefers strictly newer defaultDir state', () => {
    const defaultDir = makeTempDir('rs-res-default-');
    const customA = makeTempDir('rs-res-a-');
    const customB = makeTempDir('rs-res-b-');
    const regularFile = path.join(defaultDir, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello', 'utf8');
    const pointerPath = getActiveRunPointerPath(defaultDir);

    try {
      // Missing pointer -> defaultDir
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(defaultDir),
        redirected: false,
      });

      // Malformed/invalid pointer payloads all fall back safely
      const badPayloads = [
        '',
        '{corrupt',
        '[]',
        JSON.stringify({ version: 2, dataDir: customA, updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: 'relative/dir', updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: '${PLUGIN_DATA}', updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: '%TEMP%\\rs', updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: `${customA}\0`, updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: regularFile, updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: path.join(defaultDir, 'missing-target'), updatedAt: new Date().toISOString() }),
        JSON.stringify({ version: 1, dataDir: customA, updatedAt: 'not-a-date' }),
        JSON.stringify({ version: 1, dataDir: customA, updatedAt: new Date().toISOString(), ownerPid: -1 }),
        JSON.stringify({ version: 1, dataDir: customA, updatedAt: new Date().toISOString(), ownerConversationId: 'bad..id' }),
      ];
      for (const bad of badPayloads) {
        fs.writeFileSync(pointerPath, bad, 'utf8');
        expect(resolveActiveDataDir(defaultDir)).toMatchObject({
          activeDataDir: path.resolve(defaultDir),
          redirected: false,
        });
      }

      // Oversized pointer (>64KB) rejected
      fs.writeFileSync(pointerPath, 'x'.repeat(70 * 1024), 'utf8');
      expect(readActiveRunPointer(defaultDir)).toBeNull();

      // Valid pointer to defaultDir itself counts as not redirected
      fs.writeFileSync(
        pointerPath,
        JSON.stringify({ version: 1, dataDir: defaultDir, updatedAt: new Date().toISOString() }),
        'utf8',
      );
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(defaultDir),
        redirected: false,
      });

      // Chained pointer inside customA pointing to customB is NOT followed
      writeActiveRunPointer(customA, customB);
      writeActiveRunPointer(defaultDir, customA);
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(customA),
        redirected: true,
      });

      // If defaultDir has strictly newer persisted state than pointer.updatedAt, fall back to defaultDir
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(
        pointerPath,
        JSON.stringify({ version: 1, dataDir: customA, updatedAt: pastIso }),
        'utf8',
      );
      writeMinimalPool(defaultDir, 77);
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(defaultDir),
        redirected: false,
      });

      // A fresh pointer written after defaultDir state wins again
      writeActiveRunPointer(defaultDir, customA);
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(customA),
        redirected: true,
      });

      clearActiveRunPointer(defaultDir);
      expect(resolveActiveDataDir(defaultDir)).toMatchObject({
        activeDataDir: path.resolve(defaultDir),
        redirected: false,
      });
    } finally {
      fs.rmSync(defaultDir, { recursive: true, force: true });
      fs.rmSync(customA, { recursive: true, force: true });
      fs.rmSync(customB, { recursive: true, force: true });
    }
  });

  test('createDashboardStateTracker and buildHealthzPayload follow pointer creation, target deletion/recovery, and removal', () => {
    const defaultDir = makeTempDir('rs-trk-default-');
    const customDir = makeTempDir('rs-trk-custom-');
    const tracker = createDashboardStateTracker({
      dataDir: defaultDir,
      watchIntervalMs: 0,
    });

    try {
      // Initially empty on defaultDir
      const h0 = buildHealthzPayload(tracker, defaultDir);
      expect(h0.ok).toBe(true);
      expect(h0.dataDirBasename).toBe(path.basename(defaultDir));
      expect(h0.hasData).toBe(false);
      expect(h0.redirected).toBe(false);

      // Write data in customDir + pointer in defaultDir -> switches immediately
      writeMinimalPool(customDir, 88.5, 'custom-art-1');
      writeActiveRunPointer(defaultDir, customDir);
      const h1 = buildHealthzPayload(tracker, defaultDir);
      expect(h1.dataDirBasename).toBe(path.basename(customDir));
      expect(h1.hasData).toBe(true);
      expect(h1.redirected).toBe(true);
      expect(tracker.getSnapshot().bestScore).toBe(88.5);

      // Delete customDir -> falls back safely to defaultDir
      fs.rmSync(customDir, { recursive: true, force: true });
      const h2 = buildHealthzPayload(tracker, defaultDir);
      expect(h2.dataDirBasename).toBe(path.basename(defaultDir));
      expect(h2.hasData).toBe(false);
      expect(h2.redirected).toBe(false);
      expect(tracker.getSnapshot().bestScore).toBeUndefined();

      // Re-create customDir with new data -> automatically recovers redirection
      writeMinimalPool(customDir, 99.1, 'custom-art-2');
      const h3 = buildHealthzPayload(tracker, defaultDir);
      expect(h3.dataDirBasename).toBe(path.basename(customDir));
      expect(h3.hasData).toBe(true);
      expect(h3.redirected).toBe(true);
      expect(tracker.getSnapshot().bestScore).toBe(99.1);

      // Remove pointer -> returns to defaultDir
      clearActiveRunPointer(defaultDir);
      const h4 = buildHealthzPayload(tracker, defaultDir);
      expect(h4.dataDirBasename).toBe(path.basename(defaultDir));
      expect(h4.hasData).toBe(false);
      expect(h4.redirected).toBe(false);
    } finally {
      tracker.close();
      fs.rmSync(defaultDir, { recursive: true, force: true });
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  test('startParentExitWatchdog invokes shutdown once when parent PID exits', async () => {
    let alive = true;
    let exitCalls = 0;
    const stop = startParentExitWatchdog(
      () => {
        exitCalls += 1;
      },
      {
        parentPid: 999999,
        intervalMs: 15,
        checkAlive: () => alive,
      },
    );
    try {
      await new Promise((r) => setTimeout(r, 40));
      expect(exitCalls).toBe(0);
      alive = false;
      await new Promise((r) => setTimeout(r, 60));
      expect(exitCalls).toBe(1);
    } finally {
      stop();
    }
  });
});
