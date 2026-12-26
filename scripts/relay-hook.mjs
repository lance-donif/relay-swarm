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
 *   Stop anti-loop   -> {} when continuation/stop-hook active flag is true
 *   --legacy-decision emits "block" instead of "deny" / "continue".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTIVE_LEG_STATE_FILENAME = 'active-legs.json';
const ACTIVE_LEG_SHARD_RE = /^active-legs\.[0-9a-f-]{36}\.json$/i;
const STOP_FLAG_FILENAME = 'stop.flag';
const UNEXPANDED_VAR_RE = /\$\{[^}]+\}|%[^%]+%/;

const SNAPSHOT_DENY_REASON =
  'Relay Swarm artifact store (snapshots/, pool.json) and configured evalHarnessDir are strictly read-only to tools. Materialize a clean workspace leg and commit through relay_commit_leg instead.';
const ACTIVE_LEG_STOP_REASON =
  'Relay Swarm still has an active leg and no stop.flag is set. Commit or stop the active leg via relay_commit_leg / relay_stop before finishing.';

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'Write',
  'Edit',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const SHELL_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'terminal',
  'exec_command',
]);

const REDIRECTION_OPS = new Set(['>', '>>', '>|']);
const SEGMENT_OPS = new Set([';', '&&', '||', '|', '&', '(', ')', '\n', '\r']);
const SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh']);
const SHELL_COMMAND_FLAGS = new Set(['-c', '/c', '-command', '-encodedcommand', '-enc', '-ec', '-file']);
const CHANGE_DIR_COMMANDS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);
const MOVE_COMMANDS = new Set(['mv', 'move', 'rename', 'ren', 'move-item', 'mi', 'rename-item', 'rni']);
const DELETE_COMMANDS = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'remove-item', 'ri',
]);
const COPY_COMMANDS = new Set(['cp', 'copy', 'xcopy', 'install', 'copy-item', 'cpi']);
const CREATE_COMMANDS = new Set(['touch', 'mkdir', 'md', 'new-item', 'ni']);
const CONTENT_COMMANDS = new Set([
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc',
]);
const META_COMMANDS = new Set(['truncate', 'tee', 'chmod', 'chown', 'attrib', 'icacls', 'ln']);
const WRITE_API_PATTERN = /(?:\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|createWriteStream|write_text|write_bytes|writeTextFile)\b|shutil\.(?:rmtree|move|copy2?)|os\.(?:remove|unlink|rename|replace)|set-content|add-content|out-file|remove-item|copy-item|move-item|new-item|clear-content|\[(?:system\.)?io\.file\]::(?:write|delete|move|copy|append)|open\s*\([^)]*['"](?:w|a|x|wb|ab|w\+)['"])/i;

function diagnostic(message) {
  process.stderr.write(`[relay-swarm-hook] ${message}\n`);
}

function respond(obj) {
  fs.writeSync(1, `${JSON.stringify(obj)}\n`);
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

function readEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

function resolveDataDir(env = process.env, homeDir = os.homedir()) {
  for (const name of ['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']) {
    const value = readEnv(env, name);
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !UNEXPANDED_VAR_RE.test(trimmed)) {
        return path.resolve(trimmed);
      }
    }
  }
  return path.resolve(homeDir, '.relay-swarm');
}

function readStdinJson() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
  } catch (err) {
    diagnostic(`Failed to read stdin: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  if (!raw) {
    diagnostic('Ignoring empty hook input');
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      diagnostic('Ignoring non-object hook input');
      return null;
    }
    return parsed;
  } catch (err) {
    diagnostic(`Ignoring malformed JSON input: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function comparisonPath(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32'
    ? resolved.replaceAll('/', '\\').toLowerCase()
    : resolved;
}

function isPathInside(root, candidate) {
  const rootNorm = comparisonPath(root);
  const candidateNorm = comparisonPath(candidate);
  const rel = path.relative(rootNorm, candidateNorm);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalizeExistingPrefix(targetPath) {
  let current = path.resolve(targetPath);
  const missing = [];
  for (let depth = 0; depth < 256; depth++) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
      return path.resolve(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      missing.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(targetPath);
}

function matchesGenericRelaySnapshotPattern(targetPath) {
  const normalized = path.resolve(targetPath).replaceAll('\\', '/').toLowerCase();
  if (/(^|\/)\.relay-swarm\/snapshots(\/|$)/.test(normalized)) return true;
  if (/(^|\/)relay-swarm\/.*\/snapshots(\/|$)/.test(normalized)) return true;
  if (/(^|\/)snapshots(\/|$)/.test(normalized) && /relay[-_]swarm/i.test(normalized)) return true;
  const segments = normalized.split('/').filter(Boolean);
  const hasRelayRoot = segments.some(
    (segment) => segment === '.relay-swarm' || segment === 'relay-swarm' || segment === 'relay_swarm',
  );
  if (hasRelayRoot && segments.includes('snapshots')) return true;
  for (let i = 0; i + 1 < segments.length; i++) {
    if (
      segments[i] === 'store' &&
      (segments[i + 1] === 'snapshots' ||
        segments[i + 1] === 'pool.json' ||
        segments[i + 1] === 'pool.json.bak')
    ) {
      if (hasRelayRoot) return true;
    }
  }
  return false;
}

function readConfiguredEvalHarnessDir(dataDir) {
  const configPath = path.join(path.resolve(dataDir), 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.evalHarnessDir === 'string') {
      const trimmed = parsed.evalHarnessDir.trim();
      if (trimmed.length > 0 && !UNEXPANDED_VAR_RE.test(trimmed)) {
        return path.resolve(dataDir, trimmed);
      }
    }
  } catch {
    // Missing or unreadable config.json means no harness directory is configured.
  }
  return null;
}

function isProtectedPath(targetPath, dataDir, evalHarnessDir = null) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) return false;
  if (targetPath.includes('\0')) return false;

  let resolved;
  const protectedRoots = [];
  try {
    resolved = path.resolve(targetPath);
    protectedRoots.push(path.join(path.resolve(dataDir), 'store'));
    if (typeof evalHarnessDir === 'string' && evalHarnessDir.trim().length > 0) {
      protectedRoots.push(path.resolve(evalHarnessDir));
    }
  } catch {
    return false;
  }

  for (const root of protectedRoots) {
    if (isPathInside(root, resolved)) return true;
    try {
      const canonicalRoot = canonicalizeExistingPrefix(root);
      const canonicalTarget = canonicalizeExistingPrefix(resolved);
      if (isPathInside(canonicalRoot, canonicalTarget)) return true;
    } catch {
      // Fall through to lexical/generic checks.
    }
  }

  return matchesGenericRelaySnapshotPattern(resolved);
}

function expandEnvironment(token, env) {
  let out = token;
  out = out.replace(/%([^%]+)%/g, (match, name) => {
    const value = readEnv(env, String(name));
    return typeof value === 'string' ? value : match;
  });
  out = out.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (match, name) => {
    const value = readEnv(env, String(name));
    return typeof value === 'string' ? value : match;
  });
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
    const value = readEnv(env, String(name));
    return typeof value === 'string' ? value : match;
  });
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name) => {
    const upper = String(name).toUpperCase();
    if (!['HOME', 'USERPROFILE', 'PWD', 'TMPDIR', 'TEMP', 'TMP', 'PLUGIN_DATA', 'RELAY_SWARM_DATA_DIR'].includes(upper)) {
      return match;
    }
    const value = readEnv(env, String(name));
    return typeof value === 'string' ? value : match;
  });
  const homeDir = readEnv(env, 'HOME') || os.homedir();
  if (out === '~') {
    out = homeDir;
  } else if (out.startsWith('~/') || out.startsWith('~\\')) {
    out = path.join(homeDir, out.slice(2));
  }
  return out;
}

function resolvePathToken(rawToken, cwd, env) {
  if (typeof rawToken !== 'string') return null;
  let token = rawToken.trim();
  if (!token) return null;
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    token = token.slice(1, -1);
  }
  if (!token) return null;
  if (token.startsWith('file:')) {
    try {
      return fileURLToPath(new URL(token));
    } catch {
      try {
        return fileURLToPath(token);
      } catch {
        // Fall back to ordinary path handling.
      }
    }
  }
  token = expandEnvironment(token, env);
  try {
    return path.resolve(cwd, token);
  } catch {
    return null;
  }
}

function tokenizeShell(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  const flush = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === '\\' && next === '"') {
        current += '"';
        i++;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && next !== undefined && (/\s/.test(next) || ';|&<>()'.includes(next))) {
      current += next;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '>') {
      flush();
      if (next === '>' || next === '|') {
        tokens.push(ch + next);
        i++;
      } else {
        tokens.push('>');
      }
      continue;
    }
    if (ch === '<') {
      flush();
      if (next === '<') {
        tokens.push('<<');
        i++;
      } else {
        tokens.push('<');
      }
      continue;
    }
    if (ch === '|') {
      flush();
      if (next === '|') {
        tokens.push('||');
        i++;
      } else {
        tokens.push('|');
      }
      continue;
    }
    if (ch === '&') {
      flush();
      if (next === '&') {
        tokens.push('&&');
        i++;
      } else {
        tokens.push('&');
      }
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '(' || ch === ')') {
      flush();
      tokens.push(ch);
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function commandBasename(token) {
  if (typeof token !== 'string') return '';
  const normalized = token.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

function isOptionToken(token) {
  return typeof token === 'string' && (token.startsWith('-') || /^\/[a-z?]{1,2}$/i.test(token));
}

function positionalArgs(tokens) {
  return tokens.filter(
    (token) => !isOptionToken(token) && !SEGMENT_OPS.has(token) && !REDIRECTION_OPS.has(token),
  );
}

function isCandidateProtected(candidate, state) {
  const resolved = resolvePathToken(candidate, state.cwd, state.env);
  return Boolean(resolved && isProtectedPath(resolved, state.dataDir, state.evalHarnessDir ?? null));
}

function extractRedirectionTargets(segment) {
  const targets = [];
  for (let i = 0; i < segment.length - 1; i++) {
    if (!REDIRECTION_OPS.has(segment[i])) continue;
    const next = segment[i + 1];
    if (!next || SEGMENT_OPS.has(next) || REDIRECTION_OPS.has(next) || next.startsWith('&')) continue;
    targets.push(next);
  }
  return targets;
}

function collectPowerShellPathTargets(command, args) {
  const targets = [];
  const pathFlags = new Set(['-path', '-literalpath', '-filepath', '-destination']);
  for (let i = 0; i < args.length; i++) {
    if (pathFlags.has(args[i].toLowerCase()) && args[i + 1]) {
      targets.push(args[i + 1]);
      i++;
    }
  }
  if (targets.length > 0) return targets;
  const positionals = positionalArgs(args);
  if (command === 'copy-item' || command === 'cpi') {
    return positionals.length > 0 ? [positionals[positionals.length - 1]] : [];
  }
  if (
    command === 'set-content' || command === 'sc' ||
    command === 'add-content' || command === 'ac' ||
    command === 'out-file' || command === 'clear-content' || command === 'clc' ||
    command === 'new-item' || command === 'ni' ||
    command === 'move-item' || command === 'mi' ||
    command === 'rename-item' || command === 'rni'
  ) {
    return positionals.length > 0 ? [positionals[0]] : [];
  }
  return positionals;
}

function isRelativeProtectedStoreTarget(candidate) {
  const normalized = candidate
    .trim()
    .replace(/^['"`]|['"`]$/g, '')
    .replaceAll('\\', '/')
    .toLowerCase();
  return (
    /^(?:\.\/)?(?:store\/)?pool\.json(?:\.bak)?$/.test(normalized) ||
    /^(?:\.\/)?store\/snapshots(?:\/|$)/.test(normalized)
  );
}

function rawFallbackWritesProtected(rawCommand, state) {
  if (!WRITE_API_PATTERN.test(rawCommand)) return false;
  const candidates = [];
  for (const match of rawCommand.matchAll(/['"`]([^'"`]+)['"`]/g)) {
    const value = match[1];
    if (
      value &&
      (/[\\/]/.test(value) || /^file:/i.test(value) || /\.relay-swarm|relay[-_]swarm|snapshots|pool\.json/i.test(value))
    ) {
      candidates.push(value);
    }
  }
  const patterns = [
    /file:\/\/[^\s'"`;),]+/gi,
    /[A-Za-z]:[\\/][^\s'"`;),]+/g,
    /(?:\.{0,2}[\\/])?[^\s'"`;()]*(?:\.relay-swarm|relay[-_]swarm)[\\/][^\s'"`;()]*/gi,
    /(?:\.{0,2}[\\/])?[^\s'"`;()]*snapshots[\\/][^\s'"`;()]*/gi,
    /(?:\.{0,2}[\\/])?[^\s'"`;()]*pool\.json(?:\.bak)?/gi,
  ];
  for (const pattern of patterns) {
    for (const match of rawCommand.matchAll(pattern)) {
      if (match[0]) candidates.push(match[0].replace(/[.,;]+$/, ''));
    }
  }
  for (const candidate of candidates) {
    if (isRelativeProtectedStoreTarget(candidate) || isCandidateProtected(candidate, state)) {
      return true;
    }
  }
  return false;
}

function decodePowerShellEncodedCommand(encoded) {
  if (typeof encoded !== 'string') return null;
  const compact = encoded.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return null;
  }
  try {
    const buf = Buffer.from(compact, 'base64');
    if (buf.length === 0 || buf.length % 2 !== 0) return null;
    const decoded = buf.toString('utf16le');
    if (!decoded.trim() || decoded.includes('\0')) return null;
    return decoded;
  } catch {
    return null;
  }
}

function looksRiskyNestedCommand(rawCommand, state) {
  if (rawFallbackWritesProtected(rawCommand, state)) return true;
  if (/(?:^|\s)-(?:encodedcommand|enc|ec)(?:\s|$)/i.test(rawCommand)) return true;
  const tokens = tokenizeShell(rawCommand);
  const hasWriteCue =
    WRITE_API_PATTERN.test(rawCommand) ||
    tokens.some((tok) => {
      const b = commandBasename(tok);
      return (
        REDIRECTION_OPS.has(tok) ||
        DELETE_COMMANDS.has(b) ||
        MOVE_COMMANDS.has(b) ||
        COPY_COMMANDS.has(b) ||
        CREATE_COMMANDS.has(b) ||
        CONTENT_COMMANDS.has(b) ||
        META_COMMANDS.has(b)
      );
    });
  if (!hasWriteCue) return false;
  return (
    tokens.some((tok) => isRelativeProtectedStoreTarget(tok) || isCandidateProtected(tok, state)) ||
    /store[\\/](?:snapshots|pool\.json)|\.relay-swarm|relay[-_]swarm/i.test(rawCommand)
  );
}

function analyzeShellCommand(rawCommand, initialState, depth = 0) {
  if (depth > 4) {
    if (looksRiskyNestedCommand(rawCommand, initialState)) {
      diagnostic('Fail-safe deny on deeply nested command referencing protected store or encoded payload');
      return true;
    }
    return false;
  }
  const state = { ...initialState };
  const tokens = tokenizeShell(rawCommand);
  let segment = [];
  const segments = [];
  for (const token of tokens) {
    if (SEGMENT_OPS.has(token)) {
      if (segment.length > 0) {
        segments.push(segment);
        segment = [];
      }
    } else {
      segment.push(token);
    }
  }
  if (segment.length > 0) segments.push(segment);

  for (const seg of segments) {
    for (const target of extractRedirectionTargets(seg)) {
      if (isCandidateProtected(target, state)) return true;
    }
    let start = 0;
    while (start < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(seg[start])) start++;
    if (start >= seg.length) continue;
    const cmd = commandBasename(seg[start]);
    if (!cmd) continue;
    const args = seg.slice(start + 1);

    if (CHANGE_DIR_COMMANDS.has(cmd)) {
      const target = args.find((arg) => !isOptionToken(arg));
      if (target) {
        const resolved = resolvePathToken(target, state.cwd, state.env);
        if (resolved) state.cwd = resolved;
      }
      continue;
    }

    if (SHELL_COMMANDS.has(cmd)) {
      const isPowerShell = cmd === 'powershell' || cmd === 'pwsh';
      const isPosixShell = cmd === 'bash' || cmd === 'sh' || cmd === 'zsh' || cmd === 'dash' || cmd === 'fish';
      const flagIndex = args.findIndex((arg) => {
        const lower = arg.toLowerCase();
        if (SHELL_COMMAND_FLAGS.has(lower)) return true;
        return isPosixShell && /^-[a-z]*c$/i.test(arg);
      });
      if (flagIndex >= 0) {
        const flagLower = args[flagIndex].toLowerCase();
        if (isPowerShell && (flagLower === '-encodedcommand' || flagLower === '-enc' || flagLower === '-ec')) {
          if (flagIndex + 1 >= args.length) {
            diagnostic(`Fail-safe deny on ${cmd} ${flagLower} with missing payload`);
            return true;
          }
          const decoded = decodePowerShellEncodedCommand(args[flagIndex + 1]);
          if (!decoded) {
            diagnostic(`Fail-safe deny on undecodable ${cmd} ${flagLower} payload`);
            return true;
          }
          if (analyzeShellCommand(decoded, state, depth + 1)) return true;
        } else if (flagIndex + 1 < args.length) {
          const nested = args.slice(flagIndex + 1).join(' ');
          if (analyzeShellCommand(nested, state, depth + 1)) return true;
        }
      }
    }

    let writeTargets = [];
    if (
      DELETE_COMMANDS.has(cmd) ||
      CONTENT_COMMANDS.has(cmd) ||
      cmd === 'new-item' || cmd === 'ni' ||
      cmd === 'move-item' || cmd === 'mi' ||
      cmd === 'rename-item' || cmd === 'rni' ||
      MOVE_COMMANDS.has(cmd) ||
      META_COMMANDS.has(cmd)
    ) {
      if (
        cmd.startsWith('set-content') || cmd === 'sc' || cmd === 'add-content' || cmd === 'ac' ||
        cmd === 'out-file' || cmd === 'clear-content' || cmd === 'clc' ||
        cmd === 'remove-item' || cmd === 'ri' || cmd === 'copy-item' || cmd === 'cpi' ||
        cmd === 'move-item' || cmd === 'mi' || cmd === 'new-item' || cmd === 'ni' ||
        cmd === 'rename-item' || cmd === 'rni'
      ) {
        writeTargets = MOVE_COMMANDS.has(cmd)
          ? positionalArgs(args)
          : collectPowerShellPathTargets(cmd, args);
      } else if (cmd === 'chmod' || cmd === 'chown') {
        const pos = positionalArgs(args);
        writeTargets = pos.slice(1);
      } else if (cmd === 'ln') {
        const pos = positionalArgs(args);
        writeTargets = pos.length > 1 ? [pos[pos.length - 1]] : pos;
      } else {
        writeTargets = positionalArgs(args);
      }
    } else if (COPY_COMMANDS.has(cmd)) {
      const pos = positionalArgs(args);
      const targetDirTargets = [];
      for (let idx = 0; idx < args.length; idx++) {
        const a = args[idx];
        if ((a === '-t' || a === '--target-directory') && idx + 1 < args.length) {
          targetDirTargets.push(args[idx + 1]);
        } else if (a.startsWith('--target-directory=')) {
          targetDirTargets.push(a.slice('--target-directory='.length));
        }
      }
      writeTargets = targetDirTargets.length > 0
        ? targetDirTargets
        : (pos.length > 1 ? [pos[pos.length - 1]] : []);
    } else if (CREATE_COMMANDS.has(cmd)) {
      writeTargets = positionalArgs(args);
    } else if (cmd === 'robocopy') {
      const pos = positionalArgs(args);
      writeTargets = pos.length > 1 ? [pos[1]] : [];
    } else if (cmd === 'dd') {
      for (const arg of args) {
        if (arg.toLowerCase().startsWith('of=')) writeTargets.push(arg.slice(3));
      }
    } else if (cmd === 'sed' || cmd === 'perl') {
      const inPlace = args.some((arg) => arg === '-i' || arg.startsWith('-i'));
      if (inPlace) {
        writeTargets = positionalArgs(args);
      }
    }

    for (const target of writeTargets) {
      if (isCandidateProtected(target, state)) return true;
    }

    if (rawFallbackWritesProtected(seg.join(' '), state)) return true;
  }

  return false;
}

function getToolCall(payload) {
  return payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall)
    ? payload.toolCall
    : null;
}

function getToolInput(payload) {
  const toolCall = getToolCall(payload);
  if (toolCall && toolCall.args !== undefined) {
    return toolCall.args;
  }
  return (
    payload.toolInput ??
    payload.tool_input ??
    payload.args ??
    payload.arguments ??
    payload.parameters ??
    payload.input ??
    {}
  );
}

function extractPathFields(value, out = [], depth = 0) {
  if (depth > 6 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractPathFields(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (
        typeof item === 'string' &&
        /(?:path|file|target|dest|output|source|folder|dir|uri|url|location)/i.test(key)
      ) {
        out.push(item);
      } else if (item && typeof item === 'object') {
        extractPathFields(item, out, depth + 1);
      }
    }
  }
  return out;
}

function toolMayWrite(toolName) {
  if (WRITE_TOOLS.has(toolName)) return true;
  const lower = toolName.toLowerCase();
  const action = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
  return /(write|edit|patch|create|delete|remove|move|rename|copy|append|truncate|upload|save|put|post|update|set|commit|apply|replace|insert|mkdir|panel|report|chmod|chown)/i.test(action);
}

function denyPreToolUse(legacyDecision) {
  return {
    decision: legacyDecision ? 'block' : 'deny',
    reason: SNAPSHOT_DENY_REASON,
  };
}

function handlePreToolUse(payload, legacyDecision = false) {
  const toolCall = getToolCall(payload);
  const toolName = String(
    toolCall?.name ?? payload.toolName ?? payload.tool_name ?? payload.tool ?? payload.name ?? '',
  );
  const toolLower = toolName.toLowerCase();
  const toolInput = getToolInput(payload);
  const env = process.env;
  const dataDir = resolveDataDir(env);
  const cwd =
    typeof payload.cwd === 'string' && payload.cwd.trim()
      ? path.resolve(payload.cwd)
      : process.cwd();
  const evalHarnessDir = readConfiguredEvalHarnessDir(dataDir);
  const state = { cwd, env, dataDir, evalHarnessDir };

  if (
    toolInput === null ||
    (typeof toolInput !== 'string' &&
      (typeof toolInput !== 'object' || Array.isArray(toolInput)))
  ) {
    diagnostic(`Ignoring malformed toolInput for ${toolName || '<unknown>'}`);
    return {};
  }

  if (SHELL_TOOLS.has(toolLower) || toolLower.endsWith('.exec_command')) {
    const commandText =
      typeof toolInput === 'string'
        ? toolInput
        : typeof toolInput.command === 'string'
          ? toolInput.command
          : typeof toolInput.CommandLine === 'string'
            ? toolInput.CommandLine
            : typeof toolInput.cmd === 'string'
              ? toolInput.cmd
              : typeof toolInput.script === 'string'
                ? toolInput.script
                : '';
    if (!commandText.trim()) {
      diagnostic(`Ignoring ${toolName} input without a string command`);
      return {};
    }
    if (analyzeShellCommand(commandText, state)) {
      return denyPreToolUse(legacyDecision);
    }
    return {};
  }

  if (!toolMayWrite(toolName)) {
    return {};
  }

  const directCandidates = [
    toolInput.Path,
    toolInput.path,
    toolInput.filePath,
    toolInput.file_path,
    toolInput.targetFile,
    toolInput.TargetFile,
    toolInput.target_file,
    toolInput.destination,
  ].filter((v) => typeof v === 'string' && v.length > 0);
  const allCandidates = [...directCandidates, ...extractPathFields(toolInput)];

  for (const target of allCandidates) {
    if (isCandidateProtected(target, state)) {
      return denyPreToolUse(legacyDecision);
    }
  }

  return {};
}

function readActiveMarker(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      diagnostic(`Ignoring malformed active leg state at ${statePath}`);
      return [];
    }
    if (parsed.ownerPid !== undefined) {
      const pid = parsed.ownerPid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
        diagnostic(`Malformed active leg state at ${statePath}: invalid ownerPid`);
        return [];
      }
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') return [];
        if (!err || err.code !== 'EPERM') throw err;
      }
    }
    const rawLegs = Array.isArray(parsed.legs)
      ? parsed.legs
      : Array.isArray(parsed.activeLegs)
        ? parsed.activeLegs
        : null;
    if (!rawLegs) {
      diagnostic(`Malformed active leg state at ${statePath}: expected a legs array`);
      return [];
    }
    return rawLegs.filter(
      (leg) => leg && typeof leg === 'object' && !Array.isArray(leg) && (leg.legId || leg.workspaceDir),
    );
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    diagnostic(
      `Failed to read active leg state at ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

function readActiveLegMarkers(dataDir, callerConversationId) {
  let foundAnyMarker = false;
  const legs = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dataDir);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      diagnostic(
        `Failed to list active leg state at ${dataDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { foundAnyMarker: false, active: false };
  }
  const normalizedCaller =
    typeof callerConversationId === 'string' && callerConversationId.trim().length > 0
      ? callerConversationId.trim()
      : '';
  for (const name of entries) {
    if (name !== ACTIVE_LEG_STATE_FILENAME && !ACTIVE_LEG_SHARD_RE.test(name)) continue;
    foundAnyMarker = true;
    for (const leg of readActiveMarker(path.join(dataDir, name))) {
      const owner =
        typeof leg.ownerConversationId === 'string' && leg.ownerConversationId.trim().length > 0
          ? leg.ownerConversationId.trim()
          : '';
      if (owner && normalizedCaller && owner !== normalizedCaller) {
        continue;
      }
      legs.push(leg);
    }
  }
  return { foundAnyMarker, active: legs.length > 0 };
}

function poolHasActiveLeg(poolPath) {
  if (!fs.existsSync(poolPath)) return false;
  try {
    const pool = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
    if (!pool || typeof pool !== 'object') return false;
    if (Array.isArray(pool.activeLegs) && pool.activeLegs.length > 0) return true;
    if (Array.isArray(pool.legs)) {
      return pool.legs.some(
        (leg) =>
          leg &&
          typeof leg === 'object' &&
          (leg.status === 'active' ||
            leg.status === 'running' ||
            leg.status === 'in_progress'),
      );
    }
    if (pool.activeLegId || pool.currentLegId) return true;
    if (pool.status === 'running' || pool.status === 'active') return true;
  } catch (err) {
    diagnostic(
      `Failed to read pool state at ${poolPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return false;
}

function hasActiveLeg(dataDir, cwd, callerConversationId) {
  const markers = readActiveLegMarkers(dataDir, callerConversationId);
  if (markers.foundAnyMarker) {
    return markers.active;
  }
  // Fallback: check canonical <dataDir>/store/pool.json plus legacy <dataDir>/pool.json and cwd equivalents.
  const candidates = new Set([
    path.resolve(dataDir, 'store', 'pool.json'),
    path.resolve(dataDir, 'pool.json'),
    path.resolve(cwd, '.relay-swarm', 'store', 'pool.json'),
    path.resolve(cwd, '.relay-swarm', 'pool.json'),
  ]);
  for (const poolPath of candidates) {
    if (poolHasActiveLeg(poolPath)) return true;
  }
  return false;
}

function isStopHookActive(payload) {
  return (
    payload.continuationActive === true ||
    payload.continuation_active === true ||
    payload.stop_hook_active === true ||
    payload.stopHookActive === true ||
    payload.StopHookActive === true
  );
}

function handleStop(payload, legacyDecision = false) {
  // CRITICAL: prevent infinite continuation loops and respect non-normal terminations.
  if (isStopHookActive(payload)) {
    return {};
  }
  if (
    typeof payload.terminationReason === 'string' &&
    payload.terminationReason.length > 0 &&
    payload.terminationReason !== 'NO_TOOL_CALL'
  ) {
    return {};
  }

  const dataDir = resolveDataDir(process.env);
  const cwd =
    typeof payload.cwd === 'string' && payload.cwd.trim()
      ? path.resolve(payload.cwd)
      : process.cwd();
  const stopFlagPath = path.join(dataDir, STOP_FLAG_FILENAME);

  const callerConversationId =
    typeof payload.conversationId === 'string' && payload.conversationId.trim().length > 0
      ? payload.conversationId.trim()
      : undefined;

  try {
    if (fs.existsSync(stopFlagPath)) {
      return {};
    }
    if (hasActiveLeg(dataDir, cwd, callerConversationId)) {
      return {
        decision: legacyDecision ? 'block' : 'continue',
        reason: ACTIVE_LEG_STOP_REASON,
      };
    }
  } catch (err) {
    diagnostic(`Fail-open in stop handler: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }

  return {};
}

function normalizeEventName(value) {
  if (typeof value !== 'string') return '';
  const compact = value.trim().toLowerCase().replace(/[-_\s]/g, '');
  if (compact === 'pretooluse') return 'pre-tool-use';
  if (compact === 'stop') return 'stop';
  return value.trim();
}

const args = process.argv.slice(2);
const cliEvent = parseEventArg(args);
const legacyDecision = hasLegacyDecisionFlag(args);
const payload = readStdinJson();

if (!payload) {
  respond({});
}

const event = normalizeEventName(
  cliEvent || payload.hookEventName || payload.hook_event_name || '',
);

try {
  if (event === 'pre-tool-use') {
    respond(handlePreToolUse(payload, legacyDecision));
  } else if (event === 'stop') {
    respond(handleStop(payload, legacyDecision));
  } else {
    diagnostic(`Unknown --event value: ${event || '<missing>'}`);
    respond({});
  }
} catch (err) {
  diagnostic(`Fail-open after unexpected hook error: ${err instanceof Error ? err.message : String(err)}`);
  respond({});
}
