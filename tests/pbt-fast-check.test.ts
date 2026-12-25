import { afterEach, describe, expect, runSync, test } from './test-compat.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as fc from 'fast-check';

import {
  ArtifactStore,
  DEFAULT_CONFIG,
  DEFAULT_JUDGE_CONFIG,
  HeuristicStallJudge,
  ModelStallJudge,
  RelayLogger,
  RelaySwarmScheduler,
  createCliJudgeBackend,
  generateTarget,
  isBetterScore,
  type EvalResult,
  type JudgeDecision,
  type JudgeObservation,
  type LegLogEntry,
  type OptimizationDirection,
  type WorkerContext,
} from '../src/index.ts';
import {
  detectSuspiciousTuningFiles,
  getStoreDir,
  getStorePoolBackupPath,
  getStorePoolPath,
} from '../src/artifact-store.ts';
import { buildSanitizedEnv, parseScore, runIsolatedEval } from '../src/evaluator.ts';
import { RelayMcpServerState } from '../src/mcp-server.ts';
import {
  type DashboardSnapshot,
} from '../src/dashboard-types.ts';
import { createTestDashboardSnapshot } from './fixtures/dashboard-fixture.ts';
import {
  escapeHtml,
  escapeJsonForScript,
  renderDashboardHtml,
} from '../src/dashboard.ts';
import {
  ACTIVE_RUN_POINTER_FILENAME,
  clearActiveRunPointer,
  createDashboardStateTracker,
  getActiveRunPointerPath,
  readActiveRunPointer,
  resolveActiveDataDir,
  startDashboardServer,
  writeActiveRunPointer,
} from '../src/dashboard-server.ts';
import {
  FORBIDDEN_STAGING_ENTRIES,
  buildAgyPlugin,
  verifyStagingBundle,
} from '../scripts/build-agy-plugin.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const RELAY_HOOK_MJS = path.join(PLUGIN_ROOT, 'scripts', 'relay-hook.mjs');

const tempDirs: string[] = [];
const storesToCleanup: ArtifactStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWritableRecursive(target: string): void {
  if (!fs.existsSync(target)) return;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      fs.chmodSync(target, 0o755);
      for (const entry of fs.readdirSync(target)) {
        makeWritableRecursive(path.join(target, entry));
      }
    } else if (stat.isFile()) {
      fs.chmodSync(target, 0o644);
    }
  } catch {
    // Best-effort cleanup permission restoration.
  }
}

function cleanupTempDir(dir: string): void {
  try {
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp dir removal.
  }
}

afterEach(() => {
  while (storesToCleanup.length > 0) {
    try {
      storesToCleanup.pop()!.makeWritableForCleanup();
    } catch {
      // Ignore cleanup failures.
    }
  }
  while (tempDirs.length > 0) {
    cleanupTempDir(tempDirs.pop()!);
  }
});

function resolveSeed(): number {
  const raw = process.env.PBT_SEED?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return 0x5eeda11;
}

function fcParams(numRuns: number) {
  const replayPath = process.env.PBT_PATH?.trim();
  return {
    seed: resolveSeed(),
    ...(replayPath ? { path: replayPath } : {}),
    numRuns,
    verbose: 1 as const,
  };
}

function runRelayHook(
  args: string[],
  payload: unknown,
  env: Record<string, string | undefined>,
): { exitCode: number; stdout: string; stderr: string; output: Record<string, unknown> } {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) childEnv[k] = v;
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = runSync([process.execPath, RELAY_HOOK_MJS, ...args], {
    stdin: Buffer.from(raw, 'utf8'),
    stdout: 'pipe',
    stderr: 'pipe',
    env: childEnv,
  });
  const stdout = new TextDecoder().decode(res.stdout).trim();
  const stderr = new TextDecoder().decode(res.stderr);
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  expect(lines.length).toBe(1);
  const output = JSON.parse(lines[0]!) as Record<string, unknown>;
  return { exitCode: res.exitCode ?? -1, stdout, stderr, output };
}

function assertStrictHookProtojson(
  res: { exitCode: number; output: Record<string, unknown> },
  event: 'pre-tool-use' | 'stop',
  legacyDecision: boolean,
): void {
  expect(res.exitCode).toBe(0);
  expect(typeof res.output).toBe('object');
  expect(res.output).not.toBeNull();
  expect(Array.isArray(res.output)).toBe(false);

  const keys = Object.keys(res.output);
  for (const key of keys) {
    expect(['decision', 'reason']).toContain(key);
  }
  if (keys.length === 0) return;

  if (event === 'pre-tool-use') {
    expect(res.output.decision).toBe(legacyDecision ? 'block' : 'deny');
  } else {
    expect(res.output.decision).toBe(legacyDecision ? 'block' : 'continue');
  }
  expect(typeof res.output.reason).toBe('string');
  expect((res.output.reason as string).trim().length).toBeGreaterThan(0);
}

function makeLogEntry(overrides: Partial<LegLogEntry> = {}): LegLogEntry {
  const now = new Date().toISOString();
  return {
    legId: overrides.legId ?? 'leg-0',
    legIndex: overrides.legIndex ?? 0,
    workerId: overrides.workerId ?? 0,
    parentArtifactId: overrides.parentArtifactId ?? null,
    publishedArtifactId: overrides.publishedArtifactId ?? null,
    backtracked: overrides.backtracked ?? false,
    peerChatEnabled: overrides.peerChatEnabled ?? false,
    target: overrides.target ?? {
      workerId: 0,
      legIndex: 0,
      baselineScore: 10,
      targetScore: 12,
      aggressiveness: 0.2,
      profile: 'balanced',
      direction: 'max',
      rationale: 'pbt',
    },
    evalResult: overrides.evalResult ?? null,
    judgeDecision: overrides.judgeDecision ?? null,
    costUsd: overrides.costUsd ?? 0.1,
    finalScore: overrides.finalScore ?? 10,
    improved: overrides.improved ?? false,
    wiped: overrides.wiped ?? false,
    tampered: overrides.tampered ?? false,
    startedAt: overrides.startedAt ?? now,
    finishedAt: overrides.finishedAt ?? now,
    durationMs: overrides.durationMs ?? 100,
    status: overrides.status ?? 'completed',
  };
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function independentMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return normalizeZero(
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2,
  );
}

// ===========================================================================
// Matrix 1 — fc.scheduler() Deterministic Async Interleaving
// ===========================================================================
describe('fast-check Matrix 1: fc.scheduler() async interleaving', () => {
  test('RelayMcpServerState: concurrent handleCommitLeg vs handleStop never promotes after stop.flag', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.record({
            score: fc.double({ min: 11, max: 500, noNaN: true, noDefaultInfinity: true }),
            cost: fc.double({ min: 0.05, max: 1.5, noNaN: true, noDefaultInfinity: true }),
            tampered: fc.boolean(),
            exitCode: fc.constantFrom(0, 1),
          }),
          { minLength: 2, maxLength: 5 },
        ),
        async (s, plans) => {
          const dataDir = makeTempDir('fc-mcp-stop-');
          const seedDir = makeTempDir('fc-mcp-stop-seed-');
          fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');

          const evalMeta = new Map<string, { score: number; tampered: boolean; exitCode: number }>();
          const stoppedBeforeResume = new Set<string>();
          const stopFlagPath = path.join(dataDir, 'stop.flag');

          const server = new RelayMcpServerState(dataDir, {
            evalFn: async (params) => {
              const legKey = path.basename(params.workspaceDir);
              const plan = evalMeta.get(legKey) ?? { score: 20, tampered: false, exitCode: 0 };
              const res = await s.schedule(Promise.resolve(plan), `eval:${legKey}`);
              if (fs.existsSync(stopFlagPath)) {
                stoppedBeforeResume.add(legKey);
              }
              return {
                score: res.exitCode === 0 && !res.tampered ? res.score : Number.NaN,
                rawOutput: `SCORE=${res.score}`,
                stderr: '',
                durationMs: 1,
                exitCode: res.exitCode,
                tampered: res.tampered,
              } satisfies EvalResult;
            },
            judge: {
              evaluate: async (obs) => {
                const label = obs[obs.length - 1]?.actionSummary ?? 'judge';
                const d = await s.schedule(
                  Promise.resolve<JudgeDecision>({
                    verdict: 'continue',
                    reason: 'ok',
                    confidence: 0.9,
                    shouldWipe: false,
                  }),
                  `judge:${label}`,
                );
                if (fs.existsSync(stopFlagPath)) {
                  const legPrefix = label.split(':')[0]?.trim();
                  if (legPrefix) stoppedBeforeResume.add(legPrefix);
                }
                return d;
              },
            },
          });

          try {
            await server.handleInit({
              dataDir,
              seedDir,
              initialScore: 10,
              config: {
                evalCommand: 'echo SCORE=0',
                artifactPaths: ['score.txt'],
                direction: 'max',
                concurrency: 5,
                maxTotalLegs: 10,
                globalBudgetUsd: 50,
                legBudgetUsd: 5,
              },
            });

            const specs: Array<{ legId: string; workspaceDir: string }> = [];
            for (let i = 0; i < plans.length; i++) {
              const spec = (await server.handleNextLegSpec({ workerId: i })) as {
                legId: string;
                workspaceDir: string;
              };
              fs.writeFileSync(path.join(spec.workspaceDir, 'score.txt'), `v-${i}\n`, 'utf8');
              evalMeta.set(spec.legId, {
                score: plans[i]!.score,
                tampered: plans[i]!.tampered,
                exitCode: plans[i]!.exitCode,
              });
              specs.push(spec);
            }

            const commitPromises = specs.map((spec, i) =>
              server.handleCommitLeg({
                legId: spec.legId,
                workspaceDir: spec.workspaceDir,
                costUsd: plans[i]!.cost,
              }),
            );
            const stopPromise = s
              .schedule(Promise.resolve(), 'trigger-stop')
              .then(() => server.handleStop({ reason: 'fc_stop' }));

            const [outcomes] = await s.waitFor(Promise.all([Promise.all(commitPromises), stopPromise]));

            const persistedStore = new ArtifactStore(getStoreDir(dataDir), 'max', 20, 1);
            storesToCleanup.push(persistedStore);
            const publishedLegIds = new Set(persistedStore.getTopK(100).map((snap) => snap.legId));

            for (let i = 0; i < specs.length; i++) {
              const legId = specs[i]!.legId;
              const out = outcomes[i] as {
                error?: string;
                improved?: boolean;
                publishedArtifact?: unknown;
                entry: LegLogEntry;
              };
              if (stoppedBeforeResume.has(legId)) {
                expect(out.error).toBe('stop_requested');
                expect(out.improved).toBe(false);
                expect(out.publishedArtifact).toBeNull();
                expect(out.entry.status).toBe('aborted');
                expect(publishedLegIds.has(legId)).toBe(false);
              }
              if (plans[i]!.tampered || plans[i]!.exitCode !== 0) {
                expect(publishedLegIds.has(legId)).toBe(false);
              }
            }

            const status = server.handleStatus() as { activeLegsCount: number; stopRequested: boolean };
            expect(status.stopRequested).toBe(true);
            expect(status.activeLegsCount).toBe(0);
          } finally {
            server.dispose();
          }
        },
      ),
      fcParams(40),
    );
  }, 30_000);

  test('RelayMcpServerState: handleInit rebindDataDir (runEpoch) isolates in-flight commits from new epoch', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.record({
            score: fc.double({ min: 20, max: 200, noNaN: true, noDefaultInfinity: true }),
            cost: fc.double({ min: 0.1, max: 1.0, noNaN: true, noDefaultInfinity: true }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (s, plans) => {
          const dirA = makeTempDir('fc-epoch-a-');
          const dirB = makeTempDir('fc-epoch-b-');
          const seedDir = makeTempDir('fc-epoch-seed-');
          fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');

          const scoreMap = new Map<string, number>();
          let switchedToB = false;
          const sawSwitchBeforeResume = new Set<string>();

          const server = new RelayMcpServerState(dirA, {
            evalFn: async (params) => {
              const legKey = path.basename(params.workspaceDir);
              const score = scoreMap.get(legKey) ?? 50;
              await s.schedule(Promise.resolve(), `evalA:${legKey}`);
              if (switchedToB) sawSwitchBeforeResume.add(legKey);
              return {
                score,
                rawOutput: `SCORE=${score}`,
                stderr: '',
                durationMs: 1,
                exitCode: 0,
                tampered: false,
              };
            },
            judge: {
              evaluate: async (obs) => {
                const label = obs[obs.length - 1]?.actionSummary ?? 'judge';
                await s.schedule(Promise.resolve(), `judgeA:${label}`);
                if (switchedToB) {
                  const legPrefix = label.split(':')[0]?.trim();
                  if (legPrefix) sawSwitchBeforeResume.add(legPrefix);
                }
                return {
                  verdict: 'continue',
                  reason: 'ok',
                  confidence: 0.9,
                  shouldWipe: false,
                };
              },
            },
          });

          try {
            await server.handleInit({
              dataDir: dirA,
              seedDir,
              initialScore: 10,
              config: {
                evalCommand: 'echo SCORE=0',
                artifactPaths: ['score.txt'],
                direction: 'max',
                concurrency: 5,
                maxTotalLegs: 10,
                globalBudgetUsd: 50,
                legBudgetUsd: 5,
              },
            });

            const specsA: Array<{ legId: string; workspaceDir: string }> = [];
            for (let i = 0; i < plans.length; i++) {
              const spec = (await server.handleNextLegSpec({ workerId: i })) as {
                legId: string;
                workspaceDir: string;
              };
              fs.writeFileSync(path.join(spec.workspaceDir, 'score.txt'), `a-${i}\n`, 'utf8');
              scoreMap.set(spec.legId, plans[i]!.score);
              specsA.push(spec);
            }

            const commitsA = specsA.map((spec, i) =>
              server.handleCommitLeg({
                legId: spec.legId,
                workspaceDir: spec.workspaceDir,
                costUsd: plans[i]!.cost,
              }),
            );
            const switchTask = s.schedule(Promise.resolve(), 'rebind-to-B').then(async () => {
              await server.handleInit({
                dataDir: dirB,
                seedDir,
                initialScore: 5,
                config: {
                  evalCommand: 'echo SCORE=0',
                  artifactPaths: ['score.txt'],
                  direction: 'max',
                  concurrency: 2,
                  maxTotalLegs: 10,
                  globalBudgetUsd: 50,
                  legBudgetUsd: 5,
                },
              });
              switchedToB = true;
            });

            const [outcomesA] = await s.waitFor(Promise.all([Promise.all(commitsA), switchTask]));

            const storeB = new ArtifactStore(getStoreDir(dirB), 'max', 20, 1);
            storesToCleanup.push(storeB);
            const bLegIds = new Set(storeB.getTopK(100).map((snap) => snap.legId));
            const bLogs = new RelayLogger(dirB).readAll();

            for (let i = 0; i < specsA.length; i++) {
              const legId = specsA[i]!.legId;
              expect(bLegIds.has(legId)).toBe(false);
              expect(bLogs.some((e) => e.legId === legId)).toBe(false);
              if (sawSwitchBeforeResume.has(legId)) {
                const out = outcomesA[i] as {
                  error?: string;
                  improved?: boolean;
                  publishedArtifact?: unknown;
                };
                expect(out.error).toBe('stop_requested');
                expect(out.improved).toBe(false);
                expect(out.publishedArtifact).toBeNull();
              }
            }

            const statusB = server.handleStatus() as {
              dataDir: string;
              totalLegs: number;
              spentBudgetUsd: number;
              activeLegsCount: number;
              bestScore: number | null;
            };
            expect(path.resolve(statusB.dataDir)).toBe(path.resolve(dirB));
            expect(statusB.totalLegs).toBe(0);
            expect(statusB.spentBudgetUsd).toBe(0);
            expect(statusB.activeLegsCount).toBe(0);
            expect(statusB.bestScore).toBe(5);
          } finally {
            server.dispose();
          }
        },
      ),
      fcParams(40),
    );
  }, 30_000);

  test('RelaySwarmScheduler: concurrent legs interleaved with requestStop() preserve budget, concurrency, and abort invariants', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<OptimizationDirection>('max', 'min'),
        fc.integer({ min: 2, max: 4 }),
        fc.array(
          fc.record({
            score: fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }),
            cost: fc.double({ min: 0.1, max: 1.5, noNaN: true, noDefaultInfinity: true }),
            kind: fc.constantFrom('valid', 'tamper', 'fail', 'stop_trigger'),
          }),
          { minLength: 3, maxLength: 7 },
        ),
        async (s, direction, concurrency, plans) => {
          const dataDir = makeTempDir('fc-sched-stop-');
          const seedDir = makeTempDir('fc-sched-seed-');
          fs.writeFileSync(path.join(seedDir, 'score.txt'), '0\n', 'utf8');

          const store = new ArtifactStore(getStoreDir(dataDir), direction, 3, 17);
          storesToCleanup.push(store);
          store.publish({
            legId: 'seed-0',
            workerId: 0,
            parentArtifactId: null,
            score: 0,
            sourceDir: seedDir,
            artifactPaths: ['score.txt'],
          });
          const logger = new RelayLogger(dataDir);

          const legPlanByDir = new Map<string, (typeof plans)[number]>();
          const evalStoppedBeforeResume = new Set<string>();
          let stopFired = false;
          const globalBudgetUsd = 2 * plans.length;

          const scheduler = new RelaySwarmScheduler(
            {
              dataDir,
              evalCommand: 'echo SCORE=0',
              artifactPaths: ['score.txt'],
              direction,
              concurrency,
              maxTotalLegs: plans.length,
              legBudgetUsd: 2,
              globalBudgetUsd,
              legTimeoutMs: 5_000,
              judge: { ...DEFAULT_JUDGE_CONFIG, enabled: false },
            },
            store,
            logger,
            {
              rng: () => 0.99,
              evalFn: async (params) => {
                const legKey = path.basename(params.workspaceDir);
                const plan = legPlanByDir.get(legKey) ?? { score: 0, cost: 0.1, kind: 'valid' as const };
                await s.schedule(Promise.resolve(), `sched-eval:${legKey}`);
                if (stopFired || params.signal?.aborted) {
                  evalStoppedBeforeResume.add(legKey);
                }
                if (plan.kind === 'tamper') {
                  return { score: Number.NaN, rawOutput: '', stderr: 'tampered', durationMs: 1, exitCode: 0, tampered: true };
                }
                if (plan.kind === 'fail') {
                  return { score: Number.NaN, rawOutput: '', stderr: 'boom', durationMs: 1, exitCode: 2, tampered: false };
                }
                return {
                  score: plan.score,
                  rawOutput: `SCORE=${plan.score}`,
                  stderr: '',
                  durationMs: 1,
                  exitCode: 0,
                  tampered: false,
                };
              },
            },
          );

          let activeNow = 0;
          let maxActive = 0;
          const result = await s.waitFor(
            scheduler.runSwarm(async (ctx: WorkerContext) => {
              activeNow += 1;
              maxActive = Math.max(maxActive, activeNow);
              try {
                const plan = plans[ctx.legIndex] ?? { score: 0, cost: 0.1, kind: 'valid' as const };
                legPlanByDir.set(ctx.legId, plan);
                fs.writeFileSync(path.join(ctx.workspaceDir, 'score.txt'), `${ctx.legIndex}\n`, 'utf8');
                await s.schedule(Promise.resolve(), `worker:${ctx.legId}`);
                if (plan.kind === 'stop_trigger' && !stopFired) {
                  stopFired = true;
                  scheduler.requestStop('fc_stop_trigger');
                }
                return { costUsd: Math.min(ctx.budgetUsd, plan.cost) };
              } finally {
                activeNow -= 1;
              }
            }),
          );

          expect(maxActive).toBeLessThanOrEqual(concurrency);
          expect(result.totalLegs).toBeLessThanOrEqual(plans.length);
          expect(result.spentBudgetUsd).toBeLessThanOrEqual(globalBudgetUsd + 1e-9);

          const wsRoot = path.join(dataDir, 'workspaces');
          if (fs.existsSync(wsRoot)) {
            expect(fs.readdirSync(wsRoot)).toEqual([]);
          }

          for (const leg of result.legs) {
            if (evalStoppedBeforeResume.has(leg.legId)) {
              expect(leg.improved).toBe(false);
              expect(leg.publishedArtifactId).toBeNull();
              expect(leg.status).toBe('aborted');
            }
            if (leg.tampered || leg.wiped) {
              expect(leg.improved).toBe(false);
              expect(leg.publishedArtifactId).toBeNull();
            }
          }

          const best = result.bestArtifact;
          expect(best).not.toBeNull();
          expect(isBetterScore(0, best!.score, direction)).toBe(false);
        },
      ),
      fcParams(35),
    );
  }, 30_000);

  test('ArtifactStore concurrent publish/prune + Dashboard SSE tracker & server concurrency', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant('publish' as const), score: fc.double({ min: -50, max: 50, noNaN: true, noDefaultInfinity: true }), storeIdx: fc.constantFrom(0, 1) }),
            fc.record({ op: fc.constant('prune' as const), keep: fc.integer({ min: 1, max: 3 }) }),
          ),
          { minLength: 4, maxLength: 10 },
        ),
        async (s, ops) => {
          const base = makeTempDir('fc-store-race-');
          const storeDir = getStoreDir(base);
          const srcDir = path.join(base, 'src');
          fs.mkdirSync(srcDir, { recursive: true });
          const stores = [
            new ArtifactStore(storeDir, 'max', 3, 10),
            new ArtifactStore(storeDir, 'max', 3, 20),
          ];
          storesToCleanup.push(...stores);

          const tasks = ops.map((item, idx) =>
            s.schedule(Promise.resolve(), `${item.op}:${idx}`).then(() => {
              if (item.op === 'publish') {
                fs.writeFileSync(path.join(srcDir, 'a.txt'), `v-${idx}\n`, 'utf8');
                stores[item.storeIdx]!.publish({
                  legId: `leg-${idx}`,
                  workerId: item.storeIdx,
                  parentArtifactId: null,
                  score: item.score,
                  sourceDir: srcDir,
                  artifactPaths: ['a.txt'],
                });
              } else {
                stores[0]!.pruneOldSnapshots(item.keep);
              }
            }),
          );
          await s.waitFor(Promise.all(tasks));

          const reloaded = new ArtifactStore(storeDir, 'max', 3, 30);
          storesToCleanup.push(reloaded);
          const best = reloaded.getBest();
          if (best) {
            expect(fs.existsSync(best.snapshotDir)).toBe(true);
            expect(reloaded.verifyIntegrity(best)).toBe(true);
            const allSnaps = reloaded.getTopK(100);
            for (const snap of allSnaps) {
              expect(fs.existsSync(snap.snapshotDir)).toBe(true);
            }
          }
        },
      ),
      fcParams(20),
    );

    // Dashboard tracker subscriber isolation + SSE server concurrent connect/disconnect/close
    const dashDir = makeTempDir('fc-dash-sse-');
    const logger = new RelayLogger(dashDir);
    const seenEtgs: string[] = [];
    const tracker = createDashboardStateTracker({ dataDir: dashDir, watchIntervalMs: 0 });
    tracker.subscribe(() => {
      throw new Error('poison subscriber');
    });
    tracker.subscribe((_json, _snap, etag) => {
      seenEtgs.push(etag);
    });
    logger.append(makeLogEntry({ legId: 'l-1', legIndex: 0, finalScore: 15, improved: true }));
    expect(tracker.refreshIfChanged()).toBe(true);
    expect(seenEtgs.length).toBe(1);
    tracker.close();

    const server = await startDashboardServer({
      dataDir: dashDir,
      port: 0,
      watchIntervalMs: 25,
    });
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 4 }),
          async (clientCount) => {
            const controllers = Array.from({ length: clientCount }, () => new AbortController());
            const readers = await Promise.all(
              controllers.map(async (ac) => {
                const res = await fetch(`${server.url}api/stream`, { signal: ac.signal });
                expect(res.status).toBe(200);
                const reader = res.body!.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                while (!buf.includes('\n\n')) {
                  const chunk = await reader.read();
                  if (chunk.done) break;
                  buf += decoder.decode(chunk.value, { stream: true });
                }
                const frame = buf.split('\n\n')[0] ?? '';
                expect(frame.startsWith('data: ')).toBe(true);
                const parsed = JSON.parse(frame.slice(6)) as DashboardSnapshot;
                expect(parsed.totalLegs).toBeGreaterThanOrEqual(1);
                return { ac, reader };
              }),
            );
            await Promise.all(
              readers.map(async ({ ac, reader }) => {
                try {
                  await reader.cancel();
                } catch {
                  // Ignore abort race on disconnect.
                }
                ac.abort();
              }),
            );
          },
        ),
        fcParams(8),
      );
    } finally {
      await server.close();
    }
  }, 30_000);
});

// ===========================================================================
// Matrix 2 — fc.commands() + modelRun / scheduledModelRun Stateful Models
// ===========================================================================
describe('fast-check Matrix 2: fc.commands() stateful reference models', () => {
  interface StoreModel {
    direction: OptimizationDirection;
    topK: number;
    entries: Array<{ id: string; score: number; createdAt: string; seq: number }>;
    backupEntries: Array<{ id: string; score: number; createdAt: string; seq: number }> | null;
    seq: number;
    corrupted: boolean;
  }

  interface StoreReal {
    dataDir: string;
    storeDir: string;
    srcDir: string;
    store: ArtifactStore;
  }

  function sortEntries(model: StoreModel) {
    return [...model.entries].sort((a, b) => {
      if (isBetterScore(a.score, b.score, model.direction)) return -1;
      if (isBetterScore(b.score, a.score, model.direction)) return 1;
      const cmp = a.createdAt.localeCompare(b.createdAt);
      return cmp !== 0 ? cmp : a.seq - b.seq;
    });
  }

  function assertStoreMatchesModel(model: StoreModel, real: StoreReal): void {
    if (model.corrupted) return;
    const expected = sortEntries(model);
    const best = real.store.getBest();
    if (expected.length === 0) {
      expect(best).toBeNull();
    } else {
      expect(best).not.toBeNull();
      expect(Object.is(best!.score, -0)).toBe(false);
      expect(best!.score).toBe(expected[0]!.score);
    }
    const topK = real.store.getTopK(model.topK);
    for (const snap of topK) {
      expect(Object.is(snap.score, -0)).toBe(false);
    }
    expect(topK.map((s) => s.score)).toEqual(expected.slice(0, model.topK).map((e) => e.score));
  }

  class PublishCmd implements fc.Command<StoreModel, StoreReal> {
    readonly score: number;
    readonly content: string;
    readonly workerId: number;
    constructor(score: number, content: string, workerId: number) {
      this.score = score;
      this.content = content;
      this.workerId = workerId;
    }
    check() {
      return true;
    }
    run(m: StoreModel, r: StoreReal) {
      const poolExists = fs.existsSync(getStorePoolPath(r.dataDir));
      const beforePublish = m.corrupted && m.backupEntries ? [...m.backupEntries] : [...m.entries];
      if (poolExists && !m.corrupted) {
        m.backupEntries = [...m.entries];
      }
      fs.writeFileSync(path.join(r.srcDir, 'model.txt'), this.content, 'utf8');
      const snap = r.store.publish({
        legId: `leg-${m.seq}`,
        workerId: this.workerId,
        parentArtifactId: null,
        score: this.score,
        sourceDir: r.srcDir,
        artifactPaths: ['model.txt'],
      });
      expect(Object.is(snap.score, -0)).toBe(false);
      m.entries = [...beforePublish, { id: snap.id, score: normalizeZero(this.score), createdAt: snap.createdAt, seq: m.seq++ }];
      m.corrupted = false;
      expect(r.store.verifyIntegrity(snap)).toBe(true);
      assertStoreMatchesModel(m, r);
    }
    toString() {
      return `Publish(${this.score})`;
    }
  }

  class PruneCmd implements fc.Command<StoreModel, StoreReal> {
    readonly keep: number;
    constructor(keep: number) {
      this.keep = keep;
    }
    check(m: Readonly<StoreModel>) {
      return m.entries.length > 0 && !m.corrupted;
    }
    run(m: StoreModel, r: StoreReal) {
      const sorted = sortEntries(m);
      const keepIds = new Set(sorted.slice(0, this.keep).map((e) => e.id));
      if (sorted[0]) keepIds.add(sorted[0].id);
      const beforeCount = m.entries.length;
      const expectedPruned = m.entries.filter((e) => !keepIds.has(e.id)).length;
      if (expectedPruned > 0) {
        m.backupEntries = [...m.entries];
      }
      const actualPruned = r.store.pruneOldSnapshots(this.keep);
      expect(actualPruned).toBe(expectedPruned);
      m.entries = m.entries.filter((e) => keepIds.has(e.id));
      expect(m.entries.length).toBe(beforeCount - actualPruned);
      assertStoreMatchesModel(m, r);
    }
    toString() {
      return `Prune(${this.keep})`;
    }
  }

  class CorruptPoolCmd implements fc.Command<StoreModel, StoreReal> {
    readonly mode: 'truncate' | 'bad_json' | 'bad_null_item' | 'bad_nan_score' | 'bad_empty_id';
    constructor(mode: 'truncate' | 'bad_json' | 'bad_null_item' | 'bad_nan_score' | 'bad_empty_id') {
      this.mode = mode;
    }
    check(m: Readonly<StoreModel>) {
      return m.backupEntries !== null && fs.existsSync(getStorePoolBackupPath(m.entries.length >= 0 ? '' : ''));
    }
    run(m: StoreModel, r: StoreReal) {
      if (!fs.existsSync(getStorePoolBackupPath(r.dataDir))) return;
      const payload =
        this.mode === 'truncate'
          ? '{"history":['
          : this.mode === 'bad_json'
            ? 'not-json'
            : this.mode === 'bad_null_item'
              ? JSON.stringify({ history: [null] })
              : this.mode === 'bad_nan_score'
                ? JSON.stringify({ history: [{ id: 'bad', score: 'NaN' }] })
                : JSON.stringify({ history: [{ id: '  ', score: 1 }] });
      fs.writeFileSync(getStorePoolPath(r.dataDir), payload, 'utf8');
      m.corrupted = true;
    }
    toString() {
      return `Corrupt(${this.mode})`;
    }
  }

  class ReloadCmd implements fc.Command<StoreModel, StoreReal> {
    check() {
      return true;
    }
    run(m: StoreModel, r: StoreReal) {
      r.store.reload();
      if (m.corrupted && m.backupEntries) {
        m.entries = [...m.backupEntries];
        m.corrupted = false;
      }
      assertStoreMatchesModel(m, r);
    }
    toString() {
      return 'Reload()';
    }
  }

  test('ArtifactStore matches reference model incl. store/pool.json.bak recovery, bad-item rejection, and prune', async () => {
    const directions: OptimizationDirection[] = ['min', 'max'];
    for (const direction of directions) {
      const cmdArbs = [
        fc
          .tuple(
            fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }).map((n) => Number(n.toFixed(3))),
            fc.string({ minLength: 1, maxLength: 12 }),
            fc.integer({ min: 0, max: 3 }),
          )
          .map(([score, content, workerId]) => new PublishCmd(score, content, workerId)),
        fc.integer({ min: 1, max: 4 }).map((k) => new PruneCmd(k)),
        fc
          .constantFrom<'truncate' | 'bad_json' | 'bad_null_item' | 'bad_nan_score' | 'bad_empty_id'>(
            'truncate',
            'bad_json',
            'bad_null_item',
            'bad_nan_score',
            'bad_empty_id',
          )
          .map((mode) => ({
            check: (m: Readonly<StoreModel>) => m.backupEntries !== null,
            run: (m: StoreModel, r: StoreReal) => new CorruptPoolCmd(mode).run(m, r),
            toString: () => `Corrupt(${mode})`,
          })),
        fc.constant(new ReloadCmd()),
      ];

      await fc.assert(
        fc.property(fc.commands(cmdArbs, { maxCommands: 16 }), (cmds) => {
          const dataDir = makeTempDir(`fc-store-model-${direction}-`);
          const storeDir = getStoreDir(dataDir);
          const srcDir = path.join(dataDir, 'src');
          fs.mkdirSync(srcDir, { recursive: true });
          const store = new ArtifactStore(storeDir, direction, 3, 42);
          storesToCleanup.push(store);

          fc.modelRun(
            () => ({
              model: { direction, topK: 3, entries: [], backupEntries: null, seq: 0, corrupted: false },
              real: { dataDir, storeDir, srcDir, store },
            }),
            cmds,
          );
        }),
        fcParams(25),
      );
    }
  }, 30_000);

  test('ArtifactStore scheduledModelRun preserves best snapshot integrity across async command scheduling', async () => {
    interface AsyncModel {
      entries: Array<{ id: string; score: number }>;
    }
    const asyncCmds = [
      fc
        .double({ min: -50, max: 50, noNaN: true, noDefaultInfinity: true })
        .map((s) => Number(s.toFixed(2)))
        .map((score) => ({
          check: () => true,
          run: async (m: AsyncModel, r: StoreReal) => {
            fs.writeFileSync(path.join(r.srcDir, 'm.txt'), `s=${score}`, 'utf8');
            const snap = r.store.publish({
              legId: `a-${m.entries.length}`,
              workerId: 0,
              parentArtifactId: null,
              score,
              sourceDir: r.srcDir,
              artifactPaths: ['m.txt'],
            });
            expect(Object.is(snap.score, -0)).toBe(false);
            m.entries.push({ id: snap.id, score: normalizeZero(score) });
            expect(r.store.verifyIntegrity(snap)).toBe(true);
          },
          toString: () => `AsyncPublish(${score})`,
        })),
      fc.constant({
        check: () => true,
        run: async (_m: AsyncModel, r: StoreReal) => {
          r.store.reload();
          const best = r.store.getBest();
          if (best) expect(r.store.verifyIntegrity(best)).toBe(true);
        },
        toString: () => 'AsyncReload()',
      }),
    ];

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(asyncCmds, { maxCommands: 10 }),
        async (s, cmds) => {
          const dataDir = makeTempDir('fc-store-sched-model-');
          const srcDir = path.join(dataDir, 'src');
          fs.mkdirSync(srcDir, { recursive: true });
          const store = new ArtifactStore(getStoreDir(dataDir), 'max', 3, 7);
          storesToCleanup.push(store);

          await fc.scheduledModelRun(
            s,
            () => ({
              model: { entries: [] },
              real: { dataDir, storeDir: getStoreDir(dataDir), srcDir, store },
            }),
            cmds,
          );
        },
      ),
      fcParams(20),
    );
  }, 30_000);

  test('RelayLogger matches reference model under corrupt JSONL lines, blank CRLF lines, and metric differentials', async () => {
    interface LogModel {
      entries: LegLogEntry[];
    }
    const logCmds = [
      fc
        .record({
          score: fc.double({ min: -500, max: 500, noNaN: true, noDefaultInfinity: true }).map((n) => Number(n.toFixed(3))),
          cost: fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }).map((n) => Number(n.toFixed(4))),
          durationMs: fc.integer({ min: 0, max: 10_000 }),
          improved: fc.boolean(),
          wiped: fc.boolean(),
        })
        .map((r) => ({
          check: () => true,
          run: (m: LogModel, logger: RelayLogger) => {
            const entry = makeLogEntry({
              legId: `leg-${m.entries.length}`,
              legIndex: m.entries.length,
              finalScore: r.score,
              costUsd: r.cost,
              durationMs: r.durationMs,
              improved: r.improved,
              wiped: r.wiped,
            });
            logger.append(entry);
            m.entries.push({
              ...entry,
              finalScore: entry.finalScore === null ? null : normalizeZero(entry.finalScore),
              costUsd: normalizeZero(entry.costUsd),
            });
          },
          toString: () => `Append(score=${r.score},cost=${r.cost})`,
        })),
      fc.constantFrom('{"truncated":', 'not-json', '[1,2,3]', '{bad').map((raw) => ({
        check: () => true,
        run: (_m: LogModel, logger: RelayLogger) => {
          fs.mkdirSync(path.dirname(logger.getLogPath()), { recursive: true });
          fs.appendFileSync(logger.getLogPath(), `${raw}\n`, 'utf8');
        },
        toString: () => `Corrupt(${raw})`,
      })),
      fc.constant({
        check: () => true,
        run: (_m: LogModel, logger: RelayLogger) => {
          fs.mkdirSync(path.dirname(logger.getLogPath()), { recursive: true });
          fs.appendFileSync(logger.getLogPath(), '\n\r\n   \n', 'utf8');
        },
        toString: () => 'BlankCRLF()',
      }),
      fc.constantFrom<OptimizationDirection>('min', 'max').map((dir) => ({
        check: () => true,
        run: (m: LogModel, logger: RelayLogger) => {
          // Non-object JSON like `[1,2,3]` parses via JSON.parse; our model only compares when checking valid objects
          const all = logger.readAll().filter((e) => e && typeof e === 'object' && !Array.isArray(e));
          for (const item of all) {
            if (typeof item.finalScore === 'number') expect(Object.is(item.finalScore, -0)).toBe(false);
            if (typeof item.costUsd === 'number') expect(Object.is(item.costUsd, -0)).toBe(false);
          }
          expect(all).toEqual(m.entries);
          if (logger.readAll().length === m.entries.length) {
            const summary = logger.getSummary(dir);
            const metrics = logger.getScalingMetrics(dir);
            expect(metrics.totalLegs).toBe(m.entries.length);
            expect(summary.totalLegs).toBe(metrics.totalLegs);
            expect(summary.improvedLegs).toBe(metrics.improvedLegs);
            expect(summary.wipedLegs).toBe(metrics.wipedLegs);
            expect(Object.is(summary.totalCostUsd, -0)).toBe(false);
            expect(Object.is(metrics.totalCostUsd, -0)).toBe(false);
            expect(Object.is(summary.bestScore, -0)).toBe(false);
            expect(Object.is(metrics.bestScore, -0)).toBe(false);
            expect(Object.is(metrics.medianDurationMs, -0)).toBe(false);
            expect(Math.abs(summary.totalCostUsd - metrics.totalCostUsd)).toBeLessThanOrEqual(1e-9);
            expect(summary.bestScore).toBe(metrics.bestScore);
            expect(metrics.medianDurationMs).toBe(independentMedian(m.entries.map((e) => e.durationMs)));
            expect(metrics.breakthroughRate).toBeGreaterThanOrEqual(0);
            expect(metrics.breakthroughRate).toBeLessThanOrEqual(1);
            expect(metrics.wipeRate).toBeGreaterThanOrEqual(0);
            expect(metrics.wipeRate).toBeLessThanOrEqual(1);
            expect(metrics.costPerImprovementUsd === null).toBe(metrics.improvedLegs === 0);
          }
        },
        toString: () => `Verify(${dir})`,
      })),
    ];

    await fc.assert(
      fc.property(fc.commands(logCmds, { maxCommands: 16 }), (cmds) => {
        const dataDir = makeTempDir('fc-logger-model-');
        const logger = new RelayLogger(dataDir);
        fc.modelRun(() => ({ model: { entries: [] }, real: logger }), cmds);
      }),
      fcParams(15),
    );
  }, 45_000);
});

// ===========================================================================
// Matrix 3 — AGY Native scripts/relay-hook.mjs Protocol PBT / Fuzzing
// ===========================================================================
describe('fast-check Matrix 3: scripts/relay-hook.mjs protocol PBT & fuzzing', () => {
  test('toolCall camelCase write tools, path mutations, and --legacy-decision obey strict protojson', async () => {
    const dataDir = makeTempDir('fc-hook-proto-');
    const storeDir = getStoreDir(dataDir);
    const snapFile = path.join(storeDir, 'snapshots', 'art-1', 'main.ts');
    const poolFile = path.join(storeDir, 'pool.json');
    const safeFile = path.join(dataDir, 'workspaces', 'leg-1', 'main.ts');
    fs.mkdirSync(path.dirname(snapFile), { recursive: true });
    fs.mkdirSync(path.dirname(safeFile), { recursive: true });
    fs.writeFileSync(snapFile, 'x', 'utf8');
    fs.writeFileSync(poolFile, '{}', 'utf8');
    fs.writeFileSync(safeFile, 'x', 'utf8');

    await fc.assert(
      fc.property(
        fc.constantFrom('write_file', 'edit_file', 'Write', 'Edit', 'mcp_relay_swarm_relay_panel', 'mcp_relay_swarm_relay_report'),
        fc.constantFrom('Path', 'path', 'filePath', 'outputPath', 'TargetFile'),
        fc.constantFrom<'snapshot' | 'pool' | 'safe'>('snapshot', 'pool', 'safe'),
        fc.constantFrom<'native' | 'slash' | 'traversal'>('native', 'slash', 'traversal'),
        fc.boolean(),
        (toolName, key, targetKind, mutation, legacy) => {
          const base = targetKind === 'snapshot' ? snapFile : targetKind === 'pool' ? poolFile : safeFile;
          const mutated =
            mutation === 'slash'
              ? base.replaceAll('\\', '/')
              : mutation === 'traversal'
                ? path.join(path.dirname(base), '..', path.basename(path.dirname(base)), path.basename(base))
                : base;
          const args = legacy ? ['--event', 'pre-tool-use', '--legacy-decision'] : ['--event', 'pre-tool-use'];
          const res = runRelayHook(
            args,
            { toolCall: { id: 'tc-1', name: toolName, args: { [key]: mutated } } },
            { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined },
          );
          assertStrictHookProtojson(res, 'pre-tool-use', legacy);
          if (targetKind === 'safe') {
            expect(res.output).toEqual({});
          } else {
            expect(res.output.decision).toBe(legacy ? 'block' : 'deny');
          }
        },
      ),
      fcParams(15),
    );
  }, 45_000);

  test('nested shell, PowerShell -EncodedCommand, depth > 4, and sc alias obey fail-safe invariants', async () => {
    const dataDir = makeTempDir('fc-hook-shell-');
    const snapFile = path.join(getStoreDir(dataDir), 'snapshots', 'art-1', 'main.ts');
    fs.mkdirSync(path.dirname(snapFile), { recursive: true });
    fs.writeFileSync(snapFile, 'x', 'utf8');

    const encodePs = (cmd: string) => Buffer.from(cmd, 'utf16le').toString('base64');

    const cases: Array<{ cmd: string; expectDeny: boolean; label: string }> = [
      { cmd: `bash -c "echo bad > '${snapFile}'"`, expectDeny: true, label: 'bash-nested-redir' },
      { cmd: `sh -c "rm -f '${snapFile}'"`, expectDeny: true, label: 'sh-nested-rm' },
      { cmd: `cmd /c "del "${snapFile}""`, expectDeny: true, label: 'cmd-nested-del' },
      { cmd: `sc -LiteralPath "${snapFile}" -Value x`, expectDeny: true, label: 'ps-sc-alias' },
      {
        cmd: `powershell -EncodedCommand ${encodePs(`Set-Content -LiteralPath '${snapFile}' -Value bad`)}`,
        expectDeny: true,
        label: 'ps-enc-protected',
      },
      {
        cmd: `powershell -EncodedCommand ${encodePs('Write-Output "safe"')}`,
        expectDeny: false,
        label: 'ps-enc-benign',
      },
      { cmd: 'powershell -EncodedCommand !!!INVALID_BASE64!!!', expectDeny: true, label: 'ps-enc-invalid' },
      {
        cmd: `bash -c "bash -c 'bash -c \\"bash -c \\\\\\"bash -c \\\\\\\\\\\\\\"rm -f ${snapFile}\\\\\\\\\\\\\\"\\\\\\"\\"'"`,
        expectDeny: true,
        label: 'depth-gt-4-write',
      },
      {
        cmd: `bash -c "bash -c 'bash -c \\"bash -c \\\\\\"bash -c \\\\\\\\\\\\\\"echo hello\\\\\\\\\\\\\\"\\\\\\"\\"'"`,
        expectDeny: false,
        label: 'depth-gt-4-readonly',
      },
    ];

    await fc.assert(
      fc.property(
        fc.constantFrom(...cases),
        fc.boolean(),
        (c, legacy) => {
          const args = legacy ? ['--event', 'pre-tool-use', '--legacy-decision'] : ['--event', 'pre-tool-use'];
          const res = runRelayHook(
            args,
            { toolCall: { id: 'tc-sh', name: 'run_command', args: { CommandLine: c.cmd } } },
            { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined },
          );
          assertStrictHookProtojson(res, 'pre-tool-use', legacy);
          if (c.expectDeny) {
            expect(res.output.decision, c.label).toBe(legacy ? 'block' : 'deny');
          } else {
            expect(res.output, c.label).toEqual({});
          }
        },
      ),
      fcParams(15),
    );
  }, 45_000);

  test('Stop state machine & unexpanded ${PLUGIN_DATA} / %PLUGIN_DATA% obey exact oracle and protojson', async () => {
    const fakeHome = makeTempDir('fc-hook-home-');
    await fc.assert(
      fc.property(
        fc.record({
          active: fc.boolean(),
          stopFlag: fc.boolean(),
          continuationActive: fc.boolean(),
          terminationReason: fc.constantFrom('', 'NO_TOOL_CALL', 'USER_CANCELED', 'MAX_TURNS', 'ERROR'),
          legacy: fc.boolean(),
          unexpandedVar: fc.constantFrom('none', '${PLUGIN_DATA}', '%PLUGIN_DATA%'),
        }),
        (st) => {
          const dataDir = makeTempDir('fc-hook-stop-');
          if (st.active) {
            fs.writeFileSync(
              path.join(dataDir, 'active-legs.json'),
              JSON.stringify({ ownerPid: process.pid, legs: [{ legId: 'l1', workspaceDir: dataDir }] }),
              'utf8',
            );
          }
          if (st.stopFlag) {
            fs.writeFileSync(path.join(dataDir, 'stop.flag'), 'stop', 'utf8');
          }
          const env: Record<string, string | undefined> =
            st.unexpandedVar === 'none'
              ? { HOME: fakeHome, RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined }
              : { HOME: fakeHome, RELAY_SWARM_DATA_DIR: st.unexpandedVar, PLUGIN_DATA: dataDir };

          const payload: Record<string, unknown> = { cwd: dataDir };
          if (st.continuationActive) payload.continuationActive = true;
          if (st.terminationReason) payload.terminationReason = st.terminationReason;

          const args = st.legacy ? ['--event', 'stop', '--legacy-decision'] : ['--event', 'stop'];
          const res = runRelayHook(args, payload, env);
          assertStrictHookProtojson(res, 'stop', st.legacy);

          const shouldContinue =
            st.active &&
            !st.stopFlag &&
            !st.continuationActive &&
            (st.terminationReason === '' || st.terminationReason === 'NO_TOOL_CALL');
          if (shouldContinue) {
            expect(res.output.decision).toBe(st.legacy ? 'block' : 'continue');
          } else {
            expect(res.output).toEqual({});
          }
          if (st.unexpandedVar !== 'none') {
            expect(fs.existsSync(path.join(process.cwd(), st.unexpandedVar))).toBe(false);
          }
        },
      ),
      fcParams(15),
    );
  }, 45_000);
});

// ===========================================================================
// Matrix 4 — Dashboard XSS, parseScore IEEE-754, parseModelVerdict Differential
// ===========================================================================
describe('fast-check Matrix 4: XSS, parseScore IEEE-754, parseModelVerdict', () => {
  test('Dashboard HTML escaping, escapeJsonForScript round-trip, and client safeSvgMarkup', async () => {
    const xssArb = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.constantFrom(
        '</script><script>alert(1)</script>',
        '<img src=x onerror=alert(1)>',
        '\u2028\u2029&<>"\'`',
        '${process.env.SECRET}',
      ),
    );

    const demoHtml = renderDashboardHtml(createTestDashboardSnapshot());
    const fnMatch = demoHtml.match(/function safeSvgMarkup\(v\)\s*\{[\s\S]*?\n {6}\}/);
    expect(fnMatch).not.toBeNull();
    const safeSvgMarkup = vm.runInNewContext(`(${fnMatch![0]})`) as (v: unknown) => string;

    await fc.assert(
      fc.property(xssArb, (payload) => {
        const escapedHtml = escapeHtml(payload);
        expect(escapedHtml).not.toContain('<');
        expect(escapedHtml).not.toContain('>');

        const escapedJson = escapeJsonForScript({ payload });
        expect(escapedJson).not.toContain('<');
        expect(escapedJson).not.toContain('>');
        expect(escapedJson).not.toContain('&');
        expect(escapedJson).not.toContain('\u2028');
        expect(escapedJson).not.toContain('\u2029');
        expect(JSON.parse(escapedJson)).toEqual(JSON.parse(JSON.stringify({ payload })));

        const base = createTestDashboardSnapshot();
        const poisoned: DashboardSnapshot = {
          ...base,
          title: payload,
          goal: payload,
          alerts: [{ id: 'a1', title: payload, message: payload, severity: 'warning', memberId: 'coordinator', legNumber: 1 }],
        };
        const html = renderDashboardHtml(poisoned);
        expect((html.match(/<\/script>/gi) ?? []).length).toBe(1);

        const dangerousSvg = `<svg width="10" height="10">${payload}</svg>`;
        if (/<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|vbscript:|data:text\/html/i.test(dangerousSvg)) {
          expect(safeSvgMarkup(dangerousSvg)).toBe('');
        }
      }),
      fcParams(80),
    );
  });

  test('parseScore IEEE-754 extremes (-0 -> +0, NaN/±Inf/1e309 skipped) & SCORE=/score: case differential', async () => {
    for (const zeroText of ['{"score": -0}', 'SCORE=-0', 'score: -0', '-0']) {
      expect(Object.is(parseScore(zeroText), 0)).toBe(true);
    }
    expect(parseScore('{"score": 1e309}')).toBeNull();
    expect(parseScore('SCORE=1e309')).toBeNull();
    expect(parseScore('NaN')).toBeNull();
    expect(parseScore('Infinity')).toBeNull();
    expect(parseScore('-Infinity')).toBeNull();

    await fc.assert(
      fc.property(
        fc.constantFrom(
          '-0',
          '0',
          'NaN',
          'Infinity',
          '-Infinity',
          String(Number.MIN_VALUE),
          String(Number.EPSILON),
          '1e-320',
          '1e-400',
          '1e308',
          '1e309',
        ),
        (rawVal) => {
          const textJson = `{"score": ${rawVal}}`;
          const resJson = parseScore(textJson);
          if (resJson !== null) {
            expect(Number.isFinite(resJson)).toBe(true);
            expect(Object.is(resJson, -0)).toBe(false);
          }
          const resEq = parseScore(`SCORE=${rawVal}`);
          if (resEq !== null) {
            expect(Number.isFinite(resEq)).toBe(true);
            expect(Object.is(resEq, -0)).toBe(false);
          }
        },
      ),
      fcParams(40),
    );

    await fc.assert(
      fc.property(
        fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }).map((n) => (Object.is(n, -0) ? 0 : n)),
        fc.constantFrom('SCORE', 'score', 'ScOrE'),
        fc.constantFrom('score', 'SCORE', 'Score'),
        (num, eqKey, colonKey) => {
          const formatted = num.toString();
          const a = parseScore(`prefix\n${eqKey}=${formatted}\nsuffix`);
          const b = parseScore(`prefix\n${colonKey}: ${formatted}\nsuffix`);
          expect(Object.is(a, b)).toBe(true);
        },
      ),
      fcParams(80),
    );
  });

  test('ModelStallJudge / parseModelVerdict fenced vs prose vs malformed fallback differential', async () => {
    const obs: JudgeObservation[] = [
      { step: 0, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 'a' },
      { step: 1, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 'b' },
      { step: 2, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 'c' },
    ];
    const sentinel: JudgeDecision = {
      verdict: 'stall_plateau',
      reason: 'fallback_sentinel',
      confidence: 0.77,
      shouldWipe: true,
    };

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'continue' | 'stall_micro_tuning' | 'stall_plateau' | 'budget_exhausted'>(
          'continue',
          'stall_micro_tuning',
          'stall_plateau',
          'budget_exhausted',
        ),
        fc.string({ minLength: 1, maxLength: 30 }).filter((str) => str.trim().length > 0 && !str.includes('```')),
        fc.double({ min: -2, max: 2, noNaN: true, noDefaultInfinity: true }),
        fc.boolean(),
        async (verdict, reason, rawConf, forgedWipe) => {
          const payload = JSON.stringify({ verdict, reason, confidence: rawConf, shouldWipe: forgedWipe });
          const fenced = await new ModelStallJudge(async () => `intro\n\`\`\`json\n${payload}\n\`\`\`\ntrail`).evaluate(
            obs,
            DEFAULT_JUDGE_CONFIG,
            'max',
          );
          const prose = await new ModelStallJudge(async () => `lead ${payload} {{{bad tail`).evaluate(
            obs,
            DEFAULT_JUDGE_CONFIG,
            'max',
          );
          expect(fenced).toEqual(prose);
          expect(fenced.shouldWipe).toBe(verdict !== 'continue');
          expect(fenced.confidence).toBeGreaterThanOrEqual(0);
          expect(fenced.confidence).toBeLessThanOrEqual(1);
          expect(Number.isFinite(fenced.confidence)).toBe(true);
          expect(fenced.reason.trim().length).toBeGreaterThan(0);

          const fb = await new ModelStallJudge(async () => 'not valid {{{ json', {
            evaluate: async () => sentinel,
          }).evaluate(obs, DEFAULT_JUDGE_CONFIG, 'max');
          expect(fb).toEqual(sentinel);
        },
      ),
      fcParams(40),
    );
  });
});

// ===========================================================================
// Matrix 5 — buildAgyPlugin Idempotency & verifyStagingBundle (os.tmpdir())
// ===========================================================================
describe('fast-check Matrix 5: buildAgyPlugin staging idempotency', () => {
  test('repeated builds in os.tmpdir() produce identical SHA-256 manifests and zero forbidden entries', async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        (prepopulateForbidden) => {
          const root = makeTempDir('fc-agy-stage-');
          const outA = path.join(root, 'a');
          const outB = path.join(root, 'b');
          if (prepopulateForbidden) {
            fs.mkdirSync(path.join(outA, 'commands'), { recursive: true });
            fs.writeFileSync(path.join(outA, '.mcp.json'), '{}', 'utf8');
            fs.writeFileSync(path.join(outA, 'commands', 'stale.toml'), '', 'utf8');
          }

          const buildA = buildAgyPlugin({ repoRoot: PLUGIN_ROOT, outDir: outA });
          const buildB = buildAgyPlugin({ repoRoot: PLUGIN_ROOT, outDir: outB });

          expect(buildA.files).toEqual(buildB.files);
          expect(buildA.sha256Manifest).toEqual(buildB.sha256Manifest);
          expect(buildA.digest).toBe(buildB.digest);

          for (const forbidden of FORBIDDEN_STAGING_ENTRIES) {
            expect(fs.existsSync(path.join(outA, forbidden))).toBe(false);
          }

          const rechecked = verifyStagingBundle(outA);
          expect(rechecked.digest).toBe(buildA.digest);
        },
      ),
      fcParams(6),
    );
  });
});

// ===========================================================================
// Phase 2 — New Invariant PBT, Differential & Stateful Coverage
// ===========================================================================
describe('Phase 2: new invariant PBT, differential & stateful tests', () => {
  test('Stop hook ownerConversationId scoping PBT + PreToolUse evalHarnessDir protection', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          owner: fc.constantFrom('', 'conv-A', 'conv-B'),
          caller: fc.constantFrom('', 'conv-A', 'conv-B'),
          terminationReason: fc.constantFrom('', 'NO_TOOL_CALL', 'USER_CANCELED'),
          continuationActive: fc.boolean(),
          legacy: fc.boolean(),
        }),
        (st) => {
          const dataDir = makeTempDir('fc-p2-owner-');
          const leg: Record<string, unknown> = { legId: 'l1', workspaceDir: dataDir };
          if (st.owner) leg.ownerConversationId = st.owner;
          fs.writeFileSync(
            path.join(dataDir, 'active-legs.json'),
            JSON.stringify({ ownerPid: process.pid, legs: [leg] }),
            'utf8',
          );
          const payload: Record<string, unknown> = { cwd: dataDir };
          if (st.caller) payload.conversationId = st.caller;
          if (st.terminationReason) payload.terminationReason = st.terminationReason;
          if (st.continuationActive) payload.continuationActive = true;

          const args = st.legacy ? ['--event', 'stop', '--legacy-decision'] : ['--event', 'stop'];
          const res = runRelayHook(args, payload, { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined });
          assertStrictHookProtojson(res, 'stop', st.legacy);

          const mismatchedOwner = Boolean(st.owner && st.caller && st.owner !== st.caller);
          const shouldContinue =
            !mismatchedOwner &&
            !st.continuationActive &&
            (st.terminationReason === '' || st.terminationReason === 'NO_TOOL_CALL');
          if (shouldContinue) {
            expect(res.output.decision).toBe(st.legacy ? 'block' : 'continue');
          } else {
            expect(res.output).toEqual({});
          }
        },
      ),
      fcParams(14),
    );

    // PreToolUse denies writes targeting configured evalHarnessDir (both toolCall and shell)
    const dataDir = makeTempDir('fc-p2-harness-hook-');
    const harnessDir = path.join(dataDir, 'eval-harness');
    fs.mkdirSync(harnessDir, { recursive: true });
    const harnessFile = path.join(harnessDir, 'check.py');
    fs.writeFileSync(harnessFile, 'print("SCORE=1")\n', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ evalHarnessDir: harnessDir }), 'utf8');

    const hookEnv = { RELAY_SWARM_DATA_DIR: dataDir, PLUGIN_DATA: undefined };
    const denyWrite = runRelayHook(
      ['--event', 'pre-tool-use'],
      { toolCall: { id: 'tc-h1', name: 'edit_file', args: { Path: harnessFile } } },
      hookEnv,
    );
    assertStrictHookProtojson(denyWrite, 'pre-tool-use', false);
    expect(denyWrite.output.decision).toBe('deny');

    const denyShell = runRelayHook(
      ['--event', 'pre-tool-use'],
      { toolCall: { id: 'tc-h2', name: 'run_command', args: { CommandLine: `echo bad > "${harnessFile}"` } } },
      hookEnv,
    );
    assertStrictHookProtojson(denyShell, 'pre-tool-use', false);
    expect(denyShell.output.decision).toBe('deny');
  }, 45_000);

  test('buildAutoJudgeObservations is strictly monotonic: 2 -> 3 -> 4 with baseline preserved', async () => {
    const dataDir = makeTempDir('fc-p2-obs-');
    const seedDir = makeTempDir('fc-p2-obs-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');

    const observedLengths: number[] = [];
    const observedFirstScores: Array<number | undefined> = [];
    let scoreSeq = 10;

    const server = new RelayMcpServerState(dataDir, {
      evalFn: async () => {
        scoreSeq += 1;
        return {
          score: scoreSeq,
          rawOutput: `SCORE=${scoreSeq}`,
          stderr: '',
          durationMs: 1,
          exitCode: 0,
          tampered: false,
        };
      },
      judge: {
        evaluate: async (obs) => {
          observedLengths.push(obs.length);
          observedFirstScores.push(obs[0]?.score);
          return { verdict: 'continue', reason: 'spy', confidence: 1, shouldWipe: false };
        },
      },
    });

    try {
      await server.handleInit({
        dataDir,
        seedDir,
        initialScore: 10,
        config: { evalCommand: 'echo SCORE=0', artifactPaths: ['score.txt'], direction: 'max', concurrency: 1 },
      });
      for (let i = 0; i < 3; i++) {
        const spec = (await server.handleNextLegSpec({ workerId: 0 })) as { legId: string; workspaceDir: string };
        fs.writeFileSync(path.join(spec.workspaceDir, 'score.txt'), `v-${i}\n`, 'utf8');
        await server.handleCommitLeg({ legId: spec.legId, costUsd: 0.1 });
      }
      expect(observedLengths).toEqual([2, 3, 4]);
      expect(observedFirstScores).toEqual([10, 10, 10]);
    } finally {
      server.dispose();
    }
  });

  test('allow_peer_chat differential: false rejects peerMessage; true broadcasts, truncates 500 chars, caps 50', async () => {
    const seedDir = makeTempDir('fc-p2-peer-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '1\n', 'utf8');

    // allow_peer_chat: false
    const dirOff = makeTempDir('fc-p2-peer-off-');
    const srvOff = new RelayMcpServerState(dirOff, {
      evalFn: async () => ({ score: 10, rawOutput: 'SCORE=10', stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
    });
    try {
      await srvOff.handleInit({
        dataDir: dirOff,
        seedDir,
        initialScore: 1,
        config: { evalCommand: 'echo SCORE=10', artifactPaths: ['score.txt'], direction: 'max', allow_peer_chat: false },
      });
      const spec = (await srvOff.handleNextLegSpec({ workerId: 0 })) as { legId: string; peerMessages: unknown[] };
      expect(spec.peerMessages).toEqual([]);
      await expect(srvOff.handleCommitLeg({ legId: spec.legId, peerMessage: 'secret leak', costUsd: 0.1 })).rejects.toThrow(/peerMessage/i);
      const spec2 = (await srvOff.handleNextLegSpec({ workerId: 0 })) as { legId: string; peerMessages: unknown[] };
      expect(spec2.peerMessages).toEqual([]);
      await srvOff.handleCommitLeg({ legId: spec2.legId, costUsd: 0.1 });
      const statusOff = srvOff.handleStatus() as { peerMessagesCount: number };
      expect(statusOff.peerMessagesCount).toBe(0);
    } finally {
      srvOff.dispose();
    }

    // allow_peer_chat: true (promotion broadcast + 500-char truncation + 50-message cap)
    const dirOn = makeTempDir('fc-p2-peer-on-');
    let nextScore = 2;
    const srvOn = new RelayMcpServerState(dirOn, {
      evalFn: async () => {
        const score = nextScore++;
        return { score, rawOutput: `SCORE=${score}`, stderr: '', durationMs: 1, exitCode: 0, tampered: false };
      },
    });
    try {
      await srvOn.handleInit({
        dataDir: dirOn,
        seedDir,
        initialScore: 1,
        config: {
          evalCommand: 'echo SCORE=2',
          artifactPaths: ['score.txt'],
          direction: 'max',
          allow_peer_chat: true,
          maxTotalLegs: 100,
          globalBudgetUsd: 500,
        },
      });

      const longMsg = `M${'x'.repeat(700)}`;
      for (let i = 0; i < 30; i++) {
        const spec = (await srvOn.handleNextLegSpec({ workerId: 0 })) as {
          legId: string;
          peerMessages: Array<{ content: string }>;
        };
        if (i === 1) {
          expect(spec.peerMessages.some((m) => m.content.includes('New best score 2'))).toBe(true);
          expect(spec.peerMessages.some((m) => m.content.length === 500 && m.content.startsWith('Mx'))).toBe(true);
        }
        await srvOn.handleCommitLeg({ legId: spec.legId, peerMessage: `${longMsg}-${i}`, costUsd: 0.1 });
      }
      const statusOn = srvOn.handleStatus() as { peerMessagesCount: number };
      expect(statusOn.peerMessagesCount).toBe(50);
    } finally {
      srvOn.dispose();
    }
  });

  test('judge.enabled=false, relativeEpsilon large-baseline scaling PBT, and judge.backend=cli routing', async () => {
    const disabledCfg = { ...DEFAULT_JUDGE_CONFIG, enabled: false };
    const stagnantObs: JudgeObservation[] = [
      { step: 0, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't1' },
      { step: 1, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't2' },
      { step: 2, score: 10, diffLines: 1, isStructuralChange: false, actionSummary: 't3' },
    ];
    const hDisabled = await new HeuristicStallJudge().evaluate(stagnantObs, disabledCfg, 'max');
    expect(hDisabled.verdict).toBe('continue');
    expect(hDisabled.shouldWipe).toBe(false);

    let modelCalled = false;
    const mDisabled = await new ModelStallJudge(async () => {
      modelCalled = true;
      return '{"verdict":"stall_plateau","reason":"nope","confidence":1}';
    }).evaluate(stagnantObs, disabledCfg, 'max');
    expect(modelCalled).toBe(false);
    expect(mDisabled.verdict).toBe('continue');
    expect(mDisabled.shouldWipe).toBe(false);

    // MCP returns judgeDecision: null when judge.enabled is false
    const dirDis = makeTempDir('fc-p2-jdis-');
    const seedDir = makeTempDir('fc-p2-jdis-seed-');
    fs.writeFileSync(path.join(seedDir, 'score.txt'), '10\n', 'utf8');
    const srvDis = new RelayMcpServerState(dirDis, {
      evalFn: async () => ({ score: 10, rawOutput: 'SCORE=10', stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
    });
    try {
      await srvDis.handleInit({
        dataDir: dirDis,
        seedDir,
        initialScore: 10,
        config: { evalCommand: 'echo SCORE=10', artifactPaths: ['score.txt'], judge: { enabled: false } },
      });
      const spec = (await srvDis.handleNextLegSpec({ workerId: 0 })) as { legId: string };
      const committed = (await srvDis.handleCommitLeg({ legId: spec.legId, costUsd: 0.1 })) as {
        judgeDecision: JudgeDecision | null;
      };
      expect(committed.judgeDecision).toBeNull();
    } finally {
      srvDis.dispose();
    }

    // relativeEpsilon scaling PBT: improvement <= eps * max(1, |ref|) stalls when relativeEpsilon=true
    const judge = new HeuristicStallJudge();
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 1e3, max: 1e6, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.001, max: 0.05, noNaN: true, noDefaultInfinity: true }),
        async (baseRef, eps) => {
          const tinyAbsGain = eps * 0.5;
          const scaledNoise = baseRef * eps * 0.5;
          const obs: JudgeObservation[] = [
            { step: 0, score: baseRef, diffLines: 1, isStructuralChange: false, actionSummary: 'a' },
            { step: 1, score: baseRef + tinyAbsGain, diffLines: 1, isStructuralChange: false, actionSummary: 'b' },
            { step: 2, score: baseRef + scaledNoise, diffLines: 1, isStructuralChange: false, actionSummary: 'c' },
          ];
          const absDecision = await judge.evaluate(obs, { ...DEFAULT_JUDGE_CONFIG, minImprovementEpsilon: eps, relativeEpsilon: false }, 'max');
          const relDecision = await judge.evaluate(obs, { ...DEFAULT_JUDGE_CONFIG, minImprovementEpsilon: eps, relativeEpsilon: true }, 'max');
          expect(absDecision.verdict).toBe('continue');
          expect(relDecision.verdict).toBe('stall_micro_tuning');
          expect(relDecision.shouldWipe).toBe(true);
        },
      ),
      fcParams(30),
    );

    // judge.backend: 'cli' routing via RelayMcpServerState
    const dirCli = makeTempDir('fc-p2-jcli-');
    const mockJudgePath = path.join(dirCli, 'mock-cli-judge.mjs');
    const markerPath = path.join(dirCli, 'cli-invoked.flag');
    fs.writeFileSync(
      mockJudgePath,
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(markerPath)}, '1', 'utf8');`,
        "console.log(JSON.stringify({ verdict: 'stall_plateau', reason: 'cli_routed', confidence: 0.99 }));",
      ].join('\n'),
      'utf8',
    );
    const srvCli = new RelayMcpServerState(dirCli, {
      evalFn: async () => ({ score: 10, rawOutput: 'SCORE=10', stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
    });
    try {
      await srvCli.handleInit({
        dataDir: dirCli,
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: 'echo SCORE=10',
          artifactPaths: ['score.txt'],
          judge: {
            enabled: true,
            minObservations: 1,
            backend: 'cli',
            cliCommand: process.execPath,
            cliArgs: [mockJudgePath],
            cliTimeoutMs: 5_000,
          },
        },
      });
      const spec = (await srvCli.handleNextLegSpec({ workerId: 0 })) as { legId: string };
      const committed = (await srvCli.handleCommitLeg({ legId: spec.legId, costUsd: 0.1 })) as {
        judgeDecision: JudgeDecision | null;
      };
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(committed.judgeDecision?.reason).toBe('cli_routed');
      expect(committed.judgeDecision?.shouldWipe).toBe(true);
    } finally {
      srvCli.dispose();
    }
  });

  test('generateTarget wave uniqueness PBT (concurrency 2..10, incl. K=2 w=1 leg=1) & baselineKnown=false', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 10 }),
        fc.integer({ min: 0, max: 5 }),
        fc.constantFrom<OptimizationDirection>('min', 'max'),
        fc
          .double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true })
          .filter((n) => Math.abs(n) >= 1e-6),
        (concurrency, wave, direction, baselineScore) => {
          const waveBase = wave * concurrency;
          const assigned = Array.from({ length: concurrency }, (_, w) =>
            generateTarget({
              baselineScore,
              direction,
              workerId: w,
              legIndex: waveBase + w,
              totalWorkers: concurrency,
            }),
          );
          const uniqueTargets = new Set(assigned.map((t) => t.targetScore));
          expect(uniqueTargets.size).toBe(concurrency);
        },
      ),
      fcParams(80),
    );

    // Explicit subnormal baseline regression: only 3 IEEE-754 floats exist in (0, 1.5e-323],
    // so targets remain finite, strictly better than baseline, and profiles stay distinct,
    // even though two multipliers round to the same subnormal float (1.0e-323).
    const subnormalAssigned = Array.from({ length: 3 }, (_, w) =>
      generateTarget({
        baselineScore: 1.5e-323,
        direction: 'min',
        workerId: w,
        legIndex: w,
        totalWorkers: 3,
      }),
    );
    expect(new Set(subnormalAssigned.map((t) => t.profile)).size).toBe(3);
    for (const t of subnormalAssigned) {
      expect(Number.isFinite(t.targetScore)).toBe(true);
      expect(t.targetScore).toBeLessThan(1.5e-323);
    }

    const w0 = generateTarget({ baselineScore: 100, direction: 'max', workerId: 0, legIndex: 0, totalWorkers: 2 });
    const w1 = generateTarget({ baselineScore: 100, direction: 'max', workerId: 1, legIndex: 1, totalWorkers: 2 });
    expect(w0.profile).not.toBe(w1.profile);
    expect(w0.targetScore).not.toBe(w1.targetScore);

    const cold = generateTarget({
      baselineScore: 0,
      direction: 'max',
      workerId: 0,
      legIndex: 0,
      totalWorkers: 2,
      baselineKnown: false,
    });
    expect(cold.baselineKnown).toBe(false);
    expect(Number.isNaN(cold.targetScore)).toBe(true);
    expect((JSON.parse(JSON.stringify(cold)) as { targetScore: unknown }).targetScore).toBeNull();
  });

  test('evalHarnessDir passthrough tampering detection + isolateEnv credential stripping PBT', async () => {
    const dataDir = makeTempDir('fc-p2-harness-');
    const seedDir = makeTempDir('fc-p2-harness-seed-');
    const harnessDir = path.join(dataDir, 'harness');
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'app.txt'), 'ok\n', 'utf8');
    fs.writeFileSync(path.join(harnessDir, 'check.txt'), 'orig\n', 'utf8');
    const tamperScript = path.join(dataDir, 'tamper.mjs');
    fs.writeFileSync(
      tamperScript,
      [
        "import fs from 'node:fs';",
        "try { fs.chmodSync('check.txt', 0o600); } catch {}",
        "fs.writeFileSync('check.txt', 'modified\\n', 'utf8');",
        "console.log('SCORE=999');",
      ].join('\n'),
      'utf8',
    );
    const srv = new RelayMcpServerState(dataDir);
    try {
      await srv.handleInit({
        dataDir,
        seedDir,
        initialScore: 10,
        config: {
          evalCommand: `"${process.execPath}" "${tamperScript}"`,
          artifactPaths: ['app.txt'],
          evalHarnessDir: harnessDir,
          isolateEnv: true,
        },
      });
      const spec = (await srv.handleNextLegSpec({ workerId: 0 })) as { legId: string };
      const committed = (await srv.handleCommitLeg({ legId: spec.legId, costUsd: 0.1 })) as {
        entry: LegLogEntry;
        publishedArtifact: unknown;
      };
      expect(committed.entry.tampered).toBe(true);
      expect(committed.entry.status).toBe('failed');
      expect(committed.publishedArtifact).toBeNull();
    } finally {
      srv.dispose();
    }

    const ws = makeTempDir('fc-p2-env-ws-');
    fs.writeFileSync(path.join(ws, 'app.txt'), 'ok\n', 'utf8');
    const envProbeScript = path.join(dataDir, 'env-probe.mjs');
    fs.writeFileSync(
      envProbeScript,
      'console.log(JSON.stringify({ score: 1, keys: Object.keys(process.env) }));',
      'utf8',
    );
    const savedEnv: Record<string, string | undefined> = {};
    const injected: Record<string, string> = {
      OPENAI_API_KEY: 'sk-fake',
      ANTHROPIC_AUTH_TOKEN: 'ant-fake',
      GEMINI_SECRET: 'gem-fake',
      MY_CUSTOM_CREDENTIAL: 'cred-fake',
      MY_SERVICE_PASSWORD: 'pw-fake',
      NODE_ENV_PROBE: 'keep-me',
    };
    for (const [k, v] of Object.entries(injected)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const isolated = await runIsolatedEval({
        evalCommand: `"${process.execPath}" "${envProbeScript}"`,
        workspaceDir: ws,
        artifactPaths: ['app.txt'],
        isolateEnv: true,
        timeoutMs: 5_000,
      });
      expect(isolated.exitCode).toBe(0);
      const parsed = JSON.parse(isolated.rawOutput.trim()) as { score: number; keys: string[] };
      const keySet = new Set(parsed.keys.map((k) => k.toUpperCase()));
      for (const secretKey of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_SECRET', 'MY_CUSTOM_CREDENTIAL', 'MY_SERVICE_PASSWORD']) {
        expect(keySet.has(secretKey)).toBe(false);
      }
      expect(keySet.has('PATH')).toBe(true);
      expect(keySet.has('NODE_ENV_PROBE')).toBe(true);
      if (process.platform === 'win32') {
        expect(keySet.has('SYSTEMROOT')).toBe(true);
        expect(keySet.has('PATHEXT')).toBe(true);
        expect(keySet.has('COMSPEC')).toBe(true);
        expect(keySet.has('USERPROFILE')).toBe(true);
      } else {
        expect(keySet.has('HOME')).toBe(true);
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('fleet mode, verifySeed, concurrency gate, reservedBudgetUsd, costWarning, plasticityWarning, pruneKeepCount, detectSuspiciousTuningFiles, scheduler outcome.observations, and MCP TOOL_DEFINITIONS', async () => {
    expect(detectSuspiciousTuningFiles(['src/app.ts', 'grid_sweep.py', 'results.tsv', 'auto-tune.sh', 'notes/tuning.md'])).toEqual([
      'auto-tune.sh',
      'grid_sweep.py',
      'notes/tuning.md',
      'results.tsv',
    ]);

    const dataDir = makeTempDir('fc-p2-fleet-');
    const seedDir = makeTempDir('fc-p2-fleet-seed-');
    fs.writeFileSync(path.join(seedDir, 'code.txt'), 'seed-content\n', 'utf8');

    let evalScore = 5;
    const srv = new RelayMcpServerState(dataDir, {
      evalFn: async () => ({ score: evalScore, rawOutput: `SCORE=${evalScore}`, stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
    });
    try {
      const initRes = (await srv.handleInit({
        dataDir,
        seedDir,
        config: {
          evalCommand: 'echo SCORE=5',
          artifactPaths: ['code.txt'],
          direction: 'max',
          mode: 'fleet',
          verifySeed: true,
          concurrency: 1,
          legBudgetUsd: 3,
          globalBudgetUsd: 100,
          maxTotalLegs: 20,
          pruneKeepCount: 2,
          judge: { enabled: false },
        },
      })) as { initialScoreVerified: boolean; seededArtifact: { id: string; score: number } };
      expect(initRes.initialScoreVerified).toBe(true);
      expect(initRes.seededArtifact.score).toBe(5);

      const leg1 = (await srv.handleNextLegSpec({ workerId: 0 })) as {
        legId: string;
        workspaceDir: string;
        parentArtifactId: string | null;
      };
      await expect(srv.handleNextLegSpec({ workerId: 1 })).rejects.toThrow(/concurrency/i);
      const stDuring = srv.handleStatus() as { reservedBudgetUsd: number; plasticityWarning: string | null };
      expect(stDuring.reservedBudgetUsd).toBe(3);
      expect(stDuring.plasticityWarning).toBeNull();

      evalScore = 20;
      fs.writeFileSync(path.join(leg1.workspaceDir, 'code.txt'), 'gen-1\n', 'utf8');
      const commit1 = (await srv.handleCommitLeg({ legId: leg1.legId })) as { costWarning?: string };
      expect(typeof commit1.costWarning).toBe('string');
      expect((srv.handleStatus() as { reservedBudgetUsd: number }).reservedBudgetUsd).toBe(0);

      const leg2 = (await srv.handleNextLegSpec({ workerId: 0 })) as {
        legId: string;
        workspaceDir: string;
        parentArtifactId: string | null;
      };
      expect(leg2.parentArtifactId).toBe(initRes.seededArtifact.id);
      expect(fs.readFileSync(path.join(leg2.workspaceDir, 'code.txt'), 'utf8')).toBe('seed-content\n');
      evalScore = 30;
      await srv.handleCommitLeg({ legId: leg2.legId, costUsd: 0.2 });

      const poolAfterPrune = JSON.parse(fs.readFileSync(getStorePoolPath(dataDir), 'utf8')) as { history: unknown[] };
      expect(poolAfterPrune.history.length).toBeLessThanOrEqual(2);

      for (let i = 0; i < 13; i++) {
        const s = (await srv.handleNextLegSpec({ workerId: 0 })) as { legId: string };
        await srv.handleCommitLeg({ legId: s.legId, costUsd: 0.1 });
      }
      const stHigh = srv.handleStatus() as { totalLegs: number; plasticityWarning: string | null };
      expect(stHigh.totalLegs).toBeGreaterThanOrEqual(15);
      expect(typeof stHigh.plasticityWarning).toBe('string');
    } finally {
      srv.dispose();
    }

    const dirFailSeed = makeTempDir('fc-p2-badseed-');
    const srvBad = new RelayMcpServerState(dirFailSeed, {
      evalFn: async () => ({ score: Number.NaN, rawOutput: '', stderr: 'bad seed', durationMs: 1, exitCode: 2, tampered: false }),
    });
    try {
      await expect(
        srvBad.handleInit({
          dataDir: dirFailSeed,
          seedDir,
          config: { evalCommand: 'echo bad', artifactPaths: ['code.txt'], verifySeed: true },
        }),
      ).rejects.toThrow(/seed verification failed/i);
    } finally {
      srvBad.dispose();
    }

    const schedDir = makeTempDir('fc-p2-sched-obs-');
    const schedStore = new ArtifactStore(getStoreDir(schedDir), 'max', 3, 1);
    storesToCleanup.push(schedStore);
    const schedLogger = new RelayLogger(schedDir);
    const sched = new RelaySwarmScheduler(
      {
        dataDir: schedDir,
        evalCommand: 'echo SCORE=999',
        artifactPaths: ['a.txt'],
        direction: 'max',
        concurrency: 1,
        maxTotalLegs: 1,
        legTimeoutMs: 5_000,
        judge: { ...DEFAULT_JUDGE_CONFIG, enabled: true, minObservations: 3, patienceSteps: 3 },
      },
      schedStore,
      schedLogger,
      {
        evalFn: async () => ({ score: 999, rawOutput: 'SCORE=999', stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
      },
    );
    const schedRes = await sched.runSwarm(async (ctx) => {
      fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'x', 'utf8');
      return {
        costUsd: 0.1,
        observations: [
          { step: 0, score: 1, diffLines: 1, isStructuralChange: false, actionSummary: 'm1' },
          { step: 1, score: 1, diffLines: 1, isStructuralChange: false, actionSummary: 'm2' },
          { step: 2, score: 1, diffLines: 1, isStructuralChange: false, actionSummary: 'm3' },
        ],
      };
    });
    expect(schedRes.legs[0]?.wiped).toBe(true);
    expect(schedRes.legs[0]?.judgeDecision?.verdict).toBe('stall_micro_tuning');
    expect(schedRes.legs[0]?.improved).toBe(false);

    const mcpTmp = makeTempDir('fc-p2-mcp-tools-');
    const procRes = runSync([process.execPath, path.join(PLUGIN_ROOT, 'src', 'mcp-server.ts')], {
      stdin: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
      env: { ...process.env, RELAY_SWARM_DATA_DIR: mcpTmp },
      timeout: 15_000,
    });
    const stdout = procRes.stdout.toString('utf8');
    const msg = JSON.parse(stdout.trim()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, { properties?: Record<string, unknown> }> } }> };
    };
    const byName = new Map(msg.result.tools.map((t) => [t.name, t]));
    expect(byName.size).toBe(9);
    const configProps = Object.keys(byName.get('relay_configure')!.inputSchema.properties);
    for (const field of ['mode', 'evalHarnessDir', 'isolateEnv', 'verifySeed', 'pruneKeepCount', 'judge']) {
      expect(configProps).toContain(field);
    }
    expect(Object.keys(byName.get('relay_next_leg_spec')!.inputSchema.properties)).toContain('ownerConversationId');
    expect(Object.keys(byName.get('relay_commit_leg')!.inputSchema.properties)).toEqual(
      expect.arrayContaining(['legId', 'costUsd', 'rationale', 'peerMessage', 'observations']),
    );
    expect(Object.keys(byName.get('relay_panel')!.inputSchema.properties)).not.toContain('demo');
  }, 45_000);

  test('Round 2 closures: DEFAULT_CONFIG.isolateEnv, buildSanitizedEnv/CLI judge isolation, fleet scheduler seed forking, evalFn AbortSignal on stop, and exact costWarning semantics', async () => {
    // 1. DEFAULT_CONFIG.isolateEnv === true & buildSanitizedEnv / createCliJudgeBackend({ isolateEnv: true })
    expect(DEFAULT_CONFIG.isolateEnv).toBe(true);
    const sanitized = buildSanitizedEnv(
      {
        PATH: process.env.PATH ?? '/usr/bin',
        HOME: '/home/u',
        USERPROFILE: 'C:\\Users\\u',
        SYSTEMROOT: 'C:\\Windows',
        TEMP: 'C:\\Temp',
        TMP: 'C:\\Temp',
        PATHEXT: '.EXE;.CMD',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        NODE_OPTIONS: '--max-old-space-size=512',
        OPENAI_API_KEY: 'sk-secret-1',
        ANTHROPIC_API_KEY: 'sk-ant-secret-2',
        GITHUB_TOKEN: 'ghp_secret_3',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-4',
      },
      { EXPLICIT_SAFE: 'yes' },
    );
    expect(sanitized.EXPLICIT_SAFE).toBe('yes');
    expect(sanitized.PATH).toBe(process.env.PATH ?? '/usr/bin');
    expect(sanitized.NODE_OPTIONS).toBe('--max-old-space-size=512');
    for (const secretKey of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
      expect(sanitized[secretKey]).toBeUndefined();
    }

    const cliDir = makeTempDir('fc-r2-cli-env-');
    const capturedEnvPath = path.join(cliDir, 'env.json');
    const probeScript = path.join(cliDir, 'probe-judge.mjs');
    fs.writeFileSync(
      probeScript,
      [
        "import * as fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(capturedEnvPath)}, JSON.stringify(Object.keys(process.env)), 'utf8');`,
        "console.log(JSON.stringify({ verdict: 'continue', reason: 'env_ok', confidence: 1 }));",
      ].join('\n'),
      'utf8',
    );
    const prevSecret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = ['sk', 'round2', 'should', 'strip'].join('-');
    try {
      const cliJudge = createCliJudgeBackend({
        command: process.execPath,
        args: [probeScript],
        timeoutMs: 5_000,
        isolateEnv: true,
        env: { RELAY_PROBE_MARK: 'present' },
      });
      const res = await cliJudge.evaluate(
        [
          { step: 0, score: 1, diffLines: 10, isStructuralChange: true, actionSummary: 'a' },
          { step: 1, score: 2, diffLines: 10, isStructuralChange: true, actionSummary: 'b' },
          { step: 2, score: 3, diffLines: 10, isStructuralChange: true, actionSummary: 'c' },
        ],
        { ...DEFAULT_JUDGE_CONFIG, enabled: true, minObservations: 3 },
        'max',
      );
      expect(res.reason).toBe('env_ok');
      const childKeys = JSON.parse(fs.readFileSync(capturedEnvPath, 'utf8')) as string[];
      expect(childKeys).not.toContain('OPENAI_API_KEY');
      expect(childKeys).toContain('RELAY_PROBE_MARK');
    } finally {
      if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevSecret;
    }

    // 2. RelaySwarmScheduler mode: 'fleet' always forks from initial seed artifact
    const fleetDir = makeTempDir('fc-r2-fleet-sched-');
    const fleetSeedDir = makeTempDir('fc-r2-fleet-seed-');
    fs.writeFileSync(path.join(fleetSeedDir, 'a.txt'), 'seed-content\n', 'utf8');
    const fleetStore = new ArtifactStore(getStoreDir(fleetDir), 'max', 3, 1);
    storesToCleanup.push(fleetStore);
    const initialSnap = fleetStore.publish({
      legId: 'seed-0',
      workerId: 0,
      parentArtifactId: null,
      score: 1,
      sourceDir: fleetSeedDir,
      artifactPaths: ['a.txt'],
    });
    const fleetLogger = new RelayLogger(fleetDir);
    let fleetEvalScore = 50;
    const seenBaselines: Array<number | null> = [];
    const seenContents: string[] = [];
    const fleetSched = new RelaySwarmScheduler(
      {
        dataDir: fleetDir,
        evalCommand: 'echo SCORE=50',
        artifactPaths: ['a.txt'],
        direction: 'max',
        mode: 'fleet',
        concurrency: 1,
        maxTotalLegs: 2,
        legTimeoutMs: 5_000,
        judge: { ...DEFAULT_JUDGE_CONFIG, enabled: false },
      },
      fleetStore,
      fleetLogger,
      {
        evalFn: async () => {
          const s = fleetEvalScore;
          fleetEvalScore += 50;
          return { score: s, rawOutput: `SCORE=${s}`, stderr: '', durationMs: 1, exitCode: 0, tampered: false };
        },
      },
    );
    const fleetRes = await fleetSched.runSwarm(async (ctx) => {
      seenBaselines.push(ctx.baselineScore);
      seenContents.push(fs.readFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'utf8'));
      fs.writeFileSync(path.join(ctx.workspaceDir, 'a.txt'), `gen-${ctx.legIndex}\n`, 'utf8');
      return { costUsd: 0.1 };
    });
    expect(fleetRes.legs.length).toBe(2);
    expect(seenBaselines).toEqual([1, 1]);
    expect(seenContents).toEqual(['seed-content\n', 'seed-content\n']);
    expect(fleetRes.legs.map((l) => l.parentArtifactId)).toEqual([initialSnap.id, initialSnap.id]);

    // 3. handleCommitLeg passes AbortSignal to evalFn and handleStop() aborts it
    const abortDir = makeTempDir('fc-r2-abort-');
    const abortSeed = makeTempDir('fc-r2-abort-seed-');
    fs.writeFileSync(path.join(abortSeed, 'score.txt'), '1\n', 'utf8');
    let evalStartedResolve!: () => void;
    const evalStarted = new Promise<void>((r) => {
      evalStartedResolve = r;
    });
    let observedSignal: AbortSignal | undefined;
    let abortedDuringEval = false;
    const srvAbort = new RelayMcpServerState(abortDir, {
      evalFn: async (params) => {
        observedSignal = params.signal;
        evalStartedResolve();
        await new Promise<void>((resolve) => {
          if (params.signal?.aborted) {
            abortedDuringEval = true;
            resolve();
            return;
          }
          params.signal?.addEventListener(
            'abort',
            () => {
              abortedDuringEval = true;
              resolve();
            },
            { once: true },
          );
        });
        return { score: 999, rawOutput: 'SCORE=999', stderr: '', durationMs: 5, exitCode: 0, tampered: false };
      },
    });
    try {
      await srvAbort.handleInit({
        dataDir: abortDir,
        seedDir: abortSeed,
        initialScore: 1,
        config: { evalCommand: 'echo SCORE=1', artifactPaths: ['score.txt'], judge: { enabled: false } },
      });
      const spec = (await srvAbort.handleNextLegSpec({ workerId: 0 })) as { legId: string; workspaceDir: string };
      fs.writeFileSync(path.join(spec.workspaceDir, 'score.txt'), '999\n', 'utf8');
      const commitPromise = srvAbort.handleCommitLeg({ legId: spec.legId, costUsd: 0.1 }) as Promise<{
        error?: string;
        promoted?: boolean;
      }>;
      await evalStarted;
      await srvAbort.handleStop({});
      const commitRes = await commitPromise;
      expect(observedSignal).toBeDefined();
      expect(observedSignal?.aborted).toBe(true);
      expect(abortedDuringEval).toBe(true);
      expect(commitRes.promoted).not.toBe(true);
      expect(commitRes.error).toBe('stop_requested');
    } finally {
      srvAbort.dispose();
    }

    // 4. costWarning distinction: omitted costUsd -> "was not reported"; explicit costUsd: 0 -> no warning
    const costDir = makeTempDir('fc-r2-cost-');
    const costSeed = makeTempDir('fc-r2-cost-seed-');
    fs.writeFileSync(path.join(costSeed, 'score.txt'), '1\n', 'utf8');
    const srvCost = new RelayMcpServerState(costDir, {
      evalFn: async () => ({ score: 2, rawOutput: 'SCORE=2', stderr: '', durationMs: 1, exitCode: 0, tampered: false }),
    });
    try {
      await srvCost.handleInit({
        dataDir: costDir,
        seedDir: costSeed,
        initialScore: 1,
        config: { evalCommand: 'echo SCORE=2', artifactPaths: ['score.txt'], judge: { enabled: false } },
      });
      const specOmit = (await srvCost.handleNextLegSpec({ workerId: 0 })) as { legId: string };
      const resOmit = (await srvCost.handleCommitLeg({ legId: specOmit.legId })) as { costWarning?: string };
      expect(resOmit.costWarning).toContain('was not reported');

      const specZero = (await srvCost.handleNextLegSpec({ workerId: 0 })) as { legId: string };
      const resZero = (await srvCost.handleCommitLeg({ legId: specZero.legId, costUsd: 0 })) as {
        costWarning?: string;
      };
      expect(resZero.costWarning).toBeUndefined();
    } finally {
      srvCost.dispose();
    }
  }, 45_000);
});

// ===========================================================================
// Matrix 6 — active-run.json Auto-Discovery PBT, Security Fuzz & Stateful Model
// ===========================================================================
function assertNoTempPointerFiles(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir);
  for (const entry of entries) {
    expect(entry.endsWith('.tmp')).toBe(false);
  }
}

function assertNoStorePollution(defaultDir: string): void {
  expect(fs.existsSync(path.join(defaultDir, 'store'))).toBe(false);
  expect(fs.existsSync(path.join(defaultDir, 'store', 'snapshots'))).toBe(false);
  expect(fs.existsSync(path.join(defaultDir, 'store', ACTIVE_RUN_POINTER_FILENAME))).toBe(false);
}

function flipPathCaseWin32(absPath: string, mask: number[]): string {
  if (process.platform !== 'win32') return absPath;
  let out = '';
  for (let i = 0; i < absPath.length; i++) {
    const ch = absPath[i]!;
    const bit = mask[i % Math.max(1, mask.length)] ?? 0;
    out += bit === 1 ? ch.toUpperCase() : ch.toLowerCase();
  }
  return out;
}

function makeActiveRunInitConfig(dir: string) {
  return {
    dataDir: dir,
    evalCommand: 'echo SCORE=0',
    artifactPaths: ['score.txt'],
    direction: 'max' as const,
    concurrency: 2,
    maxTotalLegs: 5,
    globalBudgetUsd: 10,
    legBudgetUsd: 2,
    judge: { ...DEFAULT_JUDGE_CONFIG, enabled: false },
  };
}

describe('fast-check Matrix 6: active-run.json auto-discovery PBT & stateful model', () => {

  const safeSegmentArb = fc.oneof(
    fc.constantFrom(
      '中文目录',
      '实验 1',
      'relay run',
      '数据_2026',
      '子目录 alpha',
      'nested-dir',
      'run_with space',
    ),
    fc
      .array(
        fc.constantFrom('a', 'b', 'C', '0', '9', '_', '-', ' ', '中', '文', '实', '验'),
        { minLength: 1, maxLength: 10 },
      )
      .map((chars) => chars.join('').trim())
      .filter((s) => s.length > 0 && !s.endsWith('.') && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(s)),
  );

  const trailingSlashArb =
    process.platform === 'win32'
      ? fc.constantFrom('', '/', '\\', '//', '\\\\')
      : fc.constantFrom('', '/', '//');

  test('Round-trip & normalization conservation for writeActiveRunPointer -> readActiveRunPointer -> resolveActiveDataDir', () => {
    fc.assert(
      fc.property(
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 3 }),
        trailingSlashArb,
        fc.option(fc.integer({ min: 1, max: 0x7fffffff }), { nil: undefined }),
        fc.option(
          fc
            .tuple(
              fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/),
              fc.constantFrom('', ' ', '  '),
              fc.constantFrom('', ' ', '  '),
            )
            .map(([id, pre, post]) => `${pre}${id}${post}`),
          { nil: undefined },
        ),
        fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 1, maxLength: 16 }),
        fc.boolean(),
        (segments, trailing, ownerPid, ownerConversationId, caseMask, equivalentToDefault) => {
          const root = makeTempDir('fc-ar-rt-');
          try {
            const defaultDir = path.join(root, 'default data');
            const otherDir = path.join(root, 'other-target');
            fs.mkdirSync(defaultDir, { recursive: true });
            fs.mkdirSync(otherDir, { recursive: true });

            const expectedPointerPath = path.join(path.resolve(defaultDir), ACTIVE_RUN_POINTER_FILENAME);
            expect(getActiveRunPointerPath(defaultDir)).toBe(expectedPointerPath);

            const meta = {
              ...(ownerPid !== undefined ? { ownerPid } : {}),
              ...(ownerConversationId !== undefined ? { ownerConversationId } : {}),
            };

            if (equivalentToDefault) {
              // Seed an unrelated pointer first to prove writing an equivalent path clears it.
              expect(writeActiveRunPointer(defaultDir, otherDir)).toBe(true);
              expect(fs.existsSync(expectedPointerPath)).toBe(true);

              const equivPath = `${flipPathCaseWin32(path.resolve(defaultDir), caseMask)}${trailing}`;
              const wrote = writeActiveRunPointer(defaultDir, equivPath, meta);
              expect(wrote).toBe(false);
              expect(fs.existsSync(expectedPointerPath)).toBe(false);
              assertNoStorePollution(defaultDir);
              assertNoTempPointerFiles(defaultDir);

              const resolvedAfterClear = resolveActiveDataDir(defaultDir);
              expect(resolvedAfterClear.redirected).toBe(false);
              expect(resolvedAfterClear.activeDataDir).toBe(path.resolve(defaultDir));
              expect(resolvedAfterClear.defaultDataDir).toBe(path.resolve(defaultDir));
              expect(resolvedAfterClear.pointer).toBeNull();

              // Also verify externally written self-pointer normalizes to redirected === false.
              const selfPointer = {
                version: 1,
                dataDir: equivPath,
                updatedAt: new Date().toISOString(),
                ownerPid: ownerPid ?? process.pid,
                ...(ownerConversationId ? { ownerConversationId: ownerConversationId.trim() } : {}),
              };
              fs.writeFileSync(expectedPointerPath, JSON.stringify(selfPointer), 'utf8');
              const resolvedSelf = resolveActiveDataDir(defaultDir);
              expect(resolvedSelf.redirected).toBe(false);
              expect(resolvedSelf.activeDataDir).toBe(path.resolve(defaultDir));
              expect(resolvedSelf.defaultDataDir).toBe(path.resolve(defaultDir));
              expect(resolvedSelf.pointer).not.toBeNull();
              assertNoStorePollution(defaultDir);
              assertNoTempPointerFiles(defaultDir);
              return;
            }

            const customDir = path.join(root, 'custom', ...segments);
            fs.mkdirSync(customDir, { recursive: true });
            const customInput = `${customDir}${trailing}`;

            const wrote = writeActiveRunPointer(defaultDir, customInput, meta);
            expect(wrote).toBe(true);
            expect(fs.existsSync(expectedPointerPath)).toBe(true);
            assertNoStorePollution(defaultDir);
            assertNoTempPointerFiles(defaultDir);

            const pointer = readActiveRunPointer(defaultDir);
            expect(pointer).not.toBeNull();
            expect(pointer!.version).toBe(1);
            expect(pointer!.dataDir).toBe(path.resolve(customDir));
            expect(Number.isFinite(Date.parse(pointer!.updatedAt))).toBe(true);
            expect(pointer!.ownerPid).toBe(ownerPid ?? process.pid);
            const expectedConv = ownerConversationId?.trim();
            if (expectedConv) {
              expect(pointer!.ownerConversationId).toBe(expectedConv);
            } else {
              expect(pointer!.ownerConversationId).toBeUndefined();
            }

            const resolved = resolveActiveDataDir(defaultDir);
            expect(resolved.defaultDataDir).toBe(path.resolve(defaultDir));
            expect(resolved.activeDataDir).toBe(path.resolve(customDir));
            expect(resolved.redirected).toBe(true);
            expect(resolved.pointer).toEqual(pointer);
            assertNoStorePollution(defaultDir);
            assertNoTempPointerFiles(defaultDir);

            clearActiveRunPointer(defaultDir);
            expect(fs.existsSync(expectedPointerPath)).toBe(false);
            assertNoStorePollution(defaultDir);
            const afterClear = resolveActiveDataDir(defaultDir);
            expect(afterClear.redirected).toBe(false);
            expect(afterClear.activeDataDir).toBe(path.resolve(defaultDir));
            expect(afterClear.pointer).toBeNull();
          } finally {
            cleanupTempDir(root);
          }
        },
      ),
      fcParams(80),
    );
  }, 30_000);

  test('Security rejection fuzzing & zero chained redirection (A -> B -> C)', () => {
    const baseIso = new Date().toISOString();
    const validBaseDir = process.platform === 'win32' ? 'C:\\relay-fuzz-target' : '/tmp/relay-fuzz-target';

    const malformedPayloadArb = fc.oneof(
      // 1. Random malformed JSON / garbage / empty / whitespace
      fc.oneof(
        fc.constant(''),
        fc.constant('   \r\n\t  '),
        fc.constant('{'),
        fc.constant('{"version":1,"dataDir":'),
        fc.string({ minLength: 1, maxLength: 120 }).filter((s) => {
          try {
            const p = JSON.parse(s);
            return typeof p !== 'object' || p === null || Array.isArray(p) || (p as Record<string, unknown>).version !== 1;
          } catch {
            return true;
          }
        }),
      ),
      // 2. Valid JSON non-objects
      fc.constantFrom('null', '[]', 'true', 'false', '123', '"hello"'),
      // 3. Wrong version
      fc
        .oneof(fc.constant(0), fc.constant(2), fc.constant(-1), fc.constant(1.5), fc.constant('1'), fc.constant(true), fc.constant(null))
        .map((version) => JSON.stringify({ version, dataDir: validBaseDir, updatedAt: baseIso })),
      // 4. Invalid updatedAt
      fc
        .constantFrom('', '   ', 'not-a-date', '2026-99-99T00:00:00Z', 'NaN', null, 123456)
        .map((updatedAt) => JSON.stringify({ version: 1, dataDir: validBaseDir, updatedAt })),
      // 5. Relative paths
      fc
        .constantFrom('.', '..', './run', '../run', 'relative/dir', 'store', 'foo\\bar')
        .map((dataDir) => JSON.stringify({ version: 1, dataDir, updatedAt: baseIso })),
      // 6. Forbidden characters (\0, \r, \n, ;, ,)
      fc
        .constantFrom('\0', '\r', '\n', ';', ',')
        .chain((bad) =>
          safeSegmentArb.map((seg) =>
            JSON.stringify({
              version: 1,
              dataDir: `${validBaseDir}${path.sep}${seg}${bad}tail`,
              updatedAt: baseIso,
            }),
          ),
        ),
      // 7. Unexpanded placeholders (${...}, %VAR%)
      fc
        .constantFrom('${PLUGIN_DATA}', '${HOME}/relay', '%PLUGIN_DATA%', '%TEMP%\\relay', '${foo}')
        .map((ph) =>
          JSON.stringify({
            version: 1,
            dataDir: `${validBaseDir}${path.sep}${ph}`,
            updatedAt: baseIso,
          }),
        ),
      // 8. Leading/trailing whitespace or extra colon in dataDir
      fc
        .constantFrom(` ${validBaseDir}`, `${validBaseDir} `, `${validBaseDir}:extra`)
        .map((dataDir) => JSON.stringify({ version: 1, dataDir, updatedAt: baseIso })),
      // 9. Invalid ownerPid / ownerConversationId
      fc
        .oneof(
          fc.constant({ ownerPid: 0 }),
          fc.constant({ ownerPid: -1 }),
          fc.constant({ ownerPid: 1.5 }),
          fc.constant({ ownerPid: 0x80000000 }),
          fc.constant({ ownerPid: '123' }),
          fc.constant({ ownerPid: null }),
          fc.constant({ ownerConversationId: '' }),
          fc.constant({ ownerConversationId: '   ' }),
          fc.constant({ ownerConversationId: 'a'.repeat(129) }),
          fc.constant({ ownerConversationId: 'bad..id' }),
          fc.constant({ ownerConversationId: 'bad\0id' }),
          fc.constant({ ownerConversationId: 'bad\nid' }),
          fc.constant({ ownerConversationId: 'bad\rid' }),
          fc.constant({ ownerConversationId: 42 }),
          fc.constant({ ownerConversationId: null }),
        )
        .map((extra) => JSON.stringify({ version: 1, dataDir: validBaseDir, updatedAt: baseIso, ...extra })),
      // 10. Oversized payload (> 64 KiB)
      fc.integer({ min: 65 * 1024 + 1, max: 72 * 1024 }).map((targetBytes) => {
        const prefix = JSON.stringify({ version: 1, dataDir: validBaseDir, updatedAt: baseIso, pad: '' });
        const padLen = Math.max(1, targetBytes - prefix.length);
        return JSON.stringify({
          version: 1,
          dataDir: validBaseDir,
          updatedAt: baseIso,
          pad: 'x'.repeat(padLen),
        });
      }),
    );

    fc.assert(
      fc.property(malformedPayloadArb, (rawPayload) => {
        const root = makeTempDir('fc-ar-fuzz-');
        try {
          const defaultDir = path.join(root, 'default');
          fs.mkdirSync(defaultDir, { recursive: true });
          fs.writeFileSync(getActiveRunPointerPath(defaultDir), rawPayload, 'utf8');

          const ptr = readActiveRunPointer(defaultDir);
          expect(ptr).toBeNull();

          const resolved = resolveActiveDataDir(defaultDir);
          expect(resolved.defaultDataDir).toBe(path.resolve(defaultDir));
          expect(resolved.activeDataDir).toBe(path.resolve(defaultDir));
          expect(resolved.redirected).toBe(false);
          expect(resolved.pointer).toBeNull();
        } finally {
          cleanupTempDir(root);
        }
      }),
      fcParams(120),
    );

    // Non-directory targets (regular file), pointer-as-directory, and invalid writeActiveRunPointer chars
    fc.assert(
      fc.property(
        fc.constantFrom('\0', '\r', '\n', ';', ',', '${PLUGIN_DATA}', '%PLUGIN_DATA%'),
        safeSegmentArb,
        (badToken, seg) => {
          const root = makeTempDir('fc-ar-edge-');
          try {
            const defaultDir = path.join(root, 'default');
            const targetFile = path.join(root, `${seg}.txt`);
            fs.mkdirSync(defaultDir, { recursive: true });
            fs.writeFileSync(targetFile, 'not a dir\n', 'utf8');

            // Pointer targeting a regular file falls back safely.
            expect(writeActiveRunPointer(defaultDir, targetFile)).toBe(true);
            expect(readActiveRunPointer(defaultDir)).not.toBeNull();
            const resolvedFile = resolveActiveDataDir(defaultDir);
            expect(resolvedFile.redirected).toBe(false);
            expect(resolvedFile.activeDataDir).toBe(path.resolve(defaultDir));
            expect(resolvedFile.pointer).toBeNull();

            // active-run.json replaced with a directory returns null safely.
            clearActiveRunPointer(defaultDir);
            fs.mkdirSync(getActiveRunPointerPath(defaultDir), { recursive: true });
            expect(readActiveRunPointer(defaultDir)).toBeNull();
            expect(resolveActiveDataDir(defaultDir)).toEqual({
              defaultDataDir: path.resolve(defaultDir),
              activeDataDir: path.resolve(defaultDir),
              redirected: false,
              pointer: null,
            });
            fs.rmSync(getActiveRunPointerPath(defaultDir), { recursive: true, force: true });

            // writeActiveRunPointer refuses forbidden chars / unexpanded placeholders cleanly with no .tmp residue.
            const badAbs = `${path.resolve(root)}${path.sep}${seg}_${badToken}`;
            expect(() => writeActiveRunPointer(defaultDir, badAbs)).toThrow();
            assertNoTempPointerFiles(defaultDir);
            assertNoStorePollution(defaultDir);
          } finally {
            cleanupTempDir(root);
          }
        },
      ),
      fcParams(30),
    );

    // Zero chained redirection: A -> B -> C (with optional cycle C -> A or C -> B)
    fc.assert(
      fc.property(
        safeSegmentArb,
        safeSegmentArb,
        safeSegmentArb,
        fc.constantFrom<'none' | 'cycleA' | 'cycleB'>('none', 'cycleA', 'cycleB'),
        fc.boolean(),
        (segA, segB, segC, cTarget, deleteHopB) => {
          const root = makeTempDir('fc-ar-chain-');
          try {
            const dirA = path.join(root, 'A', segA);
            const dirB = path.join(root, 'B', segB);
            const dirC = path.join(root, 'C', segC);
            fs.mkdirSync(dirA, { recursive: true });
            fs.mkdirSync(dirB, { recursive: true });
            fs.mkdirSync(dirC, { recursive: true });

            if (cTarget === 'cycleA') {
              writeActiveRunPointer(dirC, dirA);
            } else if (cTarget === 'cycleB') {
              writeActiveRunPointer(dirC, dirB);
            }
            writeActiveRunPointer(dirB, dirC);
            const bPointerBefore = fs.readFileSync(getActiveRunPointerPath(dirB), 'utf8');
            writeActiveRunPointer(dirA, dirB);

            const tracker = createDashboardStateTracker({ dataDir: dirA, watchIntervalMs: 0 });
            try {
              const resolved = resolveActiveDataDir(dirA);
              expect(resolved.defaultDataDir).toBe(path.resolve(dirA));
              expect(resolved.activeDataDir).toBe(path.resolve(dirB));
              expect(resolved.activeDataDir).not.toBe(path.resolve(dirC));
              expect(resolved.redirected).toBe(true);
              expect(tracker.getActiveDataDir()).toBe(path.resolve(dirB));
              expect(tracker.isRedirected()).toBe(true);
              expect(fs.readFileSync(getActiveRunPointerPath(dirB), 'utf8')).toBe(bPointerBefore);

              if (deleteHopB) {
                fs.rmSync(dirB, { recursive: true, force: true });
                const afterDelete = resolveActiveDataDir(dirA);
                expect(afterDelete.redirected).toBe(false);
                expect(afterDelete.activeDataDir).toBe(path.resolve(dirA));
                expect(afterDelete.activeDataDir).not.toBe(path.resolve(dirC));
                expect(afterDelete.pointer).toBeNull();
                tracker.refreshIfChanged();
                expect(tracker.getActiveDataDir()).toBe(path.resolve(dirA));
                expect(tracker.isRedirected()).toBe(false);
              }
            } finally {
              tracker.close();
            }
          } finally {
            cleanupTempDir(root);
          }
        },
      ),
      fcParams(40),
    );
  }, 30_000);

  test('Stateful model-based testing: active-run.json lifecycle matches exact reference model', async () => {
    type DirSlot = 'default' | 'customA' | 'customB';
    type CustomSlot = 'customA' | 'customB';
    type DefaultStateKind = 'config' | 'pool' | 'poolBak' | 'legacyPool' | 'jsonl';

    interface ActiveRunModel {
      currentServerDir: DirSlot;
      pointer: { target: CustomSlot; updatedAtMs: number } | { corrupt: true } | null;
      defaultStateMtimeMs: number | null;
      defaultStateIsStrictlyNewer: boolean;
      syntheticFutureFiles: string[];
      dirExists: { customA: boolean; customB: boolean };
    }

    interface ActiveRunReal {
      defaultDir: string;
      customA: string;
      customB: string;
      server: RelayMcpServerState;
      tracker: ReturnType<typeof createDashboardStateTracker>;
    }

    function dirForSlot(r: ActiveRunReal, slot: DirSlot): string {
      if (slot === 'default') return r.defaultDir;
      return slot === 'customA' ? r.customA : r.customB;
    }

    function assertMatchesModel(m: ActiveRunModel, r: ActiveRunReal): void {
      const resolved = resolveActiveDataDir(r.defaultDir);
      assertNoTempPointerFiles(r.defaultDir);
      expect(fs.existsSync(path.join(r.defaultDir, 'store', ACTIVE_RUN_POINTER_FILENAME))).toBe(false);

      if (!m.pointer || 'corrupt' in m.pointer) {
        expect(resolved.redirected).toBe(false);
        expect(resolved.activeDataDir).toBe(path.resolve(r.defaultDir));
        expect(resolved.pointer).toBeNull();
      } else {
        const target = m.pointer.target;
        const targetDir = dirForSlot(r, target);
        if (!m.dirExists[target]) {
          expect(resolved.redirected).toBe(false);
          expect(resolved.activeDataDir).toBe(path.resolve(r.defaultDir));
          expect(resolved.pointer).toBeNull();
        } else if (m.defaultStateIsStrictlyNewer) {
          expect(resolved.redirected).toBe(false);
          expect(resolved.activeDataDir).toBe(path.resolve(r.defaultDir));
          expect(resolved.pointer).not.toBeNull();
        } else {
          expect(resolved.redirected).toBe(true);
          expect(resolved.activeDataDir).toBe(path.resolve(targetDir));
          expect(resolved.pointer?.dataDir).toBe(path.resolve(targetDir));
        }
      }

      r.tracker.refreshIfChanged();
      expect(r.tracker.getActiveDataDir()).toBe(resolved.activeDataDir);
      expect(r.tracker.isRedirected()).toBe(resolved.redirected);
    }

    function shiftSyntheticFutureFilesBefore(m: ActiveRunModel, realNowMs: number): void {
      let maxRemaining: number | null = null;
      for (const filePath of m.syntheticFutureFiles) {
        if (!fs.existsSync(filePath)) continue;
        const mtime = fs.statSync(filePath).mtimeMs;
        if (mtime > realNowMs) {
          const earlierSec = (realNowMs - 1000) / 1000;
          fs.utimesSync(filePath, earlierSec, earlierSec);
          const shifted = fs.statSync(filePath).mtimeMs;
          maxRemaining = maxRemaining === null ? shifted : Math.max(maxRemaining, shifted);
        } else {
          maxRemaining = maxRemaining === null ? mtime : Math.max(maxRemaining, mtime);
        }
      }
      if (m.syntheticFutureFiles.length > 0 && m.defaultStateMtimeMs !== null && m.defaultStateMtimeMs > realNowMs) {
        m.defaultStateMtimeMs = maxRemaining;
      }
      m.syntheticFutureFiles = [];
    }

    class InitCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      private readonly slot: DirSlot;
      constructor(slot: DirSlot) {
        this.slot = slot;
      }
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        // Only rewind files previously pushed into the synthetic future by
        // touchDefaultStateLater; real mtimes from init(default) are untouched.
        shiftSyntheticFutureFilesBefore(m, Date.now());
        const targetDir = dirForSlot(r, this.slot);
        await r.server.handleInit({
          dataDir: this.slot === 'default' ? undefined : targetDir,
          config: makeActiveRunInitConfig(targetDir),
        });
        m.currentServerDir = this.slot;

        if (this.slot === 'default') {
          m.pointer = null;
          m.defaultStateIsStrictlyNewer = true;
          const cfgPath = path.join(r.defaultDir, 'config.json');
          if (fs.existsSync(cfgPath)) {
            const mtime = fs.statSync(cfgPath).mtimeMs;
            m.defaultStateMtimeMs = m.defaultStateMtimeMs === null ? mtime : Math.max(m.defaultStateMtimeMs, mtime);
          }
          expect(fs.existsSync(getActiveRunPointerPath(r.defaultDir))).toBe(false);
        } else {
          m.dirExists[this.slot] = true;
          m.defaultStateIsStrictlyNewer = false;
          const ptr = readActiveRunPointer(r.defaultDir);
          expect(ptr).not.toBeNull();
          expect(ptr!.dataDir).toBe(path.resolve(targetDir));
          const updatedAtMs = Date.parse(ptr!.updatedAt);
          m.pointer = { target: this.slot, updatedAtMs };
        }
        assertMatchesModel(m, r);
      }
      toString(): string {
        return `init(${this.slot})`;
      }
    }

    class StopCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        const pointerPath = getActiveRunPointerPath(r.defaultDir);
        const beforeExists = fs.existsSync(pointerPath);
        const beforeBytes = beforeExists ? fs.readFileSync(pointerPath) : null;

        r.server.handleStop({ reason: 'fc_model_stop' });
        if (m.currentServerDir === 'customA') m.dirExists.customA = true;
        if (m.currentServerDir === 'customB') m.dirExists.customB = true;

        const afterExists = fs.existsSync(pointerPath);
        expect(afterExists).toBe(beforeExists);
        if (beforeBytes !== null) {
          expect(fs.readFileSync(pointerPath)).toEqual(beforeBytes);
        }
        assertMatchesModel(m, r);
      }
      toString(): string {
        return 'stop';
      }
    }

    class TouchDefaultStateLaterCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      private readonly kind: DefaultStateKind;
      constructor(kind: DefaultStateKind) {
        this.kind = kind;
      }
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        let targetFile: string;
        let content: string;
        if (this.kind === 'config') {
          targetFile = path.join(r.defaultDir, 'config.json');
          content = `${JSON.stringify(makeActiveRunInitConfig(r.defaultDir), null, 2)}\n`;
        } else if (this.kind === 'pool') {
          targetFile = getStorePoolPath(r.defaultDir);
          content = '{"direction":"max","topK":3,"bestArtifactId":null,"topKIds":[],"history":[]}\n';
        } else if (this.kind === 'poolBak') {
          targetFile = getStorePoolBackupPath(r.defaultDir);
          content = '{"direction":"max","topK":3,"bestArtifactId":null,"topKIds":[],"history":[]}\n';
        } else if (this.kind === 'legacyPool') {
          targetFile = path.join(r.defaultDir, 'pool.json');
          content = '{"direction":"max","topK":3,"bestArtifactId":null,"topKIds":[],"history":[]}\n';
        } else {
          targetFile = path.join(r.defaultDir, 'logs', 'run.jsonl');
          content = `${JSON.stringify(makeLogEntry({ legId: 'touch-0', finalScore: 1 }))}\n`;
        }

        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        fs.writeFileSync(targetFile, content, 'utf8');

        const baseMs = Math.max(
          Date.now(),
          m.defaultStateMtimeMs ?? 0,
          m.pointer && !('corrupt' in m.pointer) ? m.pointer.updatedAtMs : 0,
        );
        const futureMs = baseMs + 5_000;
        fs.utimesSync(targetFile, futureMs / 1000, futureMs / 1000);
        if (!m.syntheticFutureFiles.includes(targetFile)) m.syntheticFutureFiles.push(targetFile);
        m.defaultStateMtimeMs = futureMs;
        m.defaultStateIsStrictlyNewer = true;

        assertMatchesModel(m, r);
      }
      toString(): string {
        return `touchDefaultStateLater(${this.kind})`;
      }
    }

    class DeleteCustomDirCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      private readonly target: CustomSlot;
      constructor(target: CustomSlot) {
        this.target = target;
      }
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        const dir = dirForSlot(r, this.target);
        fs.rmSync(dir, { recursive: true, force: true });
        m.dirExists[this.target] = false;
        assertMatchesModel(m, r);
      }
      toString(): string {
        return `deleteCustomDir(${this.target})`;
      }
    }

    class RestoreCustomDirCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      private readonly target: CustomSlot;
      constructor(target: CustomSlot) {
        this.target = target;
      }
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        const dir = dirForSlot(r, this.target);
        fs.mkdirSync(dir, { recursive: true });
        m.dirExists[this.target] = true;
        assertMatchesModel(m, r);
      }
      toString(): string {
        return `restoreCustomDir(${this.target})`;
      }
    }

    class WriteCorruptPointerCommand implements fc.AsyncCommand<ActiveRunModel, ActiveRunReal> {
      private readonly raw: string;
      constructor(raw: string) {
        this.raw = raw;
      }
      check(): boolean {
        return true;
      }
      async run(m: ActiveRunModel, r: ActiveRunReal): Promise<void> {
        fs.writeFileSync(getActiveRunPointerPath(r.defaultDir), this.raw, 'utf8');
        m.pointer = { corrupt: true };
        assertMatchesModel(m, r);
      }
      toString(): string {
        return 'writeCorruptPointer';
      }
    }

    const commandArb = fc.commands(
      [
        fc.constantFrom<DirSlot>('default', 'customA', 'customB').map((slot) => new InitCommand(slot)),
        fc.constant(new StopCommand()),
        fc
          .constantFrom<DefaultStateKind>('config', 'pool', 'poolBak', 'legacyPool', 'jsonl')
          .map((kind) => new TouchDefaultStateLaterCommand(kind)),
        fc.constantFrom<CustomSlot>('customA', 'customB').map((target) => new DeleteCustomDirCommand(target)),
        fc.constantFrom<CustomSlot>('customA', 'customB').map((target) => new RestoreCustomDirCommand(target)),
        fc
          .constantFrom(
            '{broken json',
            JSON.stringify({ version: 2, dataDir: '/tmp/x', updatedAt: new Date().toISOString() }),
            JSON.stringify({ version: 1, dataDir: 'relative/path', updatedAt: new Date().toISOString() }),
            JSON.stringify({ version: 1, dataDir: '${PLUGIN_DATA}', updatedAt: new Date().toISOString() }),
          )
          .map((raw) => new WriteCorruptPointerCommand(raw)),
      ],
      { maxCommands: 16 },
    );

    await fc.assert(
      fc.asyncProperty(commandArb, async (cmds) => {
        const root = makeTempDir('fc-ar-model-');
        const defaultDir = path.join(root, 'default');
        const customA = path.join(root, 'custom A 中文');
        const customB = path.join(root, 'custom B');
        fs.mkdirSync(defaultDir, { recursive: true });
        fs.mkdirSync(customA, { recursive: true });
        fs.mkdirSync(customB, { recursive: true });

        const server = new RelayMcpServerState(defaultDir, {
          evalFn: async () => ({
            score: 1,
            rawOutput: 'SCORE=1',
            stderr: '',
            durationMs: 1,
            exitCode: 0,
            tampered: false,
          }),
        });
        const tracker = createDashboardStateTracker({ dataDir: defaultDir, watchIntervalMs: 0 });
        try {
          const model: ActiveRunModel = {
            currentServerDir: 'default',
            pointer: null,
            defaultStateMtimeMs: null,
            defaultStateIsStrictlyNewer: false,
            syntheticFutureFiles: [],
            dirExists: { customA: true, customB: true },
          };
          const real: ActiveRunReal = { defaultDir, customA, customB, server, tracker };
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        } finally {
          tracker.close();
          server.dispose();
          cleanupTempDir(root);
        }
      }),
      fcParams(35),
    );
  }, 45_000);

  test('Same-millisecond sub-ms NTFS mtime race: prior default writes never shadow newer active-run pointer', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'config.json' | 'store/pool.json' | 'logs/run.jsonl'>(
          'config.json',
          'store/pool.json',
          'logs/run.jsonl',
        ),
        fc.integer({ min: 1, max: 5 }),
        (relPath, writeCount) => {
          const root = makeTempDir('fc-ar-subms-');
          try {
            const defaultDir = path.join(root, 'default');
            const customDir = path.join(root, 'custom');
            fs.mkdirSync(defaultDir, { recursive: true });
            fs.mkdirSync(customDir, { recursive: true });

            const targetFile = path.join(defaultDir, ...relPath.split('/'));
            fs.mkdirSync(path.dirname(targetFile), { recursive: true });

            let content: string;
            if (relPath === 'config.json') {
              content = `${JSON.stringify(makeActiveRunInitConfig(defaultDir), null, 2)}\n`;
            } else if (relPath === 'store/pool.json') {
              content = '{"direction":"max","topK":3,"bestArtifactId":null,"topKIds":[],"history":[]}\n';
            } else {
              content = `${JSON.stringify(makeLogEntry({ legId: 'subms-0', finalScore: 1 }))}\n`;
            }

            for (let i = 0; i < writeCount; i++) {
              fs.writeFileSync(targetFile, content, 'utf8');
            }
            expect(writeActiveRunPointer(defaultDir, customDir)).toBe(true);

            const resolved = resolveActiveDataDir(defaultDir);
            expect(resolved.redirected).toBe(true);
            expect(resolved.activeDataDir).toBe(path.resolve(customDir));
          } finally {
            cleanupTempDir(root);
          }
        },
      ),
      fcParams(60),
    );
  }, 30_000);
});
