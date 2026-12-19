/**
 * Serializable dashboard snapshot types and state builders for the Relay Swarm
 * visual panel. Zero external runtime dependencies; strict TypeScript.
 */

import {
  pickPaletteForWorker,
  renderAllBeesClusterSvg,
  renderBeeSvg,
  type BeePalette,
  type BeeStatus,
} from './bee-avatars.ts';
import type { ScalingMetrics } from './logger.ts';
import {
  isBetterScore,
  scoreDelta,
  type ArtifactSnapshot,
  type LegLogEntry,
  type OptimizationDirection,
} from './types.ts';

export type LogEntry = LegLogEntry;

export interface ArtifactPool {
  direction?: OptimizationDirection;
  topK?: number;
  bestArtifactId?: string | null;
  topKIds?: string[];
  history?: ArtifactSnapshot[];
}

export type PanelTab = 'overview' | 'board' | 'members' | 'graph';

export type PanelMemberStatus =
  | 'active'
  | 'done'
  | 'needs_you'
  | 'standing_by'
  | 'wiped';

export type PanelThreadStatus =
  | 'done'
  | 'running'
  | 'needs_you'
  | 'stalled'
  | 'wiped';

export type PanelPostStatus =
  | 'promoted'
  | 'rejected'
  | 'wiped'
  | 'stalled'
  | 'tampered'
  | 'info';

export type PanelAlertSeverity = 'warning' | 'error';

export type PanelEdgeKind = 'promoted' | 'relay' | 'waiting' | 'wiped';

export interface PanelMember {
  id: string;
  label: string;
  role: string;
  palette: BeePalette;
  status: PanelMemberStatus;
  modelLabel: string;
  lastLegNumber: number;
  lastMessage: string;
  legsCount: number;
  promotedCount: number;
  wipedCount: number;
  avatarSvg: string;
}

export interface PanelThread {
  id: string;
  title: string;
  description: string;
  status: PanelThreadStatus;
  completed: number;
  total: number;
  memberId: string;
  legNumber: number;
  detail?: string;
}

export interface PanelBoardPost {
  id: string;
  legNumber: number;
  from: string;
  to: string;
  timestamp: string;
  status: PanelPostStatus;
  verdict: string;
  score?: number;
  delta?: number;
  summary: string;
  diffSummary?: string;
  durationMs: number;
  costUsd: number;
  isNew?: boolean;
}

export interface PanelAlert {
  id: string;
  title: string;
  message: string;
  severity: PanelAlertSeverity;
  memberId?: string;
  legNumber?: number;
}

export interface PanelGraphEdge {
  id: string;
  from: string;
  to: string;
  kind: PanelEdgeKind;
  legNumber: number;
  label?: string;
  timestamp: string;
}

export interface DashboardSnapshot {
  title: string;
  goal: string;
  isLive: boolean;
  generatedAt: string;
  direction: OptimizationDirection;
  allowPeerChat: boolean;
  baselineScore?: number;
  bestScore?: number;
  totalLegs: number;
  promotedLegs: number;
  wipedLegs: number;
  tamperedLegs: number;
  openThreads: number;
  elapsedLabel: string;
  metrics: ScalingMetrics;
  alerts: PanelAlert[];
  threads: PanelThread[];
  members: PanelMember[];
  posts: PanelBoardPost[];
  edges: PanelGraphEdge[];
  allBeesSvg: string;
  coordinatorSvg: string;
}

export interface BuildSnapshotInput {
  title?: string;
  goal?: string;
  isLive?: boolean;
  pool?: ArtifactPool | null;
  logs?: readonly LogEntry[];
  metrics?: ScalingMetrics | null;
  direction?: OptimizationDirection;
  allowPeerChat?: boolean;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function roundTo(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function formatElapsedMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}秒`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}时${String(minutes).padStart(2, '0')}分`;
  }
  const seconds = totalSeconds % 60;
  return `${minutes}分${String(seconds).padStart(2, '0')}秒`;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function mapMemberStatusToBeeStatus(status: PanelMemberStatus): BeeStatus {
  switch (status) {
    case 'active':
      return 'running';
    case 'done':
      return 'done';
    case 'needs_you':
      return 'needs_you';
    case 'wiped':
      return 'wiped';
    case 'standing_by':
    default:
      return 'idle';
  }
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return (low + high) / 2;
}

function deriveMetricsFromLogs(
  logs: readonly LogEntry[],
  pool: ArtifactPool | null | undefined,
  direction: OptimizationDirection,
): ScalingMetrics {
  let improvedLegs = 0;
  let wipedLegs = 0;
  let tamperedLegs = 0;
  let totalCostUsd = 0;
  const durations: number[] = [];
  let baselineScore: number | null = null;
  let bestScore: number | null = null;

  const firstLog = logs[0];
  if (firstLog !== undefined && isFiniteNumber(firstLog.target?.baselineScore)) {
    baselineScore = firstLog.target.baselineScore;
  }

  for (const entry of logs) {
    if (entry.improved) improvedLegs += 1;
    if (entry.wiped) wipedLegs += 1;
    if (entry.tampered) tamperedLegs += 1;
    if (isFiniteNumber(entry.costUsd)) totalCostUsd += entry.costUsd;
    if (isFiniteNumber(entry.durationMs) && entry.durationMs >= 0) {
      durations.push(entry.durationMs);
    }
    if (isFiniteNumber(entry.finalScore)) {
      if (baselineScore === null) baselineScore = entry.finalScore;
      if (bestScore === null || isBetterScore(entry.finalScore, bestScore, direction)) {
        bestScore = entry.finalScore;
      }
    }
  }

  const history = Array.isArray(pool?.history) ? pool.history : [];
  for (const snap of history) {
    if (snap && isFiniteNumber(snap.score)) {
      if (baselineScore === null) baselineScore = snap.score;
      if (bestScore === null || isBetterScore(snap.score, bestScore, direction)) {
        bestScore = snap.score;
      }
    }
  }

  const totalLegs = logs.length;
  const rawDelta =
    baselineScore !== null && bestScore !== null
      ? scoreDelta(bestScore, baselineScore, direction)
      : Number.NaN;

  return {
    totalLegs,
    improvedLegs,
    wipedLegs,
    tamperedLegs,
    breakthroughRate: totalLegs > 0 ? improvedLegs / totalLegs : 0,
    wipeRate: totalLegs > 0 ? wipedLegs / totalLegs : 0,
    medianDurationMs: computeMedian(durations),
    totalCostUsd: roundTo(totalCostUsd, 4),
    costPerImprovementUsd: improvedLegs > 0 ? roundTo(totalCostUsd / improvedLegs, 4) : null,
    baselineScore,
    bestScore,
    totalDelta: Number.isFinite(rawDelta) ? roundTo(rawDelta, 4) : null,
  };
}

function classifyLogPost(entry: LogEntry): { status: PanelPostStatus; verdict: string } {
  if (entry.tampered) return { status: 'tampered', verdict: 'tampered' };
  if (entry.wiped) return { status: 'wiped', verdict: entry.judgeDecision?.verdict ?? 'wiped' };
  if (
    entry.judgeDecision?.verdict === 'stall_micro_tuning' ||
    entry.judgeDecision?.verdict === 'stall_plateau'
  ) {
    return { status: 'stalled', verdict: entry.judgeDecision.verdict };
  }
  if (entry.improved) return { status: 'promoted', verdict: 'promoted' };
  if (entry.status === 'running') return { status: 'info', verdict: 'running' };
  if (entry.status === 'failed' || entry.status === 'timed_out' || entry.status === 'aborted') {
    return { status: 'rejected', verdict: entry.status };
  }
  return { status: 'rejected', verdict: 'no_improve' };
}

function createMember(params: {
  id: string;
  label: string;
  role: string;
  palette: BeePalette;
  status: PanelMemberStatus;
  modelLabel: string;
  lastLegNumber: number;
  lastMessage: string;
  legsCount: number;
  promotedCount: number;
  wipedCount: number;
}): PanelMember {
  return {
    id: params.id,
    label: params.label,
    role: params.role,
    palette: params.palette,
    status: params.status,
    modelLabel: params.modelLabel,
    lastLegNumber: params.lastLegNumber,
    lastMessage: params.lastMessage,
    legsCount: params.legsCount,
    promotedCount: params.promotedCount,
    wipedCount: params.wipedCount,
    avatarSvg: renderBeeSvg(params.palette, {
      size: 48,
      withHexTile: true,
      status: mapMemberStatusToBeeStatus(params.status),
    }),
  };
}

/**
 * Generates a realistic demo snapshot so the Relay Swarm dashboard renders
 * immediately with full Swarm-style visual polish before a run starts.
 */
export function createDemoSnapshot(): DashboardSnapshot {
  const direction: OptimizationDirection = 'max';
  const baselineScore = 62.4;
  const bestScore = 79.8;

  const members: PanelMember[] = [
    createMember({
      id: 'coordinator',
      label: '@coordinator',
      role: '接力协调者与产物池',
      palette: 'coordinator',
      status: 'needs_you',
      modelLabel: 'orchestrator',
      lastLegNumber: 8,
      lastMessage: '#8 停滞告警：检测到 worker-2 微调停滞 — 请核查擦除策略或重定向目标。',
      legsCount: 8,
      promotedCount: 4,
      wipedCount: 1,
    }),
    createMember({
      id: 'worker-0',
      label: '@worker-0',
      role: '探索者（均衡）',
      palette: pickPaletteForWorker('worker-0'),
      status: 'done',
      modelLabel: 'worker-balanced',
      lastLegNumber: 7,
      lastMessage: '已晋升 #7（+3.4）：向量化批处理评分器降低了尾延迟，吞吐量提升至 79.8。',
      legsCount: 2,
      promotedCount: 2,
      wipedCount: 0,
    }),
    createMember({
      id: 'worker-1',
      label: '@worker-1',
      role: '探索者（激进）',
      palette: pickPaletteForWorker('worker-1'),
      status: 'standing_by',
      modelLabel: 'worker-aggressive',
      lastLegNumber: 6,
      lastMessage: '已晋升 #6（+5.1）：将缓存键布局切换为扁平类型化缓冲区。',
      legsCount: 2,
      promotedCount: 1,
      wipedCount: 0,
    }),
    createMember({
      id: 'worker-2',
      label: '@worker-2',
      role: '探索者（突破）',
      palette: pickPaletteForWorker('worker-2'),
      status: 'needs_you',
      modelLabel: 'worker-moonshot',
      lastLegNumber: 8,
      lastMessage: '已被 @stall-judge 擦除：连续 3 次超参数微调（增幅 < 0.2）。',
      legsCount: 2,
      promotedCount: 0,
      wipedCount: 1,
    }),
    createMember({
      id: 'worker-3',
      label: '@worker-3',
      role: '探索者（保守）',
      palette: pickPaletteForWorker('worker-3'),
      status: 'active',
      modelLabel: 'worker-conservative',
      lastLegNumber: 5,
      lastMessage: '已晋升 #5（+4.2）：裁剪冗余 AST 通道并稳定了评估方差。',
      legsCount: 2,
      promotedCount: 1,
      wipedCount: 0,
    }),
    createMember({
      id: 'stall-judge',
      label: '@stall-judge',
      role: '独立停滞判定与擦除裁判',
      palette: 'judge',
      status: 'standing_by',
      modelLabel: 'judge-v1',
      lastLegNumber: 8,
      lastMessage: '在第 #8 轮标记 stall_micro_tuning（置信度 0.87），已发出擦除建议。',
      legsCount: 8,
      promotedCount: 0,
      wipedCount: 1,
    }),
  ];

  const alerts: PanelAlert[] = [
    {
      id: 'alert-stall-leg-8',
      title: '@coordinator 似乎已卡住',
      message: '@worker-2 触发 stall_micro_tuning：在耐心窗口内无结构性进展（增幅 +0.1 < 阈值 0.5）。',
      severity: 'warning',
      memberId: 'coordinator',
      legNumber: 8,
    },
  ];

  const threads: PanelThread[] = [
    {
      id: 'thread-worker-0',
      title: '向量化批处理评分器',
      description: '用类型化分块批处理评分替换逐行评估循环。',
      status: 'done',
      completed: 2,
      total: 2,
      memberId: 'worker-0',
      legNumber: 7,
      detail: '已晋升 art_007（得分 79.8，+3.4）',
    },
    {
      id: 'thread-worker-1',
      title: '扁平缓冲区缓存布局',
      description: '重构快照查询索引以提升连续缓存局部性。',
      status: 'done',
      completed: 2,
      total: 2,
      memberId: 'worker-1',
      legNumber: 6,
      detail: '已晋升 art_006（得分 76.4，+5.1）',
    },
    {
      id: 'thread-worker-3',
      title: 'AST 通道裁剪与方差校验',
      description: '移除重复序列化通道并收紧评估护栏。',
      status: 'done',
      completed: 2,
      total: 2,
      memberId: 'worker-3',
      legNumber: 5,
      detail: '已晋升 art_005（得分 71.3，+4.2）',
    },
    {
      id: 'thread-worker-2',
      title: '高激进启发式探索',
      description: '基于 top-K 父代快照的高激进结构化探索。',
      status: 'stalled',
      completed: 1,
      total: 2,
      memberId: 'worker-2',
      legNumber: 8,
      detail: 'stall_micro_tuning 已触发擦除，等待新的结构化假设。',
    },
  ];

  const posts: PanelBoardPost[] = [
    {
      id: 'post-leg-1',
      legNumber: 1,
      from: '@coordinator',
      to: '@all',
      timestamp: '14:02',
      status: 'info',
      verdict: 'baseline',
      score: 62.4,
      summary: '已使用基准快照 `art_000` 初始化产物池（得分 62.4，方向：max）。',
      durationMs: 4200,
      costUsd: 0.0,
    },
    {
      id: 'post-leg-2',
      legNumber: 2,
      from: '@worker-0',
      to: '@coordinator',
      timestamp: '14:09',
      status: 'promoted',
      verdict: 'promoted',
      score: 67.1,
      delta: 4.7,
      summary: '消除热点评估循环中的重复 JSON 解析；已晋升 `art_002`。',
      diffSummary: 'modified: [src/scorer.ts] (+42/-29 lines, net +13)',
      durationMs: 48200,
      costUsd: 0.14,
    },
    {
      id: 'post-leg-3',
      legNumber: 3,
      from: '@worker-1',
      to: '@coordinator',
      timestamp: '14:15',
      status: 'rejected',
      verdict: 'no_improve',
      score: 66.2,
      delta: -0.9,
      summary: '实验性工作池分片增加了 IPC 开销；已回退至父代 `art_002`。',
      diffSummary: 'modified: [src/runner.ts] (+68/-21 lines, net +47)',
      durationMs: 53100,
      costUsd: 0.18,
    },
    {
      id: 'post-leg-4',
      legNumber: 4,
      from: '@worker-2',
      to: '@coordinator',
      timestamp: '14:21',
      status: 'rejected',
      verdict: 'no_improve',
      score: 67.2,
      delta: 0.1,
      summary: '微调批处理阈值 64 -> 72；边际收益低于阈值（0.5）。',
      diffSummary: 'modified: [src/config.ts] (+2/-2 lines, net +0)',
      durationMs: 39400,
      costUsd: 0.11,
    },
    {
      id: 'post-leg-5',
      legNumber: 5,
      from: '@worker-3',
      to: '@coordinator',
      timestamp: '14:29',
      status: 'promoted',
      verdict: 'promoted',
      score: 71.3,
      delta: 4.2,
      summary: '裁剪冗余 AST 序列化通道并稳定校验和验证。',
      diffSummary: 'modified: [src/pipeline.ts] (+31/-54 lines, net -23)',
      durationMs: 46700,
      costUsd: 0.16,
    },
    {
      id: 'post-leg-6',
      legNumber: 6,
      from: '@worker-1',
      to: '@coordinator',
      timestamp: '14:38',
      status: 'promoted',
      verdict: 'promoted',
      score: 76.4,
      delta: 5.1,
      summary: '从 `art_002` 回溯，使用扁平类型化缓冲区重写缓存键布局。',
      diffSummary: 'modified: [src/cache.ts, src/index.ts] (+87/-44 lines, net +43)',
      durationMs: 61500,
      costUsd: 0.22,
    },
    {
      id: 'post-leg-7',
      legNumber: 7,
      from: '@worker-0',
      to: '@coordinator',
      timestamp: '14:46',
      status: 'promoted',
      verdict: 'promoted',
      score: 79.8,
      delta: 3.4,
      summary: '零拷贝切片视图向量化批处理评分器；刷新全局最佳 `art_007`。',
      diffSummary: 'modified: [src/scorer.ts, src/batch.ts] (+64/-38 lines, net +26)',
      durationMs: 55300,
      costUsd: 0.19,
      isNew: true,
    },
    {
      id: 'post-leg-8',
      legNumber: 8,
      from: '@stall-judge',
      to: '@worker-2',
      timestamp: '14:52',
      status: 'wiped',
      verdict: 'stall_micro_tuning',
      score: 79.9,
      delta: 0.1,
      summary: '检测到微调停滞（非结构化改动占比 0.85），已擦除工作区准备干净重启。',
      diffSummary: 'modified: [src/config.ts] (+3/-3 lines, net +0)',
      durationMs: 36800,
      costUsd: 0.12,
      isNew: true,
    },
  ];

  const edges: PanelGraphEdge[] = [
    {
      id: 'edge-1',
      from: 'coordinator',
      to: 'worker-0',
      kind: 'promoted',
      legNumber: 2,
      label: 'art_002 (+4.7)',
      timestamp: '14:09',
    },
    {
      id: 'edge-2',
      from: 'coordinator',
      to: 'worker-1',
      kind: 'relay',
      legNumber: 3,
      label: '派发',
      timestamp: '14:15',
    },
    {
      id: 'edge-3',
      from: 'coordinator',
      to: 'worker-3',
      kind: 'promoted',
      legNumber: 5,
      label: 'art_005 (+4.2)',
      timestamp: '14:29',
    },
    {
      id: 'edge-4',
      from: 'worker-1',
      to: 'coordinator',
      kind: 'promoted',
      legNumber: 6,
      label: 'art_006 (+5.1)',
      timestamp: '14:38',
    },
    {
      id: 'edge-5',
      from: 'worker-0',
      to: 'coordinator',
      kind: 'promoted',
      legNumber: 7,
      label: 'art_007 (+3.4)',
      timestamp: '14:46',
    },
    {
      id: 'edge-6',
      from: 'stall-judge',
      to: 'worker-2',
      kind: 'wiped',
      legNumber: 8,
      label: 'stall_micro_tuning',
      timestamp: '14:52',
    },
    {
      id: 'edge-7',
      from: 'coordinator',
      to: 'worker-2',
      kind: 'waiting',
      legNumber: 8,
      label: '等待重启',
      timestamp: '14:52',
    },
  ];

  const metrics: ScalingMetrics = {
    totalLegs: 8,
    improvedLegs: 4,
    wipedLegs: 1,
    tamperedLegs: 0,
    breakthroughRate: 0.5,
    wipeRate: 0.125,
    medianDurationMs: 47450,
    totalCostUsd: 1.12,
    costPerImprovementUsd: 0.28,
    baselineScore,
    bestScore,
    totalDelta: roundTo(bestScore - baselineScore, 4),
  };

  return {
    title: 'Relay Swarm 优化面板',
    goal: '在防止微调停滞与工作区篡改的前提下，最大化评估基准吞吐量。',
    isLive: true,
    generatedAt: new Date().toISOString(),
    direction,
    allowPeerChat: false,
    baselineScore,
    bestScore,
    totalLegs: 8,
    promotedLegs: 4,
    wipedLegs: 1,
    tamperedLegs: 0,
    openThreads: 1,
    elapsedLabel: '50分12秒',
    metrics,
    alerts,
    threads,
    members,
    posts,
    edges,
    allBeesSvg: renderAllBeesClusterSvg(48),
    coordinatorSvg: renderBeeSvg('coordinator', { size: 28 }),
  };
}

/**
 * Defensively transforms live `pool.json` and JSONL leg logs into a complete,
 * serializable `DashboardSnapshot`. Never throws on empty or partial inputs.
 */
export function buildSnapshotFromState(input: BuildSnapshotInput): DashboardSnapshot {
  const pool = input.pool ?? null;
  const logs = Array.isArray(input.logs) ? input.logs : [];
  const direction: OptimizationDirection =
    input.direction ?? pool?.direction ?? 'max';
  const isLive = input.isLive ?? logs.some((entry) => entry.status === 'running');
  const allowPeerChat =
    input.allowPeerChat ?? logs.some((entry) => entry.peerChatEnabled);

  const metrics: ScalingMetrics =
    input.metrics ?? deriveMetricsFromLogs(logs, pool, direction);

  const history = Array.isArray(pool?.history) ? pool.history : [];
  const totalLegs = Math.max(logs.length, metrics.totalLegs || 0);
  const promotedLegs = logs.length > 0
    ? logs.filter((entry) => entry.improved).length
    : metrics.improvedLegs;
  const wipedLegs = logs.length > 0
    ? logs.filter((entry) => entry.wiped).length
    : metrics.wipedLegs;
  const tamperedLegs = logs.length > 0
    ? logs.filter((entry) => entry.tampered).length
    : metrics.tamperedLegs;

  let totalDurationMs = 0;
  for (const entry of logs) {
    if (isFiniteNumber(entry.durationMs) && entry.durationMs > 0) {
      totalDurationMs += entry.durationMs;
    }
  }

  const workerIds = new Set<number>();
  for (const entry of logs) {
    if (isFiniteNumber(entry.workerId)) workerIds.add(entry.workerId);
  }
  for (const snap of history) {
    if (snap && isFiniteNumber(snap.workerId)) workerIds.add(snap.workerId);
  }
  const sortedWorkerIds = [...workerIds].sort((a, b) => a - b);

  const posts: PanelBoardPost[] = [];
  const alerts: PanelAlert[] = [];
  const edges: PanelGraphEdge[] = [];
  const recentThreshold = Math.max(0, logs.length - 2);

  logs.forEach((entry, idx) => {
    const legNum = isFiniteNumber(entry.legIndex) ? entry.legIndex : idx + 1;
    const workerIdStr = `worker-${isFiniteNumber(entry.workerId) ? entry.workerId : 0}`;
    const workerLabel = `@${workerIdStr}`;
    const { status, verdict } = classifyLogPost(entry);
    const ts = formatShortTime(entry.finishedAt || entry.startedAt);
    const baseline = isFiniteNumber(entry.target?.baselineScore)
      ? entry.target.baselineScore
      : metrics.baselineScore;
    const score = isFiniteNumber(entry.finalScore) ? entry.finalScore : undefined;
    const rawDelta =
      score !== undefined && baseline !== null && isFiniteNumber(baseline)
        ? scoreDelta(score, baseline, direction)
        : Number.NaN;
    const delta = Number.isFinite(rawDelta) ? roundTo(rawDelta, 4) : undefined;

    const from = entry.wiped || status === 'stalled' ? '@stall-judge' : workerLabel;
    const to = entry.wiped || status === 'stalled' ? workerLabel : '@coordinator';
    const summaryParts: string[] = [];
    if (entry.judgeDecision?.reason) {
      summaryParts.push(entry.judgeDecision.reason);
    } else if (entry.improved) {
      summaryParts.push(`已晋升产物 ${entry.publishedArtifactId ?? entry.legId}。`);
    } else if (entry.tampered) {
      summaryParts.push('评估完整性校验发现文件被篡改。');
    } else if (entry.evalResult?.error) {
      summaryParts.push(entry.evalResult.error);
    } else {
      summaryParts.push(`第 ${legNum} 轮结束，状态：${entry.status}。`);
    }

    posts.push({
      id: `post-${entry.legId || legNum}`,
      legNumber: legNum,
      from,
      to,
      timestamp: ts,
      status,
      verdict,
      score,
      delta,
      summary: summaryParts.join(' '),
      diffSummary: entry.diffSummary,
      durationMs: isFiniteNumber(entry.durationMs) ? entry.durationMs : 0,
      costUsd: isFiniteNumber(entry.costUsd) ? roundTo(entry.costUsd, 4) : 0,
      isNew: idx >= recentThreshold && logs.length > 0,
    });

    if (entry.tampered) {
      alerts.push({
        id: `alert-tampered-${entry.legId || legNum}`,
        title: `${workerLabel} 检测到篡改`,
        message: `第 #${legNum} 轮未通过完整性校验，已隔离。`,
        severity: 'error',
        memberId: workerIdStr,
        legNumber: legNum,
      });
    } else if (
      entry.wiped ||
      entry.judgeDecision?.verdict === 'stall_micro_tuning' ||
      entry.judgeDecision?.verdict === 'stall_plateau'
    ) {
      alerts.push({
        id: `alert-stall-${entry.legId || legNum}`,
        title: `${workerLabel} 已停滞`,
        message: entry.judgeDecision?.reason ?? `第 #${legNum} 轮已被停滞裁判擦除。`,
        severity: 'warning',
        memberId: workerIdStr,
        legNumber: legNum,
      });
    }

    const edgeKind: PanelEdgeKind = entry.wiped
      ? 'wiped'
      : entry.improved
        ? 'promoted'
        : entry.status === 'running'
          ? 'waiting'
          : 'relay';
    edges.push({
      id: `edge-${entry.legId || legNum}`,
      from: entry.wiped ? 'stall-judge' : workerIdStr,
      to: entry.wiped ? workerIdStr : 'coordinator',
      kind: edgeKind,
      legNumber: legNum,
      label: delta !== undefined ? `${delta >= 0 ? '+' : ''}${delta}` : verdict,
      timestamp: ts,
    });
  });

  const threads: PanelThread[] = [];
  const members: PanelMember[] = [];

  const lastLog = logs[logs.length - 1];
  const coordStatus: PanelMemberStatus =
    alerts.length > 0 ? 'needs_you' : isLive ? 'active' : totalLegs > 0 ? 'done' : 'standing_by';
  members.push(
    createMember({
      id: 'coordinator',
      label: '@coordinator',
      role: '接力协调者与产物池',
      palette: 'coordinator',
      status: coordStatus,
      modelLabel: 'orchestrator',
      lastLegNumber: lastLog && isFiniteNumber(lastLog.legIndex) ? lastLog.legIndex : totalLegs,
      lastMessage:
        alerts[0]?.title ??
        (lastLog
          ? `最新第 #${lastLog.legIndex} 轮：${lastLog.improved ? '已晋升' : lastLog.status}。`
          : '等待接力轮次启动。'),
      legsCount: totalLegs,
      promotedCount: promotedLegs,
      wipedCount: wipedLegs,
    }),
  );

  for (const workerId of sortedWorkerIds) {
    const memberId = `worker-${workerId}`;
    const workerLogs = logs.filter((entry) => entry.workerId === workerId);
    const lastWorkerLog = workerLogs[workerLogs.length - 1];
    const promotedCount = workerLogs.filter((entry) => entry.improved).length;
    const wipedCount = workerLogs.filter((entry) => entry.wiped).length;
    const completedCount = workerLogs.filter(
      (entry) => entry.status === 'completed' || entry.improved || entry.wiped,
    ).length;

    let status: PanelMemberStatus = 'standing_by';
    let threadStatus: PanelThreadStatus = 'done';
    if (lastWorkerLog) {
      if (lastWorkerLog.status === 'running') {
        status = 'active';
        threadStatus = 'running';
      } else if (lastWorkerLog.tampered) {
        status = 'needs_you';
        threadStatus = 'needs_you';
      } else if (lastWorkerLog.wiped) {
        status = 'wiped';
        threadStatus = 'wiped';
      } else if (
        lastWorkerLog.judgeDecision?.verdict === 'stall_micro_tuning' ||
        lastWorkerLog.judgeDecision?.verdict === 'stall_plateau'
      ) {
        status = 'needs_you';
        threadStatus = 'stalled';
      } else if (lastWorkerLog.improved) {
        status = 'done';
        threadStatus = 'done';
      }
    }

    const lastLegNum =
      lastWorkerLog && isFiniteNumber(lastWorkerLog.legIndex)
        ? lastWorkerLog.legIndex
        : 0;
    const lastMsg = lastWorkerLog
      ? lastWorkerLog.diffSummary ??
        lastWorkerLog.judgeDecision?.reason ??
        `第 #${lastLegNum} 轮（${lastWorkerLog.status}）`
      : '等待首个任务分配。';

    members.push(
      createMember({
        id: memberId,
        label: `@${memberId}`,
        role: lastWorkerLog?.target?.profile
          ? `探索者（${lastWorkerLog.target.profile}）`
          : '接力工作者',
        palette: pickPaletteForWorker(memberId),
        status,
        modelLabel: lastWorkerLog?.target?.profile ?? 'worker',
        lastLegNumber: lastLegNum,
        lastMessage: lastMsg,
        legsCount: workerLogs.length,
        promotedCount,
        wipedCount,
      }),
    );

    threads.push({
      id: `thread-${memberId}`,
      title: `Worker ${workerId} 接力轨迹`,
      description:
        lastWorkerLog?.target?.rationale ?? '从 top-K 产物池执行分配的优化轮次。',
      status: threadStatus,
      completed: completedCount,
      total: Math.max(1, workerLogs.length),
      memberId,
      legNumber: lastLegNum,
      detail: lastMsg,
    });
  }

  const judgeAlerts = alerts.filter((a) => a.severity === 'warning').length;
  members.push(
    createMember({
      id: 'stall-judge',
      label: '@stall-judge',
      role: '独立停滞判定与擦除裁判',
      palette: 'judge',
      status: judgeAlerts > 0 ? 'needs_you' : 'standing_by',
      modelLabel: 'judge-v1',
      lastLegNumber: totalLegs,
      lastMessage:
        wipedLegs > 0
          ? `在已观测的 ${totalLegs} 轮中触发了 ${wipedLegs} 次擦除。`
          : `正在监控 ${totalLegs} 轮，排查平台期或微调停滞。`,
      legsCount: totalLegs,
      promotedCount: 0,
      wipedCount: wipedLegs,
    }),
  );

  const openThreads = threads.filter(
    (t) => t.status === 'running' || t.status === 'needs_you' || t.status === 'stalled',
  ).length;

  return {
    title: input.title ?? 'Relay Swarm 优化面板',
    goal:
      input.goal ??
      (totalLegs > 0
        ? `在 ${totalLegs} 轮内优化产物得分（${direction}）。`
        : '等待首轮接力启动。'),
    isLive,
    generatedAt: new Date().toISOString(),
    direction,
    allowPeerChat,
    baselineScore:
      metrics.baselineScore !== null && isFiniteNumber(metrics.baselineScore)
        ? metrics.baselineScore
        : undefined,
    bestScore:
      metrics.bestScore !== null && isFiniteNumber(metrics.bestScore)
        ? metrics.bestScore
        : undefined,
    totalLegs,
    promotedLegs,
    wipedLegs,
    tamperedLegs,
    openThreads,
    elapsedLabel: formatElapsedMs(totalDurationMs),
    metrics,
    alerts,
    threads,
    members,
    posts,
    edges,
    allBeesSvg: renderAllBeesClusterSvg(48),
    coordinatorSvg: renderBeeSvg('coordinator', { size: 28 }),
  };
}
