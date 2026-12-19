import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

interface ContractStats {
  file: string;
  requiresCount: number;
  ensuresCount: number;
  invariantCount: number;
  exportedFunctions: number;
}

function whichBin(name: string, repoRoot: string): string | null {
  const localBin = join(repoRoot, 'node_modules', '.bin', name);
  if (existsSync(localBin)) return localBin;
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }
  return null;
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
  const repoRoot = resolve(import.meta.dir, '..');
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

  const lscBin = whichBin('lsc', repoRoot);
  const dafnyBin = whichBin('dafny', repoRoot);
  const velvetDir = join(process.env.HOME ?? '', 'velvet');
  const velvetPresent = existsSync(velvetDir);

  console.log(`  lsc CLI:    ${lscBin ?? 'NOT FOUND'}`);
  console.log(`  dafny:      ${dafnyBin ?? 'NOT FOUND'}`);
  console.log(`  velvet 2:   ${velvetPresent ? velvetDir : 'NOT FOUND'}`);

  const stats = auditContractFile(repoRoot, contractRel);
  const totalAnnotations = stats.requiresCount + stats.ensuresCount + stats.invariantCount;

  console.log(`  config:     lemmascript.json (OK)`);
  console.log(
    `  contracts:  ${stats.file} (${stats.exportedFunctions} functions, ${totalAnnotations} //@ annotations: ${stats.requiresCount} requires, ${stats.ensuresCount} ensures, ${stats.invariantCount} invariant)`
  );

  if (totalAnnotations === 0) {
    console.error('ERROR: No //@ LemmaScript contract annotations found.');
    process.exit(1);
  }

  if (lscBin) {
    const versionRes = spawnSync(lscBin, ['version'], { encoding: 'utf8' });
    if (versionRes.status === 0) {
      console.log(`  lsc ver:    ${versionRes.stdout.trim()}`);
    }

    const configRes = spawnSync(lscBin, ['config', `--config=${configPath}`, contractPath], {
      encoding: 'utf8',
    });
    if (configRes.status === 0) {
      console.log('  lsc config: OK');
    } else {
      console.log(`  lsc config: exited ${configRes.status} (${(configRes.stderr || configRes.stdout).trim()})`);
    }

    if (dafnyBin) {
      console.log(`==> Running: lsc check --backend=dafny ${contractRel}`);
      const checkRes = spawnSync(lscBin, ['check', '--backend=dafny', `--config=${configPath}`, contractPath], {
        stdio: 'inherit',
      });
      process.exit(checkRes.status ?? 1);
    }

    if (velvetPresent) {
      console.log(`==> Running: lsc check --backend=lean ${contractRel}`);
      const checkRes = spawnSync(lscBin, ['check', '--backend=lean', `--config=${configPath}`, contractPath], {
        stdio: 'inherit',
      });
      process.exit(checkRes.status ?? 1);
    }

    console.log(
      '==> Note: Static contract audit PASSED; backend proof generation (lsc check) skipped because neither Dafny >= 4.x nor Velvet 2 (branch lemma2) is installed in this environment.'
    );
    return;
  }

  console.log(
    '==> Note: Static contract audit PASSED; lsc CLI not found (install lemmascript as a devDependency).'
  );
}

main();
