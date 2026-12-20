import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

interface SidecarMainModule {
  DEFAULT_POLL_INTERVAL_MS: number;
  PLUGIN_NAME: string;
  SIDECAR_CSP: string;
  resolveCoordinatorConversationId: (
    env?: Record<string, string | undefined>,
  ) => string | undefined;
  resolveRelayDataDir: (
    env?: Record<string, string | undefined>,
    homeDir?: string,
  ) => string;
}

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SIDECAR_DIR = path.join(REPO_ROOT, 'sidecars', 'relay_board');
const SIDECAR_JSON_PATH = path.join(SIDECAR_DIR, 'sidecar.json');
const SIDECAR_PKG_PATH = path.join(SIDECAR_DIR, 'package.json');
const SIDECAR_MAIN_PATH = path.join(SIDECAR_DIR, 'main.mjs');

const {
  DEFAULT_POLL_INTERVAL_MS,
  PLUGIN_NAME,
  SIDECAR_CSP,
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
  const relayAbs = path.resolve('C:\\custom\\relay-data');
  const pluginAbs = path.resolve('C:\\custom\\plugin-data');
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
