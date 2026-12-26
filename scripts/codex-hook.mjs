#!/usr/bin/env node
/**
 * Codex lifecycle hook adapter for relay-swarm.
 * Compatible with Bun and Node.js 18+; no POSIX shell is required.
 *
 * Protocol reference (Codex 0.171.0-alpha.13.2):
 *  PreToolUse deny:
 *    {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}
 *  Stop continue:
 *    {"decision":"block","reason":"..."}
 *  Allow / unknown / malformed input:
 *    {} on stdout, exit 0, diagnostic on stderr.
 */
import fs from 'node:fs';
import { evaluateHook } from './codex-hook-core.mjs';

function diagnostic(message) {
  try {
    fs.writeSync(2, `[relay-swarm-codex-hook] ${message}\n`);
  } catch {
    // Ignore closed stderr pipe.
  }
}

function respond(output) {
  try {
    const buf = Buffer.from(`${JSON.stringify(output)}\n`, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(1, buf, offset, buf.length - offset);
    }
  } catch (err) {
    diagnostic(`Failed to write hook output: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(0);
}

function parseEventArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice('--event='.length);
  }
  return undefined;
}

let payload = null;
try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed;
    else diagnostic('Ignoring non-object hook input');
  }
} catch (err) {
  diagnostic(`Ignoring malformed JSON input: ${err instanceof Error ? err.message : String(err)}`);
}

if (!payload) {
  respond({});
}

try {
  const result = evaluateHook(payload, parseEventArg(process.argv.slice(2)), { env: process.env });
  for (const warning of result.warnings ?? []) diagnostic(warning);
  respond(result.output ?? {});
} catch (err) {
  diagnostic(`Fail-open after hook error: ${err instanceof Error ? err.message : String(err)}`);
  respond({});
}
