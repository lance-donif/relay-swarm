import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'gemini-extension.json');

const EXPECTED_MCP_TOOLS = [
  'relay_init',
  'relay_configure',
  'relay_status',
  'relay_get_logs',
  'relay_next_leg_spec',
  'relay_commit_leg',
  'relay_stop',
  'relay_report',
  'relay_panel',
] as const;

const EXPECTED_COMMANDS = [
  'commands/relay-swarm.toml',
  'commands/relay-swarm/board.toml',
  'commands/relay-swarm/panel.toml',
  'commands/relay-swarm/stop.toml',
] as const;

interface GeminiSetting {
  name?: unknown;
  description?: unknown;
  envVar?: unknown;
  sensitive?: unknown;
}

interface GeminiMcpServer {
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
}

interface GeminiExtensionManifest {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  contextFileName?: unknown;
  mcpServers?: Record<string, GeminiMcpServer | undefined>;
  settings?: GeminiSetting[];
}

function resolveGeminiTemplate(raw: string, extRoot: string): string {
  return raw
    .replaceAll('${extensionPath}', extRoot)
    .replaceAll('${/}', path.sep);
}

function parseJsonRpcLines(stdout: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON stderr/noise if any
    }
  }
  return results;
}

function readManifest(): { raw: string; parsed: GeminiExtensionManifest } {
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const parsedValue: unknown = JSON.parse(raw);
  if (parsedValue === null || typeof parsedValue !== 'object' || Array.isArray(parsedValue)) {
    throw new Error('gemini-extension.json must be a JSON object');
  }
  return { raw, parsed: parsedValue as GeminiExtensionManifest };
}

function collectTomlFiles(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.toml')) {
        out.push(path.relative(REPO_ROOT, fullPath).split(path.sep).join('/'));
      }
    }
  }
  return out.sort();
}

describe('Gemini CLI Extension (relay-swarm)', () => {
  test('gemini-extension.json parses cleanly and has all required keys without bash default syntax', () => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    const { raw, parsed } = readManifest();

    expect(raw).not.toMatch(/\$\{[^}]+:-/);
    expect(parsed.name).toBe('relay-swarm');
    expect(parsed.version).toBe('0.1.0');
    expect(typeof parsed.description).toBe('string');
    expect(String(parsed.description).length).toBeGreaterThan(10);
    expect(parsed.contextFileName).toBe('CONTEXT.md');
    expect(fs.existsSync(path.join(REPO_ROOT, 'GEMINI.md'))).toBe(false);

    const server = parsed.mcpServers?.relay_swarm;
    expect(server).toBeDefined();
    expect(server?.command).toBe('bash');
    expect(Array.isArray(server?.args)).toBe(true);
    expect(server?.cwd).toBe('${extensionPath}');

    expect(Array.isArray(parsed.settings)).toBe(true);
    expect(parsed.settings?.length).toBe(1);
    const setting = parsed.settings?.[0];
    expect(setting?.envVar).toBe('RELAY_SWARM_DATA_DIR');
    expect(setting?.sensitive).toBe(false);
    expect(typeof setting?.name).toBe('string');
    expect(typeof setting?.description).toBe('string');
  });

  test('CONTEXT.md exists and documents all 9 MCP tools and isolation rules', () => {
    const { parsed } = readManifest();
    const contextFile = typeof parsed.contextFileName === 'string' ? parsed.contextFileName : '';
    const contextPath = path.join(REPO_ROOT, contextFile);
    expect(fs.existsSync(contextPath)).toBe(true);

    const content = fs.readFileSync(contextPath, 'utf8');
    for (const toolName of EXPECTED_MCP_TOOLS) {
      expect(content).toContain(toolName);
    }
    expect(content).toContain('allow_peer_chat: false');
    expect(content).toContain('pool.json');
    expect(content).toContain('active-legs');
    expect(content).toContain('scripts/relay-hook.sh');
  });

  test('mcpServers.relay_swarm resolves to existing scripts/run-mcp.sh', () => {
    const { parsed } = readManifest();
    const server = parsed.mcpServers?.relay_swarm;
    const args = Array.isArray(server?.args) ? server.args : [];
    expect(args.length).toBeGreaterThanOrEqual(1);
    const firstArg = args[0];
    expect(typeof firstArg).toBe('string');
    const resolvedScript = path.resolve(resolveGeminiTemplate(String(firstArg), REPO_ROOT));
    expect(resolvedScript).toBe(path.join(REPO_ROOT, 'scripts', 'run-mcp.sh'));
    expect(fs.existsSync(resolvedScript)).toBe(true);
  });

  test('all commands/**/*.toml files exist, are non-empty, and contain description + prompt blocks', () => {
    const commandsDir = path.join(REPO_ROOT, 'commands');
    expect(fs.existsSync(commandsDir)).toBe(true);

    const discovered = collectTomlFiles(commandsDir);
    for (const expected of EXPECTED_COMMANDS) {
      expect(discovered).toContain(expected);
    }

    for (const relPath of discovered) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').trim();
      expect(content.length).toBeGreaterThan(0);
      expect(content).toMatch(/^description\s*=\s*"[^"]+"/m);
      expect(content).toMatch(/^prompt\s*=\s*"""[\s\S]+"""/m);
    }
  });

  test('scripts/run-mcp.sh responds to tools/list with all 9 tools including relay_panel', async () => {
    const { parsed } = readManifest();
    const server = parsed.mcpServers?.relay_swarm;
    const rawArg = Array.isArray(server?.args) && typeof server.args[0] === 'string'
      ? server.args[0]
      : '';
    const resolvedScript = resolveGeminiTemplate(rawArg, REPO_ROOT);
    const resolvedCwd = typeof server?.cwd === 'string'
      ? resolveGeminiTemplate(server.cwd, REPO_ROOT)
      : REPO_ROOT;

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-swarm-gemini-test-'));
    try {
      const requests = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'gemini-extension-test', version: '0.1.0' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        },
      ];

      const { exitCode, stdout, stderr } = await new Promise<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn(String(server?.command ?? 'bash'), [resolvedScript], {
          cwd: resolvedCwd,
          env: {
            ...process.env,
            RELAY_SWARM_DATA_DIR: tmpDataDir,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let out = '';
        let err = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ exitCode: code, stdout: out, stderr: err });
        });

        for (const req of requests) {
          child.stdin.write(`${JSON.stringify(req)}\n`);
        }
        child.stdin.end();
      });

      if (exitCode !== 0) {
        throw new Error(`run-mcp.sh exited with ${exitCode}: ${stderr}`);
      }

      const responses = parseJsonRpcLines(stdout);
      const listResponse = responses.find((msg) => msg.id === 2);
      expect(listResponse).toBeDefined();
      const result = listResponse?.result as { tools?: Array<{ name?: unknown }> } | undefined;
      const toolNames = (result?.tools ?? [])
        .map((t) => (typeof t.name === 'string' ? t.name : ''))
        .filter((name) => name.length > 0);

      expect(toolNames.length).toBe(EXPECTED_MCP_TOOLS.length);
      for (const expectedTool of EXPECTED_MCP_TOOLS) {
        expect(toolNames).toContain(expectedTool);
      }
    } finally {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });
});
