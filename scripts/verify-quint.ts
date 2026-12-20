import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

function resolveNodeBin(): string {
  // Prefer Node.js directly when already running under Node; otherwise use `node` on PATH.
  if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
    return process.execPath;
  }
  const bunWhich = (globalThis as { Bun?: { which?: (cmd: string) => string | null } }).Bun?.which;
  const found = bunWhich?.('node');
  if (found) return found;
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

function main(): void {
  const specPath = join(REPO_ROOT, 'formal', 'quint', 'relay_swarm.qnt');
  const quintCli = join(REPO_ROOT, 'node_modules', '@informalsystems', 'quint', 'dist', 'src', 'cli.js');
  const maxSamples = process.env.QUINT_MAX_SAMPLES?.trim() || '200';
  const maxSteps = process.env.QUINT_MAX_STEPS?.trim() || '25';
  const seed = process.env.QUINT_SEED?.trim();

  if (!existsSync(quintCli)) {
    console.error(`ERROR: Quint CLI not found at ${quintCli}. Run bun install first.`);
    process.exit(1);
  }
  if (!existsSync(specPath)) {
    console.error(`ERROR: Missing Quint spec: ${specPath}`);
    process.exit(1);
  }

  const nodeBin = resolveNodeBin();

  const versionRes = spawnSync(nodeBin, [quintCli, '--version'], { encoding: 'utf8' });
  if (versionRes.status !== 0) {
    console.error(`ERROR: Failed to invoke Quint CLI: ${(versionRes.stderr || versionRes.stdout || versionRes.error?.message || '').trim()}`);
    process.exit(versionRes.status ?? 1);
  }
  console.log(`==> Quint version: ${versionRes.stdout.trim()}`);

  console.log('==> Typechecking: formal/quint/relay_swarm.qnt');
  const typecheckRes = spawnSync(nodeBin, [quintCli, 'typecheck', specPath], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (typecheckRes.status !== 0) {
    process.exit(typecheckRes.status ?? 1);
  }

  const runArgs = [
    quintCli,
    'run',
    specPath,
    '--backend=typescript',
    `--max-samples=${maxSamples}`,
    `--max-steps=${maxSteps}`,
    '--invariant=allInvariants',
  ];
  if (seed) {
    runArgs.push(`--seed=${seed}`);
  }

  console.log(
    `==> Simulating: max-samples=${maxSamples}, max-steps=${maxSteps}, backend=typescript${seed ? `, seed=${seed}` : ''}`,
  );
  const runRes = spawnSync(nodeBin, runArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (runRes.status !== 0) {
    process.exit(runRes.status ?? 1);
  }

  console.log('==> Quint verification passed (backend=typescript).');
}

main();
