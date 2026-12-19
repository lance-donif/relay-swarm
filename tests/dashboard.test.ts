import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  BEE_PALETTES,
  WORKER_PALETTES,
  escapeSvgAttr,
  pickPaletteForWorker,
  renderAllBeesClusterSvg,
  renderBeeSvg,
  type BeePalette,
  type BeeStatus,
} from '../src/bee-avatars.ts';
import {
  buildSnapshotFromState,
  createDemoSnapshot,
  type DashboardSnapshot,
  type LogEntry,
} from '../src/dashboard-types.ts';
import {
  escapeHtml,
  escapeJsonForScript,
  renderDashboardHtml,
} from '../src/dashboard.ts';
import {
  readSnapshotFromDataDir,
  startDashboardServer,
  writeDashboardHtmlFile,
} from '../src/dashboard-server.ts';

const ALL_PALETTES: readonly BeePalette[] = [
  'coordinator',
  'cyan',
  'magenta',
  'coral',
  'emerald',
  'indigo',
  'judge',
];

const ALL_STATUSES: readonly BeeStatus[] = [
  'idle',
  'running',
  'done',
  'needs_you',
  'wiped',
];

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMinimalLog(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    legId: 'leg-001',
    legIndex: 1,
    workerId: 0,
    startedAt: '2026-12-19T00:00:00.000Z',
    finishedAt: '2026-12-19T00:00:10.000Z',
    durationMs: 1000,
    parentArtifactId: null,
    backtracked: false,
    target: {
      workerId: 0,
      legIndex: 1,
      baselineScore: 10,
      targetScore: 12,
      aggressiveness: 0.5,
      profile: 'balanced',
      direction: 'max',
      rationale: 'baseline test',
    },
    evalResult: null,
    finalScore: 12,
    improved: true,
    publishedArtifactId: 'art_001',
    wiped: false,
    tampered: false,
    status: 'completed',
    costUsd: 0.05,
    peerChatEnabled: false,
    ...overrides,
  } as LogEntry;
}

describe('bee-avatars.ts', () => {
  test('all 7 palettes render valid crispEdges SVGs with hex tile and all 5 status dots', () => {
    expect(Object.keys(BEE_PALETTES).sort()).toEqual([...ALL_PALETTES].sort());

    for (const palette of ALL_PALETTES) {
      const plain = renderBeeSvg(palette);
      expect(plain.startsWith('<svg ')).toBe(true);
      expect(plain.endsWith('</svg>')).toBe(true);
      expect(plain).toContain('shape-rendering="crispEdges"');
      expect(plain).toContain('width="48" height="48"');
      expect(plain).toContain('<rect ');

      const hex = renderBeeSvg(palette, { withHexTile: true });
      expect(hex.startsWith('<svg ')).toBe(true);
      expect(hex.endsWith('</svg>')).toBe(true);
      expect(hex).toContain('<polygon ');
      expect(hex).toContain('shape-rendering="crispEdges"');

      for (const status of ALL_STATUSES) {
        const withStatus = renderBeeSvg(palette, { withHexTile: true, status });
        expect(withStatus.startsWith('<svg ')).toBe(true);
        expect(withStatus.endsWith('</svg>')).toBe(true);
        expect(withStatus).toContain('<circle ');
        expect(withStatus).toContain('shape-rendering="crispEdges"');
        if (status === 'wiped') {
          expect(withStatus).toContain('opacity="0.52"');
        }
      }
    }
  });

  test('renderAllBeesClusterSvg renders valid SVG with 4 mini bees and clamps size', () => {
    const svg = renderAllBeesClusterSvg(64);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('width="64" height="64"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    const groupMatches = svg.match(/<g shape-rendering="crispEdges"/g) ?? [];
    expect(groupMatches.length).toBe(4);

    expect(renderAllBeesClusterSvg(Number.NaN)).toContain('width="48" height="48"');
    expect(renderAllBeesClusterSvg(-5)).toContain('width="12" height="12"');
    expect(renderAllBeesClusterSvg(99999)).toContain('width="1024" height="1024"');
  });

  test('renderBeeSvg clamps NaN, negative, and huge sizes', () => {
    expect(renderBeeSvg('cyan', { size: Number.NaN })).toContain('width="48" height="48"');
    expect(renderBeeSvg('cyan', { size: -5 })).toContain('width="12" height="12"');
    expect(renderBeeSvg('cyan', { size: 99999 })).toContain('width="1024" height="1024"');
  });

  test('pickPaletteForWorker is deterministic and respects reserved mappings', () => {
    expect(pickPaletteForWorker('coordinator')).toBe('coordinator');
    expect(pickPaletteForWorker('@Coordinator')).toBe('coordinator');
    expect(pickPaletteForWorker('store')).toBe('coordinator');
    expect(pickPaletteForWorker('  STORE ')).toBe('coordinator');
    expect(pickPaletteForWorker('stall-judge')).toBe('judge');
    expect(pickPaletteForWorker('@STALL-JUDGE')).toBe('judge');

    for (let i = 0; i < 40; i += 1) {
      const id = `worker-${i}`;
      const p1 = pickPaletteForWorker(id);
      const p2 = pickPaletteForWorker(`@${id.toUpperCase()}`);
      expect(p1).toBe(p2);
      expect(WORKER_PALETTES).toContain(p1);
    }
  });

  test('escapeSvgAttr escapes all XML attribute metacharacters', () => {
    expect(escapeSvgAttr(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });
});

describe('dashboard-types.ts', () => {
  test('createDemoSnapshot satisfies structure invariants with real inline SVGs', () => {
    const snap = createDemoSnapshot();
    expect(snap.title.length).toBeGreaterThan(0);
    expect(snap.goal.length).toBeGreaterThan(0);
    expect(snap.members.length).toBeGreaterThan(0);
    expect(snap.threads.length).toBeGreaterThan(0);
    expect(snap.posts.length).toBeGreaterThan(0);
    expect(snap.edges.length).toBeGreaterThan(0);
    expect(snap.alerts.length).toBeGreaterThan(0);

    expect(snap.allBeesSvg).toContain('<svg ');
    expect(snap.allBeesSvg).toContain('</svg>');
    expect(snap.coordinatorSvg).toContain('<svg ');
    expect(snap.coordinatorSvg).toContain('</svg>');

    for (const member of snap.members) {
      expect(member.avatarSvg).toContain('<svg ');
      expect(member.avatarSvg).toContain('</svg>');
      expect(member.avatarSvg).toContain('shape-rendering="crispEdges"');
    }
  });

  test('buildSnapshotFromState handles empty, partial, and adversarial inputs safely', () => {
    const empty = buildSnapshotFromState({});
    expect(empty.totalLegs).toBe(0);
    expect(empty.members.length).toBeGreaterThanOrEqual(2);
    expect(empty.posts).toEqual([]);
    expect(empty.edges).toEqual([]);
    expect(empty.alerts).toEqual([]);
    expect(Number.isFinite(empty.metrics.medianDurationMs)).toBe(true);
    expect(Number.isFinite(empty.metrics.totalCostUsd)).toBe(true);

    const adversarial = buildSnapshotFromState({
      title: 'Adv <test> & "chars"',
      goal: 'Survive </script> & NaN',
      pool: {
        direction: 'min',
        history: [
          {
            id: 'art_bad',
            workerId: Number.NaN,
            score: Number.NaN,
            createdAt: 'not-a-date',
            parentId: null,
            architectureTag: 'bad',
            path: '/tmp/bad',
          } as never,
        ],
      },
      logs: [
        makeMinimalLog({
          legId: 'adv-1',
          legIndex: Number.NaN,
          workerId: 0,
          durationMs: -500,
          costUsd: Number.NaN,
          finalScore: Number.NaN,
          startedAt: 'bad-ts',
          finishedAt: 'bad-ts',
          improved: false,
          wiped: true,
          tampered: true,
          status: 'failed',
          target: {
            workerId: 0,
            legIndex: 1,
            baselineScore: undefined as unknown as number,
            targetScore: 15,
            aggressiveness: 0.9,
            profile: 'moonshot',
            direction: 'min',
            rationale: 'Test <script>alert(1)</script>',
          },
          judgeDecision: {
            verdict: 'stall_micro_tuning',
            reason: 'Found </script> in `code` block',
            confidence: 0.9,
            shouldWipe: true,
          } as never,
        }),
        makeMinimalLog({
          legId: 'adv-2',
          legIndex: 2,
          workerId: 1,
          durationMs: Number.NaN,
          costUsd: Number.POSITIVE_INFINITY,
          finalScore: undefined as unknown as number,
          improved: false,
          wiped: false,
          tampered: false,
          status: 'completed',
        }),
      ],
    });

    expect(adversarial.posts.length).toBe(2);
    expect(adversarial.alerts.length).toBe(1);
    expect(adversarial.elapsedLabel).toBe('0s');
    expect(adversarial.posts[0]?.durationMs).toBe(-500);
    expect(adversarial.posts[0]?.costUsd).toBe(0);
    expect(adversarial.posts[0]?.score).toBeUndefined();
    expect(adversarial.posts[1]?.durationMs).toBe(0);
    expect(adversarial.posts[1]?.costUsd).toBe(0);
    expect(adversarial.posts[1]?.score).toBeUndefined();
    expect(Number.isFinite(adversarial.metrics.medianDurationMs)).toBe(true);
    expect(Number.isFinite(adversarial.metrics.totalCostUsd)).toBe(true);
  });
});

describe('dashboard.ts', () => {
  test('escapeHtml and escapeJsonForScript prevent HTML/JS injection hazards', () => {
    expect(escapeHtml(`<script>alert("x&'y")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;',
    );

    const escaped = escapeJsonForScript({
      payload: '</script>\u2028\u2029&<>',
    });
    expect(escaped).not.toContain('</script>');
    expect(escaped).not.toContain('<');
    expect(escaped).not.toContain('>');
    expect(escaped).not.toContain('&');
    expect(escaped).not.toContain('\u2028');
    expect(escaped).not.toContain('\u2029');
    expect(escaped).toContain('\\u003c/script\\u003e');
    expect(escaped).toContain('\\u2028');
    expect(escaped).toContain('\\u2029');
    expect(escaped).toContain('\\u0026');
    expect(escapeJsonForScript(undefined)).toBe('null');
  });

  test('renderDashboardHtml(createDemoSnapshot()) renders all 4 tabs, key landmarks, clean script, and no undefined/NaN', () => {
    const html = renderDashboardHtml(createDemoSnapshot());
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain('概览');
    expect(html).toContain('动态');
    expect(html).toContain('成员');
    expect(html).toContain('拓扑');
    expect(html).toContain('hive-graph-svg');
    expect(html).toContain('graph-scrubber');
    expect(html).toContain('目标');
    expect(html).toContain('需要你关注');
    expect(html).toContain('待命中');
    expect(html).toContain('<span>新消息</span>');

    const closingScripts = html.match(/<\/script>/gi) ?? [];
    expect(closingScripts.length).toBe(1);

    // Strip the single inline <script> block when asserting no rendered undefined/NaN text
    const bodyWithoutScript = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    expect(bodyWithoutScript).not.toMatch(/\bundefined\b/);
    expect(bodyWithoutScript).not.toMatch(/\bNaN\b/);
  });

  test('renderDashboardHtml resists XSS breakout in title, goal, alert, thread, member, and backtick Board summary', () => {
    const xss = '<script>alert(1)</script>';
    const base: DashboardSnapshot = createDemoSnapshot();
    const poisoned: DashboardSnapshot = {
      ...base,
      title: `Title ${xss}`,
      goal: `Goal ${xss}`,
      alerts: [
        {
          id: 'alert-xss',
          title: `Alert ${xss}`,
          message: `Msg ${xss}`,
          severity: 'warning',
          memberId: 'coordinator',
          legNumber: 8,
        },
      ],
      threads: [
        {
          id: 'thread-xss',
          title: `Thread ${xss}`,
          description: `Desc ${xss}`,
          status: 'stalled',
          completed: 0,
          total: 1,
          memberId: 'worker-0',
          legNumber: 8,
          detail: `Detail ${xss}`,
        },
      ],
      members: base.members.map((m, i) =>
        i === 0
          ? {
              ...m,
              label: `@coord ${xss}`,
              role: `Role ${xss}`,
              lastMessage: `Last ${xss}`,
            }
          : m,
      ),
      posts: [
        {
          ...base.posts[0]!,
          id: 'post-xss',
          summary: `Board \`${xss}\` summary ${xss}`,
          diffSummary: `modified: [${xss}]`,
        },
      ],
    };

    const html = renderDashboardHtml(poisoned);
    expect(html).not.toContain(xss);
    const closingScripts = html.match(/<\/script>/gi) ?? [];
    expect(closingScripts.length).toBe(1);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('dashboard-server.ts', () => {
  test('writeDashboardHtmlFile writes atomically and leaves no temp files', () => {
    const dir = makeTempDir('rs-dash-write-');
    try {
      const target = path.join(dir, 'nested', 'panel.html');
      const writtenPath = writeDashboardHtmlFile(target, createDemoSnapshot());
      expect(writtenPath).toBe(path.resolve(target));
      expect(fs.existsSync(writtenPath)).toBe(true);

      const content = fs.readFileSync(writtenPath, 'utf8');
      expect(content).toContain('<!DOCTYPE html>');
      expect(content).toContain('hive-graph-svg');

      const entries = fs.readdirSync(path.dirname(writtenPath));
      expect(entries).toEqual(['panel.html']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('readSnapshotFromDataDir falls back to demo on missing dir when useDemoIfEmpty is true', () => {
    const missingDir = path.join(os.tmpdir(), `rs-dash-missing-${Date.now()}`);
    const demo = readSnapshotFromDataDir(missingDir, { useDemoIfEmpty: true });
    expect(demo.totalLegs).toBe(8);
    expect(demo.posts.length).toBeGreaterThan(0);

    const empty = readSnapshotFromDataDir(missingDir, { useDemoIfEmpty: false });
    expect(empty.totalLegs).toBe(0);
    expect(empty.posts).toEqual([]);
  });

  test('startDashboardServer serves HTML with security headers, JSON state, SSE stream, 404, 405, and closes cleanly', async () => {
    const server = await startDashboardServer({
      port: 0,
      useDemoIfEmpty: true,
    });

    try {
      expect(server.port).toBeGreaterThan(0);

      // GET /
      const htmlRes = await fetch(server.url);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-security-policy')).toBeTruthy();
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
      const html = await htmlRes.text();
      expect(html).toContain('hive-graph-svg');

      // GET /api/state
      const stateRes = await fetch(`${server.url}api/state`);
      expect(stateRes.status).toBe(200);
      expect(stateRes.headers.get('x-content-type-options')).toBe('nosniff');
      const stateJson = (await stateRes.json()) as DashboardSnapshot;
      expect(stateJson.totalLegs).toBe(8);
      expect(stateJson.members.length).toBeGreaterThan(0);

      // GET /api/stream (parse first SSE frame cleanly)
      const abort = new AbortController();
      try {
        const sseRes = await fetch(`${server.url}api/stream`, {
          signal: abort.signal,
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
        const reader = sseRes.body?.getReader();
        expect(reader).toBeDefined();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!buffer.includes('\n\n')) {
          const { value, done } = await reader!.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
        const firstFrame = buffer.split('\n\n')[0] ?? '';
        expect(firstFrame.startsWith('data: ')).toBe(true);
        const parsed = JSON.parse(firstFrame.slice(6)) as DashboardSnapshot;
        expect(parsed.totalLegs).toBe(8);
        await reader?.cancel();
      } finally {
        abort.abort();
      }

      // GET /missing -> 404
      const notFoundRes = await fetch(`${server.url}missing`);
      expect(notFoundRes.status).toBe(404);

      // POST / -> 405
      const methodRes = await fetch(server.url, { method: 'POST' });
      expect(methodRes.status).toBe(405);
    } finally {
      await server.close();
    }
  });
});
