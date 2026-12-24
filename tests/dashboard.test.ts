import { describe, expect, test } from './test-compat.ts';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';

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
  type DashboardSnapshot,
  type LogEntry,
} from '../src/dashboard-types.ts';
import { createTestDashboardSnapshot } from './fixtures/dashboard-fixture.ts';
import {
  escapeHtml,
  escapeJsonForScript,
  renderDashboardHtml,
} from '../src/dashboard.ts';
import {
  DASHBOARD_CSP,
  createDashboardStateTracker,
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
  test('createTestDashboardSnapshot satisfies structure invariants with real inline SVGs', () => {
    const snap = createTestDashboardSnapshot();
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

  test('renderDashboardHtml(createTestDashboardSnapshot()) renders all 4 tabs, key landmarks, clean script, and no undefined/NaN', () => {
    const html = renderDashboardHtml(createTestDashboardSnapshot());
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
    expect(html).toContain('接力协调者与产物池');
    expect(html).toContain('orchestrator &middot; #8');
    expect(html).toContain('judge-v1 &middot; #8');

    const closingScripts = html.match(/<\/script>/gi) ?? [];
    expect(closingScripts.length).toBe(1);

    // Strip the single inline <script> block when asserting no rendered undefined/NaN text
    const bodyWithoutScript = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    expect(bodyWithoutScript).not.toMatch(/\bundefined\b/);
    expect(bodyWithoutScript).not.toMatch(/\bNaN\b/);
  });

  test('renderDashboardHtml resists XSS breakout in title, goal, alert, thread, member, and backtick Board summary', () => {
    const xss = '<script>alert(1)</script>';
    const base: DashboardSnapshot = createTestDashboardSnapshot();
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
      const writtenPath = writeDashboardHtmlFile(target, createTestDashboardSnapshot());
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

  test('readSnapshotFromDataDir returns truthful empty state on missing dir and renders idle guidance without demo data', () => {
    const missingDir = path.join(os.tmpdir(), `rs-dash-missing-${Date.now()}`);
    const empty = readSnapshotFromDataDir(missingDir, { isLive: true, connected: true });
    expect(empty.totalLegs).toBe(0);
    expect(empty.isLive).toBe(false);
    expect(empty.connected).toBe(true);
    expect(empty.threads).toEqual([]);
    expect(empty.posts).toEqual([]);
    expect(empty.alerts).toEqual([]);
    const coord = empty.members.find((m) => m.id === 'coordinator');
    expect(coord?.status).toBe('standing_by');

    const html = renderDashboardHtml(empty);
    expect(html).toContain('待启动');
    expect(html).toContain('暂无运行');
    expect(html).toContain('尚未检测到接力记录');
    expect(html).toContain('启动接力后将在此展示轮次动态与裁判裁决。');
    expect(html).not.toContain('<span>实时</span>');
    expect(html).not.toContain('<span>运行健康</span>');
    expect(html).not.toContain('向量化批处理评分器');
    expect(html).not.toContain('62.4');
    expect(html).not.toContain('dot dot-green');

    // Empty-state member card polish: coordinator role subtitle, 待命 instead of #0, friendly stall-judge copy
    expect(html).toContain('<span class="member-role muted">接力协调者与产物池</span>');
    expect(html).toContain('orchestrator &middot; 待命');
    expect(html).toContain('judge-v1 &middot; 待命');
    expect(html).not.toContain('&middot; #0');
    expect(html).toContain('等待接力启动后开始监控停滞状态。');
    expect(html).not.toContain('正在监控 0 轮');
  });

  test('startDashboardServer serves HTML with security headers, JSON state, SSE stream, 404, 405, and closes cleanly', async () => {
    const server = await startDashboardServer({
      port: 0,
      snapshot: createTestDashboardSnapshot(),
    });

    try {
      expect(server.port).toBeGreaterThan(0);

      // GET /
      const htmlRes = await fetch(server.url);
      expect(htmlRes.status).toBe(200);
      const csp = htmlRes.headers.get('content-security-policy') ?? '';
      expect(csp).toBe(DASHBOARD_CSP);
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-src 'none'");
      expect(csp).toContain("child-src 'none'");
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
      const html = await htmlRes.text();
      expect(html).toContain('hive-graph-svg');
      expect(html).toContain('pollIntervalMs');
      expect(html).toContain('visibilitychange');
      expect(html).toContain('window.sidecar');
      expect(html).toContain('safeSvgMarkup');

      // GET /api/state (initial + ETag negotiation)
      const stateRes = await fetch(`${server.url}api/state`);
      expect(stateRes.status).toBe(200);
      expect(stateRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(stateRes.headers.get('cache-control')).toBe('no-cache');
      const stateJson = (await stateRes.json()) as DashboardSnapshot & { etag?: string };
      expect(stateJson.totalLegs).toBe(8);
      expect(stateJson.members.length).toBeGreaterThan(0);
      expect(typeof stateJson.etag).toBe('string');
      expect(stateJson.etag).toMatch(/^[0-9a-f]{32}$/);

      const unchangedRes = await fetch(`${server.url}api/state?etag=${encodeURIComponent(stateJson.etag!)}`);
      expect(unchangedRes.status).toBe(200);
      const unchangedJson = (await unchangedRes.json()) as { unchanged?: boolean; etag?: string };
      expect(unchangedJson).toEqual({ unchanged: true, etag: stateJson.etag });

      const staleRes = await fetch(`${server.url}api/state?etag=00000000000000000000000000000000`);
      expect(staleRes.status).toBe(200);
      const staleJson = (await staleRes.json()) as DashboardSnapshot & { etag?: string; unchanged?: boolean };
      expect(staleJson.unchanged).toBeUndefined();
      expect(staleJson.etag).toBe(stateJson.etag);
      expect(staleJson.totalLegs).toBe(8);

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

  test('startDashboardServer reports isLive: false and connected: true on empty dataDir, flipping to isLive: true once real data arrives', async () => {
    const dir = makeTempDir('rs-empty-islive-');
    const server = await startDashboardServer({
      dataDir: dir,
      port: 0,
      watchIntervalMs: 80,
    });
    try {
      const emptyRes = await fetch(`${server.url}api/state`);
      expect(emptyRes.status).toBe(200);
      const emptyJson = (await emptyRes.json()) as DashboardSnapshot & { etag?: string };
      expect(emptyJson.totalLegs).toBe(0);
      expect(emptyJson.isLive).toBe(false);
      expect(emptyJson.connected).toBe(true);

      const storeDir = path.join(dir, 'store');
      fs.mkdirSync(storeDir, { recursive: true });
      fs.writeFileSync(
        path.join(storeDir, 'pool.json'),
        JSON.stringify({
          direction: 'max',
          topK: 2,
          bestArtifactId: 'art-1',
          topKIds: ['art-1'],
          history: [
            {
              id: 'art-1',
              legId: 'leg-1',
              workerId: 0,
              parentArtifactId: null,
              score: 55,
              snapshotDir: path.join(storeDir, 'snapshots', 'art-1'),
              artifactPaths: ['a.ts'],
              fileHashes: {},
              createdAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );

      // Wait briefly for tracker watcher/poll to observe real pool.json
      let liveJson: (DashboardSnapshot & { etag?: string }) | null = null;
      const deadline = Date.now() + 2000;
      const checkOnce = async (): Promise<boolean> => {
        const res = await fetch(`${server.url}api/state`);
        const json = (await res.json()) as DashboardSnapshot & { etag?: string };
        if (json.bestScore === 55) {
          liveJson = json;
          return true;
        }
        return false;
      };
      const pollUntilReady = async (): Promise<void> => {
        if (await checkOnce()) return;
        if (Date.now() >= deadline) return;
        await new Promise((r) => setTimeout(r, 40));
        await pollUntilReady();
      };
      await pollUntilReady();

      expect(liveJson).not.toBeNull();
      expect(liveJson!.bestScore).toBe(55);
      expect(liveJson!.isLive).toBe(true);
      expect(liveJson!.connected).toBe(true);
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('renderDashboardHtml keeps standalone output clean and supports sidecar options', () => {
    const standalone = renderDashboardHtml(createTestDashboardSnapshot());
    expect(standalone).not.toContain('src="/preload.js"');
    expect(standalone).not.toContain('http-equiv="Content-Security-Policy"');

    const sidecarHtml = renderDashboardHtml(createTestDashboardSnapshot(), {
      preloadJs: true,
      stateUrl: '/api/state',
      pollIntervalMs: 1500,
      cspMeta: `default-src 'none'; script-src 'self' "quoted"`,
    });
    expect(sidecarHtml).toContain('<script src="/preload.js"></script>');
    expect(sidecarHtml).toContain(
      '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;self&#39; &quot;quoted&quot;" />',
    );
    expect(sidecarHtml).toContain('"stateUrl":"/api/state"');
    expect(sidecarHtml).toContain('"pollIntervalMs":1500');
  });

  test('rendered inline browser script parses cleanly with vm.Script and preserves regex escapes', () => {
    const html = renderDashboardHtml(createTestDashboardSnapshot());
    const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    const inlineScripts = scriptMatches.map((m) => m[1] ?? '').filter((s) => s.trim().length > 0);
    expect(inlineScripts.length).toBe(1);

    const scriptCode = inlineScripts[0]!;
    expect(() => new vm.Script(scriptCode, { filename: 'dashboard-inline.js' })).not.toThrow();

    // Verify rendered regex literals retained their backslashes
    expect(scriptCode).toContain('data:text\\/html/i');
    expect(scriptCode).toContain('<script\\b');
    expect(scriptCode).toContain('\\bon[a-z]+\\s*=');
    expect(scriptCode).toContain('.split(/\\s+/)');

    // Execute the exact rendered safeSvgMarkup, gTrunc, and gWrap functions
    const safeSvgMatch = /function safeSvgMarkup\(v\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    const gTruncMatch = /function gTrunc\(text, maxLen\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    const gWrapMatch = /function gWrap\(text, maxChars, maxLines\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    expect(safeSvgMatch).not.toBeNull();
    expect(gTruncMatch).not.toBeNull();
    expect(gWrapMatch).not.toBeNull();

    const helpers = vm.runInNewContext(
      `${safeSvgMatch![0]}\n${gTruncMatch![0]}\n${gWrapMatch![0]}\n({ safeSvgMarkup, gWrap })`,
    ) as {
      safeSvgMarkup: (v: string) => string;
      gWrap: (text: string, maxChars: number, maxLines: number) => string[];
    };

    const validSvg = '<svg width="48" height="48"><rect x="0" y="0" width="48" height="48"/></svg>';
    expect(helpers.safeSvgMarkup(validSvg)).toBe(validSvg);
    expect(helpers.safeSvgMarkup('<svg ><script>alert(1)</script></svg>')).toBe('');
    expect(helpers.safeSvgMarkup('<svg ><rect onclick="alert(1)"/></svg>')).toBe('');
    expect(helpers.safeSvgMarkup('<svg ><image href="data:text/html,<x>"/></svg>')).toBe('');
    expect(helpers.safeSvgMarkup('<svg ><foreignObject></foreignObject></svg>')).toBe('');
    expect(helpers.safeSvgMarkup('<svg ><rect data-x="scripty"/></svg>')).toBe(
      '<svg ><rect data-x="scripty"/></svg>',
    );

    // Words containing 's' must remain intact (regression for /s+/ vs /\s+/)
    expect(helpers.gWrap('status score stall', 30, 2)).toEqual(['status score stall']);
    expect(helpers.gWrap('status score stall', 12, 2)).toEqual(['status score', 'stall']);

    // Graph fallback snapshot uses totalLegs: 0 (never fabricates 1 leg) and updateGraphFromState guards empty runs
    expect(scriptCode).toContain('totalLegs: 0, elapsedLabel: \'0s\', isLive: false');
    expect(scriptCode).not.toContain('totalLegs: 1, elapsedLabel: \'0s\', isLive: false');

    const emptyFnMatch = /function isEmptyRunSnapshot\(next\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    const updateGraphMatch = /function updateGraphFromState\(next\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    expect(emptyFnMatch).not.toBeNull();
    expect(updateGraphMatch).not.toBeNull();
    expect(updateGraphMatch![0]).toContain('isEmptyRunSnapshot(next)');

    const classSet = new Set<string>();
    const dotClassSet = new Set<string>();
    const liveLabelEl = { textContent: '' };
    const dotEl = {
      classList: {
        toggle: (name: string, force: boolean) => {
          if (force) dotClassSet.add(name);
          else dotClassSet.delete(name);
        },
      },
    };
    const liveBtn = {
      classList: {
        toggle: (name: string, force: boolean) => {
          if (force) classSet.add(name);
          else classSet.delete(name);
        },
      },
      querySelector: () => dotEl,
    };
    const graphHarness = vm.runInNewContext(
      `${emptyFnMatch![0]}\n${updateGraphMatch![0]}\n({ isEmptyRunSnapshot, updateGraphFromState })`,
      {
        graphModel: { snapshot: null, steps: [], stepIdx: 0 },
        computeGraphSteps: () => [0],
        liveBtn,
        liveLabelEl,
        rebuildHiveSvg: () => {},
        applyGraphStep: () => {},
        window: { __RELAY_GRAPH_PLAYING__: false },
      },
    ) as {
      isEmptyRunSnapshot: (n: Record<string, unknown>) => boolean;
      updateGraphFromState: (n: Record<string, unknown>) => void;
    };

    expect(graphHarness.isEmptyRunSnapshot({ totalLegs: 0, posts: [], threads: [] })).toBe(true);
    expect(graphHarness.isEmptyRunSnapshot({ totalLegs: 0, posts: [], threads: [], bestScore: 10 })).toBe(false);

    // Empty snapshot even with isLive: true must render 待启动 with muted dot
    graphHarness.updateGraphFromState({ totalLegs: 0, posts: [], threads: [], isLive: true });
    expect(liveLabelEl.textContent).toBe('待启动');
    expect(classSet.has('is-live')).toBe(false);
    expect(dotClassSet.has('dot-muted')).toBe(true);
    expect(dotClassSet.has('dot-green')).toBe(false);

    // Non-empty live snapshot switches to 实时 with green dot
    graphHarness.updateGraphFromState({ totalLegs: 1, posts: [{ legNumber: 1 }], threads: [], isLive: true });
    expect(liveLabelEl.textContent).toBe('实时');
    expect(classSet.has('is-live')).toBe(true);
    expect(dotClassSet.has('dot-green')).toBe(true);
  });

  test('dashboard theme isolates --rs-* tokens from host preload.js overrides and meets WCAG 2.1 AA contrast', () => {
    const parseColor = (raw: string): [number, number, number, number] => {
      const value = raw.trim().toLowerCase();
      if (value.startsWith('#')) {
        const hex = value.slice(1);
        if (hex.length === 3) {
          const r = Number.parseInt(hex[0]! + hex[0]!, 16);
          const g = Number.parseInt(hex[1]! + hex[1]!, 16);
          const b = Number.parseInt(hex[2]! + hex[2]!, 16);
          return [r, g, b, 1];
        }
        if (hex.length === 6) {
          const r = Number.parseInt(hex.slice(0, 2), 16);
          const g = Number.parseInt(hex.slice(2, 4), 16);
          const b = Number.parseInt(hex.slice(4, 6), 16);
          return [r, g, b, 1];
        }
      }
      const rgbaMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(value);
      if (rgbaMatch) {
        return [
          Number.parseFloat(rgbaMatch[1]!),
          Number.parseFloat(rgbaMatch[2]!),
          Number.parseFloat(rgbaMatch[3]!),
          rgbaMatch[4] === undefined ? 1 : Number.parseFloat(rgbaMatch[4]),
        ];
      }
      throw new Error(`Unsupported CSS color token: ${raw}`);
    };

    const composite = (
      fg: [number, number, number, number],
      bg: [number, number, number, number],
    ): [number, number, number, number] => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
      ];
    };

    const luminance = (rgb: [number, number, number, number]): number => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
    };

    const contrastRatio = (
      fg: [number, number, number, number],
      bg: [number, number, number, number],
    ): number => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return (hi + 0.05) / (lo + 0.05);
    };

    const html = renderDashboardHtml(createTestDashboardSnapshot(), {
      preloadJs: true,
      stateUrl: '/api/state',
      pollIntervalMs: 1500,
    });
    const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
    expect(styleMatch).not.toBeNull();
    const css = styleMatch![1]!;

    // Zero un-namespaced var(--...) references anywhere in rendered HTML/CSS/SVG
    const nonRsVars = [...html.matchAll(/var\(--(?!rs-)[a-z0-9-]+\)/g)].map((m) => m[0]);
    expect(nonRsVars).toEqual([]);

    // Extract :root declarations
    const rootMatch = /:root\s*\{([\s\S]*?)\}/.exec(css);
    expect(rootMatch).not.toBeNull();
    const baseVars: Record<string, string> = {};
    for (const m of rootMatch![1]!.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      baseVars[m[1]!] = m[2]!.trim();
    }

    // Parse simple selector -> declarations map (ignoring @keyframes/@media blocks' nesting safely)
    const ruleMap = new Map<string, Record<string, string>>();
    for (const m of css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const selectors = m[1]!.trim().split(',').map((s) => s.trim());
      const decls: Record<string, string> = {};
      for (const d of m[2]!.matchAll(/([a-z-]+)\s*:\s*([^;!]+?)(?:\s*!important)?\s*;/gi)) {
        decls[d[1]!.toLowerCase()] = d[2]!.trim();
      }
      for (const sel of selectors) {
        ruleMap.set(sel, { ...ruleMap.get(sel), ...decls });
      }
    }

    const resolveVar = (raw: string, vars: Record<string, string>): string => {
      const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(raw.trim());
      if (!varMatch) return raw.trim();
      const val = vars[varMatch[1]!];
      if (!val) throw new Error(`Undefined CSS var: ${varMatch[1]}`);
      return val;
    };

    // Simulate preload.js theme-change injections: standalone, dark host, light host
    const hostThemes: Array<{ name: string; injected: Record<string, string> }> = [
      { name: 'standalone', injected: {} },
      {
        name: 'host-dark-collision',
        injected: {
          '--background': '#09090b',
          '--foreground': '#fafafa',
          '--card': '#18181b',
          '--border': '#27272a',
          '--muted': '#1f242d', // Tailwind/AGY dark surface token that previously broke text!
          '--muted-foreground': '#a1a1aa',
          '--primary': '#fafafa',
          '--font-sans': 'system-ui',
          '--font-mono': 'monospace',
        },
      },
      {
        name: 'host-light-collision',
        injected: {
          '--background': '#ffffff',
          '--foreground': '#18181b',
          '--card': '#f4f4f5',
          '--border': '#e4e4e7',
          '--muted': '#f4f4f5',
          '--muted-foreground': '#71717a',
          '--primary': '#18181b',
        },
      },
    ];

    // Confirm body locks background/color/font-family with !important against preload.js applyBodyStyles()
    expect(css).toMatch(/background:\s*var\(--rs-bg\)\s*!important/);
    expect(css).toMatch(/color:\s*var\(--rs-text\)\s*!important/);
    expect(css).toMatch(/font-family:\s*var\(--rs-font-sans\)\s*!important/);

    const pairs: Array<{ label: string; selector: string; bgRaw: (v: Record<string, string>) => string; minRatio: number }> = [
      { label: 'body text on page bg', selector: 'body', bgRaw: (v) => v['--rs-bg']!, minRatio: 10 },
      { label: 'inactive tab on page bg', selector: '.tab-btn', bgRaw: (v) => v['--rs-bg']!, minRatio: 6 },
      { label: 'tab count on page bg', selector: '.tab-count', bgRaw: (v) => v['--rs-bg']!, minRatio: 6 },
      { label: 'eyebrow on card', selector: '.eyebrow', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'goal desc on card', selector: '.goal-desc', bgRaw: (v) => v['--rs-surface']!, minRatio: 6 },
      { label: 'score dir on surface', selector: '.score-dir', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'muted on surface', selector: '.muted', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'muted on surface-2', selector: '.muted', bgRaw: (v) => v['--rs-surface-2']!, minRatio: 4.5 },
      { label: 'summary text on card', selector: '.summary-text', bgRaw: (v) => v['--rs-surface']!, minRatio: 6 },
      { label: 'isolation pill on surface-2', selector: '.isolation-pill', bgRaw: (v) => v['--rs-surface-2']!, minRatio: 4.5 },
      { label: 'alert count on alert group', selector: '.alert-group-count', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'alert message on alert item', selector: '.alert-message', bgRaw: () => 'rgba(30, 27, 20, 0.72)', minRatio: 6 },
      { label: 'thread desc on card', selector: '.thread-desc', bgRaw: (v) => v['--rs-surface']!, minRatio: 6 },
      { label: 'chevron on card', selector: '.chevron', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'coordinator msg on card', selector: '.coordinator-msg', bgRaw: (v) => v['--rs-surface']!, minRatio: 6 },
      { label: 'team tile on page bg', selector: '.team-tile', bgRaw: (v) => v['--rs-bg']!, minRatio: 4.5 },
      { label: 'search placeholder on card', selector: '.search-input::placeholder', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'chip count on card', selector: '.chip-count', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'filter chip on card', selector: '.filter-chip', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'post arrow on card', selector: '.post-arrow', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'post to on card', selector: '.post-to', bgRaw: (v) => v['--rs-surface']!, minRatio: 6 },
      { label: 'post time on card', selector: '.post-time', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'post summary on card', selector: '.post-summary', bgRaw: (v) => v['--rs-surface']!, minRatio: 10 },
      { label: 'post diff on diff bg', selector: '.post-diff', bgRaw: () => 'rgba(15, 23, 42, 0.72)', minRatio: 4.5 },
      { label: 'inline code on pill bg', selector: 'code.inline-code', bgRaw: () => 'rgba(56, 189, 248, 0.12)', minRatio: 4.5 },
      { label: 'new divider on page bg', selector: '.new-divider', bgRaw: (v) => v['--rs-bg']!, minRatio: 4.5 },
      { label: 'members group count on page bg', selector: '.members-group-count', bgRaw: (v) => v['--rs-bg']!, minRatio: 4.5 },
      { label: 'member role on page bg', selector: '.member-role', bgRaw: (v) => v['--rs-bg']!, minRatio: 6 },
      { label: 'member msg on page bg', selector: '.member-msg', bgRaw: (v) => v['--rs-bg']!, minRatio: 6 },
      { label: 'graph mode btn on surface', selector: '.graph-mode-btn', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'graph select on surface', selector: '.graph-select', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'pill-green', selector: '.pill-green', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'pill-amber', selector: '.pill-amber', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'pill-cyan', selector: '.pill-cyan', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'pill-red', selector: '.pill-red', bgRaw: (v) => v['--rs-surface']!, minRatio: 4.5 },
      { label: 'pill-muted', selector: '.pill-muted', bgRaw: (v) => v['--rs-surface-2']!, minRatio: 4.5 },
      { label: 'toast text on surface-2', selector: '.rs-toast', bgRaw: (v) => v['--rs-surface-2']!, minRatio: 6 },
    ];

    for (const theme of hostThemes) {
      const mergedVars = { ...baseVars, ...theme.injected };
      const pageBg = parseColor(mergedVars['--rs-bg']!);
      for (const pair of pairs) {
        const decls = ruleMap.get(pair.selector);
        expect(decls, `Missing CSS rule for ${pair.selector}`).toBeDefined();
        const fgToken = decls!.color;
        expect(fgToken, `Missing color for ${pair.selector}`).toBeDefined();
        const fg = parseColor(resolveVar(fgToken!, mergedVars));
        const rawBg = pair.bgRaw(mergedVars);
        let bg = parseColor(rawBg);
        if (bg[3] < 1) {
          bg = composite(bg, pageBg);
        }
        if (decls!.background && decls!.background !== 'transparent') {
          const ownBg = parseColor(resolveVar(decls!.background, mergedVars));
          bg = ownBg[3] < 1 ? composite(ownBg, bg) : ownBg;
        }
        const ratio = contrastRatio(fg[3] < 1 ? composite(fg, bg) : fg, bg);
        expect(
          ratio,
          `[${theme.name}] ${pair.label} (${pair.selector}) contrast ${ratio.toFixed(2)}:1 < ${pair.minRatio}:1`,
        ).toBeGreaterThanOrEqual(pair.minRatio);
      }
    }

    // Verify all inline SVG <text fill="..."> values meet >= 4.5:1 on hex node bg #0e1116
    const hexBg = parseColor('#0e1116');
    const svgTextFills = [...html.matchAll(/<text\b[^>]*\bfill="([^"]+)"/gi)].map((m) => m[1]!);
    expect(svgTextFills.length).toBeGreaterThan(0);
    for (const fill of svgTextFills) {
      const ratio = contrastRatio(parseColor(fill), hexBg);
      expect(ratio, `SVG text fill ${fill} on #0e1116 contrast ${ratio.toFixed(2)}:1 < 4.5:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('readSnapshotFromDataDir prefers store/pool.json, recovers store/pool.json.bak, and falls back to legacy pool.json', () => {
    const makePool = (bestScore: number, id: string) =>
      JSON.stringify({
        direction: 'max',
        topK: 3,
        bestArtifactId: id,
        topKIds: [id],
        history: [
          {
            id,
            legId: `leg-${id}`,
            workerId: 0,
            parentArtifactId: null,
            score: bestScore,
            snapshotDir: `/tmp/${id}`,
            artifactPaths: ['solution.ts'],
            fileHashes: {},
            createdAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      });

    const dir = makeTempDir('rs-pool-priority-');
    try {
      const storeDir = path.join(dir, 'store');
      fs.mkdirSync(storeDir, { recursive: true });

      // Legacy only -> fallback works
      fs.writeFileSync(path.join(dir, 'pool.json'), makePool(11, 'legacy-1'), 'utf8');
      const legacySnap = readSnapshotFromDataDir(dir);
      expect(legacySnap.bestScore).toBe(11);

      // Corrupt store/pool.json + valid store/pool.json.bak -> recovers backup instead of legacy
      fs.writeFileSync(path.join(storeDir, 'pool.json'), '{truncated', 'utf8');
      fs.writeFileSync(path.join(storeDir, 'pool.json.bak'), makePool(22, 'bak-1'), 'utf8');
      const bakSnap = readSnapshotFromDataDir(dir);
      expect(bakSnap.bestScore).toBe(22);

      // Valid store/pool.json -> wins over both backup and legacy
      fs.writeFileSync(path.join(storeDir, 'pool.json'), makePool(33, 'store-1'), 'utf8');
      const storeSnap = readSnapshotFromDataDir(dir);
      expect(storeSnap.bestScore).toBe(33);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createDashboardStateTracker attaches watchers when store/ and logs/ appear later', async () => {
    const dir = makeTempDir('rs-delayed-watch-');
    const tracker = createDashboardStateTracker({
      dataDir: dir,
      watchIntervalMs: 80,
    });
    const updates: DashboardSnapshot[] = [];
    const unsubscribe = tracker.subscribe((_json, snap) => {
      updates.push(snap);
    });

    try {
      const initialEtag = tracker.getEtag();
      expect(tracker.getSnapshot().bestScore).toBeUndefined();

      const storeDir = path.join(dir, 'store');
      const logsDir = path.join(dir, 'logs');
      fs.mkdirSync(storeDir, { recursive: true });
      fs.mkdirSync(logsDir, { recursive: true });

      fs.writeFileSync(
        path.join(storeDir, 'pool.json'),
        JSON.stringify({
          direction: 'max',
          topK: 2,
          bestArtifactId: 'art-live',
          topKIds: ['art-live'],
          history: [
            {
              id: 'art-live',
              legId: 'leg-live-1',
              workerId: 0,
              parentArtifactId: null,
              score: 91.5,
              snapshotDir: path.join(storeDir, 'snapshots', 'art-live'),
              artifactPaths: ['a.ts'],
              fileHashes: {},
              createdAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );

      const deadline = Date.now() + 2000;
      while (updates.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      expect(updates.length).toBeGreaterThanOrEqual(1);
      expect(tracker.getSnapshot().bestScore).toBe(91.5);
      expect(tracker.getEtag()).not.toBe(initialEtag);
    } finally {
      unsubscribe();
      tracker.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('swarm_board interaction alignment & conversation navigation', () => {
  const baseTarget = {
    workerId: 0,
    legIndex: 1,
    baselineScore: 10,
    targetScore: 15,
    aggressiveness: 0.15,
    profile: 'balanced' as const,
    direction: 'max' as const,
    rationale: 'test',
  };

  function makeLog(overrides: Partial<LogEntry>): LogEntry {
    return {
      legId: 'leg-1',
      legIndex: 1,
      workerId: 0,
      parentArtifactId: null,
      publishedArtifactId: null,
      backtracked: false,
      peerChatEnabled: false,
      target: baseTarget,
      evalResult: null,
      judgeDecision: null,
      costUsd: 0,
      finalScore: 12,
      improved: false,
      wiped: false,
      tampered: false,
      startedAt: '2026-12-20T00:00:00.000Z',
      finishedAt: '2026-12-20T00:00:10.000Z',
      durationMs: 10_000,
      status: 'completed',
      ...overrides,
    };
  }

  test('buildSnapshotFromState maps conversationId strictly without leaking owner ID onto workers or judge', () => {
    const logs: LogEntry[] = [
      makeLog({
        legId: 'leg-1',
        legIndex: 1,
        workerId: 0,
        ownerConversationId: 'owner-old',
        workerConversationId: 'worker-0-conv-old',
      }),
      makeLog({
        legId: 'leg-2',
        legIndex: 2,
        workerId: 1,
        ownerConversationId: 'bad..owner',
      }),
      makeLog({
        legId: 'leg-3',
        legIndex: 3,
        workerId: 0,
        ownerConversationId: 'owner-latest',
        workerConversationId: 'worker-0-conv-latest',
      }),
      makeLog({
        legId: 'leg-4',
        legIndex: 4,
        workerId: 2,
        ownerConversationId: 'owner-should-not-leak',
        workerConversationId: 'bad\nconv',
      }),
    ];

    const snap = buildSnapshotFromState({
      logs,
      coordinatorConversationId: 'env-fallback-id',
    });

    const coord = snap.members.find((m) => m.id === 'coordinator');
    const w0 = snap.members.find((m) => m.id === 'worker-0');
    const w1 = snap.members.find((m) => m.id === 'worker-1');
    const w2 = snap.members.find((m) => m.id === 'worker-2');
    const judge = snap.members.find((m) => m.id === 'stall-judge');

    expect(coord?.conversationId).toBe('owner-should-not-leak');
    expect(w0?.conversationId).toBe('worker-0-conv-latest');
    expect(w1?.conversationId).toBeUndefined();
    expect(w2?.conversationId).toBeUndefined();
    expect(judge?.conversationId).toBeUndefined();

    // When no log has a valid ownerConversationId, falls back to host coordinatorConversationId
    const fallbackSnap = buildSnapshotFromState({
      logs: [makeLog({ legId: 'leg-x', ownerConversationId: 'x'.repeat(129) })],
      coordinatorConversationId: 'env-coord-123',
    });
    expect(fallbackSnap.members.find((m) => m.id === 'coordinator')?.conversationId).toBe('env-coord-123');
    expect(fallbackSnap.members.find((m) => m.id === 'worker-0')?.conversationId).toBeUndefined();

    // HTML emits data-conv-id only when present, preserves 全部 filter reset tile, removes legacy board jumps on bees
    const html = renderDashboardHtml(snap);
    expect(html).toContain('id="rs-toast"');
    expect(html).toContain('data-conv-id="owner-should-not-leak"');
    expect(html).toContain('data-conv-id="worker-0-conv-latest"');
    expect(html).toContain('data-team-filter="all"');
    expect(html).toContain('data-member-conv-tile="worker-0"');
    expect(html).toContain('is-no-conv');
    expect(html).toContain('暂无关联对话 ID');
    expect(html).not.toContain('data-open-board=');
    expect(html).not.toContain('点击筛选动态');
  });

  test('inline client script handles openMemberConversation (3 branches), tab keys, graph arrows, and post blank-area toggle', () => {
    const html = renderDashboardHtml(createTestDashboardSnapshot());
    const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    const scriptCode = scriptMatches.map((m) => m[1] ?? '').find((s) => s.trim().length > 0)!;
    expect(() => new vm.Script(scriptCode, { filename: 'dashboard-inline.js' })).not.toThrow();

    // 1) openMemberConversation all 3 branches
    const showToastMatch = /function showToast\(msg\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    const openConvMatch = /function openMemberConversation\(convId, label\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    expect(showToastMatch).not.toBeNull();
    expect(openConvMatch).not.toBeNull();

    const makeToastHarness = (toggleFn?: (id: string) => void) => {
      const toastEl = { textContent: '', hidden: true };
      const called: string[] = [];
      const jumped: string[] = [];
      const ctx = {
        toastEl,
        toastTimer: null as ReturnType<typeof setTimeout> | null,
        clearTimeout: () => {},
        setTimeout: () => 1,
        jumpToBoard: (q: string) => jumped.push(q),
        window: toggleFn
          ? { sidecar: { ui: { toggleConversation: (id: string) => { called.push(id); toggleFn(id); } } } }
          : {},
      };
      const api = vm.runInNewContext(
        `${showToastMatch![0]}\n${openConvMatch![0]}\n({ showToast, openMemberConversation })`,
        ctx,
      ) as { openMemberConversation: (convId: string, label: string) => void };
      return { api, toastEl, called, jumped };
    };

    // Branch A: valid convId inside Sidecar -> calls toggleConversation, never jumps to Board
    const sidecarOk = makeToastHarness(() => {});
    sidecarOk.api.openMemberConversation('  conv-worker-0  ', '@worker-0');
    expect(sidecarOk.called).toEqual(['conv-worker-0']);
    expect(sidecarOk.jumped).toEqual([]);
    expect(sidecarOk.toastEl.hidden).toBe(true);

    // Branch B: missing convId -> toast shown, never jumps to Board, never calls toggleConversation
    const noConv = makeToastHarness(() => {});
    noConv.api.openMemberConversation('', '@worker-1');
    expect(noConv.called).toEqual([]);
    expect(noConv.jumped).toEqual([]);
    expect(noConv.toastEl.hidden).toBe(false);
    expect(noConv.toastEl.textContent).toBe('@worker-1 暂无关联对话 ID');

    // Branch C: non-Sidecar browser -> toast shown, never jumps to Board
    const standalone = makeToastHarness(undefined);
    standalone.api.openMemberConversation('conv-worker-0', '@worker-0');
    expect(standalone.jumped).toEqual([]);
    expect(standalone.toastEl.hidden).toBe(false);
    expect(standalone.toastEl.textContent).toBe('仅在 Antigravity Sidecar 中支持打开对话');

    // 2) Tabs ArrowLeft/ArrowRight/Home/End + focus
    expect(scriptCode).toContain("var tabListEl = document.querySelector('.tabs');");
    expect(scriptCode).toContain("if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;");
    expect(scriptCode).toContain("else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;");
    expect(scriptCode).toContain("else if (key === 'Home') nextIdx = 0;");
    expect(scriptCode).toContain("else if (key === 'End') nextIdx = tabs.length - 1;");

    const tabListeners: Record<string, (ev: Record<string, unknown>) => void> = {};
    const focused: string[] = [];
    const selected: string[] = [];
    const tabBtns = ['overview', 'board', 'members', 'graph'].map((name) => ({
      getAttribute: (k: string) => (k === 'data-tab' ? name : null),
      focus: () => focused.push(name),
    }));
    const tabListBlock = /var tabListEl = document\.querySelector\('\.tabs'\);[\s\S]*?\n      \}/.exec(scriptCode);
    expect(tabListBlock).not.toBeNull();
    vm.runInNewContext(tabListBlock![0], {
      document: {
        querySelector: () => ({
          addEventListener: (evt: string, fn: (ev: Record<string, unknown>) => void) => { tabListeners[evt] = fn; },
        }),
      },
      tabs: tabBtns,
      activeTab: 'overview',
      setTab: (name: string) => selected.push(name),
    });

    tabListeners.keydown!({ key: 'ArrowLeft', target: tabBtns[0], preventDefault: () => {} });
    tabListeners.keydown!({ key: 'Home', target: tabBtns[3], preventDefault: () => {} });
    tabListeners.keydown!({ key: 'End', target: tabBtns[0], preventDefault: () => {} });
    tabListeners.keydown!({ key: 'ArrowRight', target: tabBtns[3], preventDefault: () => {} });
    expect(selected).toEqual(['graph', 'overview', 'graph', 'overview']);
    expect(focused).toEqual(['graph', 'overview', 'graph', 'overview']);

    // 3) Graph ArrowLeft/ArrowRight replay (ignored inside .tabs)
    const docKeyListeners: Record<string, (ev: Record<string, unknown>) => void> = {};
    const appliedSteps: number[] = [];
    let stoppedCount = 0;
    const keydownBlock = /document\.addEventListener\('keydown', function \(ev\) \{[\s\S]*?\n      \}\);/.exec(scriptCode);
    expect(keydownBlock).not.toBeNull();
    vm.runInNewContext(keydownBlock![0], {
      document: {
        addEventListener: (evt: string, fn: (ev: Record<string, unknown>) => void) => { docKeyListeners[evt] = fn; },
        getElementById: () => null,
      },
      activeTab: 'graph',
      graphModel: { stepIdx: 2 },
      applyBoardFilters: () => {},
      setTab: () => {},
      toggleGraphPlay: () => {},
      stopGraphPlay: () => { stoppedCount += 1; },
      applyGraphStep: (idx: number) => appliedSteps.push(idx),
    });
    docKeyListeners.keydown!({ key: 'ArrowLeft', target: { tagName: 'div' }, preventDefault: () => {} });
    docKeyListeners.keydown!({ key: 'ArrowRight', target: { tagName: 'div' }, preventDefault: () => {} });
    // Target inside .tabs must NOT scrub the graph
    docKeyListeners.keydown!({
      key: 'ArrowLeft',
      target: { tagName: 'button', closest: (sel: string) => (sel === '.tabs' ? {} : null) },
      preventDefault: () => {},
    });
    expect(stoppedCount).toBe(2);
    expect(appliedSteps).toEqual([1, 3]);

    // 4) Board post blank-area click toggles drawer, while interactive elements & active selection do not
    const boardClickBlock = /if \(panels\.board\) \{[\s\S]*?\n      \}/.exec(scriptCode);
    expect(boardClickBlock).not.toBeNull();
    const drawer = { hidden: true };
    let expanded = 'false';
    const toggleBtn = {
      getAttribute: (k: string) => (k === 'aria-controls' ? 'd1' : null),
      setAttribute: (_k: string, v: string) => { expanded = v; },
    };
    const postCardEl = {
      querySelector: (sel: string) => (sel === '.post-drawer-toggle' ? toggleBtn : null),
    };
    const boardListeners: Record<string, (ev: Record<string, unknown>) => void> = {};
    let currentSelection = '';
    vm.runInNewContext(boardClickBlock![0], {
      panels: {
        board: {
          addEventListener: (evt: string, fn: (ev: Record<string, unknown>) => void) => { boardListeners[evt] = fn; },
        },
      },
      document: { getElementById: (id: string) => (id === 'd1' ? drawer : null) },
      window: { getSelection: () => currentSelection },
      activeStatusFilter: 'all',
      applyBoardFilters: () => {},
      applyTeamFilter: () => {},
      resetBoardFilters: () => {},
    });

    const blankTarget = {
      closest: (sel: string) => (sel === '.board-post' ? postCardEl : null),
    };
    boardListeners.click!({ target: blankTarget });
    expect(drawer.hidden).toBe(false);
    expect(expanded).toBe('true');

    // Selecting text suppresses toggle
    currentSelection = 'selected summary';
    boardListeners.click!({ target: blankTarget });
    expect(drawer.hidden).toBe(false);

    // Interactive target (code / a / button) suppresses toggle
    currentSelection = '';
    const codeTarget = {
      closest: (sel: string) => {
        if (sel.includes('code')) return {};
        if (sel === '.board-post') return postCardEl;
        return null;
      },
    };
    boardListeners.click!({ target: codeTarget });
    expect(drawer.hidden).toBe(false);

    // Clicking blank area again closes drawer
    boardListeners.click!({ target: blankTarget });
    expect(drawer.hidden).toBe(true);
    expect(expanded).toBe('false');
  });
});
