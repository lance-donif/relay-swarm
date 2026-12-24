import { afterEach, describe, expect, runSync, test, which } from './test-compat.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  MCP_SERVER_VERSION,
  STRUCTURAL_DIFF_LINE_THRESHOLD,
  isDirectEntrypoint,
  isStructuralDiffLineCount,
  resolveDataDir,
  sameEntryPath,
} from '../src/mcp-server.ts';
import { ArtifactStore } from '../src/artifact-store.ts';
import { RelayLogger } from '../src/logger.ts';
import { RelaySwarmScheduler } from '../src/scheduler.ts';
import {
  getShellLaunchSpec,
  resolveEvalTempBase,
  runIsolatedEval,
} from '../src/evaluator.ts';
import { assertProperty } from './pbt-harness.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'src', 'mcp-server.ts');
const CODEX_MCP_LAUNCHER = path.join(PLUGIN_ROOT, 'scripts', 'codex-mcp.mjs');
const PBT_SEED = 0x5eeda11;
const ALLOWED_CATEGORIES = [
  'Productivity',
  'Creativity',
  'Developer Tools',
  'Business & Operations',
  'Data & Analytics',
  'Communication',
  'Education & Research',
  'Security',
  'Finance',
  'Healthcare',
  'Travel',
  'Entertainment',
  'Other',
];
const EXPECTED_MCP_TOOLS = [
  'relay_commit_leg',
  'relay_configure',
  'relay_get_logs',
  'relay_init',
  'relay_next_leg_spec',
  'relay_panel',
  'relay_report',
  'relay_status',
  'relay_stop',
];

type JsonObject = Record<string, any>;

const tempDirsToClean: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

function forceCleanupDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      fs.chmodSync(dir, 0o755);
      for (const entry of fs.readdirSync(dir)) {
        forceCleanupDir(path.join(dir, entry));
      }
    } else if (stat.isFile()) {
      fs.chmodSync(dir, 0o644);
    }
  } catch {
    // Best-effort permission reset before recursive cleanup.
  }
}

afterEach(() => {
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!;
    try {
      forceCleanupDir(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function readJsonFile(absolutePath: string): JsonObject {
  return JSON.parse(fs.readFileSync(absolutePath, 'utf8')) as JsonObject;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveContainedRef(root: string, ref: string): string {
  expect(typeof ref).toBe('string');
  expect(ref.startsWith('./')).toBe(true);
  const resolved = path.resolve(root, ref);
  expect(isPathInside(root, resolved)).toBe(true);
  return resolved;
}

function readChildEnvironment(overrides: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'RELAY_SWARM_DATA_DIR' || upper === 'PLUGIN_DATA') {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

interface McpSession {
  child: ChildProcessWithoutNullStreams;
  request(method: string, params?: Record<string, unknown>): Promise<JsonObject>;
  notify(method: string, params?: Record<string, unknown>): void;
  stderrText(): string;
  nonJsonLines: string[];
  close(): Promise<number | null>;
}

function spawnMcpSession(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
): McpSession {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {
    // The server may close before a late write; request timeouts report the real failure.
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (err: Error) => void }>();
  const nonJsonLines: string[] = [];
  let closed = false;
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as JsonObject;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!;
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    } catch {
      nonJsonLines.push(trimmed);
    }
  });

  child.on('error', (err) => {
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`Failed to spawn ${command}: ${err.message}; stderr=${stderrBuf}`));
    }
    pending.clear();
  });

  child.on('close', (code, signal) => {
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(
        new Error(
          `MCP server exited before responding (code=${code}, signal=${signal}). stderr=${stderrBuf}`,
        ),
      );
    }
    pending.clear();
  });

  return {
    child,
    nonJsonLines,
    stderrText: () => stderrBuf,
    notify(method, params) {
      if (closed) throw new Error(`Cannot send notification ${method}: server already closed`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
    },
    request(method, params) {
      if (closed) {
        return Promise.reject(new Error(`Cannot send ${method}: server already closed. stderr=${stderrBuf}`));
      }
      const id = nextId++;
      return new Promise<JsonObject>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new Error(`Timed out waiting for MCP response to ${method} (id=${id}). stderr=${stderrBuf}`),
          );
        }, 15_000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        const payload: JsonObject = { jsonrpc: '2.0', id, method };
        if (params !== undefined) payload.params = params;
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });
    },
    async close() {
      if (closed) return child.exitCode;
      rl.close();
      child.stdin.end();
      return await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve(null);
        }, 5_000);
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    },
  };
}

async function initializeMcp(
  session: McpSession,
): Promise<{ initResult: JsonObject; tools: string[] }> {
  const initResponse = await session.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'relay-swarm-codex-test', version: '0.1.0' },
  });
  expect(initResponse.error).toBeUndefined();
  const initResult = initResponse.result as JsonObject;
  expect(initResult.protocolVersion).toBe('2024-11-05');
  expect(initResult.serverInfo).toEqual({
    name: 'relay-swarm',
    version: MCP_SERVER_VERSION,
  });
  expect(initResult.capabilities).toEqual({ tools: {} });

  session.notify('notifications/initialized');
  const listResponse = await session.request('tools/list');
  expect(listResponse.error).toBeUndefined();
  const tools = ((listResponse.result as JsonObject).tools as JsonObject[]).map((tool) => tool.name as string);
  expect([...tools].sort()).toEqual([...EXPECTED_MCP_TOOLS].sort());
  return { initResult, tools };
}

function parseToolPayload(response: JsonObject): JsonObject {
  expect(response.jsonrpc).toBe('2.0');
  expect(response.error).toBeUndefined();
  const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0]!.text) as JsonObject;
}

async function callTool(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonObject> {
  return parseToolPayload(await session.request('tools/call', { name, arguments: args }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen >= 0) {
        const state = stat.slice(closeParen + 1).trimStart()[0];
        if (state === 'Z') return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function readPid(pathToPid: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pathToPid, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function killPidsBestEffort(pids: Array<number | null>): Promise<void> {
  for (const pid of pids) {
    if (pid === null || !isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited.
    }
  }
  await sleep(120);
}

async function waitForFiles(paths: string[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (paths.every((p) => fs.existsSync(p))) return true;
    await sleep(30);
  }
  return paths.every((p) => fs.existsSync(p));
}

function getNodeTypeScriptArgs(): { node: string; args: string[] } | null {
  const node = which('node');
  if (!node) return null;
  try {
    const version = runSync([node, '-p', 'process.versions.node']).stdout.toString().trim();
    const [majorStr, minorStr] = version.split('.');
    const major = Number(majorStr);
    const minor = Number(minorStr);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
    if (major >= 24) return { node, args: [SERVER_ENTRY] };
    if (major === 23 && minor >= 6) return { node, args: [SERVER_ENTRY] };
    if ((major === 22 && minor >= 6) || major === 23) {
      return { node, args: ['--experimental-strip-types', SERVER_ENTRY] };
    }
  } catch {
    return null;
  }
  return null;
}

describe('Codex plugin contract', () => {
  test('preserves the Antigravity root manifest and MCP config with cross-platform node launcher', () => {
    const rootManifest = readJsonFile(path.join(PLUGIN_ROOT, 'plugin.json'));
    expect(rootManifest.$schema).toBeUndefined();
    expect(rootManifest.license).toBeUndefined();
    expect(rootManifest.keywords).toBeUndefined();
    expect(rootManifest.name).toBe('relay-swarm');
    expect(rootManifest.displayName).toBe('Relay Swarm');
    expect(rootManifest.logo).toBe('assets/logo.svg');
    expect(Array.isArray(rootManifest.suggestedPrompts)).toBe(true);
    expect(rootManifest.suggestedPrompts.length).toBeGreaterThan(0);

    const mcpConfig = readJsonFile(path.join(PLUGIN_ROOT, 'mcp_config.json'));
    const relayServer = mcpConfig.mcpServers.relay_swarm;
    expect(relayServer.command).toBe('node');
    expect(relayServer.args).toEqual(['${PLUGIN_ROOT}/scripts/run-mcp.mjs']);
    expect(relayServer.env.RELAY_SWARM_DATA_DIR).toBe('${PLUGIN_DATA}');
  });

  test('declares a complete Codex manifest with consistent identity, metadata, and contained references', () => {
    const packageJson = readJsonFile(path.join(PLUGIN_ROOT, 'package.json'));
    const rootManifest = readJsonFile(path.join(PLUGIN_ROOT, 'plugin.json'));
    const manifestPath = path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json');
    const manifest = readJsonFile(manifestPath);
    const rootStat = fs.lstatSync(path.join(PLUGIN_ROOT, 'plugin.json'));
    const manifestStat = fs.lstatSync(manifestPath);

    expect(rootStat.isFile()).toBe(true);
    expect(manifestStat.isFile()).toBe(true);
    expect(manifestStat.isSymbolicLink()).toBe(false);
    expect(manifest.$schema).toBeUndefined();
    expect(manifest.name).toBe('relay-swarm');
    expect(manifest.name).toBe(rootManifest.name);
    expect(manifest.name).toBe(packageJson.name);
    expect(manifest.version).toBe(packageJson.version);
    expect(manifest.version).toBe(rootManifest.version);
    expect(manifest.version).toBe(MCP_SERVER_VERSION);
    expect(typeof manifest.description).toBe('string');
    expect(manifest.description.length).toBeGreaterThan(20);
    expect(manifest.author?.name).toBeTruthy();
    expect(manifest.homepage).toMatch(/^https:\/\//);
    expect(manifest.repository).toMatch(/^https:\/\//);
    expect(manifest.license).toBe('MIT');
    expect(Array.isArray(manifest.keywords)).toBe(true);
    expect(manifest.keywords).toContain('multi-agent');
    expect(manifest.hooks).toBe('./hooks/hooks.json');
    expect(manifest.apps).toBeUndefined();
    const hooksPath = resolveContainedRef(PLUGIN_ROOT, manifest.hooks);
    expect(hooksPath).toBe(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'));
    expect(fs.statSync(hooksPath).isFile()).toBe(true);

    const skillsDir = resolveContainedRef(PLUGIN_ROOT, manifest.skills);
    expect(fs.statSync(skillsDir).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'relay-swarm', 'SKILL.md'))).toBe(true);

    const mcpPath = resolveContainedRef(PLUGIN_ROOT, manifest.mcpServers);
    expect(mcpPath).toBe(path.join(PLUGIN_ROOT, '.mcp.json'));
    expect(fs.statSync(mcpPath).isFile()).toBe(true);

    const ui = manifest.interface;
    expect(ui?.displayName).toBe('Relay Swarm');
    expect(typeof ui?.shortDescription).toBe('string');
    expect(ui.shortDescription.length).toBeGreaterThan(0);
    expect(ui.shortDescription.length).toBeLessThanOrEqual(30);
    expect(ui.shortDescription.includes('\n')).toBe(false);
    expect(typeof ui.longDescription).toBe('string');
    expect(ui.longDescription.length).toBeGreaterThan(40);
    expect(ui.longDescription.length).toBeLessThanOrEqual(4000);
    expect(ui.developerName).toBeTruthy();
    expect(ALLOWED_CATEGORIES).toContain(ui.category);
    expect(Array.isArray(ui.capabilities)).toBe(true);
    expect(ui.capabilities.length).toBeGreaterThan(0);
    expect(ui.capabilities.length).toBeLessThanOrEqual(20);
    expect(ui.capabilities.every((item: unknown) => typeof item === 'string' && item.trim().length > 0)).toBe(true);
    expect(Array.isArray(ui.defaultPrompt)).toBe(true);
    expect(ui.defaultPrompt.length).toBeGreaterThanOrEqual(1);
    expect(ui.defaultPrompt.length).toBeLessThanOrEqual(3);
    expect(ui.defaultPrompt.every((item: unknown) => typeof item === 'string' && item.trim().length > 0)).toBe(true);
    expect(ui.defaultPrompt.every((item: string) => item.includes('$relay-swarm:relay-swarm'))).toBe(true);

    for (const assetRef of [ui.composerIcon, ui.logo]) {
      const assetPath = resolveContainedRef(PLUGIN_ROOT, assetRef);
      expect(fs.statSync(assetPath).isFile()).toBe(true);
    }
  });

  test('preserves Codex manifest fallback precedence and exposes the repo root in the marketplace', () => {
    const rootManifest = readJsonFile(path.join(PLUGIN_ROOT, 'plugin.json'));
    expect(rootManifest.$schema).toBeUndefined();

    const codexManifest = readJsonFile(path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'));
    const marketplacePath = path.join(PLUGIN_ROOT, '.agents', 'plugins', 'marketplace.json');
    expect(path.relative(PLUGIN_ROOT, marketplacePath).replaceAll('\\', '/')).toBe(
      '.agents/plugins/marketplace.json',
    );
    expect(fs.lstatSync(marketplacePath).isSymbolicLink()).toBe(false);

    const marketplace = readJsonFile(marketplacePath);
    expect(marketplace.name).toBe('relay-swarm');
    expect(marketplace.interface?.displayName).toBeTruthy();
    expect(Array.isArray(marketplace.plugins)).toBe(true);
    expect(marketplace.plugins).toHaveLength(1);

    const entry = marketplace.plugins[0];
    expect(entry.name).toBe(codexManifest.name);
    expect(entry.source).toEqual({ source: 'local', path: './' });
    expect(path.resolve(PLUGIN_ROOT, entry.source.path)).toBe(path.resolve(PLUGIN_ROOT));
    expect(entry.policy).toEqual({ installation: 'AVAILABLE', authentication: 'ON_INSTALL' });
    expect(entry.category).toBe(codexManifest.interface.category);
  });

  test('uses a cross-platform Node stdio MCP launcher without unexpanded legacy placeholders', () => {
    const codexManifest = readJsonFile(path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'));
    const mcpConfig = readJsonFile(path.join(PLUGIN_ROOT, '.mcp.json'));
    const server = mcpConfig.mcpServers.relay_swarm;

    expect(Object.keys(mcpConfig.mcpServers)).toEqual(['relay_swarm']);
    expect(server.command).toBe('node');
    expect(server.command.toLowerCase()).not.toMatch(/^(bash|sh|cmd|powershell|pwsh)(\.exe)?$/);
    expect(server.args).toEqual(['./scripts/codex-mcp.mjs']);
    expect(server.args.join(' ')).not.toMatch(/\b(bash|sh|cmd|powershell|pwsh)\b/i);
    expect(server.cwd).toBe('.');
    expect(path.resolve(PLUGIN_ROOT, server.cwd)).toBe(path.resolve(PLUGIN_ROOT));
    expect(fs.statSync(path.resolve(PLUGIN_ROOT, server.args[0])).isFile()).toBe(true);
    expect(path.resolve(PLUGIN_ROOT, server.args[0])).toBe(path.resolve(CODEX_MCP_LAUNCHER));
    expect(server.env).toBeUndefined();
    expect(server.env_vars).toEqual(['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']);
    expect(JSON.stringify(server)).not.toContain('${');
    expect(resolveContainedRef(PLUGIN_ROOT, codexManifest.mcpServers)).toBe(path.join(PLUGIN_ROOT, '.mcp.json'));
  });
});

describe('Codex MCP server integration', () => {
  test('initializes, lists all 9 tools, and prefers RELAY_SWARM_DATA_DIR over PLUGIN_DATA', async () => {
    const base = createTempDir('rs-codex-data-priority-');
    const relayDir = path.join(base, 'relay-data');
    const pluginDataDir = path.join(base, 'plugin-data');
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({
        RELAY_SWARM_DATA_DIR: relayDir,
        PLUGIN_DATA: pluginDataDir,
      }),
    });

    try {
      await initializeMcp(session);
      const status = parseToolPayload(
        await session.request('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(path.resolve(status.dataDir as string)).toBe(path.resolve(relayDir));
      expect(fs.existsSync(relayDir)).toBe(true);
      expect(fs.existsSync(pluginDataDir)).toBe(false);
      expect(session.nonJsonLines).toEqual([]);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('falls back to PLUGIN_DATA when RELAY_SWARM_DATA_DIR is absent', async () => {
    const base = createTempDir('rs-codex-plugin-data-');
    const pluginDataDir = path.join(base, 'plugin-data');
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ PLUGIN_DATA: pluginDataDir }),
    });

    try {
      await initializeMcp(session);
      const status = parseToolPayload(
        await session.request('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(path.resolve(status.dataDir as string)).toBe(path.resolve(pluginDataDir));
      expect(fs.existsSync(pluginDataDir)).toBe(true);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('falls back to <home>/.relay-swarm when both host data variables are absent', async () => {
    const fakeHome = createTempDir('rs-codex-fake-home-');
    const expectedDir = path.join(fakeHome, '.relay-swarm');
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        HOMEDRIVE: undefined,
        HOMEPATH: undefined,
      }),
    });

    try {
      await initializeMcp(session);
      const status = parseToolPayload(
        await session.request('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(path.resolve(status.dataDir as string)).toBe(path.resolve(expectedDir));
      expect(fs.existsSync(expectedDir)).toBe(true);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('runs as a direct entrypoint under Bun from a foreign working directory', async () => {
    const foreignCwd = createTempDir('rs-codex-foreign-cwd-');
    const bunDataDir = path.join(foreignCwd, 'bun-data');
    const bunSession = spawnMcpSession(process.execPath, [SERVER_ENTRY], {
      cwd: foreignCwd,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: bunDataDir }),
    });
    try {
      await initializeMcp(bunSession);
      const status = await callTool(bunSession, 'relay_status', {});
      expect(path.resolve(status.dataDir as string)).toBe(path.resolve(bunDataDir));
    } finally {
      expect(await bunSession.close()).toBe(0);
    }
  });

  test(
    'runs as a direct entrypoint under Node from a foreign working directory (required, never silently skipped)',
    async () => {
      const runtime = getNodeTypeScriptArgs();
      expect(runtime).not.toBeNull();
      if (!runtime) throw new Error('Node.js >= 22.6 is required for this explicit Codex validation test.');
      const foreignCwd = createTempDir('rs-codex-foreign-node-cwd-');
      const nodeDataDir = path.join(foreignCwd, 'node-data');
      const nodeSession = spawnMcpSession(runtime.node, runtime.args, {
        cwd: foreignCwd,
        env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: nodeDataDir }),
      });
      try {
        await initializeMcp(nodeSession);
        const status = await callTool(nodeSession, 'relay_status', {});
        expect(path.resolve(status.dataDir as string)).toBe(path.resolve(nodeDataDir));
      } finally {
        expect(await nodeSession.close()).toBe(0);
      }
    },
  );

  test('derives the legacy Codex plugin data directory only from the canonical cache layout', async () => {
    const moduleUrl = new URL('../scripts/codex-mcp.mjs', import.meta.url).href;
    const launcher = (await import(moduleUrl)) as { deriveCodexPluginDataDir(root: string): string | null };
    const codexHome = path.join(createTempDir('rs-codex-home-derive-'), 'isolated-home');
    const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'relay-swarm', 'relay-swarm', '0.1.0');
    expect(launcher.deriveCodexPluginDataDir(pluginRoot)).toBe(
      path.join(codexHome, 'plugins', 'data', 'relay-swarm-relay-swarm'),
    );
    expect(launcher.deriveCodexPluginDataDir(PLUGIN_ROOT)).toBeNull();
    expect(launcher.deriveCodexPluginDataDir(path.join(codexHome, 'plugins', 'other', 'relay-swarm', 'relay-swarm', '0.1.0'))).toBeNull();

    const dirtyEnv: Record<string, string | undefined> = {
      RELAY_SWARM_DATA_DIR: '%PLUGIN_DATA%',
      PLUGIN_DATA: '${PLUGIN_DATA}',
      OTHER: 'keep-me',
    };
    (launcher as unknown as { sanitizeDataDirEnv: (e: Record<string, string | undefined>) => void }).sanitizeDataDirEnv(dirtyEnv);
    expect(dirtyEnv.RELAY_SWARM_DATA_DIR).toBeUndefined();
    expect(dirtyEnv.PLUGIN_DATA).toBeUndefined();
    expect(dirtyEnv.OTHER).toBe('keep-me');
  });
});

describe('Cross-platform Windows evaluation and default stall judge', () => {
  const validVerdicts = [
    'continue',
    'stall_micro_tuning',
    'stall_plateau',
    'budget_exhausted',
  ];

  function expectValidJudgeDecision(payload: JsonObject): JsonObject {
    const decision = payload.judgeDecision as JsonObject | null;
    expect(decision).not.toBeNull();
    expect(typeof decision!.verdict).toBe('string');
    expect(validVerdicts).toContain(decision!.verdict);
    expect(typeof decision!.reason).toBe('string');
    expect(decision!.reason.length).toBeGreaterThan(0);
    expect(typeof decision!.confidence).toBe('number');
    expect(Number.isFinite(decision!.confidence)).toBe(true);
    expect(typeof decision!.shouldWipe).toBe('boolean');
    expect((payload.entry as JsonObject).judgeDecision).toEqual(decision);
    return decision!;
  }

  function parseToolError(response: JsonObject): string {
    expect(response.jsonrpc).toBe('2.0');
    expect(response.error).toBeUndefined();
    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0]!.text) as { error?: string };
    expect(typeof payload.error).toBe('string');
    return payload.error!;
  }

  function platformEvalCommand(scoreExpression: string): string {
    const separator = process.platform === 'win32' ? '&' : '&&';
    return `echo first ${separator} node -e "const fs=require('fs'); const s=Number(fs.readFileSync('score.txt','utf8').trim()); console.log('quoted & spaced'); console.log('cwd=' + process.cwd()); console.log('SCORE=' + (${scoreExpression}));"`;
  }

  test('selects native shell launch specs and creates the OS temp base', () => {
    const command = 'echo "a & b"';
    expect(getShellLaunchSpec(command, 'win32')).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', '"echo "a & b""'],
      detached: false,
      windowsVerbatimArguments: true,
    });
    expect(getShellLaunchSpec(command, 'linux')).toEqual({
      command: 'sh',
      args: ['-c', command],
      detached: true,
    });

    const nested = path.join(createTempDir('rs-eval-tmp-root-'), 'not-yet-created', 'tmp');
    expect(fs.existsSync(nested)).toBe(false);
    expect(resolveEvalTempBase({ TMPDIR: nested })).toBe(path.resolve(nested));
    expect(fs.existsSync(nested)).toBe(true);

    const fallback = resolveEvalTempBase({});
    expect(fallback).toBe(path.resolve(os.tmpdir()));
    if (process.platform === 'win32') {
      expect(fallback.toLowerCase()).not.toBe(path.resolve('/tmp').toLowerCase());
    }
  });

  test('runs relay_init -> relay_next_leg_spec -> relay_commit_leg through the host shell with promotion and default judge', async () => {
    const dataDir = createTempDir('rs-codex-e2e-data-');
    const seedDir = createTempDir('rs-codex-e2e-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');
    const evalCommand = platformEvalCommand('s * 2 - 42.5');
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: dataDir }),
    });

    try {
      await initializeMcp(session);
      const initialized = await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        architectureTag: 'seed',
        config: {
          evalCommand,
          artifactPaths: ['score.txt'],
          direction: 'max',
          concurrency: 1,
          allow_peer_chat: false,
          legBudgetUsd: 5,
          globalBudgetUsd: 20,
          maxTotalLegs: 5,
          legTimeoutMs: 5_000,
        },
      });
      expect(initialized.initialized).toBe(true);

      const leg = await callTool(session, 'relay_next_leg_spec', { workerId: 1 });
      const legId = leg.legId as string;
      const workspaceDir = leg.workspaceDir as string;
      expect(typeof legId).toBe('string');
      expect(fs.existsSync(workspaceDir)).toBe(true);
      fs.writeFileSync(path.join(workspaceDir, 'score.txt'), '42.5\n', 'utf8');

      // Exercise the normal Skill path: only legId is supplied; the server auto-derives judge observations.
      const commit = await callTool(session, 'relay_commit_leg', { legId });
      const entry = commit.entry as JsonObject;
      const evalResult = entry.evalResult as JsonObject;
      expect(evalResult.exitCode).toBe(0);
      expect(evalResult.score).toBe(42.5);
      expect(evalResult.error).toBeUndefined();
      expect(entry.finalScore).toBe(42.5);
      expect(entry.improved).toBe(true);
      expect(entry.status).toBe('completed');
      expect(commit.publishedArtifact).not.toBeNull();
      expect((commit.publishedArtifact as JsonObject).score).toBe(42.5);
      expect(fs.existsSync(workspaceDir)).toBe(false);

      const judgeDecision = expectValidJudgeDecision(commit);
      expect(judgeDecision.shouldWipe).toBe(false);

      const rawOutput = evalResult.rawOutput as string;
      expect(rawOutput).toContain('quoted & spaced');
      const cwdLine = rawOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith('cwd='));
      expect(cwdLine).toBeDefined();
      const evaluatedCwd = cwdLine!.slice('cwd='.length);
      expect(isPathInside(os.tmpdir(), evaluatedCwd)).toBe(true);
      if (process.platform === 'win32') {
        expect(path.resolve(evaluatedCwd).toLowerCase()).not.toBe(
          path.resolve('/tmp').toLowerCase(),
        );
      }
      expect(session.nonJsonLines).toEqual([]);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('classifies single-line tweaks as non-structural while larger rewrites remain structural', () => {
    expect(STRUCTURAL_DIFF_LINE_THRESHOLD).toBe(4);
    for (const lines of [0, 1, 2, 3]) {
      expect(isStructuralDiffLineCount(lines)).toBe(false);
    }
    for (const lines of [4, 6, 12]) {
      expect(isStructuralDiffLineCount(lines)).toBe(true);
    }
    expect(isStructuralDiffLineCount(Number.NaN)).toBe(false);
  });

  test('auto-derived judge stalls repeated single-line parameter tweaks as stall_micro_tuning', async () => {
    const dataDir = createTempDir('rs-codex-judge-micro-');
    const seedDir = createTempDir('rs-codex-judge-micro-seed-');
    const seedContent = 'const params = {\n  learningRate: 0.10,\n  momentum: 0.90,\n};\n';
    fs.writeFileSync(path.join(seedDir, 'params.txt'), seedContent, 'utf8');
    const evalCommand =
      'node -e "const fs=require(\'fs\');const t=fs.readFileSync(\'params.txt\',\'utf8\');console.log(\'SCORE=\' + (/learningRate: [0-9.]+/.test(t) ? 10 : 0));"';
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: dataDir }),
    });

    try {
      await initializeMcp(session);
      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand,
          artifactPaths: ['params.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 5_000,
        },
      });

      for (let step = 1; step <= 3; step++) {
        const leg = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
        const tweaked = `const params = {\n  learningRate: 0.${10 + step},\n  momentum: 0.90,\n};\n`;
        fs.writeFileSync(path.join(leg.workspaceDir as string, 'params.txt'), tweaked, 'utf8');
        const commit = await callTool(session, 'relay_commit_leg', { legId: leg.legId });
        const entry = commit.entry as JsonObject;
        expect(entry.diffSummary).toContain('(+1/-1 lines');
        expect((entry.evalResult as JsonObject).score).toBe(10);
        expect(commit.publishedArtifact).toBeNull();
        const decision = expectValidJudgeDecision(commit);

        // buildAutoJudgeObservations retains the verified baseline:
        // step 1 -> [baseline, leg1] (2 obs < minObservations=3) -> continue
        // step 2 -> [baseline, leg1, leg2] (3 obs) -> stall_micro_tuning (wiped)
        // step 3 -> [baseline, leg1, leg3] (3 obs; wiped leg2 skipped) -> stall_micro_tuning
        if (step < 2) {
          expect(decision.verdict).toBe('continue');
          expect(decision.shouldWipe).toBe(false);
          expect(entry.status).toBe('completed');
        } else {
          expect(decision.verdict).toBe('stall_micro_tuning');
          expect(decision.shouldWipe).toBe(true);
          expect(entry.wiped).toBe(true);
          expect(entry.status).toBe('aborted');
          expect(entry.improved).toBe(false);
        }
      }
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('validates explicit observations and honors a valid explicit trajectory', async () => {
    const dataDir = createTempDir('rs-codex-explicit-obs-');
    const seedDir = createTempDir('rs-codex-explicit-obs-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');
    const evalCommand =
      'node -e "const fs=require(\'fs\'); const s=Number(fs.readFileSync(\'score.txt\',\'utf8\').trim()); console.log(\'SCORE=\' + s);"';
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: dataDir }),
    });

    try {
      await initializeMcp(session);
      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand,
          artifactPaths: ['score.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 5_000,
        },
      });
      const leg = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      const legId = leg.legId as string;
      const workspaceDir = leg.workspaceDir as string;
      fs.writeFileSync(path.join(workspaceDir, 'score.txt'), '42.5\n', 'utf8');

      const badShape = await session.request('tools/call', {
        name: 'relay_commit_leg',
        arguments: { legId, observations: { step: 0 } },
      });
      expect(parseToolError(badShape)).toContain('expected an array');

      const badField = await session.request('tools/call', {
        name: 'relay_commit_leg',
        arguments: {
          legId,
          observations: [
            {
              step: 0,
              score: 'not-a-number',
              diffLines: 1,
              isStructuralChange: false,
              actionSummary: 'broken',
            },
          ],
        },
      });
      expect(parseToolError(badField)).toContain('observations[0].score');
      expect(fs.existsSync(workspaceDir)).toBe(true);

      // Three explicit micro-tuning observations prove the supplied trajectory is honored (auto history would not exist yet).
      const commit = await callTool(session, 'relay_commit_leg', {
        legId,
        observations: [
          { step: 0, score: 42.5, diffLines: 1, isStructuralChange: false, actionSummary: 'micro 0' },
          { step: 1, score: 42.5, diffLines: 1, isStructuralChange: false, actionSummary: 'micro 1' },
          { step: 2, score: 42.5, diffLines: 1, isStructuralChange: false, actionSummary: 'micro 2' },
        ],
      });
      const decision = expectValidJudgeDecision(commit);
      expect(decision.verdict).toBe('stall_micro_tuning');
      expect(decision.shouldWipe).toBe(true);
      expect(commit.publishedArtifact).toBeNull();
      expect((commit.entry as JsonObject).wiped).toBe(true);
      expect(fs.existsSync(workspaceDir)).toBe(false);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('returns a timed-out evaluation as failed without fabricating a stall observation or promoting', async () => {
    const dataDir = createTempDir('rs-codex-eval-timeout-');
    const seedDir = createTempDir('rs-codex-eval-timeout-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: dataDir }),
    });

    try {
      await initializeMcp(session);
      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: 'node -e "setInterval(() => {}, 1000)"',
          artifactPaths: ['score.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 400,
        },
      });
      const leg = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      fs.writeFileSync(path.join(leg.workspaceDir as string, 'score.txt'), '42.5\n', 'utf8');
      const started = Date.now();
      const commit = await callTool(session, 'relay_commit_leg', { legId: leg.legId });
      expect(Date.now() - started).toBeLessThan(5_000);

      const entry = commit.entry as JsonObject;
      const evalResult = entry.evalResult as JsonObject;
      expect(evalResult.exitCode).not.toBe(0);
      expect(evalResult.score).toBeNull();
      expect(String(evalResult.error)).toMatch(/timed out after 400ms/i);
      expect(entry.finalScore).toBeNull();
      expect(entry.status).toBe('failed');
      expect(entry.wiped).toBe(false);
      expect(entry.improved).toBe(false);
      expect(entry.judgeDecision).toBeNull();
      expect(commit.judgeDecision).toBeNull();
      expect(commit.publishedArtifact).toBeNull();
      expect(fs.existsSync(path.join(dataDir, 'active-legs.json'))).toBe(false);
      expect(fs.existsSync(leg.workspaceDir as string)).toBe(false);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });

  test('consecutive failed and timed-out evaluations stay failed, never aborted, and do not poison auto judge history', async () => {
    const dataDir = createTempDir('rs-codex-consecutive-failures-');
    const seedDir = createTempDir('rs-codex-consecutive-failures-seed-');
    fs.writeFileSync(path.join(seedDir, 'mode.txt'), 'ok\n', 'utf8');
    const evalCommand =
      'node -e "const fs=require(\'fs\');const m=fs.readFileSync(\'mode.txt\',\'utf8\').trim();if(m===\'exit\')process.exit(7);if(m===\'timeout\'){setInterval(()=>{},1000);}else{console.log(\'SCORE=55\');}"';
    const session = spawnMcpSession(process.execPath, ['./src/mcp-server.ts'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ RELAY_SWARM_DATA_DIR: dataDir }),
    });

    try {
      await initializeMcp(session);
      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand,
          artifactPaths: ['mode.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 1_500,
        },
      });

      const leg1 = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      fs.writeFileSync(path.join(leg1.workspaceDir as string, 'mode.txt'), 'exit\n', 'utf8');
      const commit1 = await callTool(session, 'relay_commit_leg', { legId: leg1.legId });
      const entry1 = commit1.entry as JsonObject;
      expect((entry1.evalResult as JsonObject).exitCode).toBe(7);
      expect(entry1.status).toBe('failed');
      expect(entry1.wiped).toBe(false);
      expect(entry1.judgeDecision).toBeNull();
      expect(commit1.judgeDecision).toBeNull();
      expect(commit1.publishedArtifact).toBeNull();
      expect(fs.existsSync(path.join(dataDir, 'active-legs.json'))).toBe(false);

      const leg2 = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      fs.writeFileSync(path.join(leg2.workspaceDir as string, 'mode.txt'), 'timeout\n', 'utf8');
      const commit2 = await callTool(session, 'relay_commit_leg', { legId: leg2.legId });
      const entry2 = commit2.entry as JsonObject;
      expect(String((entry2.evalResult as JsonObject).error)).toMatch(/timed out after 1500ms/i);
      expect(entry2.status).toBe('failed');
      expect(entry2.wiped).toBe(false);
      expect(entry2.judgeDecision).toBeNull();
      expect(commit2.judgeDecision).toBeNull();
      expect(commit2.publishedArtifact).toBeNull();
      expect(fs.existsSync(path.join(dataDir, 'active-legs.json'))).toBe(false);

      const leg3 = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      fs.writeFileSync(path.join(leg3.workspaceDir as string, 'mode.txt'), 'ok\n', 'utf8');
      const commit3 = await callTool(session, 'relay_commit_leg', { legId: leg3.legId });
      const entry3 = commit3.entry as JsonObject;
      expect((entry3.evalResult as JsonObject).exitCode).toBe(0);
      expect((entry3.evalResult as JsonObject).score).toBe(55);
      expect(entry3.status).toBe('completed');
      expect(commit3.publishedArtifact).not.toBeNull();
      expect((commit3.publishedArtifact as JsonObject).score).toBe(55);
      const decision3 = expectValidJudgeDecision(commit3);
      expect(decision3.verdict).toBe('continue');
      expect(decision3.shouldWipe).toBe(false);
    } finally {
      expect(await session.close()).toBe(0);
    }
  }, 15_000);

  test('isolated evaluator timeout terminates descendant processes and is cleaned up even on failure', async () => {
    const root = createTempDir('rs-eval-process-tree-');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'main.txt'), 'ok\n', 'utf8');
    const heartbeat = path.join(root, 'heartbeat.txt');
    const ready = path.join(root, 'ready.txt');
    const parentPidFile = path.join(root, 'parent.pid');
    const leafPidFile = path.join(root, 'leaf.pid');
    const leafScript = path.join(root, 'leaf.mjs');
    const parentScript = path.join(root, 'parent.mjs');

    fs.writeFileSync(
      leafScript,
      [
        "import fs from 'node:fs';",
        'const [pidFile, heartbeat, ready] = process.argv.slice(2);',
        'fs.writeFileSync(pidFile, String(process.pid));',
        "fs.writeFileSync(heartbeat, 'x');",
        "fs.writeFileSync(ready, 'ready');",
        "setInterval(() => { try { fs.appendFileSync(heartbeat, 'x'); } catch {} }, 40);",
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      parentScript,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        'const [leaf, parentPid, leafPid, heartbeat, ready] = process.argv.slice(2);',
        'fs.writeFileSync(parentPid, String(process.pid));',
        "spawn(process.execPath, [leaf, leafPid, heartbeat, ready], { stdio: 'ignore' });",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const quote = (value: string): string => `"${value.replaceAll('"', '')}"`;
    const nodeBin = which('node') ?? process.execPath;
    const evalCommand = [nodeBin, parentScript, leafScript, parentPidFile, leafPidFile, heartbeat, ready]
      .map(quote)
      .join(' ');

    let parentPid: number | null = null;
    let leafPid: number | null = null;
    try {
      const result = await runIsolatedEval({
        evalCommand,
        workspaceDir,
        artifactPaths: ['main.txt'],
        timeoutMs: 1500,
      });
      parentPid = readPid(parentPidFile);
      leafPid = readPid(leafPidFile);

      expect(Number.isNaN(result.score)).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(result.error).toMatch(/timed out after 1500ms/i);
      expect(fs.existsSync(ready)).toBe(true);
      expect(parentPid).not.toBeNull();
      expect(leafPid).not.toBeNull();
      const before = fs.statSync(heartbeat).size;
      expect(before).toBeGreaterThan(0);
      await sleep(450);
      expect(fs.statSync(heartbeat).size).toBe(before);
      expect(isPidAlive(parentPid!)).toBe(false);
      expect(isPidAlive(leafPid!)).toBe(false);
    } finally {
      parentPid = parentPid ?? readPid(parentPidFile);
      leafPid = leafPid ?? readPid(leafPidFile);
      await killPidsBestEffort([leafPid, parentPid]);
    }
  });

  test('RelaySwarmScheduler requestStop cancels a running isolated evaluation and cleans its process tree', async () => {
    const dataDir = createTempDir('rs-codex-scheduler-cancel-');
    const seedDir = createTempDir('rs-codex-scheduler-cancel-seed-');
    fs.writeFileSync(path.join(seedDir, 'main.txt'), 'seed\n', 'utf8');
    const store = new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, 77);
    store.publish({
      legId: 'seed-0',
      workerId: 0,
      parentArtifactId: null,
      score: 1,
      sourceDir: seedDir,
      artifactPaths: ['main.txt'],
      architectureTag: 'seed',
    });
    const logger = new RelayLogger(dataDir);

    const fixtureDir = createTempDir('rs-codex-scheduler-cancel-proc-');
    const heartbeat = path.join(fixtureDir, 'heartbeat.txt');
    const ready = path.join(fixtureDir, 'ready.txt');
    const parentPidFile = path.join(fixtureDir, 'parent.pid');
    const leafPidFile = path.join(fixtureDir, 'leaf.pid');
    const leafScript = path.join(fixtureDir, 'leaf.mjs');
    const parentScript = path.join(fixtureDir, 'parent.mjs');
    fs.writeFileSync(
      leafScript,
      [
        "import fs from 'node:fs';",
        'const [pidFile, heartbeat, ready] = process.argv.slice(2);',
        'fs.writeFileSync(pidFile, String(process.pid));',
        "fs.writeFileSync(heartbeat, 'x');",
        "fs.writeFileSync(ready, 'ready');",
        "setInterval(() => { try { fs.appendFileSync(heartbeat, 'x'); } catch {} }, 40);",
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      parentScript,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        'const [leaf, parentPid, leafPid, heartbeat, ready] = process.argv.slice(2);',
        'fs.writeFileSync(parentPid, String(process.pid));',
        "spawn(process.execPath, [leaf, leafPid, heartbeat, ready], { stdio: 'ignore' });",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const quote = (value: string): string => `"${value.replaceAll('"', '')}"`;
    const nodeBin = which('node') ?? process.execPath;
    const evalCommand = [nodeBin, parentScript, leafScript, parentPidFile, leafPidFile, heartbeat, ready]
      .map(quote)
      .join(' ');

    const scheduler = new RelaySwarmScheduler(
      {
        evalCommand,
        artifactPaths: ['main.txt'],
        direction: 'max',
        concurrency: 1,
        maxTotalLegs: 2,
        legBudgetUsd: 1,
        globalBudgetUsd: 10,
        legTimeoutMs: 15_000,
        dataDir,
      },
      store,
      logger,
    );

    let parentPid: number | null = null;
    let leafPid: number | null = null;
    let runPromise: Promise<Awaited<ReturnType<RelaySwarmScheduler['runSwarm']>>> | null = null;
    try {
      runPromise = scheduler.runSwarm(async (ctx) => {
        fs.writeFileSync(path.join(ctx.workspaceDir, 'main.txt'), 'candidate\n', 'utf8');
        return { costUsd: 0 };
      });
      expect(await waitForFiles([ready], 5_000)).toBe(true);

      const stopStarted = Date.now();
      scheduler.requestStop('acceptance_cancel');
      const timed = new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Scheduler cancellation did not finish in time')), 10_000);
        timer.unref?.();
      });
      const result = await Promise.race([runPromise, timed]);
      expect(Date.now() - stopStarted).toBeLessThan(8_000);
      expect(result.stoppedReason).toBe('stopped');
      expect(result.legs).toHaveLength(1);
      const entry = result.legs[0]!;
      expect(entry.status).toBe('aborted');
      expect(entry.evalResult?.exitCode).not.toBe(0);
      expect(entry.evalResult?.error).toMatch(/canceled/i);

      parentPid = readPid(parentPidFile);
      leafPid = readPid(leafPidFile);
      expect(parentPid).not.toBeNull();
      expect(leafPid).not.toBeNull();
      const before = fs.statSync(heartbeat).size;
      expect(before).toBeGreaterThan(0);
      await sleep(450);
      expect(fs.statSync(heartbeat).size).toBe(before);
      expect(isPidAlive(parentPid!)).toBe(false);
      expect(isPidAlive(leafPid!)).toBe(false);
    } finally {
      if (runPromise) await runPromise.catch(() => undefined);
      parentPid = parentPid ?? readPid(parentPidFile);
      leafPid = leafPid ?? readPid(leafPidFile);
      await killPidsBestEffort([leafPid, parentPid]);
    }
  });

  test('isolated evaluator supports cancellation and pre-aborted signals', async () => {
    const root = createTempDir('rs-eval-cancel-');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'main.txt'), 'ok\n', 'utf8');

    const controller = new AbortController();
    const pending = runIsolatedEval({
      evalCommand: 'node -e "setInterval(() => {}, 1000)"',
      workspaceDir,
      artifactPaths: ['main.txt'],
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result.error).toMatch(/canceled/i);
    expect(Number.isNaN(result.score)).toBe(true);
    expect(result.exitCode).not.toBe(0);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const preStart = Date.now();
    const preResult = await runIsolatedEval({
      evalCommand: 'node -e "setInterval(() => {}, 1000)"',
      workspaceDir,
      artifactPaths: ['main.txt'],
      timeoutMs: 10_000,
      signal: alreadyAborted.signal,
    });
    expect(Date.now() - preStart).toBeLessThan(500);
    expect(preResult.error).toMatch(/canceled/i);
  });
});

describe('Codex adapter properties (PBT, deterministic seed)', () => {
  test('data directory precedence, whitespace handling, unexpanded placeholders, and fallback invariants', () => {
    const unexpandedRe = /\$\{[^}]+\}|%[^%]+%/;
    const validOrUndefined = (value: string | undefined): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      return trimmed && !unexpandedRe.test(trimmed) ? trimmed : undefined;
    };
    assertProperty(
      'codex-data-dir-precedence',
      (rng) => {
        const relayKind = rng.int(0, 4);
        const pluginKind = rng.int(0, 4);
        const pickValue = (kind: number, label: string, placeholder: string): string | undefined => {
          if (kind === 4) return `%${placeholder}%`;
          if (kind === 3) return `\${${placeholder}}`;
          if (kind === 2) return path.join(os.tmpdir(), label, rng.alphaNum(4, 12));
          if (kind === 1) return label === 'pbt-relay' ? '   ' : '\t';
          return undefined;
        };
        return {
          relay: pickValue(relayKind, 'pbt-relay', 'RELAY_SWARM_DATA_DIR'),
          plugin: pickValue(pluginKind, 'pbt-plugin', 'PLUGIN_DATA'),
          homeDir: path.join(os.tmpdir(), 'pbt-home', rng.alphaNum(4, 12)),
        };
      },
      (sample) => {
        const relay = validOrUndefined(sample.relay);
        const plugin = validOrUndefined(sample.plugin);
        const expected = relay
          ? path.resolve(relay)
          : plugin
            ? path.resolve(plugin)
            : path.resolve(sample.homeDir, '.relay-swarm');
        const actual = resolveDataDir(
          { RELAY_SWARM_DATA_DIR: sample.relay, PLUGIN_DATA: sample.plugin },
          sample.homeDir,
        );
        if (actual !== expected) {
          throw new Error(`Expected ${expected}, received ${actual} for ${JSON.stringify(sample)}`);
        }
        const again = resolveDataDir(
          { RELAY_SWARM_DATA_DIR: sample.relay, PLUGIN_DATA: sample.plugin },
          sample.homeDir,
        );
        if (again !== actual) {
          throw new Error(`Non-deterministic data dir resolution for ${JSON.stringify(sample)}`);
        }
      },
      { numRuns: 250, seed: PBT_SEED },
    );
  });

  test('Windows direct-entrypoint invariants with drive letters, spaces, casing, and slash styles', () => {
    assertProperty(
      'windows-direct-entrypoint-invariants',
      (rng) => {
        const userDir = `User ${rng.alphaNum(2, 8)}`;
        const projectDir = `repo ${rng.alphaNum(2, 8)}`;
        const windowsFile = `C:\\Users\\${userDir}\\${projectDir}\\src\\mcp-server.ts`;
        const encodedUrl = windowsFile.replaceAll('\\', '/').replaceAll(' ', '%20');
        return { metaUrl: `file:///${encodedUrl}`, windowsFile };
      },
      ({ metaUrl, windowsFile }) => {
        const slashVariant = windowsFile.replaceAll('\\', '/');
        const upperVariant = windowsFile.toUpperCase();
        const wrongFile = windowsFile.replace(/mcp-server\.ts$/, 'other-entry.ts');
        if (!isDirectEntrypoint(metaUrl, windowsFile, undefined, 'win32')) {
          throw new Error(`Failed exact Windows match: ${windowsFile}`);
        }
        if (!isDirectEntrypoint(metaUrl, slashVariant, undefined, 'win32')) {
          throw new Error(`Failed slash-normalized Windows match: ${slashVariant}`);
        }
        if (!isDirectEntrypoint(metaUrl, upperVariant, undefined, 'win32')) {
          throw new Error(`Failed case-insensitive Windows match: ${upperVariant}`);
        }
        if (!isDirectEntrypoint(metaUrl, windowsFile, metaUrl, 'win32')) {
          throw new Error('Failed Bun.main URL match');
        }
        if (isDirectEntrypoint(metaUrl, wrongFile, undefined, 'win32')) {
          throw new Error(`False positive for wrong entry: ${wrongFile}`);
        }
        if (isDirectEntrypoint(metaUrl, undefined, undefined, 'win32')) {
          throw new Error('Unexpected true for missing argv[1] and Bun.main');
        }
        if (!sameEntryPath(windowsFile, upperVariant, 'win32')) {
          throw new Error('Windows paths should compare case-insensitively');
        }
        if (sameEntryPath('/tmp/relay/a', '/tmp/relay/A', 'linux')) {
          throw new Error('POSIX paths should compare case-sensitively');
        }
      },
      { numRuns: 250, seed: PBT_SEED },
    );

    expect(isDirectEntrypoint(import.meta.url, fileURLToPath(import.meta.url))).toBe(true);
    expect(isDirectEntrypoint(import.meta.url, path.join(PLUGIN_ROOT, 'src', 'not-main.ts'))).toBe(false);
  });
});
