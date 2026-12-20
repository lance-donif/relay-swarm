#!/usr/bin/env node
/**
 * Cross-platform, bash-free MCP launcher for Antigravity (AGY).
 * Sanitizes empty or unexpanded data-dir env vars (${...} / %...%),
 * runs src/mcp-server.ts directly in-process on Bun or Node >= 23.6,
 * re-execs Node 22.6-23.5 with --experimental-strip-types, and falls
 * back to a real Bun executable if Node is < 22.6.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UNEXPANDED_VAR_RE = /\$\{[^}]+\}|%[^%]+%/;
const DATA_DIR_ENV_KEYS = new Set(['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']);

function sanitizeDataDirEnv(env = process.env) {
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

function parseNodeVersion(versionStr = process.versions.node) {
  const [majorStr = '0', minorStr = '0'] = String(versionStr).split('.');
  const major = Number.parseInt(majorStr, 10);
  const minor = Number.parseInt(minorStr, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

function isExecutableFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBunBinary(env = process.env, homeDir = os.homedir()) {
  const candidates = process.platform === 'win32'
    ? [
        path.join(homeDir, '.bun', 'bin', 'bun.exe'),
        path.join(homeDir, '.local', 'bin', 'bun.exe'),
      ]
    : [
        path.join(homeDir, '.bun', 'bin', 'bun'),
        '/usr/local/bun/bin/bun',
        path.join(homeDir, '.local', 'bin', 'bun'),
      ];

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const rawPath = env.PATH ?? env.Path ?? '';
  const exeName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  for (const entry of rawPath.split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, exeName);
    if (isExecutableFile(candidate)) return candidate;
  }

  return null;
}

function runChildAndExit(command, args) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  });

  const forwardSignal = (signal) => {
    try {
      if (!child.killed) child.kill(signal);
    } catch {
      // Child already exited.
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`[relay-swarm-mcp] Failed to launch ${command}: ${err.message}\n`);
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

sanitizeDataDirEnv(process.env);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const entrypoint = path.resolve(scriptDir, '..', 'src', 'mcp-server.ts');
const extraArgs = process.argv.slice(2);

if (typeof globalThis.Bun !== 'undefined') {
  const { startMcpServer } = await import('../src/mcp-server.ts');
  startMcpServer();
} else {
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
    const bunBin = findBunBinary();
    if (bunBin) {
      runChildAndExit(bunBin, ['run', entrypoint, ...extraArgs]);
    }
    process.stderr.write(
      `[relay-swarm-mcp] Error: Node.js ${process.versions.node} cannot run TypeScript directly and no Bun binary was found. Install Bun or upgrade Node.js to >= 22.6 (or >= 23.6 for flag-free TypeScript stripping).\n`,
    );
    process.exit(1);
  }
}
