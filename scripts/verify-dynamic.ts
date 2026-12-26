import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ArtifactStore,
  DEFAULT_CONFIG,
  HeuristicStallJudge,
  MAX_SPAWN_HOLD_MS,
  ModelStallJudge,
  RelayLogger,
  RelaySwarmScheduler,
  createCliJudgeBackend,
  deserializeConfig,
  generateTarget,
  loadConfig,
  runIsolatedEval,
  saveConfig,
  serializeConfig,
  validateConfig,
  type ArtifactSnapshot,
  type JudgeConfig,
  type JudgeDecision,
  type JudgeObservation,
  type LegLogEntry,
  type OptimizationDirection,
  type RelaySwarmConfig,
} from '../src/index.ts';
import { parseScore } from '../src/evaluator.ts';
import { assertProperty, resolveSeed } from '../tests/pbt-harness.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');
const SEED = resolveSeed();
const START_MS = Date.now();

interface CheckResult {
  suite: string;
  name: string;
  durationMs: number;
}

const passed: CheckResult[] = [];
const skipped: Array<{ suite: string; name: string; reason: string }> = [];
const failed: Array<{ suite: string; name: string; error: string }> = [];

class SkipCheckError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SkipCheckError';
  }
}

function writeEvalScript(dir: string, filename: string, code: string): string {
  const scriptPath = path.join(dir, filename);
  fs.writeFileSync(scriptPath, code, 'utf8');
  return `"${process.execPath}" "${scriptPath}"`;
}

function makeWritableForCleanup(targetPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(targetPath, 0o700);
    } catch {
      // Best-effort permission restoration for cleanup.
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      makeWritableForCleanup(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Best-effort permission restoration for cleanup.
    }
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `relay-verify-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    makeWritableForCleanup(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors after tests complete.
  }
}

async function runCheck(
  suite: string,
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  const t0 = Date.now();
  try {
    await fn();
    const durationMs = Date.now() - t0;
    passed.push({ suite, name, durationMs });
    console.log(`  PASS [${suite}] ${name} (${durationMs}ms)`);
  } catch (err) {
    if (err instanceof SkipCheckError) {
      skipped.push({ suite, name, reason: err.message });
      console.log(`  SKIP [${suite}] ${name}: ${err.message}`);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    failed.push({ suite, name, error: msg });
    console.error(`  FAIL [${suite}] ${name}: ${msg}`);
  }
}

const DEFAULT_JUDGE_CONFIG: JudgeConfig = {
  enabled: true,
  minObservations: 3,
  patienceSteps: 3,
  minImprovementEpsilon: 1e-4,
  microTuneRatioThreshold: 0.75,
};

function makeObservations(count = 4, score = 10): JudgeObservation[] {
  return Array.from({ length: count }, (_, idx) => ({
    step: idx + 1,
    score: score + idx * 0.00001,
    diffLines: 1,
    isStructuralChange: false,
    actionSummary: `micro tweak ${idx + 1}`,
  }));
}

function makeLogEntry(overrides: Partial<LegLogEntry> = {}): LegLogEntry {
  const now = new Date().toISOString();
  return {
    legId: overrides.legId ?? 'leg-1',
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
      rationale: 'test',
    },
    evalResult: null,
    judgeDecision: null,
    costUsd: 0.1,
    finalScore: 10,
    improved: false,
    wiped: false,
    tampered: false,
    startedAt: now,
    finishedAt: now,
    durationMs: 10,
    status: 'completed',
    ...overrides,
  };
}

// ============================================================================
// Suite 1: PBT + shrinking + replayable PBT_SEED
// ============================================================================
async function suite1Pbt(): Promise<void> {
  await runCheck('PBT', 'shrinking & replayable seed mechanism', () => {
    let caught: Error | null = null;
    try {
      assertProperty(
        'synthetic_shrink_probe',
        (rng) => ({ n: rng.int(10, 500), s: rng.alphaNum(5, 20) }),
        (v) => v.n < 10,
        { seed: SEED, numRuns: 50 },
      );
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    }
    assert.ok(caught, 'Expected assertProperty to throw on failing predicate');
    const jsonText = caught.message.replace(/^PBT failed:\s*/, '');
    const payload = JSON.parse(jsonText) as {
      seed: number;
      shrunkCounterexample: { n: number; s: string };
    };
    assert.equal(payload.seed, SEED, 'Seed must match resolved PBT_SEED');
    assert.equal(payload.shrunkCounterexample.n, 10, 'Expected numeric shrink to minimal 10');
    assert.equal(payload.shrunkCounterexample.s, '', 'Expected string shrink to empty string');
  });

  await runCheck('PBT', 'generateTarget bounds, theoreticalOptimum, zero baseline, diversity', () => {
    assertProperty(
      'generateTarget_invariants',
      (rng) => {
        const direction: OptimizationDirection = rng.bool() ? 'min' : 'max';
        const baselineScore = rng.bool(0.15) ? 0 : rng.float(-1000, 1000);
        const hasOpt = rng.bool(0.6);
        const gap = rng.float(0.1, 500);
        const theoreticalOptimum = hasOpt
          ? direction === 'min'
            ? baselineScore - gap
            : baselineScore + gap
          : undefined;
        const totalWorkers = rng.int(1, 8);
        const workerId = rng.int(0, totalWorkers - 1);
        const legIndex = rng.int(0, 20);
        const baseAggressiveness = rng.float(0.05, 0.45);
        return {
          baselineScore,
          direction,
          theoreticalOptimum,
          totalWorkers,
          workerId,
          legIndex,
          baseAggressiveness,
        };
      },
      (c) => {
        const t = generateTarget(c);
        assert.ok(Number.isFinite(t.targetScore), 'targetScore must be finite');
        if (c.direction === 'min') {
          assert.ok(
            t.targetScore < c.baselineScore,
            `min: target ${t.targetScore} must be < baseline ${c.baselineScore}`,
          );
          if (c.theoreticalOptimum !== undefined && c.baselineScore > c.theoreticalOptimum) {
            assert.ok(
              t.targetScore > c.theoreticalOptimum,
              `min: target ${t.targetScore} must be > opt ${c.theoreticalOptimum}`,
            );
          }
        } else {
          assert.ok(
            t.targetScore > c.baselineScore,
            `max: target ${t.targetScore} must be > baseline ${c.baselineScore}`,
          );
          if (c.theoreticalOptimum !== undefined && c.baselineScore < c.theoreticalOptimum) {
            assert.ok(
              t.targetScore < c.theoreticalOptimum,
              `max: target ${t.targetScore} must be < opt ${c.theoreticalOptimum}`,
            );
          }
        }
        if (c.baselineScore === 0) {
          assert.notEqual(t.targetScore, 0, 'zero baseline must not collapse to 0');
        }
        return true;
      },
      { seed: SEED, numRuns: 300 },
    );

    // Concurrent gradient diversity check: >= 4 workers at same legIndex yield >1 distinct target & profile.
    const targets = [0, 1, 2, 3].map((workerId) =>
      generateTarget({
        baselineScore: 100,
        direction: 'max',
        workerId,
        legIndex: 0,
        totalWorkers: 4,
      }),
    );
    const distinctTargets = new Set(targets.map((t) => t.targetScore));
    const distinctProfiles = new Set(targets.map((t) => t.profile));
    assert.ok(distinctTargets.size >= 4, `Expected 4 distinct concurrent targets, got ${distinctTargets.size}`);
    assert.ok(distinctProfiles.size >= 4, `Expected 4 distinct profiles, got ${distinctProfiles.size}`);
  });

  await runCheck('PBT', 'parseScore JSON precedence & position-aware last occurrence', () => {
    assert.equal(parseScore('SCORE=999999\nscore: 10'), 10);
    assert.equal(parseScore('score: 10\nSCORE=42'), 42);
    assert.equal(parseScore('SCORE=1\n{"score": 77.5}\nscore: 2'), 77.5);
    assert.equal(parseScore('{"score": 123.25}'), 123.25);

    assertProperty(
      'parseScore_last_occurrence_position',
      (rng) => {
        const a = rng.int(-10000, 10000);
        const b = rng.int(-10000, 10000);
        const firstIsEq = rng.bool();
        const secondIsEq = rng.bool();
        const line1 = firstIsEq ? `SCORE=${a}` : `score: ${a}`;
        const line2 = secondIsEq ? `SCORE=${b}` : `score: ${b}`;
        return { text: `log start\n${line1}\nmid line\n${line2}\nlog end`, expected: b };
      },
      ({ text, expected }) => parseScore(text) === expected,
      { seed: SEED, numRuns: 200 },
    );

    assertProperty(
      'parseScore_json_precedence',
      (rng) => {
        const jsonVal = rng.int(-5000, 5000);
        const noise1 = rng.int(10000, 20000);
        const noise2 = rng.int(30000, 40000);
        return {
          text: `SCORE=${noise1}\n{"score":${jsonVal}}\nscore: ${noise2}`,
          expected: jsonVal,
        };
      },
      ({ text, expected }) => parseScore(text) === expected,
      { seed: SEED, numRuns: 150 },
    );
  });

  await runCheck('PBT', 'ModelStallJudge / parseModelVerdict fenced, nested braces, fallback, contradiction', async () => {
    const obs = makeObservations(4, 10);

    // 1. Multiple fenced blocks: last valid fenced block wins.
    const multiFenced = new ModelStallJudge(async () => [
      'Initial thought:',
      '```json',
      '{"verdict":"continue","reason":"first","confidence":0.4}',
      '```',
      'Final decision:',
      '```json',
      '{"verdict":"stall_plateau","reason":"second wins","confidence":0.9}',
      '```',
    ].join('\n'));
    const d1 = await multiFenced.evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
    assert.equal(d1.verdict, 'stall_plateau');
    assert.equal(d1.reason, 'second wins');
    assert.equal(d1.shouldWipe, true);

    // 2. Balanced {...} prose object with nested braces inside strings.
    const nestedBraces = new ModelStallJudge(async () =>
      'Prose before {"verdict":"stall_micro_tuning","reason":"stuck on {x: {y: 1}} loop","confidence":0.88} prose after.',
    );
    const d2 = await nestedBraces.evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
    assert.equal(d2.verdict, 'stall_micro_tuning');
    assert.equal(d2.reason, 'stuck on {x: {y: 1}} loop');
    assert.equal(d2.shouldWipe, true);

    // 3. Malformed fallback delegates to HeuristicStallJudge.
    const sentinel: JudgeDecision = {
      verdict: 'stall_plateau',
      reason: 'fallback_invoked',
      confidence: 0.77,
      shouldWipe: true,
    };
    const fallbackJudge = new ModelStallJudge(
      async () => 'not valid json {{{',
      { evaluate: async () => sentinel },
    );
    const d3 = await fallbackJudge.evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
    assert.deepEqual(d3, sentinel);

    // 4. Contradiction: model claims shouldWipe: false on stall_plateau -> derived strictly as true.
    const contradiction = new ModelStallJudge(async () =>
      '{"verdict":"stall_plateau","reason":"flatline","confidence":0.95,"shouldWipe":false}',
    );
    const d4 = await contradiction.evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
    assert.equal(d4.verdict, 'stall_plateau');
    assert.equal(d4.shouldWipe, true, 'shouldWipe must be derived strictly from verdict !== continue');

    // 5. Also verify HeuristicStallJudge directly on stagnant micro-tuning.
    const h = await new HeuristicStallJudge().evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
    assert.equal(h.verdict, 'stall_micro_tuning');
    assert.equal(h.shouldWipe, true);
  });
}

// ============================================================================
// Suite 2: ArtifactStore multi-instance concurrent publish (Bug #5)
// ============================================================================
async function suite2ArtifactStore(): Promise<void> {
  await runCheck('ArtifactStore', 'multi-instance concurrent publish zero lost updates (Bug #5)', async () => {
    const tmp = makeTempDir('store');
    try {
      const storeDir = path.join(tmp, 'store');
      const srcA = path.join(tmp, 'srcA');
      const srcB = path.join(tmp, 'srcB');
      fs.mkdirSync(srcA, { recursive: true });
      fs.mkdirSync(srcB, { recursive: true });
      fs.writeFileSync(path.join(srcA, 'solution.txt'), 'A\n');
      fs.writeFileSync(path.join(srcB, 'solution.txt'), 'B\n');

      const store1 = new ArtifactStore(storeDir, 'max', 20, SEED);
      const store2 = new ArtifactStore(storeDir, 'max', 20, SEED + 1);

      const totalPerStore = 8;
      const tasks: Array<Promise<unknown>> = [];
      for (let i = 0; i < totalPerStore; i++) {
        tasks.push(
          Promise.resolve().then(() =>
            store1.publish({
              legId: `s1-leg-${i}`,
              workerId: 0,
              parentArtifactId: null,
              score: 10 + i,
              sourceDir: srcA,
              artifactPaths: ['solution.txt'],
            }),
          ),
        );
        tasks.push(
          Promise.resolve().then(() =>
            store2.publish({
              legId: `s2-leg-${i}`,
              workerId: 1,
              parentArtifactId: null,
              score: 100 + i,
              sourceDir: srcB,
              artifactPaths: ['solution.txt'],
            }),
          ),
        );
      }
      await Promise.all(tasks);

      const store3 = new ArtifactStore(storeDir, 'max', 20, SEED + 2);
      const topK = store3.getTopK(totalPerStore * 2);
      assert.equal(
        topK.length,
        totalPerStore * 2,
        `Expected ${totalPerStore * 2} persisted snapshots in topK, got ${topK.length}`,
      );
      const poolIndex = JSON.parse(
        fs.readFileSync(path.join(storeDir, 'pool.json'), 'utf8'),
      ) as { history: Array<{ legId: string }> };
      assert.equal(
        poolIndex.history.length,
        totalPerStore * 2,
        `Expected ${totalPerStore * 2} persisted snapshots in pool.json, got ${poolIndex.history.length}`,
      );
      const best = store3.getBest();
      assert.ok(best, 'Expected non-null best snapshot');
      assert.equal(best.score, 100 + totalPerStore - 1);
      store3.makeWritableForCleanup();
    } finally {
      cleanupTempDir(tmp);
    }
  });
}

// ============================================================================
// Suite 3: Evaluator safety & timeout process-group kill (Bugs #2, #3)
// ============================================================================
async function suite3Evaluator(): Promise<void> {
  await runCheck('Evaluator', 'non-zero exitCode with SCORE=999 returns NaN + error (Bug #2)', async () => {
    const tmp = makeTempDir('eval-nonzero');
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'main.txt'), 'ok\n');

      const res = await runIsolatedEval({
        evalCommand: writeEvalScript(
          tmp,
          'eval-nonzero.mjs',
          "console.log('SCORE=999'); process.exit(7);\n",
        ),
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        timeoutMs: 5000,
      });
      assert.ok(Number.isNaN(res.score), `Expected NaN score on non-zero exit, got ${res.score}`);
      assert.notEqual(res.exitCode, 0, 'Expected non-zero exitCode');
      assert.ok(res.error && res.error.length > 0, 'Expected explicit error message');
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Evaluator', 'grandchild process killed on timeout < 1500ms (Bug #3)', async () => {
    const tmp = makeTempDir('eval-timeout');
    const grandchildPidPath = path.join(tmp, 'grandchild.pid');
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'main.txt'), 'ok\n');

      const t0 = Date.now();
      const res = await runIsolatedEval({
        evalCommand: writeEvalScript(
          tmp,
          'eval-timeout.mjs',
          [
            "import fs from 'node:fs';",
            "import { spawn } from 'node:child_process';",
            "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
            `if (child.pid) fs.writeFileSync(${JSON.stringify(grandchildPidPath)}, String(child.pid), 'utf8');`,
            'setTimeout(() => {}, 30000);',
          ].join('\n'),
        ),
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        timeoutMs: 250,
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `Expected timeout kill < 1500ms, took ${elapsed}ms`);
      assert.ok(Number.isNaN(res.score), 'Expected NaN score on timeout');
      assert.ok(res.error && /timed out/i.test(res.error), `Expected timeout error, got ${res.error}`);
    } finally {
      try {
        if (fs.existsSync(grandchildPidPath)) {
          const pid = Number(fs.readFileSync(grandchildPidPath, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid);
          }
        }
      } catch {
        // Grandchild already terminated (expected).
      }
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Evaluator', 'symlink escape detected', async () => {
    const tmp = makeTempDir('eval-symlink');
    try {
      const ws = path.join(tmp, 'ws');
      const secret = path.join(tmp, 'secret.txt');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(secret, 'classified');
      try {
        fs.symlinkSync(secret, path.join(ws, 'leak.txt'));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          throw new SkipCheckError(`Windows symlink privilege unavailable (${code})`);
        }
        throw err;
      }

      const symlinkRes = await runIsolatedEval({
        evalCommand: 'echo SCORE=100',
        workspaceDir: ws,
        artifactPaths: ['leak.txt'],
        timeoutMs: 5000,
      });
      assert.equal(symlinkRes.tampered, true, 'Expected symlink escape to set tampered: true');
      assert.ok(Number.isNaN(symlinkRes.score), 'Expected NaN score on symlink escape');
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Evaluator', 'harness tampering detected', async () => {
    const tmp = makeTempDir('eval-harness-tamper');
    try {
      const ws2 = path.join(tmp, 'ws2');
      const harness = path.join(tmp, 'harness');
      fs.mkdirSync(ws2, { recursive: true });
      fs.mkdirSync(harness, { recursive: true });
      fs.writeFileSync(path.join(ws2, 'main.txt'), 'ok\n');
      fs.writeFileSync(path.join(harness, 'check.txt'), 'original\n');

      const tamperRes = await runIsolatedEval({
        evalCommand: writeEvalScript(
          tmp,
          'eval-tamper.mjs',
          [
            "import fs from 'node:fs';",
            "try { fs.chmodSync('check.txt', 0o600); } catch {}",
            "fs.writeFileSync('check.txt', 'tampered\\n', 'utf8');",
            "console.log('SCORE=999');",
          ].join('\n'),
        ),
        workspaceDir: ws2,
        artifactPaths: ['main.txt'],
        evalHarnessDir: harness,
        timeoutMs: 5000,
      });
      assert.equal(tamperRes.tampered, true, 'Expected harness modification to set tampered: true');
    } finally {
      cleanupTempDir(tmp);
    }
  });
}

// ============================================================================
// Suite 4: Scheduler & Wipe Safety (Bugs #4, #6)
// ============================================================================
async function suite4Scheduler(): Promise<void> {
  await runCheck('Scheduler', 'wiped, timed_out, and stopped legs never evaluated or promoted (Bug #4)', async () => {
    const tmp = makeTempDir('sched-safety');
    try {
      const dataDir = path.join(tmp, 'data');
      const seedDir = path.join(tmp, 'seed');
      fs.mkdirSync(seedDir, { recursive: true });
      fs.writeFileSync(path.join(seedDir, 'code.txt'), 'baseline');

      const store = new ArtifactStore(path.join(dataDir, 'store'), 'max', 5, SEED);
      store.publish({
        legId: 'seed',
        workerId: 0,
        parentArtifactId: null,
        score: 10,
        sourceDir: seedDir,
        artifactPaths: ['code.txt'],
      });
      const logger = new RelayLogger(dataDir);

      // 1. Wiped leg via judge_wipe
      const evalMarker = path.join(tmp, 'eval-ran.flag');
      const markerEvalCmd = writeEvalScript(
        tmp,
        'eval-marker.mjs',
        [
          "import fs from 'node:fs';",
          `fs.writeFileSync(${JSON.stringify(evalMarker)}, '1', 'utf8');`,
          "console.log('SCORE=9999');",
        ].join('\n'),
      );
      const scheduler1 = new RelaySwarmScheduler(
        {
          dataDir,
          evalCommand: markerEvalCmd,
          artifactPaths: ['code.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 1,
          legTimeoutMs: 2000,
          judge: { ...DEFAULT_JUDGE_CONFIG, minObservations: 1, patienceSteps: 1 },
        },
        store,
        logger,
        {
          judge: {
            evaluate: async () => ({
              verdict: 'stall_plateau',
              reason: 'forced wipe',
              confidence: 1,
              shouldWipe: true,
            }),
          },
        },
      );
      const res1 = await scheduler1.runSwarm(async (ctx) => {
        await ctx.recordObservation({
          score: 10,
          diffLines: 1,
          isStructuralChange: false,
          actionSummary: 'tiny tweak',
        });
        return { costUsd: 0.05 };
      });
      assert.equal(res1.legs[0]?.wiped, true, 'Expected leg to be marked wiped');
      assert.equal(res1.legs[0]?.improved, false, 'Wiped leg must not be marked improved');
      assert.equal(fs.existsSync(evalMarker), false, 'Evaluator must NOT run for wiped leg');
      assert.equal(store.getBest()?.score, 10, 'Global best must remain baseline 10');

      // 2. Timed out leg
      const scheduler2 = new RelaySwarmScheduler(
        {
          dataDir,
          evalCommand: markerEvalCmd,
          artifactPaths: ['code.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 1,
          legTimeoutMs: 120,
        },
        store,
        logger,
      );
      const res2 = await scheduler2.runSwarm(async (_ctx, signal) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return { costUsd: 0.05 };
      });
      assert.equal(res2.legs[0]?.status, 'timed_out', 'Expected timed_out leg status');
      assert.equal(res2.legs[0]?.improved, false, 'Timed out leg must not improve');
      assert.equal(fs.existsSync(evalMarker), false, 'Evaluator must NOT run for timed_out leg');
      assert.equal(store.getBest()?.score, 10, 'Global best must remain baseline 10');

      // 3. Stopped leg via requestStop()
      const scheduler3 = new RelaySwarmScheduler(
        {
          dataDir,
          evalCommand: markerEvalCmd,
          artifactPaths: ['code.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 1,
          legTimeoutMs: 2000,
        },
        store,
        logger,
      );
      const res3 = await scheduler3.runSwarm(async (_ctx, signal) => {
        scheduler3.requestStop('manual_stop');
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve());
        });
        return { costUsd: 0.05 };
      });
      assert.equal(res3.legs[0]?.improved, false, 'Stopped leg must not improve');
      assert.equal(fs.existsSync(evalMarker), false, 'Evaluator must NOT run for stopped leg');
      assert.equal(store.getBest()?.score, 10, 'Global best must remain baseline 10');
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Scheduler', 'worker planting chmod 555 subdir cleanly wiped (Bug #6)', async () => {
    const tmp = makeTempDir('sched-chmod');
    try {
      const dataDir = path.join(tmp, 'data');
      const seedDir = path.join(tmp, 'seed');
      fs.mkdirSync(seedDir, { recursive: true });
      fs.writeFileSync(path.join(seedDir, 'code.txt'), 'baseline');

      const store = new ArtifactStore(path.join(dataDir, 'store'), 'max', 5, SEED);
      store.publish({
        legId: 'seed',
        workerId: 0,
        parentArtifactId: null,
        score: 1,
        sourceDir: seedDir,
        artifactPaths: ['code.txt'],
      });
      const logger = new RelayLogger(dataDir);
      const scheduler = new RelaySwarmScheduler(
        {
          dataDir,
          evalCommand: 'echo SCORE=2',
          artifactPaths: ['code.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 1,
          legTimeoutMs: 5000,
        },
        store,
        logger,
      );

      await scheduler.runSwarm(async (ctx) => {
        const roDir = path.join(ctx.workspaceDir, 'locked-sub');
        fs.mkdirSync(roDir, { recursive: true });
        fs.writeFileSync(path.join(roDir, 'file.txt'), 'locked');
        fs.chmodSync(path.join(roDir, 'file.txt'), 0o444);
        fs.chmodSync(roDir, 0o555);
        return { costUsd: 0.01 };
      });

      const workspacesDir = path.join(dataDir, 'workspaces');
      const leftovers = fs.existsSync(workspacesDir) ? fs.readdirSync(workspacesDir) : [];
      assert.equal(leftovers.length, 0, `Expected zero leftover workspaces, got: ${leftovers.join(', ')}`);
    } finally {
      cleanupTempDir(tmp);
    }
  });
}

// ============================================================================
// Suite 5: Logger resilience (Bug #7)
// ============================================================================
async function suite5Logger(): Promise<void> {
  await runCheck('Logger', 'corrupted/truncated JSONL line skipped cleanly (Bug #7)', () => {
    const tmp = makeTempDir('logger');
    try {
      const logger = new RelayLogger(tmp);
      logger.append(makeLogEntry({ legId: 'leg-1', legIndex: 0, finalScore: 10, costUsd: 0.2, improved: true }));
      fs.appendFileSync(logger.getLogPath(), '{"legId":"corrupt-truncated\n', 'utf8');
      fs.appendFileSync(logger.getLogPath(), 'not-json-at-all\n', 'utf8');
      logger.append(makeLogEntry({ legId: 'leg-2', legIndex: 1, finalScore: 25, costUsd: 0.3, improved: true }));

      const all = logger.readAll();
      assert.equal(all.length, 2, `Expected 2 valid entries, got ${all.length}`);

      const traj = logger.getScoreTrajectory();
      assert.equal(traj.length, 2, `Expected 2 trajectory points, got ${traj.length}`);
      assert.equal(traj[1]?.score, 25);

      const summary = logger.getSummary('max');
      assert.equal(summary.totalLegs, 2);
      assert.equal(summary.improvedLegs, 2);
      assert.equal(summary.bestScore, 25);
      assert.ok(Math.abs(summary.totalCostUsd - 0.5) < 1e-9);
    } finally {
      cleanupTempDir(tmp);
    }
  });
}

// ============================================================================
// Suite 6: MCP Server Adversarial Suite (Bugs #1, #8, #9, #10)
// ============================================================================
interface JsonRpcLine {
  jsonrpc: string;
  id?: string | number | null;
  result?: {
    content?: Array<{ type: string; text: string }>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string };
}

class McpClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<
    string | number,
    { resolve: (msg: JsonRpcLine) => void; reject: (err: Error) => void }
  >();
  public readonly allStdoutLines: string[] = [];

  constructor(dataDir: string) {
    const stripArgs = process.execArgv.includes('--experimental-strip-types')
      ? ['--experimental-strip-types']
      : [];
    this.proc = spawn(process.execPath, [...stripArgs, path.join(PLUGIN_ROOT, 'src', 'mcp-server.ts')], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, RELAY_SWARM_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const raw = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!raw) continue;
        this.allStdoutLines.push(raw);
        let parsed: JsonRpcLine;
        try {
          parsed = JSON.parse(raw) as JsonRpcLine;
        } catch {
          const err = new Error(`Non-JSON line on MCP stdout: ${raw}`);
          for (const entry of this.pending.values()) entry.reject(err);
          this.pending.clear();
          return;
        }
        if (parsed.jsonrpc !== '2.0') {
          const err = new Error(`Invalid jsonrpc version on stdout: ${raw}`);
          for (const entry of this.pending.values()) entry.reject(err);
          this.pending.clear();
          return;
        }
        if (parsed.id !== undefined && parsed.id !== null) {
          const entry = this.pending.get(parsed.id);
          if (entry) {
            this.pending.delete(parsed.id);
            entry.resolve(parsed);
          }
        } else if (this.pending.has('__null__')) {
          const entry = this.pending.get('__null__');
          this.pending.delete('__null__');
          entry?.resolve(parsed);
        }
      }
    });
  }

  sendRaw(line: string, waitForNullId = false): Promise<JsonRpcLine> {
    if (!waitForNullId) {
      this.proc.stdin.write(`${line}\n`);
      return Promise.resolve({ jsonrpc: '2.0' });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete('__null__');
        reject(new Error(`Timeout waiting for MCP response to: ${line}`));
      }, 10_000);
      this.pending.set('__null__', {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.proc.stdin.write(`${line}\n`);
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcLine> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for MCP method ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(!res.error, `Tool ${name} returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    const text = res.result?.content?.[0]?.text;
    assert.ok(typeof text === 'string', `Tool ${name} missing text content`);
    return JSON.parse(text) as T;
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (process.platform === 'win32') {
            this.proc.kill();
          } else {
            this.proc.kill('SIGKILL');
          }
        } catch {
          // Ignore kill failures.
        }
        resolve();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function suite6McpServer(): Promise<void> {
  await runCheck('MCP', 'Bugs #1, #8, #9, #10 + stdout JSON-RPC purity', async () => {
    const tmp = makeTempDir('mcp');
    const dataDir = path.join(tmp, 'data');
    const seedDir = path.join(tmp, 'seed');
    const externalDir = path.join(tmp, 'external-user-dir');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'code.txt'), 'seed');
    fs.writeFileSync(path.join(externalDir, 'code.txt'), 'precious user file');

    const client = new McpClient(dataDir);
    try {
      // Handshake
      const initRpc = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'verify-dynamic', version: '1.0.0' },
      });
      assert.ok(initRpc.result, 'initialize should return result');

      // Round 9: tools/list must expose all 9 tools including relay_report and relay_panel
      const listRpc = await client.request('tools/list');
      const listedTools = ((listRpc.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
      assert.equal(listedTools.length, 9, `Expected 9 MCP tools, got ${listedTools.length}: ${listedTools.join(', ')}`);
      assert.ok(listedTools.includes('relay_report'), 'Expected relay_report in MCP tools/list');
      assert.ok(listedTools.includes('relay_panel'), 'Expected relay_panel in MCP tools/list');

      // Initialize relay-swarm
      const initRes = await client.callTool<{
        initialized?: boolean;
        seededArtifact?: { score?: number } | null;
      }>('relay_init', {
        dataDir,
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: 'echo SCORE=50',
          artifactPaths: ['code.txt'],
          direction: 'max',
          concurrency: 1,
          maxTotalLegs: 10,
        },
      });
      assert.equal(initRes.initialized, true);
      assert.equal(initRes.seededArtifact?.score, 10);

      // Bug #1 (CRITICAL): relay_commit_leg with external workspaceDir MUST NOT delete it!
      await client.callTool('relay_commit_leg', {
        legId: 'ext-leg-1',
        workspaceDir: externalDir,
        costUsd: 0.1,
      });
      assert.equal(fs.existsSync(externalDir), true, 'Bug #1: external workspaceDir MUST NOT be deleted!');
      assert.equal(
        fs.readFileSync(path.join(externalDir, 'code.txt'), 'utf8'),
        'precious user file',
        'Bug #1: external file contents must remain intact',
      );

      // Round 5: relay_report inline and write: true
      const reportInline = await client.callTool<{ report?: string; reportPath?: string | null }>('relay_report', {});
      assert.ok(typeof reportInline.report === 'string' && reportInline.report.includes('# Relay Swarm Run Report'));
      const reportWritten = await client.callTool<{ report?: string; reportPath?: string | null }>('relay_report', {
        write: true,
      });
      assert.ok(typeof reportWritten.reportPath === 'string' && fs.existsSync(reportWritten.reportPath));
      assert.equal(fs.readFileSync(reportWritten.reportPath, 'utf8'), reportWritten.report);

      // Bug #10: non-object JSON line (`null`) returns JSON-RPC -32600 Invalid Request.
      const nullResp = await client.sendRaw('null', true);
      assert.equal(nullResp.error?.code, -32600, `Expected -32600 for null request, got ${JSON.stringify(nullResp)}`);
      assert.ok(
        nullResp.error?.message && /invalid request/i.test(nullResp.error.message),
        `Expected Invalid Request message, got ${nullResp.error?.message}`,
      );

      // Request stop
      await client.callTool('relay_stop', { reason: 'verify_stop' });

      // Bug #9: relay_commit_leg after relay_stop returns improved: false and error: 'stop_requested', does NOT promote.
      const legAfterStop = await client.callTool<{ improved?: boolean; error?: string }>('relay_commit_leg', {
        legId: 'after-stop-leg',
        workspaceDir: externalDir,
        costUsd: 0.05,
      });
      assert.equal(legAfterStop.improved, false, 'Bug #9: commit after stop must not improve');
      assert.equal(legAfterStop.error, 'stop_requested', 'Bug #9: commit after stop must return stop_requested');

      // Bug #8: relay_init after relay_stop resets totalLegs: 0, spentBudgetUsd: 0, stopRequested: false.
      const reinit = await client.callTool<{ initialized?: boolean }>('relay_init', {
        dataDir,
        config: {
          evalCommand: 'echo SCORE=50',
          artifactPaths: ['code.txt'],
          direction: 'max',
        },
      });
      assert.equal(reinit.initialized, true, 'Bug #8: reinit must succeed');
      const statusAfterReinit = await client.callTool<{
        totalLegs?: number;
        spentBudgetUsd?: number;
        stopRequested?: boolean;
      }>('relay_status', {});
      assert.equal(statusAfterReinit.totalLegs, 0, 'Bug #8: totalLegs must reset to 0');
      assert.equal(statusAfterReinit.spentBudgetUsd, 0, 'Bug #8: spentBudgetUsd must reset to 0');
      assert.equal(statusAfterReinit.stopRequested, false, 'Bug #8: status.stopRequested must be false');

      // Verify stdout purity: every captured stdout line parsed as valid JSON-RPC 2.0 above.
      assert.ok(client.allStdoutLines.length >= 6, 'Expected at least 6 valid JSON-RPC lines on stdout');
      for (const raw of client.allStdoutLines) {
        const obj = JSON.parse(raw) as { jsonrpc?: string };
        assert.equal(obj.jsonrpc, '2.0', `Non-JSON-RPC 2.0 line found: ${raw}`);
      }
    } finally {
      await client.close();
      cleanupTempDir(tmp);
    }
  });
}

// ============================================================================
// Suite 7: Rounds 1–8 Capabilities
// ============================================================================
async function suite7Rounds1To8(): Promise<void> {
  await runCheck('Round1', 'evaluator maxOutputBytes tail-buffer + invalid timeoutMs fallback', async () => {
    const tmp = makeTempDir('r1-eval');
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'main.txt'), 'ok\n');

      const resEq = await runIsolatedEval({
        evalCommand: `"${process.execPath}" -e "process.stdout.write('SCORE=1\\n' + 'x'.repeat(4000) + '\\nSCORE=77.5\\n');"`, 
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        maxOutputBytes: 256,
        timeoutMs: 5000,
      });
      assert.equal(resEq.exitCode, 0);
      assert.equal(resEq.score, 77.5);
      assert.ok(resEq.rawOutput.includes('[...output truncated to last 256 bytes...]'));

      const resJson = await runIsolatedEval({
        evalCommand: `"${process.execPath}" -e "process.stdout.write(JSON.stringify({score:1}) + '\\n' + 'y'.repeat(4000) + '\\n' + JSON.stringify({score:91.25}) + '\\n');"`, 
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        maxOutputBytes: 256,
        timeoutMs: 5000,
      });
      assert.equal(resJson.exitCode, 0);
      assert.equal(resJson.score, 91.25);

      const resBadTimeout = await runIsolatedEval({
        evalCommand: 'echo SCORE=12.5',
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        timeoutMs: -10,
      });
      assert.equal(resBadTimeout.exitCode, 0);
      assert.equal(resBadTimeout.score, 12.5);
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round2', 'pool.json.bak recovery + pruneOldSnapshots keeps bestArtifactId and Top-K', () => {
    const tmp = makeTempDir('r2-store');
    try {
      const storeDir = path.join(tmp, 'store');
      const srcDir = path.join(tmp, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      const store = new ArtifactStore(storeDir, 'max', 3, SEED);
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
      assert.ok(fs.existsSync(bakPath));
      const bakData = JSON.parse(fs.readFileSync(bakPath, 'utf8')) as {
        history: ArtifactSnapshot[];
        bestArtifactId: string;
      };
      const origPool = fs.readFileSync(poolPath, 'utf8');
      fs.writeFileSync(poolPath, '{corrupt', 'utf8');

      const recovered = new ArtifactStore(storeDir, 'max', 3, SEED);
      assert.equal(recovered.getBest()?.id, bakData.bestArtifactId);
      assert.equal(recovered.getTopK(10).length, bakData.history.length);

      fs.writeFileSync(poolPath, origPool, 'utf8');
      store.reload();
      const bestBefore = store.getBest()!;
      const top3Ids = new Set(store.getTopK(3).map((s) => s.id));
      const pruned = store.pruneOldSnapshots(3);
      assert.equal(pruned, 3);
      assert.equal(store.getBest()?.id, bestBefore.id);
      assert.equal(store.getTopK(10).length, 3);
      for (const snap of published) {
        assert.equal(fs.existsSync(snap.snapshotDir), top3Ids.has(snap.id));
      }
      store.makeWritableForCleanup();
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round3', 'config spawnHoldMs round-trip/bounds + target-generator 1-ULP near-y*', () => {
    const tmp = makeTempDir('r3-cfg');
    try {
      const cfgPath = path.join(tmp, 'cfg.json');
      const cfg: RelaySwarmConfig = {
        ...DEFAULT_CONFIG,
        evalCommand: 'echo SCORE=1',
        artifactPaths: ['a.txt'],
        spawnHoldMs: 250,
        dataDir: tmp,
      };
      assert.equal(deserializeConfig(serializeConfig(cfg)).spawnHoldMs, 250);
      saveConfig(cfg, cfgPath);
      assert.equal(loadConfig(undefined, cfgPath).spawnHoldMs, 250);
      validateConfig({ ...cfg, spawnHoldMs: 0 });
      validateConfig({ ...cfg, spawnHoldMs: MAX_SPAWN_HOLD_MS });
      assert.throws(() => validateConfig({ ...cfg, spawnHoldMs: -1 }), /spawnHoldMs/);
      assert.throws(() => validateConfig({ ...cfg, spawnHoldMs: MAX_SPAWN_HOLD_MS + 1 }), /spawnHoldMs/);

      const yStarMin = 1.0;
      const minRes = generateTarget({
        baselineScore: yStarMin + Number.EPSILON,
        direction: 'min',
        workerId: 0,
        legIndex: 0,
        totalWorkers: 1,
        theoreticalOptimum: yStarMin,
      });
      assert.equal(minRes.targetScore, yStarMin);

      const yStarMax = 1.0 + Number.EPSILON;
      const maxRes = generateTarget({
        baselineScore: 1.0,
        direction: 'max',
        workerId: 0,
        legIndex: 0,
        totalWorkers: 1,
        theoreticalOptimum: yStarMax,
      });
      assert.equal(maxRes.targetScore, yStarMax);
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round5', 'createCliJudgeBackend stdin/truncation/env/missing/timeout fallback', async () => {
    const tmp = makeTempDir('r5-judge');
    try {
      const promptPath = path.join(tmp, 'prompt.txt');
      const envPath = path.join(tmp, 'env.txt');
      const mockPath = path.join(tmp, 'mock-judge.mjs');
      fs.writeFileSync(
        mockPath,
        [
          "import fs from 'node:fs';",
          `fs.writeFileSync(${JSON.stringify(promptPath)}, fs.readFileSync(0, 'utf8'), 'utf8');`,
          `fs.writeFileSync(${JSON.stringify(envPath)}, process.env.RELAY_JUDGE_PROBE ?? '', 'utf8');`,
          "console.log(JSON.stringify({ verdict: 'continue', reason: 'cli ok', confidence: 0.9 }));",
        ].join('\n'),
        'utf8',
      );
      const obs: JudgeObservation[] = Array.from({ length: 40 }, (_, i) => ({
        step: i,
        score: 10 + i * 0.0001,
        diffLines: 1,
        isStructuralChange: false,
        actionSummary: `row-${i} ${'z'.repeat(80)}`,
      }));
      const judge = createCliJudgeBackend({
        command: process.execPath,
        args: [mockPath],
        maxPromptBytes: 1400,
        timeoutMs: 5000,
        env: { RELAY_JUDGE_PROBE: 'ok-env-99' },
      });
      const d = await judge.evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
      assert.equal(d.verdict, 'continue');
      const captured = fs.readFileSync(promptPath, 'utf8');
      assert.ok(Buffer.byteLength(captured, 'utf8') <= 1400);
      assert.ok(captured.includes('Observations:'));
      assert.ok(captured.includes('row-39'));
      assert.ok(captured.includes('Rules:'));
      assert.equal(fs.readFileSync(envPath, 'utf8'), 'ok-env-99');

      const stagnant = makeObservations(3, 10);
      const missingRes = await createCliJudgeBackend({ command: path.join(tmp, 'nonexistent-relay-judge') }).evaluate(
        stagnant,
        DEFAULT_JUDGE_CONFIG,
        'max',
      );
      assert.equal(missingRes.verdict, 'stall_micro_tuning');

      const slowRes = await createCliJudgeBackend({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 5000)'],
        timeoutMs: 120,
      }).evaluate(stagnant, DEFAULT_JUDGE_CONFIG, 'max');
      assert.equal(slowRes.verdict, 'stall_micro_tuning');
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round6', 'scripts/relay-hook.mjs native Antigravity schema + legacy + anti-loop', () => {
    const tmp = makeTempDir('r6-hook');
    try {
      const hookPath = path.join(PLUGIN_ROOT, 'scripts', 'relay-hook.mjs');
      fs.writeFileSync(
        path.join(tmp, 'pool.json'),
        JSON.stringify({ activeLegs: [{ legId: 'l1', status: 'running' }] }),
      );
      const runHook = (args: string[], payload: Record<string, unknown>) => {
        const res = spawnSync(process.execPath, [hookPath, ...args], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
          env: { ...process.env, RELAY_SWARM_DATA_DIR: tmp },
        });
        assert.equal(res.status, 0);
        return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      };

      assert.equal(
        runHook(['--event', 'pre-tool-use'], {
          toolName: 'write_to_file',
          toolInput: { TargetFile: '/tmp/.relay-swarm/snapshots/a1/f.ts' },
        }).decision,
        'deny',
      );
      assert.equal(
        runHook(['--event', 'pre-tool-use', '--legacy-decision'], {
          toolName: 'edit_file',
          toolInput: { path: '/tmp/.relay-swarm/snapshots/a1/f.ts' },
        }).decision,
        'block',
      );
      assert.equal(runHook(['--event', 'stop'], { cwd: tmp }).decision, 'continue');
      assert.equal(runHook(['--event', 'stop', '--legacy-decision'], { cwd: tmp }).decision, 'block');
      assert.deepEqual(runHook(['--event', 'stop'], { cwd: tmp, continuationActive: true }), {});
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round7', 'scheduler spawnHoldMs stagger + instant abort on requestStop()', async () => {
    const tmp = makeTempDir('r7-sched');
    try {
      const dataDir = path.join(tmp, 'stagger');
      const store = new ArtifactStore(path.join(dataDir, 'store'), 'max', 3, SEED);
      const logger = new RelayLogger(dataDir);
      const scheduler = new RelaySwarmScheduler(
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
      const starts: Record<number, number> = {};
      const t0 = Date.now();
      await scheduler.runSwarm(async (ctx) => {
        if (starts[ctx.workerId] === undefined) starts[ctx.workerId] = Date.now() - t0;
        fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'ok');
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { costUsd: 0.1 };
      });
      assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 80, `Expected stagger >= 80ms, got ${JSON.stringify(starts)}`);

      const abortDir = path.join(tmp, 'abort');
      const abortStore = new ArtifactStore(path.join(abortDir, 'store'), 'max', 3, SEED);
      const abortLogger = new RelayLogger(abortDir);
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
          dataDir: abortDir,
        },
        abortStore,
        abortLogger,
      );
      const ta = Date.now();
      const abortRes = await abortScheduler.runSwarm(async (ctx, signal) => {
        fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'ok');
        abortScheduler.requestStop('halt_hold');
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { costUsd: 0.1 };
      });
      assert.ok(Date.now() - ta < 1000);
      assert.equal(abortRes.stoppedReason, 'stopped');
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Round8', 'logger getScalingMetrics (empty/zero/odd/even) + generateMarkdownReport', () => {
    const tmp = makeTempDir('r8-logger');
    try {
      const empty = new RelayLogger(path.join(tmp, 'empty')).getScalingMetrics('max');
      assert.equal(empty.totalLegs, 0);
      assert.equal(empty.costPerImprovementUsd, null);
      assert.equal(empty.totalDelta, null);

      const zeroLogger = new RelayLogger(path.join(tmp, 'zero'));
      zeroLogger.append(makeLogEntry({ legId: 'z1', legIndex: 0, finalScore: 10, improved: false, wiped: true, costUsd: 1, durationMs: 200 }));
      zeroLogger.append(makeLogEntry({ legId: 'z2', legIndex: 1, finalScore: 10, improved: false, wiped: false, costUsd: 1, durationMs: 400 }));
      const zero = zeroLogger.getScalingMetrics('max');
      assert.equal(zero.costPerImprovementUsd, null);
      assert.equal(zero.medianDurationMs, 300);

      const oddLogger = new RelayLogger(path.join(tmp, 'odd'));
      oddLogger.append(makeLogEntry({ legId: 'o1', legIndex: 0, finalScore: 12, improved: true, costUsd: 1, durationMs: 100 }));
      oddLogger.append(makeLogEntry({ legId: 'o2', legIndex: 1, finalScore: 12, improved: false, wiped: true, costUsd: 2, durationMs: 900 }));
      oddLogger.append(makeLogEntry({ legId: 'o3', legIndex: 2, finalScore: 20, improved: true, costUsd: 3, durationMs: 300 }));
      const odd = oddLogger.getScalingMetrics('max');
      assert.equal(odd.medianDurationMs, 300);
      assert.equal(odd.costPerImprovementUsd, 3);
      assert.equal(odd.totalDelta, 10);
      const md = oddLogger.generateMarkdownReport('max');
      assert.ok(md.includes('Rates (Breakthrough / Wipe):'));
      assert.ok(md.includes('cost/improvement: $3.0000'));
      assert.ok(md.includes('Duration (Total / Median):'));
    } finally {
      cleanupTempDir(tmp);
    }
  });
}

async function main(): Promise<void> {
  console.log(`relay-swarm dynamic verification (PBT_SEED=${SEED}, 0x${SEED.toString(16)})`);
  await suite1Pbt();
  await suite2ArtifactStore();
  await suite3Evaluator();
  await suite4Scheduler();
  await suite5Logger();
  await suite6McpServer();
  await suite7Rounds1To8();

  const totalDurationMs = Date.now() - START_MS;
  console.log(
    `\nSummary: ${passed.length} passed, ${skipped.length} skipped, ${failed.length} failed, duration=${totalDurationMs}ms, seed=${SEED} (0x${SEED.toString(16)})`,
  );
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
