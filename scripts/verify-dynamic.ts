import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ArtifactStore,
  HeuristicStallJudge,
  ModelStallJudge,
  RelayLogger,
  RelaySwarmScheduler,
  generateTarget,
  runIsolatedEval,
  type JudgeConfig,
  type JudgeDecision,
  type JudgeObservation,
  type LegLogEntry,
  type OptimizationDirection,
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
const failed: Array<{ suite: string; name: string; error: string }> = [];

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
        evalCommand: 'echo "SCORE=999"; exit 7',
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
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'main.txt'), 'ok\n');

      const t0 = Date.now();
      const res = await runIsolatedEval({
        evalCommand: 'sh -c "sleep 30" & sleep 30',
        workspaceDir: ws,
        artifactPaths: ['main.txt'],
        timeoutMs: 250,
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `Expected timeout kill < 1500ms, took ${elapsed}ms`);
      assert.ok(Number.isNaN(res.score), 'Expected NaN score on timeout');
      assert.ok(res.error && /timed out/i.test(res.error), `Expected timeout error, got ${res.error}`);
    } finally {
      cleanupTempDir(tmp);
    }
  });

  await runCheck('Evaluator', 'symlink escape and harness tampering detected', async () => {
    const tmp = makeTempDir('eval-tamper');
    try {
      const ws = path.join(tmp, 'ws');
      const secret = path.join(tmp, 'secret.txt');
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(secret, 'classified');
      fs.symlinkSync(secret, path.join(ws, 'leak.txt'));

      const symlinkRes = await runIsolatedEval({
        evalCommand: 'echo SCORE=100',
        workspaceDir: ws,
        artifactPaths: ['leak.txt'],
        timeoutMs: 5000,
      });
      assert.equal(symlinkRes.tampered, true, 'Expected symlink escape to set tampered: true');
      assert.ok(Number.isNaN(symlinkRes.score), 'Expected NaN score on symlink escape');

      const ws2 = path.join(tmp, 'ws2');
      const harness = path.join(tmp, 'harness');
      fs.mkdirSync(ws2, { recursive: true });
      fs.mkdirSync(harness, { recursive: true });
      fs.writeFileSync(path.join(ws2, 'main.txt'), 'ok\n');
      fs.writeFileSync(path.join(harness, 'check.txt'), 'original\n');

      const tamperRes = await runIsolatedEval({
        evalCommand: 'chmod u+w check.txt && echo tampered > check.txt && echo SCORE=999',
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
      const scheduler1 = new RelaySwarmScheduler(
        {
          dataDir,
          evalCommand: `touch "${evalMarker}" && echo SCORE=9999`,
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
          evalCommand: `touch "${evalMarker}" && echo SCORE=9999`,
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
          evalCommand: `touch "${evalMarker}" && echo SCORE=9999`,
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
  private readonly pending = new Map<string | number, (msg: JsonRpcLine) => void>();
  public readonly allStdoutLines: string[] = [];

  constructor(dataDir: string) {
    this.proc = spawn('bash', [path.join(PLUGIN_ROOT, 'scripts/run-mcp.sh')], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, RELAY_SWARM_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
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
          throw new Error(`Non-JSON line on MCP stdout: ${raw}`);
        }
        assert.equal(parsed.jsonrpc, '2.0', `Invalid jsonrpc version on stdout: ${raw}`);
        if (parsed.id !== undefined && parsed.id !== null) {
          const cb = this.pending.get(parsed.id);
          if (cb) {
            this.pending.delete(parsed.id);
            cb(parsed);
          }
        } else if (this.pending.has('__null__')) {
          const cb = this.pending.get('__null__');
          this.pending.delete('__null__');
          cb?.(parsed);
        }
      }
    });
  }

  sendRaw(line: string, waitForNullId = false): Promise<JsonRpcLine> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for MCP response to: ${line}`)), 10_000);
      if (waitForNullId) {
        this.pending.set('__null__', (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      }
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
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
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
          this.proc.kill('SIGKILL');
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

async function main(): Promise<void> {
  console.log(`relay-swarm dynamic verification (PBT_SEED=${SEED}, 0x${SEED.toString(16)})`);
  await suite1Pbt();
  await suite2ArtifactStore();
  await suite3Evaluator();
  await suite4Scheduler();
  await suite5Logger();
  await suite6McpServer();

  const totalDurationMs = Date.now() - START_MS;
  console.log(
    `\nSummary: ${passed.length} passed, ${failed.length} failed, duration=${totalDurationMs}ms, seed=${SEED} (0x${SEED.toString(16)})`,
  );
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
