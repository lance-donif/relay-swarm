#!/usr/bin/env node
/**
 * Real-entrypoint BFS reachability graph checker for relay-swarm.
 *
 * Zero external runtime dependencies. Strict TypeScript (no `as any`).
 * Read-only with respect to repository sources; only writes when `--out <path>` is passed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type EdgeKind =
  | 'import'
  | 'export'
  | 'dynamic-import'
  | 'require'
  | 'url-ref'
  | 'shell-ref'
  | 'manifest-ref'
  | 'manifest-convention'
  | 'package-script';

export type EntrypointKind =
  | 'agy-manifest'
  | 'agy-mcp'
  | 'agy-hook'
  | 'agy-sidecar'
  | 'codex-manifest'
  | 'codex-mcp'
  | 'codex-hook'
  | 'gemini-manifest'
  | 'public-export'
  | 'cli'
  | 'build-script'
  | 'verify-script'
  | 'test';

export interface Entrypoint {
  file: string;
  kind: EntrypointKind;
  reason: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  specifier: string;
}

export interface BrokenEdge {
  from: string;
  kind: EdgeKind;
  specifier: string;
  attemptedPath: string;
}

export interface ReachableNode {
  file: string;
  depth: number;
  shortestPath: string[];
  entrypointKind: EntrypointKind;
  inDegree: number;
  outDegree: number;
}

export interface AreaSummary {
  total: number;
  reachable: number;
  unreachable: string[];
}

export interface CycleComponent {
  nodes: string[];
  selfLoop: boolean;
}

export interface ReachabilityReport {
  schemaVersion: 1;
  entrypoints: Entrypoint[];
  summary: {
    entrypointCount: number;
    reachableCount: number;
    runtimeReachableCount: number;
    buildOrTestOnlyCount: number;
    edgeCount: number;
    brokenEdgeCount: number;
    cycleCount: number;
    src: AreaSummary;
    scripts: AreaSummary;
    tests: AreaSummary;
  };
  runtimeReachable: string[];
  buildOrTestOnly: string[];
  reachable: Record<string, ReachableNode>;
  edges: GraphEdge[];
  brokenEdges: BrokenEdge[];
  cycles: CycleComponent[];
}

interface CliOptions {
  strict: boolean;
  json: boolean;
  mermaid: boolean;
  out?: string;
}

const SCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SHELL_EXTENSIONS = new Set(['.sh', '.bash']);
const JSON_EXTENSIONS = new Set(['.json']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache']);
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.json'];

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function relPosix(repoRoot: string, absPath: string): string {
  return toPosix(path.relative(repoRoot, absPath));
}

function isInsideRepo(repoRoot: string, absPath: string): boolean {
  const rel = path.relative(repoRoot, absPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function collectFilesRecursive(repoRoot: string, dirRel: string, predicate?: (rel: string) => boolean): string[] {
  const rootAbs = path.join(repoRoot, dirRel);
  if (!isDirectory(rootAbs)) return [];
  const results: string[] = [];
  const stack: string[] = [rootAbs];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(path.join(current, entry.name));
        }
      } else if (entry.isFile()) {
        const rel = relPosix(repoRoot, path.join(current, entry.name));
        if (!predicate || predicate(rel)) {
          results.push(rel);
        }
      }
    }
  }

  return results.sort();
}

function stripCommentsFromJs(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  let state: 'code' | 'single' | 'double' | 'template' | 'line-comment' | 'block-comment' = 'code';

  while (i < len) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line-comment';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block-comment';
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'single';
      } else if (ch === '"') {
        state = 'double';
      } else if (ch === '`') {
        state = 'template';
      }
      out += ch;
      i += 1;
    } else if (state === 'line-comment') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      i += 1;
    } else if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out += ' ';
        state = 'code';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      i += 1;
    }
  }

  return out;
}

function resolveCandidateFile(repoRoot: string, rawAbs: string): string | null {
  if (!isInsideRepo(repoRoot, rawAbs)) return null;
  if (isFile(rawAbs)) return relPosix(repoRoot, rawAbs);

  const ext = path.extname(rawAbs);
  if (!ext) {
    for (const candidateExt of RESOLVE_EXTENSIONS) {
      const withExt = `${rawAbs}${candidateExt}`;
      if (isInsideRepo(repoRoot, withExt) && isFile(withExt)) {
        return relPosix(repoRoot, withExt);
      }
    }
    if (isDirectory(rawAbs)) {
      for (const candidateExt of ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs']) {
        const indexFile = path.join(rawAbs, `index${candidateExt}`);
        if (isInsideRepo(repoRoot, indexFile) && isFile(indexFile)) {
          return relPosix(repoRoot, indexFile);
        }
      }
    }
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const stem = rawAbs.slice(0, -ext.length);
    for (const tsExt of ['.ts', '.tsx', '.mts', '.cts']) {
      const tsCandidate = `${stem}${tsExt}`;
      if (isInsideRepo(repoRoot, tsCandidate) && isFile(tsCandidate)) {
        return relPosix(repoRoot, tsCandidate);
      }
    }
  }

  return null;
}

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/');
}

function extractJsEdges(
  repoRoot: string,
  fromFile: string,
  content: string,
): { edges: GraphEdge[]; broken: BrokenEdge[] } {
  const cleaned = stripCommentsFromJs(content);
  const fromDir = path.dirname(path.join(repoRoot, fromFile));
  const edges: GraphEdge[] = [];
  const broken: BrokenEdge[] = [];
  const seen = new Set<string>();

  const record = (kind: EdgeKind, rawSpecifier: string): void => {
    const specifier = rawSpecifier.trim().split('?')[0]?.split('#')[0] ?? '';
    if (!specifier || !isLocalSpecifier(specifier)) return;
    // Ignore absolute filesystem paths outside repo root
    const absTarget = specifier.startsWith('/')
      ? path.resolve(specifier)
      : path.resolve(fromDir, specifier);
    if (!isInsideRepo(repoRoot, absTarget)) return;

    const resolved = resolveCandidateFile(repoRoot, absTarget);
    if (resolved) {
      const key = `${kind}:${resolved}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ from: fromFile, to: resolved, kind, specifier: rawSpecifier });
      }
    } else {
      const key = `broken:${kind}:${rawSpecifier}`;
      if (!seen.has(key)) {
        seen.add(key);
        broken.push({
          from: fromFile,
          kind,
          specifier: rawSpecifier,
          attemptedPath: relPosix(repoRoot, absTarget),
        });
      }
    }
  };

  // Side-effect import '...'
  const sideEffectImportRe = /\bimport\s+['"]([^'"]+)['"]/g;
  for (const match of cleaned.matchAll(sideEffectImportRe)) {
    const spec = match[1];
    if (spec) record('import', spec);
  }

  // Static import ... from '...' (disallow ';' so matches never span statements)
  const importFromRe = /\bimport\s+(?:type\s+)?[^;]*?\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of cleaned.matchAll(importFromRe)) {
    const spec = match[1];
    if (spec) record('import', spec);
  }

  // Export ... from '...'
  const exportFromRe = /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of cleaned.matchAll(exportFromRe)) {
    const spec = match[1];
    if (spec) record('export', spec);
  }

  // Dynamic import('...')
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of cleaned.matchAll(dynamicImportRe)) {
    const spec = match[1];
    if (spec) record('dynamic-import', spec);
  }

  // CommonJS require('...')
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of cleaned.matchAll(requireRe)) {
    const spec = match[1];
    if (spec) record('require', spec);
  }

  // new URL('...', import.meta.url)
  const urlRefRe = /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
  for (const match of cleaned.matchAll(urlRefRe)) {
    const spec = match[1];
    if (spec) record('url-ref', spec);
  }

  return { edges, broken };
}

function extractShellEdges(
  repoRoot: string,
  fromFile: string,
  content: string,
): { edges: GraphEdge[]; broken: BrokenEdge[] } {
  const fromDir = path.dirname(path.join(repoRoot, fromFile));
  const edges: GraphEdge[] = [];
  const broken: BrokenEdge[] = [];
  const seen = new Set<string>();

  const record = (specifier: string, baseDir: string): void => {
    const normalized = specifier.replace(/\\/g, '/').replace(/^['"]|['"]$/g, '');
    const absTarget = path.resolve(baseDir, normalized);
    if (!isInsideRepo(repoRoot, absTarget)) return;

    const resolved = resolveCandidateFile(repoRoot, absTarget);
    if (resolved) {
      const key = `shell-ref:${resolved}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ from: fromFile, to: resolved, kind: 'shell-ref', specifier });
      }
    } else if (/\.(ts|tsx|mjs|js|cjs|sh|qnt|json)$/.test(normalized)) {
      const key = `broken:shell-ref:${specifier}`;
      if (!seen.has(key)) {
        seen.add(key);
        broken.push({
          from: fromFile,
          kind: 'shell-ref',
          specifier,
          attemptedPath: relPosix(repoRoot, absTarget),
        });
      }
    }
  };

  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('#')) continue;

    // $SCRIPT_DIR/... or ${SCRIPT_DIR}/...
    const scriptDirRe = /\$(\{SCRIPT_DIR\}|SCRIPT_DIR)\/([^\s"'`;|&)]+)/g;
    for (const match of rawLine.matchAll(scriptDirRe)) {
      const rel = match[2];
      if (rel) record(rel, fromDir);
    }

    // $PLUGIN_ROOT/..., ${PLUGIN_ROOT}/..., $REPO_ROOT/..., ${REPO_ROOT}/...
    const rootVarRe = /\$(\{PLUGIN_ROOT\}|PLUGIN_ROOT|\{REPO_ROOT\}|REPO_ROOT)\/([^\s"'`;|&)]+)/g;
    for (const match of rawLine.matchAll(rootVarRe)) {
      const rel = match[2];
      if (rel) record(rel, repoRoot);
    }

    // Explicit relative local paths referencing scripts/, src/, or formal/
    const relPathRe = /(?:^|[\s"'=])((?:\.\.?\/)+(?:scripts|src|formal)\/[^\s"'`;|&)]+)/g;
    for (const match of rawLine.matchAll(relPathRe)) {
      const rel = match[1];
      if (rel) record(rel, fromDir);
    }
  }

  return { edges, broken };
}

function normalizeManifestPathCandidate(raw: string): string | null {
  let value = raw.trim();
  if (!value || value.includes('://')) return null;

  // Replace known env placeholders
  value = value
    .replace(/\$\{extensionPath\}(?:\$\{\/\}|[/\\])?/g, '')
    .replace(/\$\{\/\}/g, '/')
    .replace(/\$\{PLUGIN_ROOT\}[/\\]?/g, '')
    .replace(/%PLUGIN_ROOT%[/\\]?/g, '')
    .replace(/\\/g, '/');

  if (value.startsWith('./')) value = value.slice(2);
  if (!value || value.startsWith('$') || value.startsWith('%')) return null;
  if (path.isAbsolute(value)) return null;
  return value;
}

function extractPathsFromCommandString(command: string): string[] {
  const candidates: string[] = [];
  const quotedRe = /"([^"]+)"|'([^']+)'/g;
  for (const match of command.matchAll(quotedRe)) {
    const token = match[1] ?? match[2];
    if (token) candidates.push(token);
  }
  const unquotedRe = /(?:^|\s)((?:\$\{PLUGIN_ROOT\}|%PLUGIN_ROOT%|\.\.?)[/\\][^\s"']+)/g;
  for (const match of command.matchAll(unquotedRe)) {
    const token = match[1];
    if (token) candidates.push(token);
  }
  const bareDirRe = /(?:^|\s)((?:scripts|src|sidecars|rules)[/\\][^\s"']+)/g;
  for (const match of command.matchAll(bareDirRe)) {
    const token = match[1];
    if (token) candidates.push(token);
  }
  return candidates;
}

function collectJsonStringValues(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStringValues(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) {
      collectJsonStringValues(v, out);
    }
  }
}

function extractManifestEdges(
  repoRoot: string,
  fromFile: string,
  content: string,
): { edges: GraphEdge[]; broken: BrokenEdge[] } {
  const edges: GraphEdge[] = [];
  const broken: BrokenEdge[] = [];
  const seen = new Set<string>();

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { edges, broken };
  }

  const rawStrings: string[] = [];
  collectJsonStringValues(parsed, rawStrings);

  const fromDir = path.dirname(path.join(repoRoot, fromFile));
  const isSidecarManifest = path.posix.basename(fromFile) === 'sidecar.json';
  const checkCandidate = (rawValue: string, specifier: string): void => {
    const normalized = normalizeManifestPathCandidate(rawValue);
    if (!normalized) return;

    const candidates = isSidecarManifest
      ? [path.resolve(fromDir, normalized), path.resolve(repoRoot, normalized)]
      : [path.resolve(repoRoot, normalized)];
    let absTarget: string | null = null;
    for (const candidate of candidates) {
      if (isInsideRepo(repoRoot, candidate) && (isFile(candidate) || isDirectory(candidate))) {
        absTarget = candidate;
        break;
      }
    }
    if (!absTarget) {
      if (
        rawValue.includes('${PLUGIN_ROOT}') ||
        rawValue.includes('%PLUGIN_ROOT%') ||
        rawValue.includes('${extensionPath}') ||
        /^(?:\.\/)?(?:scripts|src|sidecars|rules)\//.test(normalized)
      ) {
        broken.push({
          from: fromFile,
          specifier,
          kind: 'manifest-ref',
          attemptedPath: normalized,
        });
      }
      return;
    }

    if (isFile(absTarget)) {
      const targetRel = relPosix(repoRoot, absTarget);
      if (targetRel === fromFile) return;
      const key = `manifest-ref:${targetRel}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ from: fromFile, to: targetRel, kind: 'manifest-ref', specifier });
      }
    } else if (isDirectory(absTarget) && normalized !== '.') {
      const dirRel = relPosix(repoRoot, absTarget);
      const files = collectFilesRecursive(repoRoot, dirRel);
      for (const f of files) {
        const key = `manifest-ref:${f}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push({ from: fromFile, to: f, kind: 'manifest-ref', specifier });
        }
      }
    }
  };

  for (const raw of rawStrings) {
    const isCommandLike =
      /\s/.test(raw.trim()) &&
      (raw.includes('${PLUGIN_ROOT}') ||
        raw.includes('%PLUGIN_ROOT%') ||
        raw.includes('./') ||
        /(?:^|\s)(?:scripts|src|sidecars|rules)[/\\]/.test(raw));
    if (isCommandLike) {
      const tokens = extractPathsFromCommandString(raw);
      if (tokens.length > 0) {
        for (const token of tokens) {
          checkCandidate(token, token);
        }
        continue;
      }
    }
    checkCandidate(raw, raw);
  }

  // agy plugin.json convention: automatically mounts mcp_config.json, hooks.json, skills/, agents/, rules/, sidecars/
  if (fromFile === 'plugin.json') {
    const conventionItems = ['mcp_config.json', 'hooks.json', 'skills', 'agents', 'rules', 'sidecars'];
    for (const item of conventionItems) {
      const absItem = path.join(repoRoot, item);
      if (isFile(absItem)) {
        const key = `manifest-convention:${item}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push({ from: fromFile, to: item, kind: 'manifest-convention', specifier: item });
        }
      } else if (isDirectory(absItem)) {
        for (const f of collectFilesRecursive(repoRoot, item)) {
          const key = `manifest-convention:${f}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push({ from: fromFile, to: f, kind: 'manifest-convention', specifier: `${item}/` });
          }
        }
      }
    }
  }

  return { edges, broken };
}

function discoverEntrypoints(repoRoot: string): Entrypoint[] {
  const candidates: Entrypoint[] = [
    { file: 'plugin.json', kind: 'agy-manifest', reason: 'Agy plugin manifest' },
    { file: 'mcp_config.json', kind: 'agy-mcp', reason: 'Agy MCP server config' },
    { file: 'hooks.json', kind: 'agy-hook', reason: 'Agy root lifecycle hooks config' },
    { file: 'gemini-extension.json', kind: 'gemini-manifest', reason: 'Gemini CLI extension manifest' },
    { file: '.codex-plugin/plugin.json', kind: 'codex-manifest', reason: 'Codex plugin manifest (read-only trace)' },
    { file: '.mcp.json', kind: 'codex-mcp', reason: 'Codex MCP server config (read-only trace)' },
    { file: 'hooks/hooks.json', kind: 'codex-hook', reason: 'Codex lifecycle hooks config (read-only trace)' },
    { file: 'src/index.ts', kind: 'public-export', reason: 'Public library entrypoint' },
    { file: 'scripts/open-panel.ts', kind: 'cli', reason: 'CLI panel server/exporter' },
  ];

  const entrypoints: Entrypoint[] = [];
  const seenFiles = new Set<string>();

  for (const ep of candidates) {
    if (isFile(path.join(repoRoot, ep.file)) && !seenFiles.has(ep.file)) {
      seenFiles.add(ep.file);
      entrypoints.push(ep);
    }
  }

  // Conditionally discover AGY sidecar manifests under sidecars/*/sidecar.json
  for (const sidecarManifest of collectFilesRecursive(
    repoRoot,
    'sidecars',
    (rel) => path.posix.basename(rel) === 'sidecar.json',
  )) {
    if (!seenFiles.has(sidecarManifest)) {
      seenFiles.add(sidecarManifest);
      entrypoints.push({
        file: sidecarManifest,
        kind: 'agy-sidecar',
        reason: 'Agy sidecar manifest',
      });
    }
  }

  // Discover test entrypoints (kept separate from runtime reachability)
  for (const testFile of collectFilesRecursive(repoRoot, 'tests', (rel) => rel.endsWith('.test.ts'))) {
    if (!seenFiles.has(testFile)) {
      seenFiles.add(testFile);
      entrypoints.push({
        file: testFile,
        kind: 'test',
        reason: 'Node test entrypoint',
      });
    }
  }

  // Parse package.json scripts referencing local scripts/... or src/... files
  const pkgPath = path.join(repoRoot, 'package.json');
  if (isFile(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && 'scripts' in parsed) {
        const scriptsVal = (parsed as { scripts?: unknown }).scripts;
        if (scriptsVal !== null && typeof scriptsVal === 'object') {
          const scriptEntries = Object.entries(scriptsVal as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          );
          for (const [name, cmd] of scriptEntries) {
            if (typeof cmd !== 'string') continue;
            const kind: EntrypointKind | null =
              name === 'mcp'
                ? 'cli'
                : name === 'test'
                  ? 'test'
                  : name === 'build:agy' || name.startsWith('build:')
                    ? 'build-script'
                    : name.startsWith('verify:')
                      ? 'verify-script'
                      : null;
            if (!kind) continue;
            const localPathRe = /(?:\.\/)?((?:scripts|src)\/[^\s"'`;|&)]+)/g;
            for (const match of cmd.matchAll(localPathRe)) {
              const rel = match[1];
              if (!rel) continue;
              const absScript = path.resolve(repoRoot, rel);
              if (isInsideRepo(repoRoot, absScript) && isFile(absScript) && !seenFiles.has(rel)) {
                seenFiles.add(rel);
                entrypoints.push({
                  file: rel,
                  kind,
                  reason: `package.json script "${name}"`,
                });
              }
            }
          }
        }
      }
    } catch {
      // Ignore malformed package.json here; handled by diagnostics if needed
    }
  }

  return entrypoints.sort((a, b) => a.file.localeCompare(b.file));
}

function extractEdgesForFile(
  repoRoot: string,
  fileRel: string,
): { edges: GraphEdge[]; broken: BrokenEdge[] } {
  const absPath = path.join(repoRoot, fileRel);
  if (!isFile(absPath)) return { edges: [], broken: [] };

  const ext = path.extname(fileRel).toLowerCase();
  if (!SCRIPT_EXTENSIONS.has(ext) && !SHELL_EXTENSIONS.has(ext) && !JSON_EXTENSIONS.has(ext)) {
    return { edges: [], broken: [] };
  }

  let content: string;
  try {
    content = fs.readFileSync(absPath, 'utf8');
  } catch {
    return { edges: [], broken: [] };
  }

  if (SCRIPT_EXTENSIONS.has(ext)) return extractJsEdges(repoRoot, fileRel, content);
  if (SHELL_EXTENSIONS.has(ext)) return extractShellEdges(repoRoot, fileRel, content);
  if (JSON_EXTENSIONS.has(ext)) return extractManifestEdges(repoRoot, fileRel, content);
  return { edges: [], broken: [] };
}

function findCycles(nodes: readonly string[], adjacency: ReadonlyMap<string, readonly string[]>): CycleComponent[] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: CycleComponent[] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adjacency.get(v) ?? [];
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        const curLow = lowlink.get(v) ?? 0;
        const wLow = lowlink.get(w) ?? 0;
        if (wLow < curLow) lowlink.set(v, wLow);
      } else if (onStack.has(w)) {
        const curLow = lowlink.get(v) ?? 0;
        const wIdx = indices.get(w) ?? 0;
        if (wIdx < curLow) lowlink.set(v, wIdx);
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (!w) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        cycles.push({ nodes: component.sort(), selfLoop: false });
      } else if (component.length === 1) {
        const single = component[0];
        if (single && (adjacency.get(single) ?? []).includes(single)) {
          cycles.push({ nodes: [single], selfLoop: true });
        }
      }
    }
  };

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles.sort((a, b) => (a.nodes[0] ?? '').localeCompare(b.nodes[0] ?? ''));
}

export function buildReachabilityReport(repoRoot: string): ReachabilityReport {
  const entrypoints = discoverEntrypoints(repoRoot);
  const visited = new Map<string, { depth: number; shortestPath: string[]; entrypointKind: EntrypointKind }>();
  const queue: string[] = [];
  const allEdges: GraphEdge[] = [];
  const allBrokenEdges: BrokenEdge[] = [];
  const edgeSeen = new Set<string>();
  const brokenSeen = new Set<string>();

  for (const ep of entrypoints) {
    if (!visited.has(ep.file)) {
      visited.set(ep.file, {
        depth: 0,
        shortestPath: [ep.file],
        entrypointKind: ep.kind,
      });
      queue.push(ep.file);
    }
  }

  const adjacency = new Map<string, string[]>();
  const inDegreeMap = new Map<string, number>();

  // BFS traversal
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (!current) continue;

    const currentInfo = visited.get(current);
    if (!currentInfo) continue;

    const { edges, broken } = extractEdgesForFile(repoRoot, current);
    edges.sort((a, b) => a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind));

    const neighbors: string[] = [];
    for (const edge of edges) {
      const eKey = `${edge.from}|${edge.to}|${edge.kind}`;
      if (!edgeSeen.has(eKey)) {
        edgeSeen.add(eKey);
        allEdges.push(edge);
        inDegreeMap.set(edge.to, (inDegreeMap.get(edge.to) ?? 0) + 1);
      }
      if (!neighbors.includes(edge.to)) {
        neighbors.push(edge.to);
      }
      if (!visited.has(edge.to)) {
        visited.set(edge.to, {
          depth: currentInfo.depth + 1,
          shortestPath: [...currentInfo.shortestPath, edge.to],
          entrypointKind: currentInfo.entrypointKind,
        });
        queue.push(edge.to);
      }
    }
    adjacency.set(current, neighbors.sort());

    for (const b of broken) {
      const bKey = `${b.from}|${b.specifier}|${b.kind}`;
      if (!brokenSeen.has(bKey)) {
        brokenSeen.add(bKey);
        allBrokenEdges.push(b);
      }
    }
  }

  allEdges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind));
  allBrokenEdges.sort((a, b) => a.from.localeCompare(b.from) || a.specifier.localeCompare(b.specifier));

  const reachable: Record<string, ReachableNode> = {};
  const sortedReachableFiles = [...visited.keys()].sort();
  for (const file of sortedReachableFiles) {
    const info = visited.get(file);
    if (!info) continue;
    reachable[file] = {
      file,
      depth: info.depth,
      shortestPath: info.shortestPath,
      entrypointKind: info.entrypointKind,
      inDegree: inDegreeMap.get(file) ?? 0,
      outDegree: (adjacency.get(file) ?? []).length,
    };
  }

  const summarizeArea = (dir: string, predicate: (rel: string) => boolean): AreaSummary => {
    const files = collectFilesRecursive(repoRoot, dir, predicate);
    const unreachable = files.filter((f) => !visited.has(f));
    return {
      total: files.length,
      reachable: files.length - unreachable.length,
      unreachable,
    };
  };

  const srcSummary = summarizeArea('src', (rel) => rel.endsWith('.ts'));
  const scriptsSummary = summarizeArea('scripts', (rel) => /\.(ts|mjs|js|sh)$/.test(rel));
  const testsSummary = summarizeArea('tests', (rel) => rel.endsWith('.ts'));

  const cycles = findCycles(sortedReachableFiles, adjacency);

  const runtimeVisited = new Set<string>();
  const runtimeQueue: string[] = [];
  for (const ep of entrypoints) {
    if (ep.kind === 'verify-script' || ep.kind === 'build-script' || ep.kind === 'test') {
      continue;
    }
    if (!runtimeVisited.has(ep.file)) {
      runtimeVisited.add(ep.file);
      runtimeQueue.push(ep.file);
    }
  }
  let rtHead = 0;
  while (rtHead < runtimeQueue.length) {
    const current = runtimeQueue[rtHead];
    rtHead += 1;
    if (!current) continue;
    for (const next of adjacency.get(current) ?? []) {
      if (!runtimeVisited.has(next)) {
        runtimeVisited.add(next);
        runtimeQueue.push(next);
      }
    }
  }
  const runtimeReachable = [...runtimeVisited].sort();
  const buildOrTestOnly = sortedReachableFiles.filter((f) => !runtimeVisited.has(f));

  return {
    schemaVersion: 1,
    entrypoints,
    summary: {
      entrypointCount: entrypoints.length,
      reachableCount: sortedReachableFiles.length,
      runtimeReachableCount: runtimeReachable.length,
      buildOrTestOnlyCount: buildOrTestOnly.length,
      edgeCount: allEdges.length,
      brokenEdgeCount: allBrokenEdges.length,
      cycleCount: cycles.length,
      src: srcSummary,
      scripts: scriptsSummary,
      tests: testsSummary,
    },
    runtimeReachable,
    buildOrTestOnly,
    reachable,
    edges: allEdges,
    brokenEdges: allBrokenEdges,
    cycles,
  };
}

function renderMermaid(report: ReachabilityReport): string {
  const idMap = new Map<string, string>();
  const getNodeId = (file: string): string => {
    const existing = idMap.get(file);
    if (existing) return existing;
    const id = `n${idMap.size}`;
    idMap.set(file, id);
    return id;
  };

  const lines: string[] = ['flowchart LR'];
  for (const ep of report.entrypoints) {
    const id = getNodeId(ep.file);
    lines.push(`  ${id}["${ep.file}"]`);
  }

  const interestingEdges = report.edges.filter(
    (e) =>
      e.kind !== 'manifest-convention' &&
      (e.from.startsWith('src/') ||
        e.to.startsWith('src/') ||
        e.from.endsWith('.json') ||
        e.from.endsWith('.sh') ||
        e.from.endsWith('.mjs')),
  );

  const seenEdge = new Set<string>();
  for (const edge of interestingEdges) {
    const pairKey = `${edge.from}->${edge.to}`;
    if (seenEdge.has(pairKey)) continue;
    seenEdge.add(pairKey);
    const fromId = getNodeId(edge.from);
    const toId = getNodeId(edge.to);
    lines.push(`  ${fromId}["${edge.from}"] --> ${toId}["${edge.to}"]`);
  }

  return lines.join('\n');
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    strict: false,
    json: false,
    mermaid: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict') {
      options.strict = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--mermaid') {
      options.mermaid = true;
    } else if (arg === '--out') {
      const val = argv[i + 1];
      if (!val) throw new Error('Missing value for --out');
      options.out = val;
      i += 1;
    }
  }

  return options;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');

  const report = buildReachabilityReport(repoRoot);
  const jsonOutput = `${JSON.stringify(report, null, 2)}\n`;

  if (options.out) {
    const absOut = path.resolve(repoRoot, options.out);
    writeFileAtomic(absOut, jsonOutput);
  }

  if (options.json) {
    process.stdout.write(jsonOutput);
  } else if (options.mermaid) {
    process.stdout.write(`${renderMermaid(report)}\n`);
  } else {
    const { summary } = report;
    process.stdout.write(
      [
        `Relay Swarm Reachability Graph (BFS from ${summary.entrypointCount} real entrypoints)`,
        `  Reachable files:   ${summary.reachableCount} (${summary.edgeCount} edges)`,
        `  Runtime reachable: ${summary.runtimeReachableCount} (build/test-only: ${summary.buildOrTestOnlyCount})`,
        `  src/*.ts:          ${summary.src.reachable}/${summary.src.total} reachable, ${summary.src.unreachable.length} unreachable`,
        `  scripts/:          ${summary.scripts.reachable}/${summary.scripts.total} reachable, ${summary.scripts.unreachable.length} unreachable`,
        `  tests/:            ${summary.tests.reachable}/${summary.tests.total} reachable (info only)`,
        `  Broken edges:      ${summary.brokenEdgeCount}`,
        `  Cycles (SCCs):     ${summary.cycleCount}`,
      ].join('\n') + '\n',
    );
    if (summary.src.unreachable.length > 0) {
      process.stdout.write(`  Unreachable src/:  ${summary.src.unreachable.join(', ')}\n`);
    }
    if (report.brokenEdges.length > 0) {
      process.stdout.write('  Broken edge list:\n');
      for (const b of report.brokenEdges) {
        process.stdout.write(`    - ${b.from} -> ${b.specifier} (${b.kind}, tried ${b.attemptedPath})\n`);
      }
    }
    if (report.cycles.length > 0) {
      process.stdout.write('  Cycle components:\n');
      for (const c of report.cycles) {
        process.stdout.write(`    - [${c.nodes.join(', ')}]${c.selfLoop ? ' (self-loop)' : ''}\n`);
      }
    }
    if (options.out) {
      process.stdout.write(`  Wrote report to:   ${options.out}\n`);
    }
  }

  const strictFailed = options.strict && (report.summary.src.unreachable.length > 0 || report.summary.brokenEdgeCount > 0);
  if (strictFailed) {
    process.exit(1);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isDirectRun) {
  main();
}
