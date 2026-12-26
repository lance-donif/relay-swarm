import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACTIVE_LEG_STATE_FILENAME = 'active-legs.json';
export const STOP_FLAG_FILENAME = 'stop.flag';
export const SNAPSHOT_DENY_REASON =
  'Relay Swarm artifact store is read-only to tools. Materialize a clean workspace leg and commit through relay_commit_leg instead.';
export const ACTIVE_LEG_STOP_REASON =
  'Relay Swarm still has an active leg and no stop.flag is set. Commit the active leg via relay_commit_leg or request relay_stop before finishing.';

function readEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

const UNEXPANDED_ENV_VAR_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_()]*%/;

export function resolveHookDataDir(env = process.env, homeDir = os.homedir()) {
  for (const name of ['RELAY_SWARM_DATA_DIR', 'PLUGIN_DATA']) {
    const value = readEnv(env, name);
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !UNEXPANDED_ENV_VAR_RE.test(trimmed)) {
        return path.resolve(trimmed);
      }
    }
  }
  return path.resolve(homeDir, '.relay-swarm');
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
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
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

const UNEXPANDED_VAR_RE = /\$\{[^}]+\}|%[^%]+%/;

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

export function isProtectedPath(targetPath, dataDir, evalHarnessDir = null) {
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
  const homeDir = readEnv(env, 'HOME') || readEnv(env, 'USERPROFILE') || os.homedir();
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
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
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

function stripOuterQuotes(token) {
  const trimmed = token.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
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

const REDIRECTION_OPS = new Set(['>', '>>', '>|']);
const SEGMENT_OPS = new Set([';', '&&', '||', '|', '&', '(', ')', '\n', '\r']);
const SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh']);
const SHELL_COMMAND_FLAGS = new Set(['-c', '/c', '-command', '-encodedcommand', '-enc', '-ec', '-file']);
const CHANGE_DIR_COMMANDS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);
const MOVE_COMMANDS = new Set(['mv', 'move', 'rename', 'ren', 'move-item', 'mi', 'rename-item', 'rni']);
const DELETE_COMMANDS = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'remove-item', 'ri', 'rmdir',
]);
const COPY_COMMANDS = new Set(['cp', 'copy', 'xcopy', 'install', 'copy-item', 'cpi']);
const CREATE_COMMANDS = new Set(['touch', 'mkdir', 'md', 'new-item', 'ni']);
const CONTENT_COMMANDS = new Set([
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc',
]);
const META_COMMANDS = new Set(['truncate', 'tee', 'chmod', 'chown', 'attrib', 'icacls', 'ln']);
const WRITE_API_PATTERN = /(?:\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|createWriteStream|write_text|write_bytes|writeTextFile|writeFile)\b|shutil\.(?:rmtree|move|copy2?)|os\.(?:remove|unlink|rename|replace)|set-content|add-content|out-file|remove-item|copy-item|move-item|new-item|clear-content|\[(?:system\.)?io\.file\]::(?:write|delete|move|copy|append)|open\s*\([^)]*['"](?:w|a|x|wb|ab|w\+)['"])/i;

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
  return tokens.filter((token) => !isOptionToken(token) && !SEGMENT_OPS.has(token) && !REDIRECTION_OPS.has(token));
}

function pushIfProtected(candidate, state, out) {
  const resolved = resolvePathToken(candidate, state.cwd, state.env);
  if (resolved && isProtectedPath(resolved, state.dataDir, state.evalHarnessDir ?? null)) {
    out.push(resolved);
    return true;
  }
  return false;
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
  if (command === 'set-content' || command === 'sc' || command === 'add-content' || command === 'ac' || command === 'out-file' || command === 'clear-content' || command === 'clc' || command === 'new-item' || command === 'ni' || command === 'move-item' || command === 'mi' || command === 'rename-item' || command === 'rni') {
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
  // Quoted literals are checked first so paths containing spaces survive intact.
  for (const match of rawCommand.matchAll(/['"`]([^'"`]+)['"`]/g)) {
    const value = match[1];
    if (value && (/[\\/]/.test(value) || /^file:/i.test(value) || /\.relay-swarm|relay[-_]swarm|snapshots|pool\.json/i.test(value))) {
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
    if (isRelativeProtectedStoreTarget(candidate) || pushIfProtected(candidate, state, [])) {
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

function analyzeShellCommand(rawCommand, initialState, depth = 0) {
  if (depth > 4) return true;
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
      if (pushIfProtected(target, state, [])) return true;
    }
    let start = 0;
    while (start < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(seg[start])) start++;
    if (start >= seg.length) continue;
    const commandToken = seg[start];
    const cmd = commandBasename(commandToken);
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
          if (flagIndex + 1 >= args.length) return true;
          const decoded = decodePowerShellEncodedCommand(args[flagIndex + 1]);
          if (!decoded) return true;
          if (analyzeShellCommand(decoded, state, depth + 1)) return true;
        } else if (flagIndex + 1 < args.length) {
          const nested = args.slice(flagIndex + 1).join(' ');
          if (analyzeShellCommand(nested, state, depth + 1)) return true;
        }
      }
    }

    const redirectionAlreadyCaught = false;
    void redirectionAlreadyCaught;

    let writeTargets = [];
    if (DELETE_COMMANDS.has(cmd) || CONTENT_COMMANDS.has(cmd) || cmd === 'new-item' || cmd === 'ni' || cmd === 'move-item' || cmd === 'mi' || cmd === 'rename-item' || cmd === 'rni' || MOVE_COMMANDS.has(cmd) || META_COMMANDS.has(cmd)) {
      if (cmd.startsWith('set-content') || cmd === 'add-content' || cmd === 'ac' || cmd === 'out-file' || cmd === 'clear-content' || cmd === 'clc' || cmd === 'remove-item' || cmd === 'ri' || cmd === 'copy-item' || cmd === 'cpi' || cmd === 'move-item' || cmd === 'mi' || cmd === 'new-item' || cmd === 'ni' || cmd === 'rename-item' || cmd === 'rni') {
        if (MOVE_COMMANDS.has(cmd)) writeTargets = positionalArgs(args);
        else writeTargets = collectPowerShellPathTargets(cmd, args);
      } else if (cmd === 'chmod' || cmd === 'chown') {
        const pos = positionalArgs(args);
        writeTargets = pos.slice(1);
      } else if (cmd === 'ln') {
        const pos = positionalArgs(args);
        writeTargets = pos.length > 1 ? [pos[pos.length - 1]] : pos;
      } else if (cmd === 'truncate' || cmd === 'tee' || cmd === 'attrib' || cmd === 'icacls') {
        writeTargets = positionalArgs(args);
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
      const inPlace = args.some((arg) => arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place='));
      if (inPlace) {
        writeTargets = positionalArgs(args);
      }
    }

    for (const target of writeTargets) {
      if (pushIfProtected(target, state, [])) return true;
    }

    if (rawFallbackWritesProtected(seg.join(' '), state)) return true;
  }
  return false;
}

function extractPatchTargets(commandText) {
  const targets = [];
  for (const rawLine of commandText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/i.exec(line);
    if (match && match[1]) {
      targets.push(stripOuterQuotes(match[1]));
    }
  }
  return targets;
}

function getToolInput(payload) {
  return (
    payload.tool_input ??
    payload.toolInput ??
    payload.arguments ??
    payload.args ??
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
      if (typeof item === 'string' && /(?:path|file|target|dest|output|source|folder|dir|uri|url|location)/i.test(key)) {
        out.push(item);
      } else if (item && typeof item === 'object') {
        extractPathFields(item, out, depth + 1);
      }
    }
  }
  return out;
}

function toolMayWrite(toolName) {
  const lower = toolName.toLowerCase();
  const action = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
  return /(write|edit|patch|create|delete|remove|move|rename|copy|append|truncate|upload|save|put|post|update|set|commit|apply|replace|insert|mkdir|panel|report|chmod|chown)/i.test(action);
}

export function evaluatePreToolUse(payload, options = {}) {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveHookDataDir(env, options.homeDir ?? os.homedir());
  const toolName = String(
    payload.tool_name ?? payload.toolName ?? payload.tool ?? payload.name ?? '',
  );
  const toolLower = toolName.toLowerCase();
  const toolInput = getToolInput(payload);
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim()
    ? path.resolve(payload.cwd)
    : process.cwd();
  const evalHarnessDir = readConfiguredEvalHarnessDir(dataDir);
  const state = { cwd, env, dataDir, evalHarnessDir };

  if (
    toolInput === null ||
    (typeof toolInput !== 'string' &&
      (typeof toolInput !== 'object' || Array.isArray(toolInput)))
  ) {
    return {
      output: {},
      warnings: [`Ignoring malformed tool_input for ${toolName || '<unknown>'}`],
    };
  }

  if (toolLower === 'apply_patch' || toolLower.endsWith('__apply_patch')) {
    const commandText = typeof toolInput === 'string'
      ? toolInput
      : typeof toolInput?.command === 'string'
        ? toolInput.command
        : typeof toolInput?.patch === 'string'
          ? toolInput.patch
          : typeof toolInput?.input === 'string'
            ? toolInput.input
            : '';
    if (!commandText.trim()) {
      return { output: {}, warnings: [`Ignoring ${toolName} input without a string patch payload`] };
    }
    for (const target of extractPatchTargets(commandText)) {
      if (pushIfProtected(target, state, [])) {
        return {
          output: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: SNAPSHOT_DENY_REASON,
            },
          },
          warnings: [],
        };
      }
    }
    return { output: {}, warnings: [] };
  }

  if (
    toolLower === 'bash' ||
    toolLower === 'exec_command' ||
    toolLower === 'shell' ||
    toolLower === 'terminal' ||
    toolLower === 'run_command' ||
    toolLower.endsWith('.exec_command')
  ) {
    const commandText = typeof toolInput === 'string'
      ? toolInput
      : typeof toolInput?.command === 'string'
        ? toolInput.command
        : typeof toolInput?.cmd === 'string'
          ? toolInput.cmd
          : typeof toolInput?.script === 'string'
            ? toolInput.script
            : '';
    if (!commandText.trim()) {
      return { output: {}, warnings: [`Ignoring ${toolName} input without a string command`] };
    }
    if (analyzeShellCommand(commandText, state)) {
      return {
        output: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: SNAPSHOT_DENY_REASON,
          },
        },
        warnings: [],
      };
    }
    return { output: {}, warnings: [] };
  }

  if (toolMayWrite(toolName)) {
    const candidates = extractPathFields(toolInput);
    for (const candidate of candidates) {
      const resolved = resolvePathToken(candidate, cwd, env);
      if (resolved && isProtectedPath(resolved, dataDir, evalHarnessDir)) {
        return {
          output: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: SNAPSHOT_DENY_REASON,
            },
          },
          warnings: [],
        };
      }
    }
  }

  return { output: {}, warnings: [] };
}

function readActiveMarker(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        legs: [],
        warnings: [`Ignoring malformed active leg state at ${statePath}`],
      };
    }
    // Legacy single-file hints have no owner. New hints die with their MCP
    // process, even when an abrupt exit bypasses dispose(). Signal 0 is a probe.
    if (parsed.ownerPid !== undefined) {
      const pid = parsed.ownerPid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
        return { legs: [], warnings: [`Malformed active leg state at ${statePath}: invalid ownerPid`] };
      }
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err.code === 'ESRCH') return { legs: [], warnings: [] };
        if (err.code !== 'EPERM') throw err;
      }
    }
    const warnings = [];
    const rawLegs = Array.isArray(parsed.legs)
      ? parsed.legs
      : Array.isArray(parsed.activeLegs)
        ? parsed.activeLegs
        : null;
    const legs = rawLegs ?? [];
    if (!rawLegs) {
      warnings.push(`Malformed active leg state at ${statePath}: expected a legs array`);
    }
    const validLegs = legs.filter(
      (leg) => leg && typeof leg === 'object' && !Array.isArray(leg) && (leg.legId || leg.workspaceDir),
    );
    if (validLegs.length !== legs.length) {
      warnings.push(`Ignoring ${legs.length - validLegs.length} malformed active leg entr${legs.length - validLegs.length === 1 ? 'y' : 'ies'} at ${statePath}`);
    }
    return { legs: validLegs, warnings };
  } catch (err) {
    // A concurrent commit or shutdown may remove a file after readdirSync.
    if (err.code === 'ENOENT') return { legs: [], warnings: [] };
    return {
      legs: [],
      warnings: [`Failed to read active leg state at ${statePath}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

export function readActiveLegState(dataDir, callerConversationId) {
  const legs = [];
  const warnings = [];
  const normalizedCaller =
    typeof callerConversationId === 'string' && callerConversationId.trim().length > 0
      ? callerConversationId.trim()
      : '';
  try {
    for (const name of fs.readdirSync(dataDir)) {
      if (name !== ACTIVE_LEG_STATE_FILENAME && !/^active-legs\.[0-9a-f-]{36}\.json$/i.test(name)) continue;
      const marker = readActiveMarker(path.join(dataDir, name));
      for (const leg of marker.legs) {
        const owner =
          typeof leg.ownerConversationId === 'string' && leg.ownerConversationId.trim().length > 0
            ? leg.ownerConversationId.trim()
            : '';
        if (owner && normalizedCaller && owner !== normalizedCaller) {
          continue;
        }
        legs.push(leg);
      }
      warnings.push(...marker.warnings);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.push(`Failed to list active leg state at ${dataDir}: ${err.message}`);
  }
  return { active: legs.length > 0, legs, warnings };
}

export function evaluateStop(payload, options = {}) {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveHookDataDir(env, options.homeDir ?? os.homedir());
  if (
    payload.stop_hook_active === true ||
    payload.stopHookActive === true ||
    payload.StopHookActive === true
  ) {
    return { output: {}, warnings: [] };
  }
  if (fs.existsSync(path.join(dataDir, STOP_FLAG_FILENAME))) {
    return { output: {}, warnings: [] };
  }
  const rawCaller =
    payload.conversationId ?? payload.conversation_id ?? payload.session_id ?? payload.sessionId;
  const callerConversationId =
    typeof rawCaller === 'string' && rawCaller.trim().length > 0 ? rawCaller.trim() : undefined;
  const state = readActiveLegState(dataDir, callerConversationId);
  if (state.active) {
    return {
      output: { decision: 'block', reason: ACTIVE_LEG_STOP_REASON },
      warnings: state.warnings,
    };
  }
  return { output: {}, warnings: state.warnings };
}

export function normalizeHookEventName(value) {
  if (typeof value !== 'string') return null;
  const compact = value.toLowerCase().replace(/[-_\s]/g, '');
  if (compact === 'pretooluse') return 'PreToolUse';
  if (compact === 'stop') return 'Stop';
  return null;
}

export function evaluateHook(payload, eventOverride, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { output: {}, warnings: ['Ignoring empty or non-object hook input'] };
  }
  const event = normalizeHookEventName(
    payload.hook_event_name ??
      payload.hookEventName ??
      payload.hook_event ??
      payload.hookEvent ??
      eventOverride,
  );
  if (!event) {
    return {
      output: {},
      warnings: [`Unsupported hook event: ${String(
        payload.hook_event_name ?? payload.hookEventName ?? payload.hook_event ?? eventOverride ?? '<missing>',
      )}`],
    };
  }
  return event === 'PreToolUse'
    ? evaluatePreToolUse(payload, options)
    : evaluateStop(payload, options);
}
