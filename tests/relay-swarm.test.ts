import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import * as readline from 'node:readline';

import {
  ArtifactStore,
  DEFAULT_CONFIG,
  DEFAULT_JUDGE_CONFIG,
  HeuristicStallJudge,
  MAX_SPAWN_HOLD_MS,
  ModelStallJudge,
  RelayLogger,
  RelaySwarmScheduler,
  createCliJudgeBackend,
  deserializeConfig,
  generateTarget,
  isBetterScore,
  loadConfig,
  saveConfig,
  scoreDelta,
  serializeConfig,
  validateConfig,
  type ArtifactSnapshot,
  type JudgeConfig,
  type JudgeObservation,
  type LegLogEntry,
  type OptimizationDirection,
  type RelaySwarmConfig,
  type WorkerContext,
} from '../src/index.ts';
import { parseScore, runIsolatedEval } from '../src/evaluator.ts';
import { RelayMcpServerState, resolveDataDir } from '../src/mcp-server.ts';
import {
  assertProperty,
  createMulberry32,
  runStatefulModelCheck,
  type Rng,
} from './pbt-harness.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dir, '..');
const RUN_MCP_SH = path.join(PLUGIN_ROOT, 'scripts', 'run-mcp.sh');

// Resolve only a runtime-verified Git for Windows Bash; never use System32\bash.exe.
let gitBash: string | undefined;
let gitBashProbe = 'not run';
function bashExecutable(): string {
  if (process.platform !== 'win32') return 'bash';
  if (gitBash) return gitBash;

  const roots = new Set<string>();
  const addRoot = (candidate: string | undefined): void => {
    if (candidate) roots.add(path.resolve(candidate));
  };
  const git = Bun.which('git');
  if (git) {
    const gitDir = path.dirname(git);
    addRoot(path.basename(gitDir).toLowerCase() === 'cmd' ? path.dirname(gitDir) : gitDir);
  }
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    addRoot(root && path.join(root, 'Git'));
  }
  if (process.env.LOCALAPPDATA) addRoot(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git'));
  // Discover nonstandard installs exposed on PATH (Git\cmd or Git\bin).
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const normalized = path.normalize(entry);
    const parent = path.basename(normalized).toLowerCase();
    if (parent === 'cmd' || parent === 'bin') {
      const root = path.dirname(normalized);
      if (path.basename(root).toLowerCase() === 'git') addRoot(root);
    }
  }
  // Git for Windows does not always expose its install root through PATH.
  for (const key of [
    'HKLM\\Software\\GitForWindows',
    'HKLM\\Software\\WOW6432Node\\GitForWindows',
    'HKCU\\Software\\GitForWindows',
  ]) {
    try {
      const result = Bun.spawnSync(['reg.exe', 'query', key, '/v', 'InstallPath'], { timeout: 3_000 });
      const match = result.stdout?.toString().match(/InstallPath\s+REG_SZ\s+(.+)\s*$/im);
      if (result.success && match?.[1]) addRoot(match[1].trim());
    } catch { /* Registry lookup is optional; continue with PATH and standard locations. */ }
  }

  const rejected: string[] = [];
  for (const root of roots) {
    for (const relative of ['bin/bash.exe', 'usr/bin/bash.exe']) {
      const exe = path.join(root, relative);
      if (!fs.existsSync(exe)) continue;
      try {
        const probe = Bun.spawnSync(
          [exe, '--noprofile', '--norc', '-c',
            '[[ -n $BASH_VERSION && $OSTYPE == msys* ]] && printf "GIT_BASH_OK:%s:%s" "$BASH_VERSION" "$OSTYPE"'],
          { timeout: 10_000 },
        );
        gitBashProbe = JSON.stringify({
          exe,
          success: probe.success,
          exitCode: probe.exitCode,
          stdout: probe.stdout?.toString(),
          stderr: probe.stderr?.toString(),
          timedOut: probe.exitedDueToTimeout ?? false,
        });
        if (probe.success && /^GIT_BASH_OK:[^:]+:msys[^:]*$/.test(probe.stdout?.toString() ?? '')) {
          gitBash = exe;
          return exe;
        }
        rejected.push(gitBashProbe);
      } catch (error) {
        rejected.push(`${exe}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  throw new Error(`No runtime-verified Git for Windows Bash found. git=${git ?? 'not on PATH'}; roots=${JSON.stringify([...roots])}; rejected=${JSON.stringify(rejected)}`);
}

const tempDirsToClean: string[] = [];
const storesToClean: ArtifactStore[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

function registerStoreForCleanup(store: ArtifactStore): ArtifactStore {
  storesToClean.push(store);
  return store;
}

function forceCleanupDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isDirectory()) {
      fs.chmodSync(dir, 0o755);
      for (const entry of fs.readdirSync(dir)) {
        forceCleanupDir(path.join(dir, entry));
      }
    } else if (stat.isFile()) {
      fs.chmodSync(dir, 0o644);
    }
  } catch {
    // best-effort fallback permission restore
  }
}

afterEach(() => {
  while (storesToClean.length > 0) {
    const store = storesToClean.pop()!;
    try {
      store.makeWritableForCleanup();
    } catch {
      // ignore already-removed stores
    }
  }
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!;
    try {
      forceCleanupDir(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

// ---------------------------------------------------------------------------
// Harness self-check: deterministic shrinking verification
// ---------------------------------------------------------------------------
describe('PBT Harness', () => {
  test('shrinks failing counterexample deterministically with replayable seed', () => {
    let thrownA: Error | null = null;
    let thrownB: Error | null = null;
    const runFailing = () =>
      assertProperty(
        'always-lt-10',
        (rng) => ({ n: rng.int(10, 500), label: rng.alphaNum(3, 8) }),
        ({ n }) => n < 10,
        { numRuns: 50, seed: 42 },
      );

    try {
      runFailing();
    } catch (err) {
      thrownA = err as Error;
    }
    try {
      runFailing();
    } catch (err) {
      thrownB = err as Error;
    }

    expect(thrownA).not.toBeNull();
    expect(thrownB).not.toBeNull();
    expect(thrownA!.message).toBe(thrownB!.message);
    const jsonPart = thrownA!.message.replace(/^PBT failed:\s*/, '');
    const parsed = JSON.parse(jsonPart) as {
      property: string;
      seed: number;
      shrunkCounterexample: { n: number; label: string };
      originalFailure: string;
    };
    expect(parsed.property).toBe('always-lt-10');
    expect(parsed.seed).toBe(42);
    expect(parsed.shrunkCounterexample.n).toBe(10);
    expect(parsed.shrunkCounterexample.label).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Pillar 1 — Property-Based Testing (PBT)
// ---------------------------------------------------------------------------
describe('Pillar 1: Property-Based Testing', () => {
  test('generateTarget invariants over 250 randomized tuples', () => {
    interface TargetInput {
      baselineScore: number;
      direction: OptimizationDirection;
      workerId: number;
      legIndex: number;
      totalWorkers: number;
      theoreticalOptimum: number | undefined;
      baseAggressiveness: number;
    }

    const genBaseline = (rng: Rng): number => {
      const mode = rng.int(0, 4);
      if (mode === 0) return 0;
      if (mode === 1) return rng.float(-1e6, -1e-4);
      if (mode === 2) return rng.float(1e-4, 1e6);
      if (mode === 3) return rng.float(-1e-3, 1e-3);
      return rng.int(-500, 500);
    };

    assertProperty<TargetInput>(
      'generateTarget-strict-bounds-and-finiteness',
      (rng) => {
        const direction: OptimizationDirection = rng.bool() ? 'min' : 'max';
        const baselineScore = genBaseline(rng);
        const hasOpt = rng.bool(0.6);
        let theoreticalOptimum: number | undefined;
        if (hasOpt) {
          if (rng.bool(0.75)) {
            const gap = rng.float(1e-4, Math.max(10, Math.abs(baselineScore) * 2));
            theoreticalOptimum = direction === 'min' ? baselineScore - gap : baselineScore + gap;
          } else {
            // Also test theoreticalOptimum already passed or equal
            theoreticalOptimum = baselineScore + rng.float(-50, 50);
          }
        }
        return {
          baselineScore,
          direction,
          workerId: rng.int(0, 12),
          legIndex: rng.int(0, 40),
          totalWorkers: rng.int(1, 10),
          theoreticalOptimum,
          baseAggressiveness: rng.float(0.01, 0.95),
        };
      },
      (input) => {
        const res = generateTarget(input);
        expect(Number.isFinite(res.targetScore)).toBe(true);
        expect(Number.isNaN(res.targetScore)).toBe(false);
        expect(Number.isFinite(res.aggressiveness)).toBe(true);
        expect(res.aggressiveness).toBeGreaterThan(0);
        expect(res.aggressiveness).toBeLessThan(1);
        expect(res.direction).toBe(input.direction);
        expect(res.baselineScore).toBe(input.baselineScore);

        if (input.direction === 'min') {
          expect(res.targetScore).toBeLessThan(input.baselineScore);
          if (
            input.theoreticalOptimum !== undefined &&
            input.baselineScore > input.theoreticalOptimum
          ) {
            expect(res.targetScore).toBeGreaterThan(input.theoreticalOptimum);
          }
        } else {
          expect(res.targetScore).toBeGreaterThan(input.baselineScore);
          if (
            input.theoreticalOptimum !== undefined &&
            input.baselineScore < input.theoreticalOptimum
          ) {
            expect(res.targetScore).toBeLessThan(input.theoreticalOptimum);
          }
        }

        if (input.baselineScore === 0) {
          expect(res.targetScore).not.toBe(0);
        }
      },
      { numRuns: 250 },
    );
  });

  test('generateTarget gives concurrent workers diverse gradients', () => {
    assertProperty(
      'generateTarget-concurrent-diversity',
      (rng) => ({
        baselineScore: rng.bool(0.15) ? 0 : rng.float(-5000, 5000),
        direction: (rng.bool() ? 'min' : 'max') as OptimizationDirection,
        totalWorkers: rng.int(2, 8),
        legIndex: rng.int(0, 15),
        baseAggressiveness: rng.float(0.05, 0.5),
      }),
      ({ baselineScore, direction, totalWorkers, legIndex, baseAggressiveness }) => {
        const targets = Array.from({ length: totalWorkers }, (_, workerId) =>
          generateTarget({
            baselineScore,
            direction,
            workerId,
            legIndex,
            totalWorkers,
            baseAggressiveness,
          }),
        );
        const distinctAggs = new Set(targets.map((t) => t.aggressiveness));
        const distinctScores = new Set(targets.map((t) => t.targetScore));
        expect(distinctAggs.size).toBeGreaterThanOrEqual(2);
        expect(distinctScores.size).toBeGreaterThanOrEqual(2);
      },
      { numRuns: 200 },
    );
  });

  test('parseScore invariants across 250 randomized output formats', () => {
    type FormatKind = 'json' | 'json-noisy' | 'equals' | 'colon' | 'standalone';

    assertProperty<{ kind: FormatKind; score: number; raw: string }>(
      'parseScore-format-invariance',
      (rng) => {
        const kinds: FormatKind[] = ['json', 'json-noisy', 'equals', 'colon', 'standalone'];
        const kind = rng.pick(kinds);
        // Round to avoid extreme decimal representation noise while keeping floats/negatives/zero
        const rawVal = rng.bool(0.1) ? 0 : Number(rng.float(-10000, 10000).toFixed(rng.int(0, 6)));
        const score = Object.is(rawVal, -0) ? 0 : rawVal;
        const noiseA = `[info] epoch=${rng.int(1, 50)} loss=999`;
        const noiseB = `done in ${rng.int(10, 999)}ms`;
        const decoy = Number(rng.float(-50, 50).toFixed(2));

        let raw: string;
        switch (kind) {
          case 'json':
            raw = JSON.stringify({ score, extra: rng.alphaNum(2, 6) });
            break;
          case 'json-noisy':
            raw = `${noiseA}\n${JSON.stringify({ score: decoy })}\n${noiseB}\n${JSON.stringify({ score })}\n`;
            break;
          case 'equals':
            raw = `${noiseA}\nSCORE=${decoy}\n${noiseB}\nSCORE = ${score}\ntrailing text`;
            break;
          case 'colon':
            raw = `${noiseA}\nScore: ${decoy}\n${noiseB}\nscore: ${score}\n`;
            break;
          case 'standalone':
            raw = `${noiseA}\n${noiseB}\n${score}\n`;
            break;
        }
        return { kind, score, raw };
      },
      ({ score, raw }) => {
        const parsed = parseScore(raw);
        expect(parsed).not.toBeNull();
        expect(Number.isFinite(parsed!)).toBe(true);
        expect(Math.abs(parsed! - score)).toBeLessThanOrEqual(1e-6);
      },
      { numRuns: 250 },
    );

    expect(parseScore('')).toBeNull();
    expect(parseScore('   \n\t  ')).toBeNull();
    expect(parseScore('no numbers here at all')).toBeNull();
    expect(parseScore('{"score": "not-a-number"}')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Pillar 2 — Stateful Model Checking (ArtifactStore vs Reference Model)
// ---------------------------------------------------------------------------
describe('Pillar 2: Stateful Model Checking (ArtifactStore)', () => {
  type Cmd =
    | { type: 'publish'; score: number; content: string; workerId: number }
    | { type: 'sample'; backtrackProb: number }
    | { type: 'materialize' }
    | { type: 'verify' }
    | { type: 'reload' };

  interface ModelEntry {
    id: string;
    score: number;
    createdAt: string;
    seq: number;
    fileHash: string;
  }

  interface RefModel {
    direction: OptimizationDirection;
    topK: number;
    entries: ModelEntry[];
    bestScore: number | null;
    seq: number;
  }

  interface StoreSystem {
    rootDir: string;
    storeDir: string;
    sourceDir: string;
    workspaceDir: string;
    store: ArtifactStore;
    direction: OptimizationDirection;
    topK: number;
    rng: Rng;
  }

  const sortModelEntries = (model: RefModel): ModelEntry[] => {
    return [...model.entries].sort((a, b) => {
      if (isBetterScore(a.score, b.score, model.direction)) return -1;
      if (isBetterScore(b.score, a.score, model.direction)) return 1;
      const cmp = a.createdAt.localeCompare(b.createdAt);
      if (cmp !== 0) return cmp;
      return a.seq - b.seq;
    });
  };

  for (const direction of ['min', 'max'] as OptimizationDirection[]) {
    test(`ArtifactStore matches reference model under direction='${direction}'`, () => {
      const topK = 3;

      runStatefulModelCheck<RefModel, StoreSystem, Cmd>(
        `artifact-store-model-${direction}`,
        (rng) => {
          const len = rng.int(6, 18);
          const cmds: Cmd[] = [];
          for (let i = 0; i < len; i++) {
            const roll = rng.next();
            if (roll < 0.45) {
              cmds.push({
                type: 'publish',
                score: Number(rng.float(-100, 100).toFixed(3)),
                content: `model-v${i}-${rng.alphaNum(4, 10)}`,
                workerId: rng.int(0, 3),
              });
            } else if (roll < 0.6) {
              cmds.push({ type: 'sample', backtrackProb: rng.float(0, 1) });
            } else if (roll < 0.78) {
              cmds.push({ type: 'materialize' });
            } else if (roll < 0.9) {
              cmds.push({ type: 'verify' });
            } else {
              cmds.push({ type: 'reload' });
            }
          }
          return cmds;
        },
        () => ({
          direction,
          topK,
          entries: [],
          bestScore: null,
          seq: 0,
        }),
        (seed, runId) => {
          const rootDir = fs.mkdtempSync(
            path.join(os.tmpdir(), `rs-model-${direction}-${runId}-`),
          );
          const storeDir = path.join(rootDir, 'store');
          const sourceDir = path.join(rootDir, 'src');
          const workspaceDir = path.join(rootDir, 'ws');
          fs.mkdirSync(sourceDir, { recursive: true });
          fs.mkdirSync(workspaceDir, { recursive: true });
          const store = new ArtifactStore(storeDir, direction, topK, seed + runId);
          return {
            rootDir,
            storeDir,
            sourceDir,
            workspaceDir,
            store,
            direction,
            topK,
            rng: createMulberry32(seed + runId + 99),
          };
        },
        (model, sys, cmd, stepIndex) => {
          switch (cmd.type) {
            case 'publish': {
              const targetFile = path.join(sys.sourceDir, 'model.txt');
              fs.writeFileSync(targetFile, cmd.content, 'utf8');
              // Inject dirty cache files alongside artifact to verify exclusion
              fs.mkdirSync(path.join(sys.sourceDir, '__pycache__'), { recursive: true });
              fs.writeFileSync(path.join(sys.sourceDir, '__pycache__', 'junk.pyc'), 'junk');
              fs.writeFileSync(path.join(sys.sourceDir, 'dirty_tune.py'), 'hack = True');

              const snap = sys.store.publish({
                legId: `leg-${stepIndex}`,
                workerId: cmd.workerId,
                parentArtifactId: sys.store.getBest()?.id ?? null,
                score: cmd.score,
                sourceDir: sys.sourceDir,
                artifactPaths: ['model.txt'],
              });

              // Snapshot files must be read-only (0o444)
              const snapFile = path.join(snap.snapshotDir, 'model.txt');
              const mode = fs.statSync(snapFile).mode & 0o777;
              expect(mode).toBe(0o444);

              model.entries.push({
                id: snap.id,
                score: cmd.score,
                createdAt: snap.createdAt,
                seq: model.seq++,
                fileHash: snap.fileHashes['model.txt']!,
              });

              // Monotonicity check for best score
              if (model.bestScore === null || isBetterScore(cmd.score, model.bestScore, model.direction)) {
                model.bestScore = cmd.score;
              }
              break;
            }
            case 'sample': {
              const { snapshot, backtracked } = sys.store.sampleForNextLeg(
                cmd.backtrackProb,
                () => sys.rng.next(),
              );
              if (model.entries.length === 0) {
                expect(snapshot).toBeNull();
                expect(backtracked).toBe(false);
              } else {
                expect(snapshot).not.toBeNull();
                const best = sys.store.getBest()!;
                expect(backtracked).toBe(snapshot!.id !== best.id);
              }
              break;
            }
            case 'materialize': {
              // Inject dirty tuning scripts & caches into target workspace before materialize
              fs.mkdirSync(path.join(sys.workspaceDir, '.cache'), { recursive: true });
              fs.mkdirSync(path.join(sys.workspaceDir, '__pycache__'), { recursive: true });
              fs.writeFileSync(path.join(sys.workspaceDir, 'dirty_tune.py'), 'micro tune');
              fs.writeFileSync(path.join(sys.workspaceDir, '.cache', 'state.bin'), 'stale');
              fs.writeFileSync(path.join(sys.workspaceDir, '__pycache__', 'mod.pyc'), 'pyc');

              const best = sys.store.getBest();
              sys.store.materializeCleanWorkspace(best, sys.workspaceDir);

              // Dirty artifacts must be completely wiped
              expect(fs.existsSync(path.join(sys.workspaceDir, 'dirty_tune.py'))).toBe(false);
              expect(fs.existsSync(path.join(sys.workspaceDir, '.cache'))).toBe(false);
              expect(fs.existsSync(path.join(sys.workspaceDir, '__pycache__'))).toBe(false);

              if (best) {
                expect(fs.existsSync(path.join(sys.workspaceDir, 'model.txt'))).toBe(true);
                expect(sys.store.verifyIntegrity(best)).toBe(true);
              } else {
                expect(fs.readdirSync(sys.workspaceDir)).toEqual([]);
              }
              break;
            }
            case 'verify': {
              for (const snap of sys.store.getTopK(model.topK)) {
                expect(sys.store.verifyIntegrity(snap)).toBe(true);
              }
              break;
            }
            case 'reload': {
              sys.store.reload();
              break;
            }
          }

          // Post-step global invariants against reference model
          const expectedSorted = sortModelEntries(model);
          const actualBest = sys.store.getBest();
          if (expectedSorted.length === 0) {
            expect(actualBest).toBeNull();
          } else {
            expect(actualBest).not.toBeNull();
            expect<number | null>(actualBest!.score).toBe(model.bestScore);
            expect(actualBest!.score).toBe(expectedSorted[0]!.score);
          }

          const expectedTopK = expectedSorted.slice(0, model.topK);
          const actualTopK = sys.store.getTopK(model.topK);
          expect(actualTopK.length).toBe(expectedTopK.length);
          expect(actualTopK.map((s) => s.score)).toEqual(expectedTopK.map((e) => e.score));
        },
        {
          numRuns: 20,
          cleanup: (sys) => {
            try {
              sys.store.makeWritableForCleanup();
            } finally {
              forceCleanupDir(sys.rootDir);
              fs.rmSync(sys.rootDir, { recursive: true, force: true });
            }
          },
        },
      );
    }, 10_000); // Windows filesystem-heavy model runs can exceed Bun's 5 s default.
  }
});

// ---------------------------------------------------------------------------
// Pillar 3 — Differential Testing
// ---------------------------------------------------------------------------
describe('Pillar 3: Differential Testing', () => {
  test('min vs max negation symmetry for isBetterScore and scoreDelta', () => {
    assertProperty(
      'min-max-negation-symmetry',
      (rng) => ({
        a: rng.float(-1e5, 1e5),
        b: rng.float(-1e5, 1e5),
      }),
      ({ a, b }) => {
        expect(isBetterScore(a, b, 'min')).toBe(isBetterScore(-a, -b, 'max'));
        expect(isBetterScore(a, b, 'max')).toBe(isBetterScore(-a, -b, 'min'));
        const dMin = scoreDelta(a, b, 'min');
        const dMaxNeg = scoreDelta(-a, -b, 'max');
        expect(Math.abs(dMin - dMaxNeg)).toBeLessThanOrEqual(1e-9);
      },
      { numRuns: 250 },
    );

    // Non-finite guards
    expect(isBetterScore(Number.NaN, 1, 'min')).toBe(false);
    expect(isBetterScore(Number.POSITIVE_INFINITY, 1, 'max')).toBe(false);
    expect(isBetterScore(1, Number.NaN, 'min')).toBe(true);
    expect(Number.isNaN(scoreDelta(Number.NaN, 1, 'min'))).toBe(true);
  });

  test('min vs max negation symmetry for ArtifactStore selection & Top-K', () => {
    const dirMin = createTempDir('rs-diff-min-');
    const dirMax = createTempDir('rs-diff-max-');
    const srcDir = createTempDir('rs-diff-src-');
    const storeMin = registerStoreForCleanup(new ArtifactStore(dirMin, 'min', 4, 101));
    const storeMax = registerStoreForCleanup(new ArtifactStore(dirMax, 'max', 4, 101));

    const rng = createMulberry32(0xc0ffee);
    const scores: number[] = [];
    for (let i = 0; i < 10; i++) {
      const s = Number(rng.float(-50, 50).toFixed(4));
      scores.push(s);
      fs.writeFileSync(path.join(srcDir, 'artifact.txt'), `item-${i}`, 'utf8');
      storeMin.publish({
        legId: `leg-${i}`,
        workerId: i % 2,
        parentArtifactId: null,
        score: s,
        sourceDir: srcDir,
        artifactPaths: ['artifact.txt'],
      });
      storeMax.publish({
        legId: `leg-${i}`,
        workerId: i % 2,
        parentArtifactId: null,
        score: -s,
        sourceDir: srcDir,
        artifactPaths: ['artifact.txt'],
      });
    }

    expect(storeMin.getBest()!.score).toBe(-storeMax.getBest()!.score);
    expect(storeMin.getTopK().map((s) => s.score)).toEqual(
      storeMax.getTopK().map((s) => -s.score),
    );
  });

  test('allow_peer_chat: false strictly isolates peerMessages vs true broadcasts new best', async () => {
    const runWithPeerChat = async (allowPeerChat: boolean) => {
      const dataDir = createTempDir(`rs-peer-${allowPeerChat}-`);
      const store = registerStoreForCleanup(
        new ArtifactStore(path.join(dataDir, 'store'), 'max', 5, 7),
      );
      const logger = new RelayLogger(dataDir);
      const config: Partial<RelaySwarmConfig> = {
        evalCommand:
          'node -e "const fs=require(\'fs\'); const v=fs.readFileSync(\'score.txt\',\'utf8\').trim(); console.log(JSON.stringify({score:Number(v)}));"',
        artifactPaths: ['score.txt'],
        direction: 'max',
        concurrency: 1,
        allow_peer_chat: allowPeerChat,
        backtrackProb: 0,
        topK: 5,
        legTimeoutMs: 10_000,
        legBudgetUsd: 2,
        globalBudgetUsd: 20,
        maxTotalLegs: 4,
        dataDir,
        seed: 7,
      };

      const scheduler = new RelaySwarmScheduler(config, store, logger, {
        rng: () => 0.99,
      });

      const observedPeerMessageCounts: number[] = [];
      let nextScore = 10;

      const result = await scheduler.runSwarm(async (ctx: WorkerContext) => {
        observedPeerMessageCounts.push(ctx.peerMessages.length);
        // Attempt to mutate passed peerMessages array to ensure scheduler never leaks it
        ctx.peerMessages.push({
          id: 'forged',
          fromWorkerId: ctx.workerId,
          toWorkerId: 'broadcast',
          legId: ctx.legId,
          content: 'forged peer leak',
          timestamp: new Date().toISOString(),
        });
        nextScore += 5;
        fs.writeFileSync(path.join(ctx.workspaceDir, 'score.txt'), String(nextScore), 'utf8');
        return { costUsd: 1, architectureTag: `arch-${nextScore}` };
      });

      return { observedPeerMessageCounts, result };
    };

    const isolated = await runWithPeerChat(false);
    expect(isolated.observedPeerMessageCounts).toEqual([0, 0, 0, 0]);
    expect(isolated.result.legs.every((l) => l.peerChatEnabled === false)).toBe(true);

    const shared = await runWithPeerChat(true);
    expect(shared.observedPeerMessageCounts[0]).toBe(0);
    expect(shared.observedPeerMessageCounts[1]).toBeGreaterThanOrEqual(1);
    expect(shared.observedPeerMessageCounts[3]).toBeGreaterThanOrEqual(3);
    expect(shared.result.legs.every((l) => l.peerChatEnabled === true)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pillar 4 — Round-trip Conservation
// ---------------------------------------------------------------------------
describe('Pillar 4: Round-trip Conservation', () => {
  test('serializeConfig <-> deserializeConfig and saveConfig <-> loadConfig preserve equality', () => {
    const tmpDir = createTempDir('rs-cfg-rt-');

    assertProperty<RelaySwarmConfig>(
      'config-roundtrip',
      (rng) => {
        const globalBudgetUsd = Number(rng.float(10, 500).toFixed(2));
        const legBudgetUsd = Number(rng.float(0.5, Math.min(50, globalBudgetUsd)).toFixed(2));
        const cfg: RelaySwarmConfig = {
          ...DEFAULT_CONFIG,
          evalCommand: `echo SCORE=${rng.int(1, 999)}`,
          artifactPaths: [`src/${rng.alphaNum(3, 7)}.ts`, `cfg/${rng.alphaNum(2, 5)}.json`],
          direction: rng.bool() ? 'min' : 'max',
          concurrency: rng.int(1, 10),
          allow_peer_chat: rng.bool(),
          backtrackProb: Number(rng.float(0, 1).toFixed(4)),
          topK: rng.int(1, 10),
          legTimeoutMs: rng.int(1000, 300_000),
          legBudgetUsd,
          globalBudgetUsd,
          maxTotalLegs: rng.int(1, 100),
          targetAggressiveness: Number(rng.float(0.01, 0.99).toFixed(4)),
          judge: {
            enabled: rng.bool(),
            minObservations: rng.int(1, 10),
            patienceSteps: rng.int(1, 10),
            minImprovementEpsilon: Number(rng.float(0, 1).toFixed(5)),
            microTuneRatioThreshold: Number(rng.float(0, 1).toFixed(3)),
          },
          dataDir: path.join(tmpDir, rng.alphaNum(4, 8)),
          ...(rng.bool() ? { theoreticalOptimum: Number(rng.float(-100, 100).toFixed(3)) } : {}),
          ...(rng.bool() ? { seed: rng.int(0, 1_000_000) } : {}),
        };
        return cfg;
      },
      (cfg) => {
        const roundTripped = deserializeConfig(serializeConfig(cfg));
        expect(roundTripped).toEqual(cfg);
      },
      { numRuns: 100 },
    );

    const cfgPath = path.join(tmpDir, 'saved-config.json');
    const diskCfg: RelaySwarmConfig = {
      ...DEFAULT_CONFIG,
      evalCommand: 'echo 42',
      artifactPaths: ['model.bin'],
      direction: 'max',
      theoreticalOptimum: 100,
      seed: 12345,
      dataDir: tmpDir,
    };
    saveConfig(diskCfg, cfgPath);
    expect(loadConfig(undefined, cfgPath)).toEqual(diskCfg);
  });

  test('ArtifactStore.publish <-> reload preserves best ID, score, Top-K, and SHA-256 hashes', () => {
    const storeDir = createTempDir('rs-store-rt-');
    const srcDir = createTempDir('rs-store-rt-src-');
    const storeA = registerStoreForCleanup(new ArtifactStore(storeDir, 'min', 3, 55));

    const published: ArtifactSnapshot[] = [];
    for (const score of [12.5, 9.1, 15.0, 4.2, 7.8]) {
      fs.writeFileSync(path.join(srcDir, 'a.txt'), `a-${score}`, 'utf8');
      fs.writeFileSync(path.join(srcDir, 'b.txt'), `b-${score}`, 'utf8');
      published.push(
        storeA.publish({
          legId: `leg-${score}`,
          workerId: 0,
          parentArtifactId: storeA.getBest()?.id ?? null,
          score,
          sourceDir: srcDir,
          artifactPaths: ['a.txt', 'b.txt'],
        }),
      );
    }

    const bestBefore = storeA.getBest()!;
    const topKBefore = storeA.getTopK();

    // Reload in-place and in a brand-new instance
    storeA.reload();
    const storeB = registerStoreForCleanup(new ArtifactStore(storeDir, 'min', 3, 55));

    expect(storeA.getBest()!.id).toBe(bestBefore.id);
    expect(storeB.getBest()!.id).toBe(bestBefore.id);
    expect(storeB.getBest()!.score).toBe(bestBefore.score);
    expect(storeB.getTopK().map((s) => s.id)).toEqual(topKBefore.map((s) => s.id));
    expect(storeB.getTopK().map((s) => s.fileHashes)).toEqual(topKBefore.map((s) => s.fileHashes));
    for (const snap of storeB.getTopK()) {
      expect(storeB.verifyIntegrity(snap)).toBe(true);
    }
  });

  test('RelayLogger.append <-> readAll (with blank lines) & cumulative cost conservation', () => {
    const dataDir = createTempDir('rs-logger-rt-');
    const logger = new RelayLogger(dataDir);
    const rng = createMulberry32(0x123456);
    const entries: LegLogEntry[] = [];
    let expectedCost = 0;

    for (let i = 0; i < 8; i++) {
      const costUsd = Number(rng.float(0.1, 4.5).toFixed(4));
      expectedCost += costUsd;
      const entry: LegLogEntry = {
        legId: `leg-${i}`,
        legIndex: i,
        workerId: i % 3,
        parentArtifactId: i === 0 ? null : `art-${i - 1}`,
        publishedArtifactId: `art-${i}`,
        backtracked: false,
        peerChatEnabled: false,
        target: generateTarget({
          baselineScore: 100 - i,
          direction: 'min',
          workerId: i % 3,
          legIndex: i,
          totalWorkers: 3,
        }),
        evalResult: null,
        judgeDecision: null,
        costUsd,
        finalScore: 100 - i * 2,
        improved: true,
        wiped: false,
        tampered: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 10 + i,
        status: 'completed',
      };
      entries.push(entry);
      logger.append(entry);
    }

    // Inject trailing blank lines and CRLF whitespace
    fs.appendFileSync(logger.getLogPath(), '\n\r\n   \n', 'utf8');

    const readBack = logger.readAll();
    expect(readBack).toEqual(entries);

    const trajectory = logger.getScoreTrajectory();
    expect(trajectory.length).toBe(entries.length);
    expect(Math.abs(trajectory[trajectory.length - 1]!.cumulativeCostUsd - expectedCost)).toBeLessThanOrEqual(1e-9);

    const summary = logger.getSummary('min');
    expect(summary.totalLegs).toBe(entries.length);
    expect(Math.abs(summary.totalCostUsd - expectedCost)).toBeLessThanOrEqual(1e-9);
    expect(summary.bestScore).toBe(100 - (entries.length - 1) * 2);
  });
});

// ---------------------------------------------------------------------------
// Pillar 5 — Deterministic Async Interleaving Fuzzing (RelaySwarmScheduler)
// ---------------------------------------------------------------------------
describe('Pillar 5: Deterministic Async Interleaving Fuzzing', () => {
  test('HeuristicStallJudge respects minObservations and detects micro-tuning & plateau', async () => {
    const judge = new HeuristicStallJudge();
    const cfg: JudgeConfig = {
      enabled: true,
      minObservations: 3,
      patienceSteps: 3,
      minImprovementEpsilon: 0.01,
      microTuneRatioThreshold: 0.75,
    };

    // Never wipes before minObservations
    for (let count = 0; count < cfg.minObservations; count++) {
      const obs: JudgeObservation[] = Array.from({ length: count }, (_, step) => ({
        step,
        score: 1.0,
        diffLines: 1,
        isStructuralChange: false,
        actionSummary: 'tiny tweak',
      }));
      const d = await judge.evaluate(obs, cfg, 'max');
      expect(d.shouldWipe).toBe(false);
      expect(d.verdict).toBe('continue');
    }

    // Wipes with stall_micro_tuning on stagnant non-structural edits
    const microObs: JudgeObservation[] = [
      { step: 0, score: 1.0, diffLines: 2, isStructuralChange: false, actionSummary: 'lr=0.01' },
      { step: 1, score: 1.001, diffLines: 2, isStructuralChange: false, actionSummary: 'lr=0.011' },
      { step: 2, score: 1.002, diffLines: 1, isStructuralChange: false, actionSummary: 'lr=0.012' },
    ];
    const microDecision = await judge.evaluate(microObs, cfg, 'max');
    expect(microDecision.shouldWipe).toBe(true);
    expect(microDecision.verdict).toBe('stall_micro_tuning');

    // Wipes with stall_plateau on stagnant structural edits
    const plateauObs: JudgeObservation[] = [
      { step: 0, score: 2.0, diffLines: 40, isStructuralChange: true, actionSummary: 'rewrite A' },
      { step: 1, score: 2.001, diffLines: 35, isStructuralChange: true, actionSummary: 'rewrite B' },
      { step: 2, score: 2.002, diffLines: 30, isStructuralChange: true, actionSummary: 'rewrite C' },
    ];
    const plateauDecision = await judge.evaluate(plateauObs, cfg, 'max');
    expect(plateauDecision.shouldWipe).toBe(true);
    expect(plateauDecision.verdict).toBe('stall_plateau');

    // Continues on genuine structural improvement
    const progressObs: JudgeObservation[] = [
      { step: 0, score: 1.0, diffLines: 25, isStructuralChange: true, actionSummary: 'arch v1' },
      { step: 1, score: 1.5, diffLines: 30, isStructuralChange: true, actionSummary: 'arch v2' },
      { step: 2, score: 2.2, diffLines: 20, isStructuralChange: true, actionSummary: 'arch v3' },
    ];
    const progressDecision = await judge.evaluate(progressObs, cfg, 'max');
    expect(progressDecision.shouldWipe).toBe(false);
    expect(progressDecision.verdict).toBe('continue');
  });

  test('Scheduler global invariants hold across multiple fuzz seeds with stalls, timeouts, and tampering', async () => {
    const seeds = [0x1111, 0x2222, 0x3333, 0x4444];
    let verifiedTimeouts = 0;

    for (const seed of seeds) {
      const rng = createMulberry32(seed);
      const dataDir = createTempDir(`rs-fuzz-${seed.toString(16)}-`);
      const store = registerStoreForCleanup(
        new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, seed),
      );
      const logger = new RelayLogger(dataDir);

      // Seed a known good baseline artifact
      const seedDir = path.join(dataDir, 'seed');
      fs.mkdirSync(seedDir, { recursive: true });
      fs.writeFileSync(path.join(seedDir, 'score.txt'), '50', 'utf8');
      store.publish({
        legId: 'seed-0',
        workerId: 0,
        parentArtifactId: null,
        score: 50,
        sourceDir: seedDir,
        artifactPaths: ['score.txt'],
      });

      const concurrency = rng.int(2, 4);
      const maxTotalLegs = rng.int(5, 8);
      const legBudgetUsd = 2.0;
      const globalBudgetUsd = Number((legBudgetUsd * rng.float(2.2, 4.5)).toFixed(2));
      const legTimeoutMs = 1_500;

      // Draw worker inputs before any async work. Evaluator completion order must
      // never change which branch, score or cost belongs to a given leg.
      const plan = Array.from({ length: maxTotalLegs }, (_, index) => {
        const roll = rng.next();
        const kind = roll < 0.2 ? 'stall' : roll < 0.35 ? 'timeout' : roll < 0.5 ? 'tamper' : 'valid';
        const candidate = Number(rng.float(20, 120).toFixed(2));
        const cost = Number(rng.float(0.2, kind === 'stall' ? 1 : 1.5).toFixed(3));
        return { index, kind, candidate, cost, priority: rng.next() };
      });
      // Fix initial-wave order from the seed; all later leg inputs are preplanned
      // by leg index, so completion timing cannot consume or shift random values.
      const width = Math.min(concurrency, Math.ceil(globalBudgetUsd / legBudgetUsd), maxTotalLegs);
      const order = plan.slice(0, width).toSorted((a, b) => a.priority - b.priority).map((p) => p.index);
      const gates = order.map(() => Promise.withResolvers<void>());
      const entered: number[] = [];

      const config: Partial<RelaySwarmConfig> = {
        evalCommand:
          'node -e "const fs=require(\'fs\'); const v=fs.readFileSync(\'score.txt\',\'utf8\').trim(); console.log(JSON.stringify({score:Number(v)}));"',
        artifactPaths: ['score.txt'],
        direction: 'max',
        concurrency,
        allow_peer_chat: false,
        backtrackProb: 0.25,
        topK: 3,
        legTimeoutMs,
        legBudgetUsd,
        globalBudgetUsd,
        maxTotalLegs,
        judge: {
          ...DEFAULT_JUDGE_CONFIG,
          minObservations: 2,
          patienceSteps: 2,
          minImprovementEpsilon: 0.01,
          microTuneRatioThreshold: 0.5,
        },
        dataDir,
        seed,
      };

      const scheduler = new RelaySwarmScheduler(config, store, logger, {
        rng: () => rng.next(),
      });

      let activeNow = 0;
      let maxObservedConcurrency = 0;
      const workerSignals = new Map<number, AbortSignal>();
      const validImprovedCandidates: number[] = [50];

      const result = await scheduler.runSwarm(async (ctx, signal) => {
        activeNow += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow);
        try {
          if (ctx.legIndex < width) {
            if (ctx.legIndex === width - 1) {
              queueMicrotask(() => { for (const i of order) gates[i]!.resolve(); });
            }
            await gates[ctx.legIndex]!.promise;
          }
          entered.push(ctx.legIndex);
          workerSignals.set(ctx.legIndex, signal);
          const { kind, candidate, cost } = plan[ctx.legIndex]!;
          const scoreFile = path.join(ctx.workspaceDir, 'score.txt');

          if (kind === 'stall') {
            // Trigger judge micro-tuning stall -> abort/wipe
            for (let s = 0; s < 3; s++) {
              await ctx.recordObservation({
                score: 10,
                diffLines: 1,
                isStructuralChange: false,
                actionSummary: 'micro tune',
              });
              if (signal.aborted) break;
            }
            fs.writeFileSync(scoreFile, '1', 'utf8');
            return { costUsd: Math.min(ctx.budgetUsd, cost) };
          } else if (kind === 'timeout') {
            // Only the scheduler's real deadline can release this worker.
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            fs.writeFileSync(scoreFile, '2', 'utf8');
            return { costUsd: Math.min(ctx.budgetUsd, 0.5) };
          } else if (kind === 'tamper') {
            // Attempt tampering by replacing declared artifact with a symlink (runIsolatedEval marks tampered=true)
            const targetOutside = path.join(dataDir, `evil-${ctx.legId}.txt`);
            fs.writeFileSync(targetOutside, '999999', 'utf8');
            fs.rmSync(scoreFile, { force: true });
            fs.symlinkSync(targetOutside, scoreFile);
            return { costUsd: Math.min(ctx.budgetUsd, 0.4) };
          } else {
            // Normal valid score (sometimes worse, sometimes better)
            fs.writeFileSync(scoreFile, String(candidate), 'utf8');
            validImprovedCandidates.push(candidate);
            return {
              costUsd: Math.min(ctx.budgetUsd, cost),
              architectureTag: `fuzz-${ctx.legIndex}`,
            };
          }
        } finally {
          activeNow -= 1;
        }
      });

      // Global invariants
      const replay = `seed=0x${seed.toString(16)}`;
      expect(entered.slice(0, width), replay).toEqual(order);
      expect([...entered].sort((a, b) => a - b), replay).toEqual(
        Array.from({ length: result.totalLegs }, (_, i) => i),
      );
      expect(result.legs.length, replay).toBe(result.totalLegs);
      expect(maxObservedConcurrency).toBeLessThanOrEqual(concurrency);
      expect(result.totalLegs).toBeLessThanOrEqual(maxTotalLegs);
      expect(result.spentBudgetUsd).toBeLessThanOrEqual(globalBudgetUsd + 1e-6);

      // Zero leftover workspace directories
      const workspacesRoot = path.join(dataDir, 'workspaces');
      if (fs.existsSync(workspacesRoot)) {
        expect(fs.readdirSync(workspacesRoot)).toEqual([]);
      }

      // Tampered or worse scores never overwrite bestArtifact
      for (const leg of result.legs) {
        // Runner exceptions are caught by the scheduler, so assert outcomes here.
        const { kind, candidate } = plan[leg.legIndex]!;
        const label = `${replay} leg=${leg.legIndex}`;
        if (kind === 'stall') {
          expect(workerSignals.get(leg.legIndex)?.aborted, label).toBe(true);
          expect(leg.status, label).toBe('aborted');
          expect(leg.judgeDecision?.shouldWipe, label).toBe(true);
        } else if (kind === 'timeout') {
          const signal = workerSignals.get(leg.legIndex);
          expect(signal?.aborted, label).toBe(true);
          expect(signal?.reason?.message, label).toBe('leg_timeout');
          expect(leg.status, label).toBe('timed_out');
          expect(leg.wiped, label).toBe(true);
          expect(leg.evalResult, label).toBeNull();
          verifiedTimeouts++;
        } else if (kind === 'tamper') {
          expect(leg.tampered, label).toBe(true);
        } else {
          expect(leg.finalScore, label).toBe(candidate);
        }
        if (kind !== 'valid') {
          expect(leg.improved).toBe(false);
          expect(leg.publishedArtifactId).toBeNull();
        }
      }
      const maxValid = Math.max(...validImprovedCandidates);
      expect(result.bestArtifact).not.toBeNull();
      expect(result.bestArtifact!.score).toBe(maxValid);
      expect(result.bestArtifact!.score).toBeGreaterThanOrEqual(50);
    }
    expect(verifiedTimeouts).toBeGreaterThan(0);
  }, 30_000); // Four seeds share this test; each real leg timeout still takes 1.5 s.
});

// ---------------------------------------------------------------------------
// Pillar 6 — End-to-End MCP Stdio Smoke Test (scripts/run-mcp.sh)
// ---------------------------------------------------------------------------
describe('Pillar 6: End-to-End MCP Stdio Smoke Test', () => {
  test('exercises all 9 MCP tools over stdio JSON-RPC 2.0 and exits cleanly', async () => {
    const dataDir = createTempDir('rs-mcp-e2e-');
    const seedDir = createTempDir('rs-mcp-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10', 'utf8');

    const child = spawn(bashExecutable(), [RUN_MCP_SH], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, RELAY_SWARM_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map<number, (resp: Record<string, unknown>) => void>();
    const nonJsonLines: string[] = [];

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const resolve = pending.get(msg.id)!;
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        nonJsonLines.push(trimmed);
      }
    });

    let nextId = 1;
    const sendRequest = (
      method: string,
      params?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response to ${method} (id=${id}). stderr=${stderrBuf}`));
        }, 10_000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    };

    const parseToolPayload = (resp: Record<string, unknown>): Record<string, unknown> => {
      expect(resp.jsonrpc).toBe('2.0');
      expect(resp.error).toBeUndefined();
      const result = resp.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    };

    try {
      // 1. initialize
      const initResp = await sendRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'relay-swarm-smoke', version: '1.0.0' },
      });
      expect((initResp.result as { serverInfo: { name: string } }).serverInfo.name).toBe('relay-swarm');

      // 2. notifications/initialized (notification: no response expected)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      // 3. tools/list
      const listResp = await sendRequest('tools/list');
      const tools = (listResp.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(tools.length).toBe(9);
      expect(tools.sort()).toEqual([
        'relay_commit_leg',
        'relay_configure',
        'relay_get_logs',
        'relay_init',
        'relay_next_leg_spec',
        'relay_panel',
        'relay_report',
        'relay_status',
        'relay_stop',
      ]);

      // 4. relay_init
      const evalCommand =
        'node -e "const fs=require(\'fs\'); const v=fs.readFileSync(\'score.txt\',\'utf8\').trim(); console.log(JSON.stringify({score:Number(v)}));"';
      const relayInit = parseToolPayload(
        await sendRequest('tools/call', {
          name: 'relay_init',
          arguments: {
            dataDir,
            seedDir,
            initialScore: 10,
            architectureTag: 'baseline',
            config: {
              evalCommand,
              artifactPaths: ['score.txt'],
              direction: 'max',
              concurrency: 2,
              allow_peer_chat: false,
              legBudgetUsd: 5,
              globalBudgetUsd: 20,
              maxTotalLegs: 5,
            },
          },
        }),
      );
      expect(relayInit.initialized).toBe(true);

      // 5. relay_configure
      const relayCfg = parseToolPayload(
        await sendRequest('tools/call', {
          name: 'relay_configure',
          arguments: { backtrackProb: 0.1, topK: 4 },
        }),
      );
      expect(relayCfg.updated).toBe(true);
      expect((relayCfg.config as RelaySwarmConfig).topK).toBe(4);

      // 6. relay_status (before leg)
      const statusBefore = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(statusBefore.bestScore).toBe(10);
      expect(statusBefore.totalLegs).toBe(0);
      expect(statusBefore.stopRequested).toBe(false);

      // 7. relay_next_leg_spec
      const legSpec = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_next_leg_spec', arguments: { workerId: 1 } }),
      );
      const legId = legSpec.legId as string;
      const workspaceDir = legSpec.workspaceDir as string;
      expect(fs.existsSync(workspaceDir)).toBe(true);
      expect(legSpec.peerMessages).toEqual([]);

      // Simulate worker improving score in clean workspace
      fs.writeFileSync(path.join(workspaceDir, 'score.txt'), '42.5', 'utf8');

      // 8. relay_commit_leg
      const commitPayload = parseToolPayload(
        await sendRequest('tools/call', {
          name: 'relay_commit_leg',
          arguments: { legId, costUsd: 1.25, architectureTag: 'improved-v1' },
        }),
      );
      const entry = commitPayload.entry as LegLogEntry;
      expect(entry.improved).toBe(true);
      expect(entry.finalScore).toBe(42.5);
      expect(entry.diffSummary).toContain('modified: [score.txt]');
      expect(commitPayload.publishedArtifact).not.toBeNull();
      // Workspace must be wiped after commit
      expect(fs.existsSync(workspaceDir)).toBe(false);

      // 9. relay_get_logs
      const logsPayload = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_get_logs', arguments: { limit: 10 } }),
      );
      const summary = logsPayload.summary as { totalLegs: number; improvedLegs: number; bestScore: number };
      expect(summary.totalLegs).toBe(1);
      expect(summary.improvedLegs).toBe(1);
      expect(summary.bestScore).toBe(42.5);

      // 9b. relay_report (inline + write: true)
      const reportInline = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_report', arguments: {} }),
      );
      expect(typeof reportInline.report).toBe('string');
      expect(reportInline.report as string).toContain('# Relay Swarm Run Report');
      expect(reportInline.report as string).toContain('42.5');
      expect(reportInline.report as string).toContain('Rates (Breakthrough / Wipe)');
      expect(reportInline.report as string).toContain('Duration (Total / Median)');

      const reportWritten = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_report', arguments: { write: true } }),
      );
      expect(typeof reportWritten.reportPath).toBe('string');
      expect(fs.existsSync(reportWritten.reportPath as string)).toBe(true);
      const diskReport = fs.readFileSync(reportWritten.reportPath as string, 'utf8');
      expect(diskReport).toBe(reportWritten.report as string);

      // 9c. relay_panel (writes standalone HTML dashboard)
      const panelPayload = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_panel', arguments: {} }),
      );
      expect(typeof panelPayload.panelPath).toBe('string');
      expect(fs.existsSync(panelPayload.panelPath as string)).toBe(true);
      expect('isDemo' in panelPayload).toBe(false);
      expect(panelPayload.totalLegs).toBe(1);
      expect(panelPayload.promotedLegs).toBe(1);
      const panelHtml = fs.readFileSync(panelPayload.panelPath as string, 'utf8');
      expect(panelHtml).toContain('<!DOCTYPE html>');
      expect(panelHtml).toContain('hive-graph-svg');

      // 10. relay_stop writes stop.flag, status reports stopRequested: true, next_leg_spec rejects
      const stopPayload = parseToolPayload(
        await sendRequest('tools/call', {
          name: 'relay_stop',
          arguments: { reason: 'operator_halt' },
        }),
      );
      expect(stopPayload.stopped).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'stop.flag'))).toBe(true);

      const statusStopped = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(statusStopped.stopRequested).toBe(true);

      const rejectedLegResp = await sendRequest('tools/call', {
        name: 'relay_next_leg_spec',
        arguments: { workerId: 2 },
      });
      expect((rejectedLegResp.result as { isError?: boolean }).isError).toBe(true);

      // 11. relay_init clears stop.flag
      const reInit = parseToolPayload(
        await sendRequest('tools/call', {
          name: 'relay_init',
          arguments: { dataDir },
        }),
      );
      expect(reInit.initialized).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'stop.flag'))).toBe(false);
      const statusCleared = parseToolPayload(
        await sendRequest('tools/call', { name: 'relay_status', arguments: {} }),
      );
      expect(statusCleared.stopRequested).toBe(false);

      // Strictly JSON-RPC on stdout
      expect(nonJsonLines).toEqual([]);
    } finally {
      rl.close();
      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve(null);
        }, 3000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      // Restore snapshot permissions so afterEach can remove dataDir cleanly
      forceCleanupDir(dataDir);
      expect(exitCode).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Round 2 Additions: diffSummary, requestStop, ModelStallJudge, run-mcp.sh guard
// ---------------------------------------------------------------------------
describe('Round 2 Additions', () => {
  test('RelaySwarmScheduler populates LegLogEntry.diffSummary accurately', async () => {
    const dataDir = createTempDir('rs-diff-sum-');
    const store = registerStoreForCleanup(
      new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, 99),
    );
    const logger = new RelayLogger(dataDir);
    const scheduler = new RelaySwarmScheduler(
      {
        evalCommand:
          'node -e "const fs=require(\'fs\'); console.log(JSON.stringify({score:Number(fs.readFileSync(\'score.txt\',\'utf8\').trim())}));"',
        artifactPaths: ['score.txt'],
        direction: 'max',
        concurrency: 1,
        backtrackProb: 0,
        legTimeoutMs: 10_000,
        legBudgetUsd: 5,
        globalBudgetUsd: 20,
        maxTotalLegs: 3,
        dataDir,
      },
      store,
      logger,
    );

    const leg0 = await scheduler.runSingleLeg(0, async (ctx) => {
      fs.writeFileSync(path.join(ctx.workspaceDir, 'score.txt'), '10\n', 'utf8');
      return { costUsd: 0.5 };
    });
    expect(leg0.diffSummary).toContain('added: [score.txt]');

    const leg1 = await scheduler.runSingleLeg(0, async (ctx) => {
      fs.writeFileSync(path.join(ctx.workspaceDir, 'score.txt'), '25\n', 'utf8');
      return { costUsd: 0.5 };
    });
    expect(leg1.diffSummary).toContain('modified: [score.txt]');

    const leg2 = await scheduler.runSingleLeg(0, async () => {
      return { costUsd: 0.5 };
    });
    expect(leg2.diffSummary).toBe('no changes');
  });

  test('requestStop / resetStop / isStopRequested abort active legs and return stoppedReason="stopped"', async () => {
    const dataDir = createTempDir('rs-stop-');
    const store = registerStoreForCleanup(
      new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, 42),
    );
    const logger = new RelayLogger(dataDir);
    const scheduler = new RelaySwarmScheduler(
      {
        evalCommand: 'echo SCORE=1',
        artifactPaths: ['score.txt'],
        direction: 'max',
        concurrency: 2,
        legTimeoutMs: 10_000,
        legBudgetUsd: 2,
        globalBudgetUsd: 50,
        maxTotalLegs: 20,
        dataDir,
      },
      store,
      logger,
    );

    expect(scheduler.isStopRequested()).toBe(false);

    let sawAbort = false;
    const runPromise = scheduler.runSwarm(async (ctx, signal) => {
      fs.writeFileSync(path.join(ctx.workspaceDir, 'score.txt'), '1', 'utf8');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        signal.addEventListener('abort', () => {
          sawAbort = true;
          clearTimeout(timer);
          resolve();
        });
      });
      return { costUsd: 0.1 };
    });

    await new Promise((r) => setTimeout(r, 40));
    scheduler.requestStop('test_halt');
    expect(scheduler.isStopRequested()).toBe(true);

    const result = await runPromise;
    expect(result.stoppedReason).toBe('stopped');
    expect(sawAbort).toBe(true);
    expect(result.totalLegs).toBeLessThan(20);

    // Zero leftover workspace dirs after abrupt stop
    const workspacesRoot = path.join(dataDir, 'workspaces');
    if (fs.existsSync(workspacesRoot)) {
      expect(fs.readdirSync(workspacesRoot)).toEqual([]);
    }

    scheduler.resetStop();
    expect(scheduler.isStopRequested()).toBe(false);
  });

  test('ModelStallJudge handles raw JSON, fenced JSON, malformed JSON fallback, and thrown error fallback', async () => {
    const cfg: JudgeConfig = {
      enabled: true,
      minObservations: 3,
      patienceSteps: 3,
      minImprovementEpsilon: 0.01,
      microTuneRatioThreshold: 0.75,
    };
    const stagnantObs: JudgeObservation[] = [
      { step: 0, score: 1.0, diffLines: 1, isStructuralChange: false, actionSummary: 'tweak 1' },
      { step: 1, score: 1.0, diffLines: 1, isStructuralChange: false, actionSummary: 'tweak 2' },
      { step: 2, score: 1.0, diffLines: 1, isStructuralChange: false, actionSummary: 'tweak 3' },
    ];

    // Raw JSON
    const rawJudge = new ModelStallJudge(async () =>
      JSON.stringify({ verdict: 'stall_plateau', reason: 'flat score', confidence: 0.92 }),
    );
    const rawRes = await rawJudge.evaluate(stagnantObs, cfg, 'max');
    expect(rawRes.verdict).toBe('stall_plateau');
    expect(rawRes.shouldWipe).toBe(true);
    expect(rawRes.confidence).toBe(0.92);

    // Fenced JSON
    const fencedJudge = new ModelStallJudge(
      async () => '```json\n{"verdict":"continue","reason":"still exploring","confidence":0.6}\n```',
    );
    const fencedRes = await fencedJudge.evaluate(stagnantObs, cfg, 'max');
    expect(fencedRes.verdict).toBe('continue');
    expect(fencedRes.shouldWipe).toBe(false);

    // Malformed JSON -> fallback to HeuristicStallJudge
    const badJsonJudge = new ModelStallJudge(async () => 'not valid json at all');
    const badJsonRes = await badJsonJudge.evaluate(stagnantObs, cfg, 'max');
    expect(badJsonRes.verdict).toBe('stall_micro_tuning');
    expect(badJsonRes.shouldWipe).toBe(true);

    // Thrown exception -> fallback to HeuristicStallJudge
    const throwingJudge = new ModelStallJudge(async () => {
      throw new Error('upstream timeout');
    });
    const thrownRes = await throwingJudge.evaluate(stagnantObs, cfg, 'max');
    expect(thrownRes.verdict).toBe('stall_micro_tuning');
    expect(thrownRes.shouldWipe).toBe(true);
  });

  test('scripts/run-mcp.sh Node fallback version guard rejects Node 18.20.4 with actionable stderr', () => {
    const mockDir = createTempDir('rs-run-mcp-guard-');
    const mockBin = path.join(mockDir, 'bin');
    fs.mkdirSync(mockBin, { recursive: true });

    // Create a fake `node` binary reporting 18.20.4
    const fakeNode = path.join(mockBin, 'node');
    fs.writeFileSync(fakeNode, '#!/usr/bin/env bash\necho "18.20.4"\n', 'utf8');
    fs.chmodSync(fakeNode, 0o755);

    // Copy scripts/run-mcp.sh into temp dir and disable the /usr/local/bun/bin/bun shortcut
    // so the exact Node version-check branch executes on this host.
    const origScript = fs.readFileSync(RUN_MCP_SH, 'utf8');
    const patchedScript = origScript.replaceAll('/usr/local/bun/bin/bun', '/nonexistent/bun');
    const scriptCopy = path.join(mockDir, 'run-mcp.sh');
    fs.writeFileSync(scriptCopy, patchedScript, 'utf8');
    fs.chmodSync(scriptCopy, 0o755);

    const res = Bun.spawnSync([bashExecutable(), scriptCopy], {
      env: {
        PATH: `${mockBin}:/usr/bin:/bin`,
        HOME: mockDir,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const stderrText = new TextDecoder().decode(res.stderr);
    expect(res.exitCode).toBe(1);
    expect(stderrText).toContain('18.20.4');
    expect(stderrText).toContain('too old');
    expect(stderrText).toContain('22.6');
  });
});

// ---------------------------------------------------------------------------
// Rounds 1–8 Capabilities
// ---------------------------------------------------------------------------
describe('Rounds 1–8 Capabilities', () => {
  const RELAY_HOOK_MJS = path.join(PLUGIN_ROOT, 'scripts', 'relay-hook.mjs');

  const makeEntry = (overrides: Partial<LegLogEntry> = {}): LegLogEntry => {
    const now = new Date().toISOString();
    return {
      legId: overrides.legId ?? 'leg-x',
      legIndex: overrides.legIndex ?? 0,
      workerId: overrides.workerId ?? 0,
      parentArtifactId: null,
      publishedArtifactId: null,
      backtracked: false,
      peerChatEnabled: false,
      target: {
        workerId: 0,
        legIndex: 0,
        baselineScore: 10,
        targetScore: 12,
        aggressiveness: 0.2,
        profile: 'balanced',
        direction: 'max',
        rationale: 'round-9-test',
      },
      evalResult: null,
      judgeDecision: null,
      costUsd: 0.5,
      finalScore: 10,
      improved: false,
      wiped: false,
      tampered: false,
      startedAt: now,
      finishedAt: now,
      durationMs: 100,
      status: 'completed',
      ...overrides,
    };
  };

  // 1. Round 1: src/evaluator.ts maxOutputBytes tail-buffer truncation + invalid timeoutMs fallback
  test('Round 1: runIsolatedEval maxOutputBytes tail-buffer preserves final SCORE= & JSON line and falls back on invalid timeoutMs', async () => {
    const ws = createTempDir('rs-r1-eval-');
    fs.writeFileSync(path.join(ws, 'main.txt'), 'ok\n', 'utf8');

    const resEq = await runIsolatedEval({
      evalCommand:
        'node -e "process.stdout.write(\'SCORE=1\\n\' + \'x\'.repeat(5000) + \'\\nSCORE=77.5\\n\');"',
      workspaceDir: ws,
      artifactPaths: ['main.txt'],
      maxOutputBytes: 256,
      timeoutMs: 5000,
    });
    expect(resEq.exitCode).toBe(0);
    expect(resEq.score).toBe(77.5);
    expect(resEq.rawOutput).toContain('[...output truncated to last 256 bytes...]');

    const resJson = await runIsolatedEval({
      evalCommand:
        'node -e "process.stdout.write(\'{\\"score\\":1}\\n\' + \'y\'.repeat(5000) + \'\\n{\\"score\\":91.25}\\n\');"',
      workspaceDir: ws,
      artifactPaths: ['main.txt'],
      maxOutputBytes: 256,
      timeoutMs: 5000,
    });
    expect(resJson.exitCode).toBe(0);
    expect(resJson.score).toBe(91.25);
    expect(resJson.rawOutput).toContain('[...output truncated to last 256 bytes...]');

    // Invalid timeoutMs values (0, -50, NaN, Infinity) must fall back to default positive timeout
    for (const invalidTimeout of [0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
      const resFallback = await runIsolatedEval({
        evalCommand: 'echo SCORE=12.5',
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        timeoutMs: invalidTimeout,
      });
      expect(resFallback.exitCode).toBe(0);
      expect(resFallback.score).toBe(12.5);
      expect(resFallback.error).toBeUndefined();
    }
  });

  // 2. Round 2: src/artifact-store.ts pool.json.bak recovery + pruneOldSnapshots()
  test('Round 2: ArtifactStore recovers from pool.json.bak on corrupt pool.json and pruneOldSnapshots preserves bestArtifactId & Top-K', () => {
    const storeDir = createTempDir('rs-r2-store-');
    const srcDir = createTempDir('rs-r2-src-');
    const store = registerStoreForCleanup(new ArtifactStore(storeDir, 'max', 3, 2026));

    const published: ArtifactSnapshot[] = [];
    for (const score of [10, 50, 20, 40, 30, 60]) {
      fs.writeFileSync(path.join(srcDir, 'artifact.txt'), `v-${score}`, 'utf8');
      published.push(
        store.publish({
          legId: `leg-${score}`,
          workerId: 0,
          parentArtifactId: store.getBest()?.id ?? null,
          score,
          sourceDir: srcDir,
          artifactPaths: ['artifact.txt'],
        }),
      );
    }

    const poolPath = path.join(storeDir, 'pool.json');
    const bakPath = path.join(storeDir, 'pool.json.bak');
    expect(fs.existsSync(bakPath)).toBe(true);

    // Corrupt pool.json and verify automatic recovery from pool.json.bak
    const bakHistory = JSON.parse(fs.readFileSync(bakPath, 'utf8')) as {
      history: ArtifactSnapshot[];
      bestArtifactId: string;
    };
    const origPoolJson = fs.readFileSync(poolPath, 'utf8');
    fs.writeFileSync(poolPath, '{corrupt json', 'utf8');

    const recoveredStore = registerStoreForCleanup(new ArtifactStore(storeDir, 'max', 3, 2026));
    expect(recoveredStore.getBest()?.id).toBe(bakHistory.bestArtifactId);
    expect(recoveredStore.getTopK(10).length).toBe(bakHistory.history.length);

    // Restore full pool.json and test pruneOldSnapshots(keepCount)
    fs.writeFileSync(poolPath, origPoolJson, 'utf8');
    store.reload();
    const bestBefore = store.getBest()!;
    const top3Ids = new Set(store.getTopK(3).map((s) => s.id));
    expect(bestBefore.score).toBe(60);
    expect(top3Ids.size).toBe(3);

    const prunedCount = store.pruneOldSnapshots(3);
    expect(prunedCount).toBe(3);

    const remainingTopK = store.getTopK(10);
    expect(remainingTopK.length).toBe(3);
    expect(store.getBest()?.id).toBe(bestBefore.id);
    for (const snap of remainingTopK) {
      expect(top3Ids.has(snap.id)).toBe(true);
      expect(fs.existsSync(snap.snapshotDir)).toBe(true);
      expect(store.verifyIntegrity(snap)).toBe(true);
    }
    for (const snap of published) {
      if (!top3Ids.has(snap.id)) {
        expect(fs.existsSync(snap.snapshotDir)).toBe(false);
      }
    }
  });

  // 3. Round 3: src/config.ts spawnHoldMs round-trip & bounds + src/target-generator.ts 1-ULP near-y* boundary
  test('Round 3: config spawnHoldMs round-trips & enforces bounds; generateTarget handles 1-ULP near-y* boundary', () => {
    const tmpDir = createTempDir('rs-r3-cfg-');
    const cfgPath = path.join(tmpDir, 'cfg.json');
    const baseCfg: RelaySwarmConfig = {
      ...DEFAULT_CONFIG,
      evalCommand: 'echo SCORE=1',
      artifactPaths: ['a.txt'],
      spawnHoldMs: 250,
      dataDir: tmpDir,
    };

    expect(deserializeConfig(serializeConfig(baseCfg)).spawnHoldMs).toBe(250);
    saveConfig(baseCfg, cfgPath);
    expect(loadConfig(undefined, cfgPath).spawnHoldMs).toBe(250);

    // Valid boundary values
    expect(() => validateConfig({ ...baseCfg, spawnHoldMs: 0 })).not.toThrow();
    expect(() => validateConfig({ ...baseCfg, spawnHoldMs: MAX_SPAWN_HOLD_MS })).not.toThrow();

    // Invalid boundary values
    for (const badHold of [-1, MAX_SPAWN_HOLD_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateConfig({ ...baseCfg, spawnHoldMs: badHold })).toThrow(/spawnHoldMs/);
    }

    // 1-ULP near-y* boundary for both 'min' and 'max'
    const yStarMin = 1.0;
    const oneUlpAbove = yStarMin + Number.EPSILON;
    const minRes = generateTarget({
      baselineScore: oneUlpAbove,
      direction: 'min',
      workerId: 0,
      legIndex: 0,
      totalWorkers: 1,
      theoreticalOptimum: yStarMin,
      baseAggressiveness: 0.15,
    });
    expect(minRes.targetScore).toBe(yStarMin);
    expect(minRes.targetScore).toBeLessThan(oneUlpAbove);
    expect(minRes.targetScore).toBeGreaterThanOrEqual(yStarMin);

    const yStarMax = 1.0 + Number.EPSILON;
    const oneUlpBelow = 1.0;
    const maxRes = generateTarget({
      baselineScore: oneUlpBelow,
      direction: 'max',
      workerId: 0,
      legIndex: 0,
      totalWorkers: 1,
      theoreticalOptimum: yStarMax,
      baseAggressiveness: 0.15,
    });
    expect(maxRes.targetScore).toBe(yStarMax);
    expect(maxRes.targetScore).toBeGreaterThan(oneUlpBelow);
    expect(maxRes.targetScore).toBeLessThanOrEqual(yStarMax);
  });

  // 4. Round 5: src/judge.ts createCliJudgeBackend() stdin + maxPromptBytes + env + missing binary/timeout fallback
  test('Round 5: createCliJudgeBackend pipes stdin, truncates oversized prompts preserving header/latest rows/footer, forwards env, and falls back on missing binary/timeout', async () => {
    const tmpDir = createTempDir('rs-r5-judge-');
    const capturedPromptPath = path.join(tmpDir, 'captured-prompt.txt');
    const capturedEnvPath = path.join(tmpDir, 'captured-env.txt');
    const scriptPath = path.join(tmpDir, 'mock-judge.mjs');

    fs.writeFileSync(
      scriptPath,
      [
        "import fs from 'node:fs';",
        "const input = fs.readFileSync(0, 'utf8');",
        `fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, input, 'utf8');`,
        `fs.writeFileSync(${JSON.stringify(capturedEnvPath)}, process.env.RELAY_JUDGE_PROBE ?? '', 'utf8');`,
        "console.log(JSON.stringify({ verdict: 'continue', reason: 'mock cli ok', confidence: 0.91 }));",
      ].join('\n'),
      'utf8',
    );

    const observations: JudgeObservation[] = Array.from({ length: 40 }, (_, i) => ({
      step: i,
      score: 10 + i * 0.0001,
      diffLines: 1,
      isStructuralChange: false,
      actionSummary: `obs-row-${i} ${'z'.repeat(80)}`,
    }));

    const maxPromptBytes = 1400;
    const cliJudge = createCliJudgeBackend({
      command: process.execPath,
      args: [scriptPath],
      maxPromptBytes,
      timeoutMs: 5000,
      env: { RELAY_JUDGE_PROBE: 'forwarded-value-42' },
    });

    const decision = await cliJudge.evaluate(observations, DEFAULT_JUDGE_CONFIG, 'max');
    expect(decision.verdict).toBe('continue');
    expect(decision.reason).toBe('mock cli ok');
    expect(decision.shouldWipe).toBe(false);

    const capturedPrompt = fs.readFileSync(capturedPromptPath, 'utf8');
    expect(Buffer.byteLength(capturedPrompt, 'utf8')).toBeLessThanOrEqual(maxPromptBytes);
    expect(capturedPrompt).toContain('Observations:');
    expect(capturedPrompt).toContain('... [truncated earlier observations] ...');
    expect(capturedPrompt).toContain('obs-row-39');
    expect(capturedPrompt).toContain('Rules:');
    expect(fs.readFileSync(capturedEnvPath, 'utf8')).toBe('forwarded-value-42');

    // Missing binary falls back to HeuristicStallJudge
    const stagnantObs: JudgeObservation[] = [
      { step: 0, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't1' },
      { step: 1, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't2' },
      { step: 2, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't3' },
    ];
    const missingJudge = createCliJudgeBackend({
      command: '/nonexistent/binary/relay-judge-missing',
      timeoutMs: 1000,
    });
    const missingRes = await missingJudge.evaluate(stagnantObs, DEFAULT_JUDGE_CONFIG, 'max');
    expect(missingRes.verdict).toBe('stall_micro_tuning');
    expect(missingRes.shouldWipe).toBe(true);

    // Timeout falls back to HeuristicStallJudge quickly
    const slowJudge = createCliJudgeBackend({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => console.log("ok"), 5000)'],
      timeoutMs: 120,
    });
    const t0 = Date.now();
    const timeoutRes = await slowJudge.evaluate(stagnantObs, DEFAULT_JUDGE_CONFIG, 'max');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(timeoutRes.verdict).toBe('stall_micro_tuning');
    expect(timeoutRes.shouldWipe).toBe(true);
  });

  // 6. Round 6: scripts/relay-hook.mjs native Antigravity schema
  test('Round 6: scripts/relay-hook.mjs emits native deny/continue, supports --legacy-decision, and anti-loop continuationActive -> {}', () => {
    const dataDir = createTempDir('rs-r6-hook-');
    fs.writeFileSync(
      path.join(dataDir, 'pool.json'),
      JSON.stringify({ activeLegs: [{ legId: 'leg-active', status: 'running' }] }),
      'utf8',
    );

    const runHook = (args: string[], payload: Record<string, unknown>, env?: Record<string, string>) => {
      const res = Bun.spawnSync([process.execPath, RELAY_HOOK_MJS, ...args], {
        stdin: Buffer.from(JSON.stringify(payload), 'utf8'),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, RELAY_SWARM_DATA_DIR: dataDir, ...env },
      });
      expect(res.exitCode).toBe(0);
      return JSON.parse(new TextDecoder().decode(res.stdout).trim()) as Record<string, unknown>;
    };

    // PreToolUse native 'deny'
    const preDeny = runHook(['--event', 'pre-tool-use'], {
      toolName: 'write_to_file',
      toolInput: { TargetFile: '/tmp/.relay-swarm/snapshots/art-1/code.ts' },
    });
    expect(preDeny.decision).toBe('deny');
    expect(typeof preDeny.reason).toBe('string');

    // PreToolUse --legacy-decision 'block'
    const preLegacy = runHook(['--event', 'pre-tool-use', '--legacy-decision'], {
      toolName: 'edit_file',
      toolInput: { path: '/tmp/.relay-swarm/snapshots/art-1/code.ts' },
    });
    expect(preLegacy.decision).toBe('block');

    // Stop native 'continue'
    const stopContinue = runHook(['--event', 'stop'], { cwd: dataDir });
    expect(stopContinue.decision).toBe('continue');
    expect(typeof stopContinue.reason).toBe('string');

    // Stop --legacy-decision 'block'
    const stopLegacy = runHook(['--event', 'stop', '--legacy-decision'], { cwd: dataDir });
    expect(stopLegacy.decision).toBe('block');

    // Stop anti-loop continuationActive: true -> {}
    const stopAntiLoop = runHook(['--event', 'stop'], { cwd: dataDir, continuationActive: true });
    expect(stopAntiLoop).toEqual({});
  });

  // 7. Round 7: src/scheduler.ts spawnHoldMs stagger + instant abort on requestStop()
  test('Round 7: RelaySwarmScheduler staggers worker > 0 by spawnHoldMs and aborts hold immediately on requestStop()', async () => {
    const dataDir = createTempDir('rs-r7-sched-');
    const store = registerStoreForCleanup(
      new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, 77),
    );
    const logger = new RelayLogger(dataDir);

    // Part A: verify stagger delay
    const staggerScheduler = new RelaySwarmScheduler(
      {
        evalCommand: 'echo SCORE=1',
        artifactPaths: ['a.txt'],
        direction: 'max',
        concurrency: 2,
        spawnHoldMs: 120,
        maxTotalLegs: 2,
        legBudgetUsd: 1,
        globalBudgetUsd: 10,
        legTimeoutMs: 5000,
        dataDir,
      },
      store,
      logger,
    );

    const startTimes: Record<number, number> = {};
    const tStart = Date.now();
    await staggerScheduler.runSwarm(async (ctx) => {
      if (startTimes[ctx.workerId] === undefined) {
        startTimes[ctx.workerId] = Date.now() - tStart;
      }
      fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'ok', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 180));
      return { costUsd: 0.1 };
    });
    expect(startTimes[0]).toBeDefined();
    expect(startTimes[1]).toBeDefined();
    expect(startTimes[1]! - startTimes[0]!).toBeGreaterThanOrEqual(80);

    // Part B: verify instant abort during long spawnHoldMs on requestStop()
    const abortDataDir = createTempDir('rs-r7-abort-');
    const abortStore = registerStoreForCleanup(
      new ArtifactStore(path.join(abortDataDir, 'store'), 'max', 3, 78),
    );
    const abortLogger = new RelayLogger(abortDataDir);
    const abortScheduler = new RelaySwarmScheduler(
      {
        evalCommand: 'echo SCORE=1',
        artifactPaths: ['a.txt'],
        direction: 'max',
        concurrency: 2,
        spawnHoldMs: 5000,
        maxTotalLegs: 4,
        legBudgetUsd: 1,
        globalBudgetUsd: 10,
        legTimeoutMs: 5000,
        dataDir: abortDataDir,
      },
      abortStore,
      abortLogger,
    );

    const tAbort = Date.now();
    const runPromise = abortScheduler.runSwarm(async (ctx, signal) => {
      fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'ok', 'utf8');
      abortScheduler.requestStop('abort_during_hold');
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { costUsd: 0.1 };
    });
    const abortResult = await runPromise;
    expect(Date.now() - tAbort).toBeLessThan(1000);
    expect(abortResult.stoppedReason).toBe('stopped');
  });

  // 8. Round 8: src/logger.ts getScalingMetrics() odd/even/empty/zero-improvement + generateMarkdownReport()
  test('Round 8: RelayLogger.getScalingMetrics handles empty, zero-improvement, odd, and even counts and generateMarkdownReport includes metrics', () => {
    // Empty
    const emptyLogger = new RelayLogger(createTempDir('rs-r8-empty-'));
    const emptyMetrics = emptyLogger.getScalingMetrics('max');
    expect(emptyMetrics).toEqual({
      totalLegs: 0,
      improvedLegs: 0,
      wipedLegs: 0,
      tamperedLegs: 0,
      breakthroughRate: 0,
      wipeRate: 0,
      medianDurationMs: 0,
      totalCostUsd: 0,
      costPerImprovementUsd: null,
      baselineScore: null,
      bestScore: null,
      totalDelta: null,
    });

    // Zero improvement
    const zeroLogger = new RelayLogger(createTempDir('rs-r8-zero-'));
    zeroLogger.append(makeEntry({ legId: 'z1', legIndex: 0, finalScore: 10, improved: false, wiped: true, costUsd: 1.5, durationMs: 200 }));
    zeroLogger.append(makeEntry({ legId: 'z2', legIndex: 1, finalScore: 10, improved: false, wiped: false, costUsd: 0.5, durationMs: 400 }));
    const zeroMetrics = zeroLogger.getScalingMetrics('max');
    expect(zeroMetrics.totalLegs).toBe(2);
    expect(zeroMetrics.improvedLegs).toBe(0);
    expect(zeroMetrics.costPerImprovementUsd).toBeNull();
    expect(zeroMetrics.breakthroughRate).toBe(0);
    expect(zeroMetrics.wipeRate).toBe(0.5);
    expect(zeroMetrics.medianDurationMs).toBe(300); // even count: (200 + 400) / 2
    expect(zeroMetrics.totalDelta).toBe(0);

    // Odd count (3 entries) with improvement
    const oddLogger = new RelayLogger(createTempDir('rs-r8-odd-'));
    oddLogger.append(makeEntry({ legId: 'o1', legIndex: 0, finalScore: 12, improved: true, costUsd: 1.0, durationMs: 100 }));
    oddLogger.append(makeEntry({ legId: 'o2', legIndex: 1, finalScore: 12, improved: false, wiped: true, costUsd: 2.0, durationMs: 900 }));
    oddLogger.append(makeEntry({ legId: 'o3', legIndex: 2, finalScore: 20, improved: true, costUsd: 3.0, durationMs: 300 }));
    const oddMetrics = oddLogger.getScalingMetrics('max');
    expect(oddMetrics.totalLegs).toBe(3);
    expect(oddMetrics.improvedLegs).toBe(2);
    expect(oddMetrics.wipedLegs).toBe(1);
    expect(oddMetrics.medianDurationMs).toBe(300); // odd count sorted: [100, 300, 900]
    expect(oddMetrics.totalCostUsd).toBeCloseTo(6.0, 9);
    expect(oddMetrics.costPerImprovementUsd).toBeCloseTo(3.0, 9);
    expect(oddMetrics.baselineScore).toBe(10);
    expect(oddMetrics.bestScore).toBe(20);
    expect(oddMetrics.totalDelta).toBe(10);

    const report = oddLogger.generateMarkdownReport('max');
    expect(report).toContain('# Relay Swarm Run Report');
    expect(report).toContain('**Rates (Breakthrough / Wipe):** 66.7% / 33.3%');
    expect(report).toContain('**Baseline vs Best score:** 10 -> 20 (delta: +10)');
    expect(report).toContain('cost/improvement: $3.0000');
    expect(report).toContain('**Duration (Total / Median):** 1.30s / 300ms');

    // Even count (4 entries) with min direction
    oddLogger.append(makeEntry({ legId: 'o4', legIndex: 3, finalScore: 5, improved: true, costUsd: 1.0, durationMs: 500 }));
    const evenMetrics = oddLogger.getScalingMetrics('min');
    expect(evenMetrics.totalLegs).toBe(4);
    expect(evenMetrics.medianDurationMs).toBe(400); // even count sorted: [100, 300, 500, 900] -> (300 + 500) / 2
    expect(evenMetrics.bestScore).toBe(5);
    expect(evenMetrics.totalDelta).toBe(5); // min: baseline 10 - best 5 = +5
  });

  // 9. Round 9: hardened Antigravity relay-hook.mjs regression tests
  test('Round 9: scripts/relay-hook.mjs handles active-legs markers, PLUGIN_DATA precedence, shell/symlink store protection, anti-loop aliases, and malformed JSON fail-open', () => {
    const runRaw = (
      args: string[],
      rawStdin: string,
      env: Record<string, string | undefined>,
    ) => {
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...process.env, ...env })) {
        if (v !== undefined) childEnv[k] = v;
      }
      // Explicitly omit keys passed as undefined so RELAY_SWARM_DATA_DIR/PLUGIN_DATA can be cleared
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete childEnv[k];
      }
      const res = Bun.spawnSync([process.execPath, RELAY_HOOK_MJS, ...args], {
        stdin: Buffer.from(rawStdin, 'utf8'),
        stdout: 'pipe',
        stderr: 'pipe',
        env: childEnv,
      });
      expect(res.exitCode).toBe(0);
      const stdout = new TextDecoder().decode(res.stdout).trim();
      const stderr = new TextDecoder().decode(res.stderr);
      return {
        output: JSON.parse(stdout) as Record<string, unknown>,
        stderr,
      };
    };

    // active-legs.json with live ownerPid -> continue; --legacy-decision -> block
    const dataDir = createTempDir('rs-r9-hook-');
    const storeDir = path.join(dataDir, 'store');
    const snapDir = path.join(storeDir, 'snapshots', 'art-1');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, 'pool.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(snapDir, 'code.ts'), 'export const x = 1;\n', 'utf8');

    fs.writeFileSync(
      path.join(dataDir, 'active-legs.json'),
      JSON.stringify({
        ownerPid: process.pid,
        legs: [{ legId: 'leg-live', workspaceDir: '/tmp/ws-live' }],
      }),
      'utf8',
    );
    const liveStop = runRaw(['--event', 'stop'], JSON.stringify({ cwd: dataDir }), {
      RELAY_SWARM_DATA_DIR: dataDir,
      PLUGIN_DATA: undefined,
    });
    expect(liveStop.output.decision).toBe('continue');
    expect(liveStop.output).not.toHaveProperty('hookSpecificOutput');

    const liveStopLegacy = runRaw(
      ['--event', 'stop', '--legacy-decision'],
      JSON.stringify({ cwd: dataDir }),
      { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined },
    );
    expect(liveStopLegacy.output.decision).toBe('block');

    // stop_hook_active anti-loop alias -> {}
    const antiLoopStop = runRaw(
      ['--event', 'stop'],
      JSON.stringify({ cwd: dataDir, stop_hook_active: true }),
      { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined },
    );
    expect(antiLoopStop.output).toEqual({});

    // active-legs.<uuid>.json shard with dead ownerPid -> {}
    fs.unlinkSync(path.join(dataDir, 'active-legs.json'));
    const shardName = 'active-legs.11111111-2222-3333-4444-555555555555.json';
    fs.writeFileSync(
      path.join(dataDir, shardName),
      JSON.stringify({
        ownerPid: 2147483000,
        legs: [{ legId: 'leg-dead', workspaceDir: '/tmp/ws-dead' }],
      }),
      'utf8',
    );
    const deadShardStop = runRaw(['--event', 'stop'], JSON.stringify({ cwd: dataDir }), {
      RELAY_SWARM_DATA_DIR: dataDir,
      PLUGIN_DATA: undefined,
    });
    expect(deadShardStop.output).toEqual({});

    // PLUGIN_DATA precedence when RELAY_SWARM_DATA_DIR is absent or unexpanded ${PLUGIN_DATA}
    const pluginDataDir = createTempDir('rs-r9-plugin-data-');
    fs.writeFileSync(
      path.join(pluginDataDir, shardName),
      JSON.stringify({
        ownerPid: process.pid,
        legs: [{ legId: 'leg-shard-live', workspaceDir: '/tmp/ws-shard' }],
      }),
      'utf8',
    );
    const pluginDataStop = runRaw(['--event', 'stop'], JSON.stringify({ cwd: dataDir }), {
      RELAY_SWARM_DATA_DIR: '${RELAY_SWARM_DATA_DIR}',
      PLUGIN_DATA: pluginDataDir,
    });
    expect(pluginDataStop.output.decision).toBe('continue');

    // Unexpanded ${PLUGIN_DATA} is ignored (falls back to home/.relay-swarm rather than creating literal dir)
    const fakeHome = createTempDir('rs-r9-home-');
    const unexpandedStop = runRaw(['--event', 'stop'], JSON.stringify({ cwd: fakeHome }), {
      HOME: fakeHome,
      RELAY_SWARM_DATA_DIR: undefined,
      PLUGIN_DATA: '${PLUGIN_DATA}',
    });
    expect(unexpandedStop.output).toEqual({});
    expect(fs.existsSync(path.join(process.cwd(), '${PLUGIN_DATA}'))).toBe(false);

    // run_command / bash redirection and rm targeting <dataDir>/store/pool.json & snapshots/ -> deny
    const poolPath = path.join(storeDir, 'pool.json');
    const snapFile = path.join(snapDir, 'code.ts');
    const redirPool = runRaw(
      ['--event', 'pre-tool-use'],
      JSON.stringify({
        toolName: 'run_command',
        toolInput: { command: `echo bad > "${poolPath}"` },
      }),
      { RELAY_SWARM_DATA_DIR: dataDir },
    );
    expect(redirPool.output.decision).toBe('deny');
    expect(redirPool.output).not.toHaveProperty('hookSpecificOutput');

    const rmSnap = runRaw(
      ['--event', 'pre-tool-use'],
      JSON.stringify({
        toolName: 'bash',
        toolInput: { command: `rm -f "${snapFile}"` },
      }),
      { RELAY_SWARM_DATA_DIR: dataDir },
    );
    expect(rmSnap.output.decision).toBe('deny');

    // --legacy-decision emits "block" for shell denial
    const rmSnapLegacy = runRaw(
      ['--event', 'pre-tool-use', '--legacy-decision'],
      JSON.stringify({
        toolName: 'bash',
        toolInput: { command: `rm -f "${snapFile}"` },
      }),
      { RELAY_SWARM_DATA_DIR: dataDir },
    );
    expect(rmSnapLegacy.output.decision).toBe('block');

    // Symlink pointing into <dataDir>/store/snapshots/ -> deny
    const linkDir = createTempDir('rs-r9-link-');
    const linkPath = path.join(linkDir, 'escape-link');
    fs.symlinkSync(snapDir, linkPath);
    const symlinkWrite = runRaw(
      ['--event', 'pre-tool-use'],
      JSON.stringify({
        toolName: 'write_to_file',
        toolInput: { TargetFile: path.join(linkPath, 'code.ts') },
      }),
      { RELAY_SWARM_DATA_DIR: dataDir },
    );
    expect(symlinkWrite.output.decision).toBe('deny');

    // Malformed JSON stdin fails open ({}, exit 0) with [relay-swarm-hook] stderr diagnostic
    const malformed = runRaw(['--event', 'pre-tool-use'], '{not-json', {
      RELAY_SWARM_DATA_DIR: dataDir,
    });
    expect(malformed.output).toEqual({});
    expect(malformed.stderr).toContain('[relay-swarm-hook]');
  });

  test('AGY regressions: toolCall denies store/snapshots & store/pool.json, Stop USER_CANCELED allows, store/pool.json legacy fallback, and handleInit rejects unexpanded placeholders', async () => {
    const runRaw = (
      args: string[],
      payload: Record<string, unknown>,
      env: Record<string, string | undefined>,
    ) => {
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) childEnv[k] = v;
      }
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete childEnv[k];
        else childEnv[k] = v;
      }
      const res = Bun.spawnSync([process.execPath, RELAY_HOOK_MJS, ...args], {
        stdin: Buffer.from(JSON.stringify(payload), 'utf8'),
        stdout: 'pipe',
        stderr: 'pipe',
        env: childEnv,
      });
      expect(res.exitCode).toBe(0);
      return JSON.parse(new TextDecoder().decode(res.stdout).trim()) as Record<string, unknown>;
    };

    const dataDir = createTempDir('rs-agy-reg-');
    const storeDir = path.join(dataDir, 'store');
    const snapDir = path.join(storeDir, 'snapshots', 'art-1');
    fs.mkdirSync(snapDir, { recursive: true });
    const snapFile = path.join(snapDir, 'main.ts');
    const poolFile = path.join(storeDir, 'pool.json');
    fs.writeFileSync(snapFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(poolFile, JSON.stringify({ activeLegs: [{ legId: 'l1', status: 'running' }] }), 'utf8');

    const hookEnv = { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined };

    // 1. AGY native toolCall { id, name, args } denies writes to store/snapshots and store/pool.json
    const denySnap = runRaw(
      ['--event', 'pre-tool-use'],
      { toolCall: { id: 'tc-1', name: 'write_file', args: { Path: snapFile, Content: 'bad' } } },
      hookEnv,
    );
    expect(denySnap.decision).toBe('deny');
    expect(Object.keys(denySnap).sort()).toEqual(['decision', 'reason']);

    const denyPool = runRaw(
      ['--event', 'pre-tool-use'],
      { toolCall: { id: 'tc-2', name: 'edit_file', args: { Path: poolFile, Target: 'a', Replacement: 'b' } } },
      hookEnv,
    );
    expect(denyPool.decision).toBe('deny');

    // 2. Stop fallback detects active leg in canonical <dataDir>/store/pool.json
    const stopFromStorePool = runRaw(['--event', 'stop'], { cwd: dataDir }, hookEnv);
    expect(stopFromStorePool.decision).toBe('continue');

    // 3. Stop with terminationReason USER_CANCELED allows ({})
    const stopUserCanceled = runRaw(
      ['--event', 'stop'],
      { cwd: dataDir, terminationReason: 'USER_CANCELED' },
      hookEnv,
    );
    expect(stopUserCanceled).toEqual({});

    // 4. handleInit rejects literal ${PLUGIN_DATA} and %PLUGIN_DATA%; resolveDataDir skips them
    const fakeHome = createTempDir('rs-agy-home-');
    const mcpDataDir = createTempDir('rs-agy-mcp-');
    expect(resolveDataDir({ RELAY_SWARM_DATA_DIR: '${PLUGIN_DATA}', PLUGIN_DATA: '%PLUGIN_DATA%' }, fakeHome)).toBe(
      path.resolve(fakeHome, '.relay-swarm'),
    );
    const server = new RelayMcpServerState(mcpDataDir);
    try {
      await expect(server.handleInit({ dataDir: '${PLUGIN_DATA}' })).rejects.toThrow(/unexpanded/i);
      await expect(server.handleInit({ dataDir: '%PLUGIN_DATA%' })).rejects.toThrow(/unexpanded/i);
    } finally {
      server.dispose();
    }
  });
});
