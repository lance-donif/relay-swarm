import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ContractStats {
  file: string;
  requiresCount: number;
  ensuresCount: number;
  invariantCount: number;
  exportedFunctions: number;
}

interface ExecutableSpec {
  command: string;
  prefixArgs: string[];
  display: string;
}

function resolveNodeBin(): string {
  if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
    return process.execPath;
  }
  const bunWhich = (globalThis as { Bun?: { which?: (cmd: string) => string | null } }).Bun?.which;
  const found = bunWhich?.('node');
  if (found) return found;
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

function findBinOnPath(name: string, repoRoot: string): string | null {
  const isWin = process.platform === 'win32';
  const pathExts = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0)
    : [''];

  const localBinDir = join(repoRoot, 'node_modules', '.bin');
  const localCandidates = isWin
    ? [join(localBinDir, `${name}.cmd`), join(localBinDir, `${name}.exe`), join(localBinDir, name)]
    : [join(localBinDir, name)];
  for (const candidate of localCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const ext of pathExts) {
      const candidate = join(dir, isWin ? `${name}${ext}` : name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveLsc(repoRoot: string): ExecutableSpec | null {
  const lscEntry = join(repoRoot, 'node_modules', 'lemmascript', 'tools', 'dist', 'lsc.js');
  if (existsSync(lscEntry)) {
    return {
      command: resolveNodeBin(),
      prefixArgs: [lscEntry],
      display: `${lscEntry} (via node)`,
    };
  }
  const found = findBinOnPath('lsc', repoRoot);
  if (found) {
    return {
      command: found,
      prefixArgs: [],
      display: found,
    };
  }
  return null;
}

function runExec(
  spec: ExecutableSpec,
  args: string[],
  encoding: 'utf8' | 'inherit',
): ReturnType<typeof spawnSync> {
  const isCmdShim = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(spec.command);
  const finalArgs = [...spec.prefixArgs, ...args];
  if (isCmdShim) {
    const quoteWin = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
    return spawnSync(quoteWin(spec.command), finalArgs.map(quoteWin), {
      ...(encoding === 'utf8' ? { encoding: 'utf8' as const } : { stdio: 'inherit' as const }),
      shell: true,
    });
  }
  return spawnSync(
    spec.command,
    finalArgs,
    encoding === 'utf8' ? { encoding: 'utf8' as const } : { stdio: 'inherit' as const },
  );
}

function auditContractFile(repoRoot: string, relPath: string): ContractStats {
  const content = readFileSync(join(repoRoot, relPath), 'utf8');
  const lines = content.split(/\r?\n/);
  let requiresCount = 0;
  let ensuresCount = 0;
  let invariantCount = 0;
  let exportedFunctions = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//@ requires')) requiresCount++;
    if (trimmed.startsWith('//@ ensures')) ensuresCount++;
    if (trimmed.startsWith('//@ invariant')) invariantCount++;
    if (trimmed.startsWith('export function ')) exportedFunctions++;
  }

  return {
    file: relPath,
    requiresCount,
    ensuresCount,
    invariantCount,
    exportedFunctions,
  };
}

function main(): void {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '..');
  const configPath = join(repoRoot, 'lemmascript.json');
  const contractRel = 'formal/lemmascript/relay_contracts.ts';
  const contractPath = join(repoRoot, contractRel);

  console.log(`==> LemmaScript audit: ${repoRoot}`);

  if (!existsSync(configPath)) {
    console.error('ERROR: Missing lemmascript.json');
    process.exit(1);
  }
  if (!existsSync(contractPath)) {
    console.error(`ERROR: Missing contract file: ${contractRel}`);
    process.exit(1);
  }

  const lsc = resolveLsc(repoRoot);
  const homeDir = process.env.HOME || homedir();
  const velvetPresent = existsSync(join(homeDir, 'velvet'));
  const dafnyPresent = findBinOnPath('dafny', repoRoot) !== null;

  console.log(`  lsc CLI:    ${lsc ? lsc.display : 'NOT FOUND'}`);
  console.log(`  backend:    ${dafnyPresent ? 'dafny' : velvetPresent ? 'velvet' : 'NONE (static audit only)'}`);

  const stats = auditContractFile(repoRoot, contractRel);
  const totalAnnotations = stats.requiresCount + stats.ensuresCount + stats.invariantCount;

  console.log('  config:     lemmascript.json (OK)');
  console.log(
    `  contracts:  ${stats.file} (${stats.exportedFunctions} functions, ${totalAnnotations} //@ annotations: ${stats.requiresCount} requires, ${stats.ensuresCount} ensures, ${stats.invariantCount} invariant)`,
  );

  if (totalAnnotations === 0) {
    console.error('ERROR: No //@ LemmaScript contract annotations found.');
    process.exit(1);
  }

  if (lsc) {
    const versionRes = runExec(lsc, ['version'], 'utf8');
    if (versionRes.status === 0 && typeof versionRes.stdout === 'string') {
      console.log(`  lsc ver:    ${versionRes.stdout.trim()}`);
    }

    const configRes = runExec(lsc, ['config', `--config=${configPath}`, contractPath], 'utf8');
    if (configRes.status === 0) {
      console.log('  lsc config: OK');
    } else {
      const detail = `${configRes.stderr ?? ''}${configRes.stdout ?? ''}${configRes.error?.message ?? ''}`.trim();
      console.error(`ERROR: lsc config exited ${configRes.status}${detail ? ` (${detail})` : ''}`);
      process.exit(configRes.status ?? 1);
    }

    if (dafnyPresent) {
      console.log(`==> Running: lsc check --backend=dafny ${contractRel}`);
      const checkRes = runExec(lsc, ['check', '--backend=dafny', `--config=${configPath}`, contractPath], 'inherit');
      process.exit(checkRes.status ?? 1);
    }

    if (velvetPresent) {
      console.log(`==> Running: lsc check --backend=lean ${contractRel}`);
      const checkRes = runExec(lsc, ['check', '--backend=lean', `--config=${configPath}`, contractPath], 'inherit');
      process.exit(checkRes.status ?? 1);
    }

    console.log(
      '==> STATUS: STATIC_AUDIT_ONLY (no local proof backend installed; machine-checked proof NOT executed).',
    );
    return;
  }

  console.log(
    '==> STATUS: STATIC_AUDIT_ONLY (lsc CLI not found; run npm install to enable lsc config validation).',
  );
}

main();
