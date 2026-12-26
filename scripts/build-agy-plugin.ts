#!/usr/bin/env node
/**
 * Builds a clean, self-contained Antigravity (AGY) plugin staging directory at
 * `dist/agy-plugin/relay-swarm/` using a strict whitelist (no symlinks, no
 * Codex/Gemini/test/formal artifacts, no node_modules).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUNTIME_SRC_FILES: readonly string[] = [
  'mcp-server.ts',
  'types.ts',
  'config.ts',
  'artifact-store.ts',
  'target-generator.ts',
  'evaluator.ts',
  'judge.ts',
  'logger.ts',
  'dashboard-types.ts',
  'dashboard-server.ts',
  'dashboard.ts',
  'bee-avatars.ts',
];

const REQUIRED_FILES: readonly string[] = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'assets/logo.svg',
  'rules/AGENTS.md',
  'scripts/run-mcp.mjs',
  'scripts/relay-hook.mjs',
  'scripts/open-panel.ts',
  'README.md',
];

const REQUIRED_DIRS: readonly string[] = [
  'skills/relay-swarm',
  'agents',
];

const OPTIONAL_DIRS: readonly string[] = [
  'sidecars/relay_board',
];

export const FORBIDDEN_STAGING_ENTRIES: readonly string[] = [
  '.mcp.json',
  'hooks',
  'commands',
  '.codex-plugin',
  '.agents',
  'gemini-extension.json',
  'CONTEXT.md',
  'ARCHITECTURE.md',
  'tests',
  'formal',
  'docs',
  'bun.lock',
  'tsconfig.json',
  'lemmascript.json',
  'node_modules',
  '.git',
  'dist',
  'scripts/run-mcp.sh',
  'scripts/relay-hook.sh',
  'scripts/codex-mcp.mjs',
  'scripts/codex-hook.mjs',
  'scripts/codex-hook-core.mjs',
  'scripts/check-reachability.ts',
  'scripts/build-agy-plugin.ts',
  'src/index.ts',
  'src/scheduler.ts',
];

const CHECKABLE_CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.json'];

export interface BuildAgyPluginOptions {
  repoRoot?: string;
  outDir?: string;
}

export interface StagingVerificationResult {
  files: string[];
  sha256Manifest: Record<string, string>;
  digest: string;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function assertNotSymlink(absPath: string): fs.Stats {
  const stat = fs.lstatSync(absPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Symlinks are forbidden in AGY staging bundle: ${absPath}`);
  }
  return stat;
}

function copyFileNoSymlink(srcAbs: string, dstAbs: string): void {
  const stat = assertNotSymlink(srcAbs);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file for staging copy: ${srcAbs}`);
  }
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  fs.copyFileSync(srcAbs, dstAbs);
}

function copyDirRecursiveNoSymlink(srcDirAbs: string, dstDirAbs: string): void {
  const stat = assertNotSymlink(srcDirAbs);
  if (!stat.isDirectory()) {
    throw new Error(`Expected directory for staging copy: ${srcDirAbs}`);
  }
  fs.mkdirSync(dstDirAbs, { recursive: true });
  const entries = fs.readdirSync(srcDirAbs).sort((a, b) => a.localeCompare(b));
  for (const entry of entries) {
    const childSrc = path.join(srcDirAbs, entry);
    const childDst = path.join(dstDirAbs, entry);
    const childStat = assertNotSymlink(childSrc);
    if (childStat.isDirectory()) {
      copyDirRecursiveNoSymlink(childSrc, childDst);
    } else if (childStat.isFile()) {
      fs.copyFileSync(childSrc, childDst);
    } else {
      throw new Error(`Unsupported entry type in staging copy: ${childSrc}`);
    }
  }
}

function collectRelativeFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dirAbs: string): void => {
    const entries = fs.readdirSync(dirAbs).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      const abs = path.join(dirAbs, entry);
      const stat = assertNotSymlink(abs);
      if (stat.isDirectory()) {
        walk(abs);
      } else if (stat.isFile()) {
        out.push(toPosix(path.relative(rootDir, abs)));
      } else {
        throw new Error(`Unsupported entry type in staging bundle: ${abs}`);
      }
    }
  };
  walk(rootDir);
  return out.sort((a, b) => a.localeCompare(b));
}

function stripCommentsFromJs(source: string): string {
  let out = '';
  let i = 0;
  let state: 'code' | 'single' | 'double' | 'template' | 'line-comment' | 'block-comment' = 'code';
  while (i < source.length) {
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
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'template';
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
      if (ch === '\\' && i + 1 < source.length) {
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

function resolveStagedImport(stagingRoot: string, fromFileRel: string, specifier: string): boolean {
  const cleanSpec = specifier.trim().split('?')[0]?.split('#')[0] ?? '';
  if (!cleanSpec || (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../'))) {
    return true;
  }
  const fromDir = path.dirname(path.join(stagingRoot, fromFileRel));
  const targetAbs = path.resolve(fromDir, cleanSpec);
  if (!isInsideDir(stagingRoot, targetAbs)) {
    return false;
  }
  try {
    if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) {
      return true;
    }
  } catch {
    return false;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = `${targetAbs}${ext}`;
    if (isInsideDir(stagingRoot, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return true;
    }
  }
  if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isDirectory()) {
    for (const ext of RESOLVE_EXTENSIONS) {
      const indexCandidate = path.join(targetAbs, `index${ext}`);
      if (isInsideDir(stagingRoot, indexCandidate) && fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
        return true;
      }
    }
  }
  return false;
}

function extractRelativeSpecifiers(source: string): string[] {
  const cleaned = stripCommentsFromJs(source);
  const found: string[] = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of cleaned.matchAll(re)) {
      const spec = match[1];
      if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
        found.push(spec);
      }
    }
  }
  return found;
}

function sha256File(absPath: string): string {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(absPath));
  return hash.digest('hex');
}

export function verifyStagingBundle(stagingDir: string): StagingVerificationResult {
  const resolvedRoot = path.resolve(stagingDir);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Staging directory does not exist: ${resolvedRoot}`);
  }

  for (const forbidden of FORBIDDEN_STAGING_ENTRIES) {
    const absForbidden = path.join(resolvedRoot, forbidden);
    if (fs.existsSync(absForbidden)) {
      throw new Error(`Forbidden entry found in AGY staging bundle: ${forbidden}`);
    }
  }

  const files = collectRelativeFiles(resolvedRoot);
  for (const rel of files) {
    if (rel.startsWith('scripts/verify-') || rel.startsWith('scripts/codex-') || rel.endsWith('.sh')) {
      throw new Error(`Forbidden script found in AGY staging bundle: ${rel}`);
    }
  }

  for (const required of [...REQUIRED_FILES, 'package.json']) {
    if (!files.includes(required)) {
      throw new Error(`Missing required file in AGY staging bundle: ${required}`);
    }
  }
  for (const reqDir of REQUIRED_DIRS) {
    const prefix = `${reqDir}/`;
    if (!files.some((f) => f.startsWith(prefix))) {
      throw new Error(`Missing or empty required directory in AGY staging bundle: ${reqDir}`);
    }
  }
  for (const srcName of RUNTIME_SRC_FILES) {
    const expected = `src/${srcName}`;
    if (!files.includes(expected)) {
      throw new Error(`Missing runtime source file in AGY staging bundle: ${expected}`);
    }
  }

  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    if (!CHECKABLE_CODE_EXTENSIONS.has(ext)) continue;
    const content = fs.readFileSync(path.join(resolvedRoot, rel), 'utf8');
    for (const spec of extractRelativeSpecifiers(content)) {
      if (!resolveStagedImport(resolvedRoot, rel, spec)) {
        throw new Error(`Unresolved or escaping relative import in staging bundle: ${rel} -> ${spec}`);
      }
    }
  }

  // Verify every Markdown relative link resolves inside the staging bundle (zero dangling links).
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  const externalSchemeRe = /^(?:https?:|mailto:|data:|customization:|conversation:|file:|#)/i;
  for (const rel of files) {
    if (path.extname(rel).toLowerCase() !== '.md') continue;
    const absMd = path.join(resolvedRoot, rel);
    const mdDir = path.dirname(absMd);
    const raw = fs.readFileSync(absMd, 'utf8');
    const stripped = raw.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const match of stripped.matchAll(mdLinkRe)) {
      const rawTarget = match[1]?.trim() ?? '';
      if (!rawTarget || externalSchemeRe.test(rawTarget) || rawTarget.startsWith('<') || rawTarget.includes('${')) {
        continue;
      }
      const noFragment = rawTarget.split('#')[0]?.split('?')[0] ?? '';
      if (!noFragment) continue;
      let decoded = noFragment;
      try {
        decoded = decodeURIComponent(noFragment);
      } catch {
        // Keep raw target if not valid percent-encoding.
      }
      const targetAbs = path.resolve(mdDir, decoded);
      if (!isInsideDir(resolvedRoot, targetAbs) || !fs.existsSync(targetAbs)) {
        throw new Error(`Broken or escaping Markdown link in staging bundle: ${rel} -> ${rawTarget}`);
      }
    }
  }

  const sha256Manifest: Record<string, string> = {};
  const digestHash = createHash('sha256');
  for (const rel of files) {
    const fileHash = sha256File(path.join(resolvedRoot, rel));
    sha256Manifest[rel] = fileHash;
    digestHash.update(`${fileHash}  ${rel}\n`);
  }

  return {
    files,
    sha256Manifest,
    digest: digestHash.digest('hex'),
  };
}

export function buildAgyPlugin(options?: BuildAgyPluginOptions): StagingVerificationResult & { outDir: string } {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(options?.repoRoot ?? path.resolve(scriptDir, '..'));
  const outDir = path.resolve(options?.outDir ?? path.join(repoRoot, 'dist', 'agy-plugin', 'relay-swarm'));

  if (outDir === path.dirname(outDir) || isInsideDir(outDir, repoRoot)) {
    throw new Error(`Refusing to delete unsafe outDir (repo root, ancestor, or fs root): ${outDir}`);
  }
  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  for (const relFile of REQUIRED_FILES) {
    const srcAbs = path.join(repoRoot, relFile);
    if (!fs.existsSync(srcAbs)) {
      throw new Error(`Required AGY plugin file missing: ${relFile}`);
    }
    copyFileNoSymlink(srcAbs, path.join(outDir, relFile));
  }

  for (const relDir of REQUIRED_DIRS) {
    const srcAbs = path.join(repoRoot, relDir);
    if (!fs.existsSync(srcAbs)) {
      throw new Error(`Required AGY plugin directory missing: ${relDir}`);
    }
    copyDirRecursiveNoSymlink(srcAbs, path.join(outDir, relDir));
  }

  for (const relDir of OPTIONAL_DIRS) {
    const srcAbs = path.join(repoRoot, relDir);
    if (fs.existsSync(srcAbs)) {
      copyDirRecursiveNoSymlink(srcAbs, path.join(outDir, relDir));
    }
  }

  for (const srcName of RUNTIME_SRC_FILES) {
    const relSrc = `src/${srcName}`;
    const srcAbs = path.join(repoRoot, relSrc);
    if (!fs.existsSync(srcAbs)) {
      throw new Error(`Required runtime source file missing: ${relSrc}`);
    }
    copyFileNoSymlink(srcAbs, path.join(outDir, relSrc));
  }

  // Minimal ESM marker so Node v24 never emits [MODULE_TYPELESS_PACKAGE_JSON] warnings on stderr.
  fs.writeFileSync(
    path.join(outDir, 'package.json'),
    `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`,
    'utf8',
  );

  const verification = verifyStagingBundle(outDir);
  return { outDir, ...verification };
}

function isMainModule(): boolean {
  try {
    const currentPath = fileURLToPath(import.meta.url);
    return Boolean(process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentPath));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = buildAgyPlugin();
  process.stdout.write(
    [
      `Built AGY staging bundle: ${result.outDir}`,
      `Files: ${result.files.length}`,
      `Manifest SHA-256: ${result.digest}`,
    ].join('\n') + '\n',
  );
}
