import { afterEach, describe, expect, runSync, test } from './test-compat.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { resolveDataDir } from '../src/mcp-server.ts';
import { assertProperty } from './pbt-harness.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'codex-hook.mjs');
const ANTIGRAVITY_HOOK = path.join(PLUGIN_ROOT, 'scripts', 'relay-hook.mjs');
const NODE_BIN = process.execPath;
const PBT_SEED = 0x5eeda11;
const ACTIVE_STATE_FILE = 'active-legs.json';
const STOP_FLAG_FILE = 'stop.flag';

type JsonObject = Record<string, any>;

interface HookCore {
  resolveHookDataDir(env?: Record<string, string | undefined>, homeDir?: string): string;
  isProtectedPath(targetPath: string, dataDir: string, evalHarnessDir?: string | null): boolean;
  evaluateHook(
    payload: unknown,
    eventOverride?: string,
    options?: { env?: Record<string, string | undefined>; dataDir?: string; homeDir?: string },
  ): { output: JsonObject; warnings?: string[] };
  evaluatePreToolUse(
    payload: unknown,
    options?: { env?: Record<string, string | undefined>; dataDir?: string; homeDir?: string },
  ): { output: JsonObject; warnings?: string[] };
  evaluateStop(
    payload: unknown,
    options?: { env?: Record<string, string | undefined>; dataDir?: string; homeDir?: string },
  ): { output: JsonObject; warnings?: string[] };
  readActiveLegState(dataDir: string): { active: boolean; legs: JsonObject[]; warnings: string[] };
  normalizeHookEventName(value: unknown): string | null;
}

const hookCore = (await import(new URL('../scripts/codex-hook-core.mjs', import.meta.url).href)) as unknown as HookCore;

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

function readChildEnvironment(overrides: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'RELAY_SWARM_DATA_DIR' || upper === 'PLUGIN_DATA') delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface HookRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: JsonObject;
}

function runRawHook(
  raw: string,
  options: { args?: string[]; env?: Record<string, string | undefined>; script?: string } = {},
): HookRunResult {
  const result = runSync([NODE_BIN, options.script ?? HOOK_SCRIPT, ...(options.args ?? [])], {
    cwd: PLUGIN_ROOT,
    stdin: Buffer.from(raw, 'utf8'),
    stdout: 'pipe',
    stderr: 'pipe',
    env: readChildEnvironment(options.env ?? {}),
  });
  const stdout = result.stdout.toString().trim();
  const stderr = result.stderr.toString();
  let output: JsonObject = {};
  if (stdout.length > 0) output = JSON.parse(stdout) as JsonObject;
  return { exitCode: result.exitCode, stdout, stderr, output };
}

function runCodexHook(
  payload: unknown,
  env: Record<string, string | undefined>,
  args: string[] = [],
): HookRunResult {
  return runRawHook(JSON.stringify(payload), { args, env });
}

function expectSafeExit(run: HookRunResult): void {
  expect(run.exitCode).toBe(0);
  expect(run.stdout.length).toBeGreaterThan(0);
}

function expectAllowed(run: HookRunResult): void {
  expectSafeExit(run);
  expect(run.output).toEqual({});
}

function expectDenied(run: HookRunResult): void {
  expectSafeExit(run);
  expect(Object.keys(run.output)).toEqual(['hookSpecificOutput']);
  const specific = run.output.hookSpecificOutput as JsonObject;
  expect(specific.hookEventName).toBe('PreToolUse');
  expect(specific.permissionDecision).toBe('deny');
  expect(typeof specific.permissionDecisionReason).toBe('string');
  expect((specific.permissionDecisionReason as string).trim().length).toBeGreaterThan(0);
}

function expectStopBlocked(run: HookRunResult): void {
  expectSafeExit(run);
  expect(Object.keys(run.output).sort()).toEqual(['decision', 'reason']);
  expect(run.output.decision).toBe('block');
  expect(typeof run.output.reason).toBe('string');
  expect((run.output.reason as string).trim().length).toBeGreaterThan(0);
}

function preToolPayload(toolName: string, toolInput: unknown, cwd: string): JsonObject {
  return {
    session_id: 'session-hook-test',
    turn_id: 'turn-hook-test',
    transcript_path: null,
    cwd,
    hook_event_name: 'PreToolUse',
    model: 'gpt-test',
    permission_mode: 'default',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'call-hook-test',
  };
}

function stopPayload(cwd: string, stopHookActive = false): JsonObject {
  return {
    session_id: 'session-hook-test',
    turn_id: 'turn-hook-test',
    transcript_path: null,
    cwd,
    hook_event_name: 'Stop',
    model: 'gpt-test',
    permission_mode: 'default',
    stop_hook_active: stopHookActive,
    last_assistant_message: null,
  };
}

interface ProtectedFixture {
  base: string;
  dataDir: string;
  storeDir: string;
  snapshotDir: string;
  snapshotFile: string;
  projectDir: string;
  safeFile: string;
  env: Record<string, string>;
}

function createProtectedFixture(prefix = 'rs-codex-hook-'): ProtectedFixture {
  const base = createTempDir(prefix);
  const dataDir = path.join(base, 'plugin data', '.relay-swarm');
  const storeDir = path.join(dataDir, 'store');
  const snapshotDir = path.join(storeDir, 'snapshots', 'artifact 1');
  const snapshotFile = path.join(snapshotDir, 'main.js');
  const projectDir = path.join(base, 'project workspace');
  const safeFile = path.join(projectDir, 'src', 'main.js');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(path.dirname(safeFile), { recursive: true });
  fs.writeFileSync(snapshotFile, 'export const value = 1;\n', 'utf8');
  fs.writeFileSync(safeFile, 'export const value = 1;\n', 'utf8');
  return {
    base,
    dataDir,
    storeDir,
    snapshotDir,
    snapshotFile,
    projectDir,
    safeFile,
    env: { RELAY_SWARM_DATA_DIR: dataDir },
  };
}

function writeActiveState(dataDir: string, legs: unknown[] = [{ legId: 'leg-active', workspaceDir: path.join(dataDir, 'workspaces', 'leg-active') }]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, ACTIVE_STATE_FILE),
    `${JSON.stringify({ version: 1, updatedAt: '2026-12-19T00:00:00.000Z', legs }, null, 2)}\n`,
    'utf8',
  );
}

interface McpSession {
  child: ChildProcessWithoutNullStreams;
  request(method: string, params?: Record<string, unknown>): Promise<JsonObject>;
  notify(method: string, params?: Record<string, unknown>): void;
  stderrText(): string;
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
    // Request timeouts surface the real failure.
  });
  let stderrBuf = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (err: Error) => void }>();
  let closed = false;
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonObject;
    try {
      msg = JSON.parse(trimmed) as JsonObject;
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!;
      pending.delete(msg.id);
      waiter.resolve(msg);
    }
  });
  rl.on('close', () => {
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`MCP server closed before responding. stderr=${stderrBuf}`));
    }
    pending.clear();
  });
  child.on('error', (err) => {
    closed = true;
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  });

  return {
    child,
    stderrText: () => stderrBuf,
    notify(method, params) {
      if (closed) throw new Error(`Cannot send notification ${method}: server already closed`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
    },
    request(method, params) {
      if (closed) return Promise.reject(new Error(`Cannot send ${method}: server already closed. stderr=${stderrBuf}`));
      const id = nextId++;
      return new Promise<JsonObject>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response to ${method} (id=${id}). stderr=${stderrBuf}`));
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

async function initializeMcp(session: McpSession): Promise<void> {
  const initResponse = await session.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'relay-swarm-codex-hook-test', version: '0.1.0' },
  });
  expect(initResponse.error).toBeUndefined();
  const initResult = initResponse.result as JsonObject;
  expect(initResult.protocolVersion).toBe('2024-11-05');
  session.notify('notifications/initialized');
  const listResponse = await session.request('tools/list');
  expect(listResponse.error).toBeUndefined();
  const tools = ((listResponse.result as JsonObject).tools as JsonObject[]).map((tool) => tool.name);
  expect(tools).toHaveLength(9);
}

async function callTool(session: McpSession, name: string, args: Record<string, unknown>): Promise<JsonObject> {
  const response = await session.request('tools/call', { name, arguments: args });
  expect(response.jsonrpc).toBe('2.0');
  expect(response.error).toBeUndefined();
  const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0]!.text) as JsonObject;
}

describe('Codex lifecycle hook contract', () => {
  test('wires manifest hooks to Codex-compatible PreToolUse and Stop command handlers without bash or sh', () => {
    const rootManifest = readJsonFile(path.join(PLUGIN_ROOT, 'plugin.json'));
    const codexManifest = readJsonFile(path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'));
    const hooksPath = path.join(PLUGIN_ROOT, 'hooks', 'hooks.json');
    const hooksConfig = readJsonFile(hooksPath);

    expect(rootManifest.$schema).toBeUndefined();
    expect(rootManifest).not.toHaveProperty('hooks');
    expect(codexManifest.hooks).toBe('./hooks/hooks.json');
    expect(path.resolve(PLUGIN_ROOT, codexManifest.hooks)).toBe(hooksPath);
    expect(codexManifest.interface.longDescription).toMatch(/PreToolUse/);
    expect(codexManifest.interface.longDescription).toMatch(/Stop/);
    expect(typeof hooksConfig.description).toBe('string');
    expect((hooksConfig.description as string).length).toBeGreaterThan(10);
    expect(Object.keys(hooksConfig.hooks).sort()).toEqual(['PreToolUse', 'Stop']);

    for (const eventName of ['PreToolUse', 'Stop']) {
      const groups = hooksConfig.hooks[eventName] as JsonObject[];
      expect(groups.length).toBeGreaterThanOrEqual(1);
      for (const group of groups) {
        expect(group.matcher === undefined || typeof group.matcher === 'string').toBe(true);
        expect(Array.isArray(group.hooks)).toBe(true);
        for (const handler of group.hooks as JsonObject[]) {
          expect(handler.type).toBe('command');
          expect(Number.isInteger(handler.timeout)).toBe(true);
          expect(handler.timeout).toBeGreaterThan(0);
          expect(handler.timeout).toBeLessThanOrEqual(600);
          expect(typeof handler.command).toBe('string');
          expect(typeof handler.commandWindows).toBe('string');
          expect(handler.command).toMatch(/^node\s+/);
          expect(handler.commandWindows).toMatch(/^node\s+/);
          expect(handler.command).toContain('${PLUGIN_ROOT}');
          expect(handler.commandWindows).toContain('%PLUGIN_ROOT%');
          expect(handler.command).not.toMatch(/\b(?:bash|sh|powershell|pwsh|cmd\.exe)\b/i);
          expect(handler.commandWindows).not.toMatch(/\b(?:bash|sh|powershell|pwsh|cmd\.exe)\b/i);
          const posixTarget = (handler.command as string).match(/"([^"]+)"/)?.[1]?.replace('${PLUGIN_ROOT}', PLUGIN_ROOT);
          const windowsTarget = (handler.commandWindows as string).match(/"([^"]+)"/)?.[1]?.replace('%PLUGIN_ROOT%', PLUGIN_ROOT);
          expect(posixTarget).toBeDefined();
          expect(windowsTarget).toBeDefined();
          expect(path.resolve(posixTarget!)).toBe(HOOK_SCRIPT);
          expect(path.resolve(windowsTarget!.replaceAll('\\', '/'))).toBe(HOOK_SCRIPT);
          expect(fs.statSync(HOOK_SCRIPT).isFile()).toBe(true);
        }
      }
    }
  });

  test('executes commandWindows with Codex raw cmd.exe quoting and injected PLUGIN_ROOT/PLUGIN_DATA', () => {
    if (process.platform !== 'win32') return;
    const hooksConfig = readJsonFile(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'));
    const handler = hooksConfig.hooks.Stop[0].hooks[0] as JsonObject;
    const dataDir = createTempDir('rs-codex-cmd-hook-');
    writeActiveState(dataDir);
    const commandLine = (handler.commandWindows as string).replaceAll('%PLUGIN_ROOT%', PLUGIN_ROOT);
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/C', `"${commandLine}"`], {
      input: JSON.stringify(stopPayload(dataDir)),
      encoding: 'utf8',
      env: readChildEnvironment({ PLUGIN_ROOT, PLUGIN_DATA: dataDir }),
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim()) as JsonObject;
    expect(output.decision).toBe('block');
    expect(typeof output.reason).toBe('string');
  });

  test('loads Antigravity relay-hook.mjs unchanged and preserves its native deny/continue behavior', () => {
    const dataDir = createTempDir('rs-antigravity-hook-');
    fs.writeFileSync(
      path.join(dataDir, 'pool.json'),
      JSON.stringify({ activeLegs: [{ legId: 'leg-active', status: 'running' }] }),
      'utf8',
    );
    const env = { RELAY_SWARM_DATA_DIR: dataDir };
    const legacyPre = runRawHook(
      JSON.stringify({
        toolName: 'write_to_file',
        toolInput: { TargetFile: '/tmp/.relay-swarm/snapshots/art-1/code.ts' },
      }),
      { args: ['--event', 'pre-tool-use'], env, script: ANTIGRAVITY_HOOK },
    );
    expect(legacyPre.exitCode).toBe(0);
    expect(legacyPre.output.decision).toBe('deny');
    expect(typeof legacyPre.output.reason).toBe('string');

    const legacyPreBlock = runRawHook(
      JSON.stringify({
        toolName: 'edit_file',
        toolInput: { path: '/tmp/.relay-swarm/snapshots/art-1/code.ts' },
      }),
      { args: ['--event', 'pre-tool-use', '--legacy-decision'], env, script: ANTIGRAVITY_HOOK },
    );
    expect(legacyPreBlock.output.decision).toBe('block');

    const legacyStop = runRawHook(JSON.stringify({ cwd: dataDir }), {
      args: ['--event', 'stop'],
      env,
      script: ANTIGRAVITY_HOOK,
    });
    expect(legacyStop.exitCode).toBe(0);
    expect(legacyStop.output.decision).toBe('continue');
    expect(typeof legacyStop.output.reason).toBe('string');

    const legacyStopBlock = runRawHook(JSON.stringify({ cwd: dataDir }), {
      args: ['--event', 'stop', '--legacy-decision'],
      env,
      script: ANTIGRAVITY_HOOK,
    });
    expect(legacyStopBlock.output.decision).toBe('block');

    const antiLoop = runRawHook(JSON.stringify({ cwd: dataDir, continuationActive: true }), {
      args: ['--event', 'stop'],
      env,
      script: ANTIGRAVITY_HOOK,
    });
    expect(antiLoop.exitCode).toBe(0);
    expect(antiLoop.output).toEqual({});

    fs.writeFileSync(path.join(dataDir, STOP_FLAG_FILE), 'stop\n', 'utf8');
    const stopped = runRawHook(JSON.stringify({ cwd: dataDir }), {
      args: ['--event', 'stop'],
      env,
      script: ANTIGRAVITY_HOOK,
    });
    expect(stopped.exitCode).toBe(0);
    expect(stopped.output).toEqual({});
  });
});

describe('Codex PreToolUse hook', () => {
  test('denies apply_patch writes to protected snapshots and allows clean workspace patches', () => {
    const fixture = createProtectedFixture();
    const relative = path.relative(fixture.projectDir, fixture.snapshotFile);
    const traversal = path.join(fixture.snapshotDir, '..', 'artifact 1', 'main.js');
    const targets = [
      fixture.snapshotFile,
      relative,
      traversal,
      fixture.snapshotFile.replaceAll('\\', '/'),
      pathToFileURL(fixture.snapshotFile).href,
    ];
    if (process.platform === 'win32') targets.push(fixture.snapshotFile.toUpperCase());

    for (const target of targets) {
      for (const action of ['Add File', 'Update File', 'Delete File', 'Move to']) {
        const patch = `*** Begin Patch\n*** ${action}: ${target}\n@@\n-old value\n+new value\n*** End Patch`;
        expectDenied(runCodexHook(preToolPayload('apply_patch', { command: patch }, fixture.projectDir), fixture.env));
      }
    }

    const patchString = `*** Begin Patch\n*** Update File: ${fixture.snapshotFile}\n@@\n-old\n+new\n*** End Patch`;
    expectDenied(runCodexHook(preToolPayload('apply_patch', patchString, fixture.projectDir), fixture.env));
    expectDenied(runCodexHook(preToolPayload('apply_patch', { patch: patchString }, fixture.projectDir), fixture.env));
    expectDenied(runCodexHook(preToolPayload('apply_patch', { input: patchString }, fixture.projectDir), fixture.env));

    const safePatch = `*** Begin Patch\n*** Update File: ${path.relative(fixture.projectDir, fixture.safeFile)}\n@@\n-old value\n+new value\n*** End Patch`;
    expectAllowed(runCodexHook(preToolPayload('apply_patch', { command: safePatch }, fixture.projectDir), fixture.env));

    let linkCreated = false;
    const linkPath = path.join(fixture.projectDir, 'linked-store');
    try {
      fs.symlinkSync(fixture.storeDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
      const escapedTarget = path.join(linkPath, 'snapshots', 'artifact 1', 'main.js');
      expectDenied(
        runCodexHook(
          preToolPayload(
            'apply_patch',
            { command: `*** Begin Patch\n*** Update File: ${escapedTarget}\n@@\n-old\n+new\n*** End Patch` },
            fixture.projectDir,
          ),
          fixture.env,
        ),
      );
    } catch {
      // Directory links may be unavailable on restricted filesystems; lexical and URI checks still run.
    } finally {
      if (linkCreated) {
        try {
          fs.rmSync(linkPath, { recursive: true, force: true });
        } catch {
          // Best-effort link cleanup.
        }
      }
    }

    const malformed = runCodexHook(preToolPayload('apply_patch', { command: '' }, fixture.projectDir), fixture.env);
    expectAllowed(malformed);
    expect(malformed.stderr).toMatch(/without a string patch payload/i);
  }, 45_000);

  test('denies shell writes, moves, copies, redirections, nested shells, and write APIs targeting protected paths', () => {
    const fixture = createProtectedFixture();
    const relative = path.relative(fixture.projectDir, fixture.snapshotFile);
    const traversal = path.join(fixture.snapshotDir, '..', 'artifact 1', 'main.js');
    const forward = fixture.snapshotFile.replaceAll('\\', '/');
    const uri = pathToFileURL(fixture.snapshotFile).href;
    const deniedCommands: Array<{ command: string; cwd?: string }> = [
      { command: `echo changed > "${fixture.snapshotFile}"` },
      { command: `echo changed >> "${relative}"` },
      { command: `echo changed > "${forward}"` },
      { command: `echo changed > "${traversal}"` },
      { command: `echo changed > "${uri}"` },
      { command: `cd "${fixture.snapshotDir}" && echo changed > "main.js"` },
      { command: `bash -c "echo changed > '${fixture.snapshotFile}'"` },
      { command: 'cmd /c "echo changed > main.js"', cwd: fixture.snapshotDir },
      {
        command: `powershell -NoProfile -Command "Set-Content -LiteralPath '${fixture.snapshotFile}' -Value x"`,
      },
      { command: `Set-Content -Path "${fixture.snapshotFile}" -Value x` },
      { command: `Remove-Item -LiteralPath "${fixture.snapshotFile}" -Force` },
      { command: `rm -f "${fixture.snapshotFile}"` },
      { command: `mv "${fixture.snapshotFile}" "${fixture.safeFile}"` },
      { command: `cp "${fixture.safeFile}" "${fixture.snapshotFile}"` },
      { command: `python -c "open(r'${fixture.snapshotFile}', 'w').write('x')"` },
      { command: `node -e "require('fs').writeFileSync('${fixture.snapshotFile}', 'x')"` },
      { command: `ln -s "${fixture.safeFile}" "${fixture.snapshotFile}.link"` },
    ];
    if (process.platform === 'win32') {
      deniedCommands.push({ command: `echo changed > "${fixture.snapshotFile.toUpperCase()}"` });
      deniedCommands.push({
        command: `powershell -NoProfile -Command "Remove-Item -LiteralPath '${fixture.snapshotFile.toUpperCase()}' -Force"`,
      });
    }

    for (const item of deniedCommands) {
      const result = runCodexHook(
        preToolPayload('Bash', { command: item.command }, item.cwd ?? fixture.projectDir),
        fixture.env,
      );
      expectDenied(result);
    }

    const allowedCommands = [
      `echo ok > "${fixture.safeFile}"`,
      `cat "${fixture.snapshotFile}"`,
      `cd "${fixture.projectDir}" && echo ok > "safe.txt"`,
      `echo ok > "${path.join(fixture.dataDir, 'store-copy', 'safe.txt')}"`,
      `node -e "console.log('${fixture.snapshotFile}')"`,
      `sed -n '1p' "${fixture.snapshotFile}"`,
    ];
    for (const command of allowedCommands) {
      expectAllowed(runCodexHook(preToolPayload('Bash', { command }, fixture.projectDir), fixture.env));
    }
  }, 45_000);

  test('protects protected paths from MCP and generic write tools while allowing reads and workspace outputs', () => {
    const fixture = createProtectedFixture();
    const workspaceDir = path.join(fixture.dataDir, 'workspaces', 'leg-1');
    const deniedCalls: Array<[string, unknown]> = [
      ['mcp__filesystem__write_file', { path: fixture.snapshotFile, content: 'x' }],
      ['mcp__filesystem__edit_file', { path: fixture.snapshotFile, edits: [] }],
      ['mcp__filesystem__move_file', { source: fixture.safeFile, destination: fixture.snapshotFile }],
      ['mcp__relay_swarm__relay_panel', { outputPath: fixture.snapshotFile }],
      ['Write', { filePath: fixture.snapshotFile }],
    ];
    for (const [toolName, toolInput] of deniedCalls) {
      expectDenied(runCodexHook(preToolPayload(toolName, toolInput, fixture.projectDir), fixture.env));
    }

    const allowedCalls: Array<[string, unknown]> = [
      ['mcp__filesystem__read_file', { path: fixture.snapshotFile }],
      ['mcp__filesystem__list_directory', { path: fixture.storeDir }],
      ['mcp__filesystem__edit_file', { path: fixture.safeFile, edits: [] }],
      ['mcp__relay_swarm__relay_commit_leg', { legId: 'leg-1', workspaceDir }],
      ['Edit', { filePath: fixture.safeFile }],
    ];
    for (const [toolName, toolInput] of allowedCalls) {
      expectAllowed(runCodexHook(preToolPayload(toolName, toolInput, fixture.projectDir), fixture.env));
    }
  });

  test('fails open with diagnostics on unknown events, malformed JSON, and malformed tool input', () => {
    const fixture = createProtectedFixture();
    const env = fixture.env;

    const unknown = runCodexHook({ hook_event_name: 'PostToolUse', cwd: fixture.projectDir }, env);
    expectAllowed(unknown);
    expect(unknown.stderr).toMatch(/Unsupported hook event/i);

    const malformed = runRawHook('{"hook_event_name":', { env });
    expectAllowed(malformed);
    expect(malformed.stderr).toMatch(/malformed JSON/i);

    const nonObject = runRawHook('[1,2,3]', { env });
    expectAllowed(nonObject);
    expect(nonObject.stderr).toMatch(/non-object/i);

    const missingEvent = runCodexHook({ tool_name: 'Bash', tool_input: { command: 'echo ok' } }, env);
    expectAllowed(missingEvent);
    expect(missingEvent.stderr).toMatch(/Unsupported hook event/i);

    const badInput = runCodexHook(preToolPayload('Bash', 42, fixture.projectDir), env);
    expectAllowed(badInput);
    expect(badInput.stderr).toMatch(/malformed tool_input/i);

    const missingCommand = runCodexHook(preToolPayload('Bash', { command: 123 }, fixture.projectDir), env);
    expectAllowed(missingCommand);
    expect(missingCommand.stderr).toMatch(/without a string command/i);
  });

  test('exposes path normalization helpers consistently for hook and MCP data directories', () => {
    const fixture = createProtectedFixture();
    expect(hookCore.isProtectedPath(fixture.snapshotFile, fixture.dataDir)).toBe(true);
    expect(hookCore.isProtectedPath(path.join(fixture.dataDir, 'store-copy', 'safe.txt'), fixture.dataDir)).toBe(false);
    expect(hookCore.isProtectedPath(path.join(fixture.dataDir, 'workspaces', 'leg-1'), fixture.dataDir)).toBe(false);
    expect(hookCore.normalizeHookEventName('pre_tool_use')).toBe('PreToolUse');
    expect(hookCore.normalizeHookEventName('STOP')).toBe('Stop');
    expect(hookCore.normalizeHookEventName('PostToolUse')).toBeNull();
    const fakeHome = path.join(fixture.base, 'home');
    expect(
      hookCore.resolveHookDataDir(
        {
          RELAY_SWARM_DATA_DIR: fixture.dataDir,
          PLUGIN_DATA: path.join(fixture.base, 'plugin'),
        },
        fakeHome,
      ),
    ).toBe(path.resolve(fixture.dataDir));
    expect(hookCore.resolveHookDataDir({ RELAY_SWARM_DATA_DIR: '  ', PLUGIN_DATA: '' }, fakeHome)).toBe(
      path.resolve(fakeHome, '.relay-swarm'),
    );
  });
});

describe('Codex Stop hook and lifecycle state', () => {
  test('blocks an active leg, honors stop_hook_active anti-loop flags, stop.flag, and fails open on malformed state', () => {
    const fixture = createProtectedFixture('rs-codex-stop-');
    const statePath = path.join(fixture.dataDir, ACTIVE_STATE_FILE);
    const flagPath = path.join(fixture.dataDir, STOP_FLAG_FILE);

    expectAllowed(runCodexHook(stopPayload(fixture.projectDir), fixture.env));

    writeActiveState(fixture.dataDir);
    expectStopBlocked(runCodexHook(stopPayload(fixture.projectDir), fixture.env));

    for (const payload of [
      { ...stopPayload(fixture.projectDir), stop_hook_active: true },
      { ...stopPayload(fixture.projectDir), stopHookActive: true },
      { ...stopPayload(fixture.projectDir), StopHookActive: true },
    ]) {
      expectAllowed(runCodexHook(payload, fixture.env));
    }

    fs.writeFileSync(flagPath, JSON.stringify({ reason: 'explicit stop' }), 'utf8');
    expectAllowed(runCodexHook(stopPayload(fixture.projectDir), fixture.env));
    fs.rmSync(flagPath, { force: true });

    fs.writeFileSync(statePath, '{not valid json', 'utf8');
    const corrupt = runCodexHook(stopPayload(fixture.projectDir), fixture.env);
    expectAllowed(corrupt);
    expect(corrupt.stderr).toMatch(/Failed to read active leg state|malformed/i);

    fs.writeFileSync(
      statePath,
      JSON.stringify({ version: 1, legs: [null, { legId: 'leg-still-active', workspaceDir: fixture.dataDir }] }),
      'utf8',
    );
    const partiallyCorrupt = runCodexHook(stopPayload(fixture.projectDir), fixture.env);
    expectStopBlocked(partiallyCorrupt);
    expect(partiallyCorrupt.stderr).toMatch(/malformed active leg entr/i);

    fs.writeFileSync(statePath, JSON.stringify({ version: 1, legs: 'bad-shape' }), 'utf8');
    const badShape = runCodexHook(stopPayload(fixture.projectDir), fixture.env);
    expectAllowed(badShape);
    expect(badShape.stderr).toMatch(/Malformed active leg state/i);
  });

  test('resolves shared state by RELAY_SWARM_DATA_DIR > PLUGIN_DATA > ~/.relay-swarm', () => {
    const base = createTempDir('rs-codex-hook-data-priority-');
    const relayDir = path.join(base, 'relay-data');
    const pluginDir = path.join(base, 'plugin-data');
    const fakeHome = path.join(base, 'home');
    const homeData = path.join(fakeHome, '.relay-swarm');

    writeActiveState(pluginDir);
    const pluginOnly = runCodexHook(stopPayload(base), { PLUGIN_DATA: pluginDir });
    expectStopBlocked(pluginOnly);

    const relayWinsEmpty = runCodexHook(stopPayload(base), {
      RELAY_SWARM_DATA_DIR: relayDir,
      PLUGIN_DATA: pluginDir,
    });
    expectAllowed(relayWinsEmpty);

    writeActiveState(relayDir);
    expectStopBlocked(
      runCodexHook(stopPayload(base), { RELAY_SWARM_DATA_DIR: relayDir, PLUGIN_DATA: pluginDir }),
    );

    fs.writeFileSync(path.join(relayDir, STOP_FLAG_FILE), 'stop\n', 'utf8');
    expectAllowed(runCodexHook(stopPayload(base), { RELAY_SWARM_DATA_DIR: relayDir, PLUGIN_DATA: pluginDir }));

    writeActiveState(homeData);
    const homeFallback = runCodexHook(stopPayload(base), {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HOMEDRIVE: undefined,
      HOMEPATH: undefined,
    });
    expectStopBlocked(homeFallback);
  });

  function startSharedMcp(env: Record<string, string>): McpSession {
    return spawnMcpSession(NODE_BIN, ['./scripts/codex-mcp.mjs'], {
      cwd: PLUGIN_ROOT, env: readChildEnvironment(env),
    });
  }

  const sharedConfig = { artifactPaths: ['score.txt'], evalCommand: `node -e "console.log('SCORE=10')"` };

  test('a second MCP startup, init, commit and exit leave the first active leg intact', async () => {
    const dataDir = createTempDir('rs-codex-shared-');
    const seedDir = createTempDir('rs-codex-shared-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n');
    const env = { PLUGIN_DATA: dataDir };
    const expectActive = (...ids: string[]) => {
      const state = hookCore.readActiveLegState(dataDir);
      expect(state.legs.map(leg => leg.legId).sort()).toEqual(ids.sort());
      const stop = runCodexHook(stopPayload(seedDir), env);
      if (ids.length) expectStopBlocked(stop);
      else expectAllowed(stop);
    };
    const first = startSharedMcp(env);
    try {
      await initializeMcp(first);
      await callTool(first, 'relay_init', {
        seedDir, initialScore: 10,
        config: sharedConfig,
      });
      const a = await callTool(first, 'relay_next_leg_spec', { workerId: 0 });
      expectActive(a.legId);
      const second = startSharedMcp(env);
      try {
        await initializeMcp(second);
        expectActive(a.legId);
        await callTool(second, 'relay_init', {});
        expectActive(a.legId);
        const b = await callTool(second, 'relay_next_leg_spec', { workerId: 1 });
        expectActive(a.legId, b.legId);
        await callTool(second, 'relay_commit_leg', { legId: b.legId });
        expectActive(a.legId);
        const c = await callTool(second, 'relay_next_leg_spec', { workerId: 1 });
        expectActive(a.legId, c.legId);
      } finally {
        expect(await second.close()).toBe(0);
      }
      expectActive(a.legId);
      await callTool(first, 'relay_commit_leg', { legId: a.legId });
      expectActive();
    } finally {
      expect(await first.close()).toBe(0);
    }
  }, 20_000);

  test('Stop ignores a crashed MCP owner but still sees live peers and legacy state', async () => {
    const dataDir = createTempDir('rs-codex-crash-');
    const env = { PLUGIN_DATA: dataDir };
    const first = startSharedMcp(env);
    const second = startSharedMcp(env);
    try {
      await Promise.all([initializeMcp(first), initializeMcp(second)]);
      await callTool(second, 'relay_init', { config: sharedConfig });
      const [a, b] = await Promise.all([
        callTool(first, 'relay_next_leg_spec', {}),
        callTool(second, 'relay_next_leg_spec', {}),
      ]);
      expect(hookCore.readActiveLegState(dataDir).legs.map(leg => leg.legId).sort()).toEqual([a.legId, b.legId].sort());
      const exited = new Promise<void>(resolve => first.child.once('close', () => resolve()));
      expect(first.child.kill('SIGKILL')).toBe(true);
      await exited;
      expect(hookCore.readActiveLegState(dataDir).legs.map(leg => leg.legId)).toEqual([b.legId]);
      expectStopBlocked(runCodexHook(stopPayload(dataDir), env));
      expectAllowed(runCodexHook({ ...stopPayload(dataDir), stop_hook_active: true }, env));
      await callTool(second, 'relay_stop', {});
      expectAllowed(runCodexHook(stopPayload(dataDir), env));
      await callTool(second, 'relay_init', {});
      expect(fs.existsSync(path.join(dataDir, STOP_FLAG_FILE))).toBe(false);
      expectAllowed(runCodexHook(stopPayload(dataDir), env));
      writeActiveState(dataDir);
      expectStopBlocked(runCodexHook(stopPayload(dataDir), env));
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }, 20_000);

  test('MCP next_leg/commit/stop/init share active-leg and stop-flag state with the Codex Stop hook', async () => {
    const dataDir = createTempDir('rs-codex-hook-lifecycle-data-');
    const seedDir = createTempDir('rs-codex-hook-lifecycle-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');
    const statePath = path.join(dataDir, ACTIVE_STATE_FILE);
    const flagPath = path.join(dataDir, STOP_FLAG_FILE);
    const hookEnv = { PLUGIN_DATA: dataDir };

    const session = spawnMcpSession(NODE_BIN, ['./scripts/codex-mcp.mjs'], {
      cwd: PLUGIN_ROOT,
      env: readChildEnvironment({ PLUGIN_DATA: dataDir }),
    });

    try {
      await initializeMcp(session);
      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: 'node -e "console.log(\'SCORE=42.5\');"',
          artifactPaths: ['score.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 5_000,
        },
      });
      expect(fs.existsSync(statePath)).toBe(false);
      expectAllowed(runCodexHook(stopPayload(seedDir), hookEnv));

      const leg1 = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      expect(fs.existsSync(statePath)).toBe(true);
      const persisted = readJsonFile(statePath);
      expect(persisted.legs[0].legId).toBe(leg1.legId);
      expectStopBlocked(runCodexHook(stopPayload(seedDir), hookEnv));

      fs.writeFileSync(path.join(leg1.workspaceDir as string, 'score.txt'), '42.5\n', 'utf8');
      const commit = await callTool(session, 'relay_commit_leg', { legId: leg1.legId });
      expect(commit.judgeDecision).not.toBeNull();
      expect(commit.publishedArtifact).not.toBeNull();
      expect(fs.existsSync(statePath)).toBe(false);
      expectAllowed(runCodexHook(stopPayload(seedDir), hookEnv));

      const leg2 = await callTool(session, 'relay_next_leg_spec', { workerId: 0 });
      expect(fs.existsSync(statePath)).toBe(true);
      expectStopBlocked(runCodexHook(stopPayload(seedDir), hookEnv));

      const stopped = await callTool(session, 'relay_stop', { reason: 'hook acceptance stop' });
      expect(stopped.stopped).toBe(true);
      expect(fs.existsSync(flagPath)).toBe(true);
      expectAllowed(runCodexHook(stopPayload(seedDir), hookEnv));
      const status = await callTool(session, 'relay_status', {});
      expect(status.stopRequested).toBe(true);
      expect(status.activeLegsCount).toBe(1);

      const nextAfterStop = await session.request('tools/call', {
        name: 'relay_next_leg_spec',
        arguments: { workerId: 0 },
      });
      expect((nextAfterStop.result as JsonObject).isError).toBe(true);

      await callTool(session, 'relay_init', {
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: 'node -e "console.log(\'SCORE=42.5\');"',
          artifactPaths: ['score.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 5,
          legTimeoutMs: 5_000,
        },
      });
      expect(fs.existsSync(flagPath)).toBe(false);
      expect(fs.existsSync(statePath)).toBe(false);
      expectAllowed(runCodexHook(stopPayload(seedDir), hookEnv));
      const resetStatus = await callTool(session, 'relay_status', {});
      expect(resetStatus.stopRequested).toBe(false);
      expect(fs.existsSync(path.join(leg2.workspaceDir as string))).toBe(true);
    } finally {
      expect(await session.close()).toBe(0);
    }
  });
});

describe('Codex hook properties and state model (PBT, replayable seed)', () => {
  test('hook and MCP data directory precedence agree for randomized inputs', () => {
    assertProperty(
      'codex-hook-data-dir-precedence',
      (rng) => {
        const relayKind = rng.int(0, 2);
        const pluginKind = rng.int(0, 2);
        return {
          relay:
            relayKind === 2
              ? path.join(os.tmpdir(), 'pbt-hook-relay', rng.alphaNum(4, 12))
              : relayKind === 1
                ? '   '
                : undefined,
          plugin:
            pluginKind === 2
              ? path.join(os.tmpdir(), 'pbt-hook-plugin', rng.alphaNum(4, 12))
              : pluginKind === 1
                ? '\t'
                : undefined,
          homeDir: path.join(os.tmpdir(), 'pbt-hook-home', rng.alphaNum(4, 12)),
        };
      },
      (sample) => {
        const env = { RELAY_SWARM_DATA_DIR: sample.relay, PLUGIN_DATA: sample.plugin };
        const expected = resolveDataDir(env, sample.homeDir);
        const actual = hookCore.resolveHookDataDir(env, sample.homeDir);
        if (actual !== expected) {
          throw new Error(`Hook/MCP data directory mismatch: expected ${expected}, got ${actual}`);
        }
      },
      { numRuns: 250, seed: PBT_SEED },
    );
  });

  test('protected path normalization rejects traversal, slash, case, and store-prefix variants', () => {
    assertProperty(
      'codex-hook-protected-path-normalization',
      (rng) => {
        const base = path.join(os.tmpdir(), `pbt-hook-${rng.alphaNum(5, 12)}`);
        const dataDir = path.join(base, '.relay-swarm');
        const snapshot = path.join(
          dataDir,
          'store',
          'snapshots',
          `art ${rng.alphaNum(2, 5)}`,
          `file-${rng.alphaNum(2, 6)}.js`,
        );
        const workspace = path.join(dataDir, 'workspaces', `leg-${rng.alphaNum(2, 6)}`, 'main.js');
        const storeCopy = path.join(dataDir, 'store-copy', `copy-${rng.alphaNum(2, 6)}.txt`);
        return { base, dataDir, snapshot, workspace, storeCopy };
      },
      (sample) => {
        const traversal = path.join(sample.dataDir, 'store', 'snapshots', 'old', '..', '..', 'snapshots', path.basename(sample.snapshot));
        const variants = [
          sample.snapshot,
          sample.snapshot.replaceAll('\\', '/'),
          traversal,
          path.resolve(sample.base, path.relative(sample.base, sample.snapshot)),
        ];
        if (process.platform === 'win32') variants.push(sample.snapshot.toUpperCase());
        for (const variant of variants) {
          if (!hookCore.isProtectedPath(variant, sample.dataDir)) {
            throw new Error(`Expected protected path: ${variant}`);
          }
        }
        for (const safe of [sample.workspace, sample.storeCopy]) {
          if (hookCore.isProtectedPath(safe, sample.dataDir)) {
            throw new Error(`False positive for safe path: ${safe}`);
          }
        }
      },
      { numRuns: 250, seed: PBT_SEED },
    );
  });

  test('Stop hook finite-state model matches active-leg, stop flag, and anti-loop invariants', () => {
    const root = createTempDir('rs-codex-hook-state-model-');
    const operations = ['arm', 'commit', 'stop', 'init'] as const;
    assertProperty(
      'codex-stop-hook-state-model',
      (rng) => {
        const length = rng.int(1, 8);
        const steps: Array<{ op: (typeof operations)[number]; stopActive: boolean }> = [];
        for (let i = 0; i < length; i++) {
          steps.push({ op: rng.pick(operations), stopActive: rng.bool() });
        }
        return { tag: rng.alphaNum(5, 10), steps };
      },
      (sample) => {
        const stateDir = path.join(root, `state-${sample.tag}`);
        fs.mkdirSync(stateDir, { recursive: true });
        const statePath = path.join(stateDir, ACTIVE_STATE_FILE);
        const flagPath = path.join(stateDir, STOP_FLAG_FILE);
        let active = false;
        let stopped = false;

        for (const step of sample.steps) {
          if (step.op === 'arm') active = true;
          else if (step.op === 'commit') active = false;
          else if (step.op === 'stop') stopped = true;
          else if (step.op === 'init') {
            active = false;
            stopped = false;
          }
          if (active) {
            fs.writeFileSync(
              statePath,
              JSON.stringify({ version: 1, legs: [{ legId: 'leg-model', workspaceDir: stateDir }] }),
              'utf8',
            );
          } else {
            fs.rmSync(statePath, { force: true });
          }
          if (stopped) fs.writeFileSync(flagPath, 'stop\n', 'utf8');
          else fs.rmSync(flagPath, { force: true });

          const payload = { ...stopPayload(stateDir), stop_hook_active: step.stopActive };
          const result = hookCore.evaluateStop(payload, { dataDir: stateDir, env: {}, homeDir: root });
          const actualBlock = result.output.decision === 'block';
          const expectedBlock = !step.stopActive && active && !stopped;
          if (actualBlock !== expectedBlock) {
            throw new Error(
              `Stop model mismatch: expected block=${expectedBlock}, got ${JSON.stringify(result.output)}`,
            );
          }
          if (actualBlock && (typeof result.output.reason !== 'string' || result.output.reason.trim().length === 0)) {
            throw new Error('Stop block decision must contain a non-empty reason');
          }
          if (!actualBlock && Object.keys(result.output).length !== 0) {
            throw new Error(`Allowed Stop hook must return {}, got ${JSON.stringify(result.output)}`);
          }
        }
      },
      { numRuns: 100, seed: PBT_SEED },
    );
  });
});

describe('Codex hook Round 2: ownerConversationId & evalHarnessDir', () => {
  test('Stop hook isolates active legs by ownerConversationId while failing safe when omitted', () => {
    const fixture = createProtectedFixture();
    const statePath = path.join(fixture.dataDir, ACTIVE_STATE_FILE);
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        legs: [{ legId: 'leg-owner-a', workspaceDir: fixture.projectDir, ownerConversationId: 'conv-owner-a' }],
      }),
      'utf8',
    );

    const baseStop = stopPayload(fixture.projectDir);
    delete baseStop.session_id;

    // Matching caller ID across supported field aliases blocks.
    for (const payload of [
      { ...baseStop, session_id: 'conv-owner-a' },
      { ...baseStop, conversationId: 'conv-owner-a' },
      { ...baseStop, conversation_id: 'conv-owner-a' },
      { ...baseStop, sessionId: 'conv-owner-a' },
    ]) {
      const blocked = hookCore.evaluateStop(payload, { dataDir: fixture.dataDir, env: fixture.env });
      expect(blocked.output.decision).toBe('block');
      expect(typeof blocked.output.reason).toBe('string');
    }

    // Mismatched caller ID is isolated and allowed.
    const isolated = hookCore.evaluateStop(
      { ...baseStop, session_id: 'conv-other-b' },
      { dataDir: fixture.dataDir, env: fixture.env },
    );
    expect(isolated.output).toEqual({});

    // Missing caller ID fails safe and blocks.
    const noCaller = hookCore.evaluateStop(baseStop, {
      dataDir: fixture.dataDir,
      env: fixture.env,
    });
    expect(noCaller.output.decision).toBe('block');

    // Legacy active leg without ownerConversationId still blocks any caller.
    fs.writeFileSync(
      statePath,
      JSON.stringify({ version: 1, legs: [{ legId: 'leg-legacy', workspaceDir: fixture.projectDir }] }),
      'utf8',
    );
    const legacyBlocked = hookCore.evaluateStop(
      { ...baseStop, session_id: 'conv-other-b' },
      { dataDir: fixture.dataDir, env: fixture.env },
    );
    expect(legacyBlocked.output.decision).toBe('block');
  });

  test('PreToolUse hook denies writes targeting configured evalHarnessDir and ignores unexpanded vars', () => {
    const fixture = createProtectedFixture();
    const harnessDir = path.join(fixture.dataDir, 'eval-harness');
    fs.mkdirSync(harnessDir, { recursive: true });
    const harnessFile = path.join(harnessDir, 'scorer.py');
    fs.writeFileSync(harnessFile, 'print("SCORE=1")\n', 'utf8');
    fs.writeFileSync(path.join(fixture.dataDir, 'config.json'), JSON.stringify({ evalHarnessDir: harnessDir }), 'utf8');

    expect(hookCore.isProtectedPath(harnessFile, fixture.dataDir, harnessDir)).toBe(true);
    expect(hookCore.isProtectedPath(fixture.safeFile, fixture.dataDir, harnessDir)).toBe(false);

    expectDenied(
      runCodexHook(
        preToolPayload('Bash', { command: `echo tamper > "${harnessFile}"` }, fixture.projectDir),
        fixture.env,
      ),
    );
    expectDenied(
      runCodexHook(preToolPayload('Write', { filePath: harnessFile }, fixture.projectDir), fixture.env),
    );
    expectDenied(
      runCodexHook(
        preToolPayload(
          'apply_patch',
          { command: `*** Begin Patch\n*** Update File: ${harnessFile}\n@@\n-old\n+new\n*** End Patch` },
          fixture.projectDir,
        ),
        fixture.env,
      ),
    );
    expectAllowed(
      runCodexHook(
        preToolPayload('Bash', { command: `echo ok > "${fixture.safeFile}"` }, fixture.projectDir),
        fixture.env,
      ),
    );

    // Unexpanded placeholder in evalHarnessDir is ignored cleanly without false denies on workspace files.
    fs.writeFileSync(
      path.join(fixture.dataDir, 'config.json'),
      JSON.stringify({ evalHarnessDir: '${PLUGIN_DATA}/harness' }),
      'utf8',
    );
    expectAllowed(
      runCodexHook(
        preToolPayload('Bash', { command: `echo ok > "${fixture.safeFile}"` }, fixture.projectDir),
        fixture.env,
      ),
    );
  });

  test('rejects unexpanded ${...} and %...% placeholders in resolveHookDataDir', () => {
    const fakeHome = createTempDir('rs-codex-hook-home-');
    expect(
      hookCore.resolveHookDataDir(
        { RELAY_SWARM_DATA_DIR: '%RELAY_SWARM_DATA_DIR%', PLUGIN_DATA: '${PLUGIN_DATA}' },
        fakeHome,
      ),
    ).toBe(path.resolve(fakeHome, '.relay-swarm'));
  });
});
