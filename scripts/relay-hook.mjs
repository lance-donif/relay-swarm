#!/usr/bin/env node
/**
 * Zero-dependency Antigravity lifecycle hook for relay-swarm.
 * Compatible with Bun and Node.js 18+.
 *
 * Usage:
 *   ./scripts/relay-hook.sh --event pre-tool-use [--legacy-decision]
 *   ./scripts/relay-hook.sh --event stop [--legacy-decision]
 *
 * Native Antigravity hook schema:
 *   PreToolUse block -> {"decision": "deny", "reason": "..."}
 *   Stop reminder    -> {"decision": "continue", "reason": "..."}
 *   Stop anti-loop   -> {} when continuationActive === true
 *   --legacy-decision emits "block" instead of "deny" / "continue".
 */
import fs from 'node:fs';
import path from 'node:path';

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'Write',
  'Edit',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function respond(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(0);
}

function parseEventArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--event=')) {
      return argv[i].slice('--event='.length);
    }
  }
  return '';
}

function hasLegacyDecisionFlag(argv) {
  return argv.includes('--legacy-decision');
}

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractTargetPaths(payload) {
  const input =
    payload.toolInput ??
    payload.tool_input ??
    payload.args ??
    payload.arguments ??
    payload.parameters ??
    {};
  if (!input || typeof input !== 'object') return [];

  const candidates = [
    input.path,
    input.filePath,
    input.file_path,
    input.targetFile,
    input.TargetFile,
    input.target_file,
    input.destination,
  ];
  return candidates.filter((v) => typeof v === 'string' && v.length > 0);
}

function isSnapshotPath(targetPath) {
  const normalized = path.normalize(targetPath).replaceAll('\\', '/');
  return /(^|\/)\.relay-swarm\/snapshots(\/|$)/.test(normalized) ||
    /(^|\/)relay-swarm\/.*\/snapshots(\/|$)/.test(normalized) ||
    /(^|\/)snapshots(\/|$)/.test(normalized) && /relay[-_]swarm/i.test(normalized);
}

function handlePreToolUse(payload, legacyDecision = false) {
  const toolName = String(
    payload.toolName ?? payload.tool_name ?? payload.tool ?? ''
  );

  // Fast path: unrelated tools pass immediately.
  if (!WRITE_TOOLS.has(toolName)) {
    return {};
  }

  const targets = extractTargetPaths(payload);
  for (const target of targets) {
    if (isSnapshotPath(target)) {
      return {
        decision: legacyDecision ? 'block' : 'deny',
        reason:
          'Relay Swarm artifact snapshots are strictly read-only. Materialize a clean workspace leg instead.',
      };
    }
  }

  return {};
}

function hasActiveLeg(dataDir) {
  const poolPath = path.join(dataDir, 'pool.json');
  if (!fs.existsSync(poolPath)) return false;

  const raw = fs.readFileSync(poolPath, 'utf8');
  const pool = JSON.parse(raw);
  if (!pool || typeof pool !== 'object') return false;

  if (Array.isArray(pool.activeLegs) && pool.activeLegs.length > 0) return true;
  if (Array.isArray(pool.legs)) {
    return pool.legs.some(
      (leg) =>
        leg &&
        typeof leg === 'object' &&
        (leg.status === 'active' ||
          leg.status === 'running' ||
          leg.status === 'in_progress')
    );
  }
  if (pool.activeLegId || pool.currentLegId) return true;
  if (pool.status === 'running' || pool.status === 'active') return true;
  return false;
}

function handleStop(payload, legacyDecision = false) {
  // CRITICAL: prevent infinite continuation loops.
  if (payload.continuationActive === true || payload.continuation_active === true) {
    return {};
  }

  const dataDir =
    process.env.RELAY_SWARM_DATA_DIR ||
    path.join(payload.cwd || process.cwd(), '.relay-swarm');
  const stopFlagPath = path.join(dataDir, 'stop.flag');

  try {
    if (fs.existsSync(stopFlagPath)) {
      return {};
    }
    if (hasActiveLeg(dataDir)) {
      return {
        decision: legacyDecision ? 'block' : 'continue',
        reason:
          'Relay Swarm still has an active leg in pool.json and no stop.flag is set. Commit or stop the active leg via relay_commit_leg / relay_stop before finishing.',
      };
    }
  } catch {
    // Fail open on unreadable state files.
    return {};
  }

  return {};
}

const args = process.argv.slice(2);
const event = parseEventArg(args);
const legacyDecision = hasLegacyDecisionFlag(args);
const payload = readStdinJson();

if (!payload) {
  respond({});
}

if (event === 'pre-tool-use') {
  respond(handlePreToolUse(payload, legacyDecision));
} else if (event === 'stop') {
  respond(handleStop(payload, legacyDecision));
} else {
  respond({});
}
