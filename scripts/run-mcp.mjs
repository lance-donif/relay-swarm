#!/usr/bin/env node
/**
 * Cross-platform, bash-free MCP launcher for Antigravity (AGY).
 * Sanitizes empty or unexpanded data-dir env vars (${...} / %...%),
 * runs src/mcp-server.ts directly in-process on Node >= 23.6, and
 * re-execs Node 22.6-23.5 with --experimental-strip-types.
 */
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UNEXPANDED_VAR_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_()]*%/;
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
    process.stderr.write(`[relay-swarm-mcp] Failed to launch ${command}: ${err.message}\n`);
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    if (signal) {
      process.exit(128 + (os.constants.signals[signal] ?? 0));
    }
    process.exit(code ?? 0);
  });
}

sanitizeDataDirEnv(process.env);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const entrypoint = path.resolve(scriptDir, '..', 'src', 'mcp-server.ts');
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
    `[relay-swarm-mcp] Error: Node.js ${process.versions.node} cannot run TypeScript directly. Upgrade Node.js to >= 22.6 (or >= 23.6 for flag-free TypeScript stripping).\n`,
  );
  process.exit(1);
}
