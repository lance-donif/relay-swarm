import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

function resolveNodeBin(): string {
  if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
    return process.execPath;
  }
  const bunWhich = (globalThis as { Bun?: { which?: (cmd: string) => string | null } }).Bun?.which;
  const found = bunWhich?.('node');
  if (found) return found;
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

interface StepResult {
  name: string;
  exitCode: number;
  status: 'PASSED' | 'FAILED';
  durationMs: number;
}

function runStep(name: string, command: string, args: string[]): StepResult {
  console.log(`\n==> [${name}] ${command} ${args.join(' ')}`);
  const t0 = Date.now();
  const res = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  const durationMs = Date.now() - t0;
  const exitCode = res.status ?? 1;
  if (res.error) {
    console.error(`ERROR [${name}]: ${res.error.message}`);
  }
  return {
    name,
    exitCode,
    status: exitCode === 0 && !res.error ? 'PASSED' : 'FAILED',
    durationMs,
  };
}

function main(): void {
  const nodeBin = resolveNodeBin();
  const results: StepResult[] = [];

  // Use process.execPath (the pinned Bun/Node binary running this script) rather than bare `bun`.
  results.push(runStep('verify:quint', process.execPath, [join(REPO_ROOT, 'scripts', 'verify-quint.ts')]));
  // z3-solver@5.5.0 must run under Node.js (Bun hits upstream worker_threads Emscripten assertions).
  results.push(runStep('verify:z3', nodeBin, [join(REPO_ROOT, 'scripts', 'verify-z3.ts')]));
  results.push(runStep('verify:lemmascript', process.execPath, [join(REPO_ROOT, 'scripts', 'verify-lemmascript.ts')]));

  console.log('\n==> Formal Verification Stack Summary');
  let failures = 0;
  for (const r of results) {
    if (r.status === 'FAILED') failures++;
    console.log(`  [${r.status}] ${r.name} (exit=${r.exitCode}, ${r.durationMs}ms)`);
  }
  console.log(
    '  Note: verify:lemmascript runs static/config audit only when no local proof backend is installed; Lean 4 (formal/RelaySwarmProofs.lean) is outside this Node/Bun script.',
  );

  if (failures > 0) {
    process.exit(1);
  }
}

main();
