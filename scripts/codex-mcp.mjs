#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UNEXPANDED_VAR_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_()]*%/;
const DATA_DIR_ENV_KEYS = new Set(['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']);

export function sanitizeDataDirEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (!DATA_DIR_ENV_KEYS.has(key.toUpperCase())) continue;
    const value = env[key];
    if (typeof value !== 'string') {
      delete env[key];
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || UNEXPANDED_VAR_RE.test(trimmed)) {
      delete env[key];
    }
  }
}

function hasNonEmptyEnv(name) {
  const target = name.toUpperCase();
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() !== target) continue;
    const value = process.env[key];
    if (typeof value === 'string' && value.trim().length > 0) return true;
  }
  return false;
}

/**
 * Codex 0.171 injects PLUGIN_DATA into plugin hooks, but legacy compatibility
 * .mcp.json launchers do not receive it automatically. When launched from
 * <CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>, derive the exact
 * legacy plugin data root (<CODEX_HOME>/plugins/data/<plugin>-<marketplace>)
 * so the MCP server and bundled Codex hooks share one data directory.
 */
export function deriveCodexPluginDataDir(pluginRoot) {
  const root = path.resolve(pluginRoot);
  const pluginDir = path.dirname(root);
  const marketplaceDir = path.dirname(pluginDir);
  const cacheDir = path.dirname(marketplaceDir);
  const pluginsDir = path.dirname(cacheDir);
  const codexHome = path.dirname(pluginsDir);
  if (
    path.basename(cacheDir).toLowerCase() !== 'cache' ||
    path.basename(pluginsDir).toLowerCase() !== 'plugins'
  ) {
    return null;
  }
  const pluginName = path.basename(pluginDir);
  const marketplaceName = path.basename(marketplaceDir);
  const versionName = path.basename(root);
  if (!pluginName || !marketplaceName || !versionName || !codexHome) return null;
  return path.join(codexHome, 'plugins', 'data', `${pluginName}-${marketplaceName}`);
}

function parseNodeVersion(versionStr = process.versions.node) {
  const [majorStr = '0', minorStr = '0'] = String(versionStr).split('.');
  const major = Number.parseInt(majorStr, 10);
  const minor = Number.parseInt(minorStr, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

function runChildAndExit(command, args) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  });

  let childExited = false;
  child.on('exit', () => {
    childExited = true;
  });
  const forwardSignal = (signal) => {
    try {
      if (!childExited && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    } catch {
      // Child already exited.
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`[relay-swarm-codex-mcp] Failed to launch ${command}: ${err.message}\n`);
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    if (signal) {
      process.exit(128 + (os.constants.signals[signal] ?? 0));
    }
    process.exit(code ?? 0);
  });
}

function isDirectExecution() {
  try {
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    if (!process.argv[1]) return false;
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  sanitizeDataDirEnv(process.env);

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scriptDir, '..');
  if (!hasNonEmptyEnv('RELAY_SWARM_DATA_DIR') && !hasNonEmptyEnv('PLUGIN_DATA')) {
    const derived = deriveCodexPluginDataDir(pluginRoot);
    if (derived) {
      try {
        fs.mkdirSync(derived, { recursive: true });
        process.env.PLUGIN_DATA = derived;
      } catch (err) {
        process.stderr.write(
          `[relay-swarm-codex-mcp] Warning: failed to create derived PLUGIN_DATA (${derived}): ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  const entrypoint = path.resolve(pluginRoot, 'src', 'mcp-server.ts');
  const extraArgs = process.argv.slice(2);

  const nodeVer = parseNodeVersion();
  if (nodeVer && (nodeVer.major > 23 || (nodeVer.major === 23 && nodeVer.minor >= 6))) {
    const { startMcpServer } = await import('../src/mcp-server.ts');
    startMcpServer();
  } else if (
    nodeVer &&
    ((nodeVer.major === 22 && nodeVer.minor >= 6) || (nodeVer.major === 23 && nodeVer.minor < 6))
  ) {
    runChildAndExit(process.execPath, ['--experimental-strip-types', entrypoint, ...extraArgs]);
  } else {
    process.stderr.write(
      `[relay-swarm-codex-mcp] Error: Node.js ${process.versions.node} cannot run TypeScript directly. Upgrade Node.js to >= 22.6 (or >= 23.6 for flag-free TypeScript stripping).\n`,
    );
    process.exit(1);
  }
}
