import { afterEach, describe, expect, test } from './test-compat.ts';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildContrastiveHandoffBrief,
  compareNegativeAttempts,
  DEFAULT_MAX_BRIEF_CHARS,
  DEFAULT_MAX_NEGATIVE_ENTRIES,
  DEFAULT_MAX_SUMMARY_CHARS,
  NegativeLedger,
  sanitizeNegativeSummary,
  type NegativeAttemptEntry,
  type RephasingRole,
  type TemperatureTier,
} from '../src/contrastive-handoff.ts';
import type { TargetAssignment } from '../src/types.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-swarm-contrastive-'));
  tempDirs.push(dir);
  return dir;
}

function makeTarget(overrides: Partial<TargetAssignment> = {}): TargetAssignment {
  return {
    workerId: 1,
    legIndex: 4,
    baselineScore: 10.5,
    targetScore: 8.2,
    aggressiveness: 0.75,
    profile: 'aggressive',
    direction: 'min',
    theoreticalOptimum: 5.0,
    rationale: 'Push latency down via structural optimization',
    ...overrides,
  };
}

function makeEntry(
  overrides: Partial<NegativeAttemptEntry> = {},
): NegativeAttemptEntry {
  return {
    legId: 'leg-1',
    parentArtifactId: 'snap-1',
    deltaScore: -1.2,
    outcome: 'regressed',
    shortDiffSummary: 'Replaced batched scan with per-item loop.',
    createdAt: '2026-12-24T01:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('sanitizeNegativeSummary', () => {
  test('hard-truncates overlong summaries to default <= 160 chars', () => {
    const longText = `Switched cache policy to unindexed scan ${'segment '.repeat(40)}`;
    const sanitized = sanitizeNegativeSummary(longText);
    expect(sanitized.length).toBeLessThanOrEqual(DEFAULT_MAX_SUMMARY_CHARS);
    expect(sanitized.endsWith('...')).toBe(true);
  });

  test('respects custom smaller maxChars limit and caps above 160', () => {
    const text = 'Unrolled inner kernel loop with stride 16 and disabled prefetch.';
    expect(sanitizeNegativeSummary(text, 32).length).toBeLessThanOrEqual(32);

    const veryLong = 'A'.repeat(400);
    expect(sanitizeNegativeSummary(veryLong, 500).length).toBeLessThanOrEqual(
      DEFAULT_MAX_SUMMARY_CHARS,
    );
  });

  test('filters chat logs, fenced code blocks, tuning script paths, and narrative prose', () => {
    const polluted = [
      'User: Please try lowering the batch size and explain why.',
      'Assistant: I tried changing the loop because I believed it would be faster.',
      '```bash',
      'python3 /working_dir/tmp/tune_grid.py --lr 0.01',
      '```',
      'System: tool output omitted.',
      'Ran scripts/sweep_hyper.sh and ./tune_kernel.py.',
      'Switched matrix tile from 64x64 to 16x16; L2 miss rate spiked.',
      'Unfortunately, due to overhead it regressed. 我觉得原本以为会更快，抱歉。',
    ].join('\n');

    const sanitized = sanitizeNegativeSummary(polluted);
    expect(sanitized).toContain('Switched matrix tile from 64x64 to 16x16');
    expect(sanitized).not.toContain('User:');
    expect(sanitized).not.toContain('Assistant:');
    expect(sanitized).not.toContain('System:');
    expect(sanitized).not.toContain('tune_grid.py');
    expect(sanitized).not.toContain('sweep_hyper.sh');
    expect(sanitized).not.toContain('tune_kernel.py');
    expect(sanitized).not.toContain('I believed');
    expect(sanitized).not.toContain('Unfortunately');
    expect(sanitized).not.toContain('原本以为');
    expect(sanitized.length).toBeLessThanOrEqual(DEFAULT_MAX_SUMMARY_CHARS);
  });

  test('returns clean fallback when entire summary is filtered out', () => {
    const onlyNoise = [
      'User: hello',
      'Assistant: I tried this because I thought it might work.',
      '/tmp/auto_tune.py',
    ].join('\n');
    const sanitized = sanitizeNegativeSummary(onlyNoise);
    expect(sanitized).toBe('[filtered: non-objective summary]');
  });
});

describe('NegativeLedger', () => {
  test('sorts by severity (tampered first, most negative delta first) and truncates to maxEntries', () => {
    const ledger = new NegativeLedger();
    expect(ledger.maxEntries).toBe(DEFAULT_MAX_NEGATIVE_ENTRIES);

    ledger.recordMany([
      makeEntry({ legId: 'l1', deltaScore: -0.4, outcome: 'regressed', shortDiffSummary: 'Minor regression A' }),
      makeEntry({ legId: 'l2', deltaScore: -5.8, outcome: 'regressed', shortDiffSummary: 'Severe regression B' }),
      makeEntry({ legId: 'l3', deltaScore: -2.1, outcome: 'regressed', shortDiffSummary: 'Moderate regression C' }),
      makeEntry({ legId: 'l4', deltaScore: 0, outcome: 'failed', shortDiffSummary: 'Build failed with missing export' }),
      makeEntry({ legId: 'l5', deltaScore: 0, outcome: 'timed_out', shortDiffSummary: 'Eval timed out after 30s' }),
      makeEntry({ legId: 'l6', deltaScore: -0.1, outcome: 'tampered', shortDiffSummary: 'Modified read-only eval harness' }),
      makeEntry({ legId: 'l7', deltaScore: -3.5, outcome: 'regressed', shortDiffSummary: 'Heavy regression D' }),
    ]);

    const entries = ledger.getEntries();
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.legId)).toEqual(['l6', 'l2', 'l7', 'l3', 'l1']);
    expect(compareNegativeAttempts(entries[0]!, entries[1]!)).toBeLessThan(0);
  });

  test('deduplicates repeated attempts by legId and normalized signature', () => {
    const ledger = new NegativeLedger({ maxEntries: 5 });

    ledger.record(
      makeEntry({
        legId: 'leg-a',
        parentArtifactId: 'snap-1',
        deltaScore: -1.0,
        shortDiffSummary: 'Inline sort replaced merge sort.',
      }),
    );
    ledger.record(
      makeEntry({
        legId: 'leg-b',
        parentArtifactId: 'snap-1',
        deltaScore: -2.4,
        shortDiffSummary: '  inline sort replaced merge sort! ',
      }),
    );
    // Same legId as the retained entry ('leg-b') with worse score replaces it.
    ledger.record(
      makeEntry({
        legId: 'leg-b',
        parentArtifactId: 'snap-1',
        deltaScore: -3.2,
        shortDiffSummary: 'Inline sort replaced merge sort with recursion.',
        createdAt: '2026-12-24T02:00:00.000Z',
      }),
    );

    const entries = ledger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.legId).toBe('leg-b');
    expect(entries[0]?.deltaScore).toBe(-3.2);
  });

  test('persists to JSONL, reloads automatically, and tolerates corrupted lines', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'nested', 'negative-ledger.jsonl');

    const writer = new NegativeLedger({ filePath, maxEntries: 3 });
    writer.record(
      makeEntry({
        legId: 'leg-10',
        deltaScore: -4.2,
        outcome: 'regressed',
        shortDiffSummary: 'Disabled cache line alignment.',
      }),
    );
    writer.record(
      makeEntry({
        legId: 'leg-11',
        deltaScore: 0,
        outcome: 'failed',
        shortDiffSummary: 'Segfault in worker loop.',
      }),
    );

    // Inject blank, malformed JSON, wrong schema, and invalid outcome lines.
    const existing = readFileSync(filePath, 'utf8');
    writeFileSync(
      filePath,
      [
        existing.trim(),
        '',
        '{not valid json',
        '{"legId":"bad","outcome":"unknown","parentArtifactId":"p","deltaScore":-1,"shortDiffSummary":"x","createdAt":"t"}',
        '{"legId":123,"outcome":"failed"}',
        JSON.stringify({
          legId: 'leg-12',
          parentArtifactId: 'snap-1',
          deltaScore: -10.0,
          outcome: 'regressed',
          shortDiffSummary: 'User: hi\nAllocated giant buffer per call.',
          createdAt: '2026-12-24T03:00:00.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    const reader = new NegativeLedger({ filePath, maxEntries: 3 });
    const loaded = reader.getEntries();
    expect(loaded).toHaveLength(3);
    expect(loaded.map((e) => e.legId)).toEqual(['leg-12', 'leg-10', 'leg-11']);
    expect(loaded[0]?.shortDiffSummary).toBe('Allocated giant buffer per call');

    reader.clear();
    expect(reader.getEntries()).toHaveLength(0);
    expect(readFileSync(filePath, 'utf8')).toBe('');
  });
});

describe('buildContrastiveHandoffBrief', () => {
  test('combines clean artifacts, target, rephasing, temperature, and negative ledger', () => {
    const ledger = new NegativeLedger();
    ledger.record(
      makeEntry({
        legId: 'leg-9',
        deltaScore: -3.1,
        outcome: 'regressed',
        shortDiffSummary: 'Swapped ring buffer for array shift.',
      }),
    );

    const brief = buildContrastiveHandoffBrief({
      artifactPaths: ['src/kernel.ts', 'src/scheduler.ts'],
      parentArtifactId: 'snap-42',
      parentArtifactDir: '/snapshots/snap-42',
      target: makeTarget({ baselineScore: 10.5, targetScore: 8.2, aggressiveness: 0.75 }),
      rephasingRole: 'inverted',
      temperatureTier: 'hot',
      negativeLedger: ledger,
    });

    expect(brief).toContain('snap-42');
    expect(brief).toContain('/snapshots/snap-42');
    expect(brief).toContain('src/kernel.ts');
    expect(brief).toContain('src/scheduler.ts');
    expect(brief).toContain('minimize (aggressive)');
    expect(brief).toContain('baseline=10.5');
    expect(brief).toContain('target=8.2');
    expect(brief).toContain('aggressiveness=0.75');
    expect(brief).toContain('REPHASING [inverted]');
    expect(brief).toContain('TEMPERATURE [hot]');
    expect(brief).toContain('已证伪的负收益改动，避免重复踩坑');
    expect(brief).toContain('Swapped ring buffer for array shift');
    expect(brief.length).toBeLessThanOrEqual(DEFAULT_MAX_BRIEF_CHARS);
  });

  test('produces distinct directives for every rephasing role and temperature tier', () => {
    const roles: RephasingRole[] = [
      'best',
      'original',
      'inverted',
      'crossover',
      'walk',
    ];
    const roleBriefs = new Set(
      roles.map((rephasingRole) =>
        buildContrastiveHandoffBrief({
          artifactPaths: ['src/core.ts'],
          target: makeTarget(),
          rephasingRole,
          temperatureTier: 'warm',
        }),
      ),
    );
    expect(roleBriefs.size).toBe(roles.length);

    const tiers: TemperatureTier[] = ['cold', 'warm', 'hot'];
    const tierBriefs = new Set(
      tiers.map((temperatureTier) =>
        buildContrastiveHandoffBrief({
          artifactPaths: ['src/core.ts'],
          target: makeTarget(),
          rephasingRole: 'best',
          temperatureTier,
        }),
      ),
    );
    expect(tierBriefs.size).toBe(tiers.length);
  });

  test('enforces hard maxBriefChars ceiling even with many artifacts and negative entries', () => {
    const manyArtifacts = Array.from(
      { length: 40 },
      (_, i) => `packages/module-${i}/deep/path/artifact-${i}.ts`,
    );
    const manyNegatives = Array.from({ length: 20 }, (_, i) =>
      makeEntry({
        legId: `neg-${i}`,
        deltaScore: -(i + 1),
        shortDiffSummary: `Attempt ${i} altered kernel layout and degraded throughput ${'x'.repeat(200)}`,
      }),
    );

    const defaultBrief = buildContrastiveHandoffBrief({
      artifactPaths: manyArtifacts,
      target: makeTarget(),
      negativeAttempts: manyNegatives,
      maxNegativeEntries: 15,
    });
    expect(defaultBrief.length).toBeLessThanOrEqual(DEFAULT_MAX_BRIEF_CHARS);

    const compactBrief = buildContrastiveHandoffBrief({
      artifactPaths: manyArtifacts,
      target: makeTarget(),
      negativeAttempts: manyNegatives,
      maxBriefChars: 420,
    });
    expect(compactBrief.length).toBeLessThanOrEqual(420);
    expect(compactBrief).toContain('CLEANROOM HANDOFF');
    expect(compactBrief).toContain('TARGET:');
  });

  test('omits negative ledger section cleanly when there are no negative attempts', () => {
    const brief = buildContrastiveHandoffBrief({
      artifactPaths: ['src/algo.ts'],
      target: makeTarget({ direction: 'max', baselineScore: 100, targetScore: 120 }),
      rephasingRole: 'crossover',
      temperatureTier: 'cold',
    });

    expect(brief).toContain('maximize');
    expect(brief).toContain('REPHASING [crossover]');
    expect(brief).toContain('TEMPERATURE [cold]');
    expect(brief).not.toContain('已证伪的负收益改动，避免重复踩坑');
  });
});
