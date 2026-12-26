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
  conversationId?: string;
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
  connected?: boolean;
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
  connected?: boolean;
  pool?: ArtifactPool | null;
  logs?: readonly LogEntry[];
  metrics?: ScalingMetrics | null;
  direction?: OptimizationDirection;
  allowPeerChat?: boolean;
  coordinatorConversationId?: string;
}

function sanitizeConversationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    trimmed.includes('..') ||
    /[\0\r\n]/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function roundTo(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  if (!Number.isFinite(rounded)) return Object.is(value, -0) ? 0 : value;
  return Object.is(rounded, -0) ? 0 : rounded;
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
  if (
    firstLog !== undefined &&
    firstLog.target?.baselineKnown !== false &&
    isFiniteNumber(firstLog.target?.baselineScore)
  ) {
    baselineScore = firstLog.target.baselineScore;
  }

  for (const entry of logs) {
    if (entry.improved) improvedLegs += 1;
    if (entry.wiped) wipedLegs += 1;
    if (entry.tampered) tamperedLegs += 1;
    if (isFiniteNumber(entry.costUsd) && entry.costUsd >= 0) totalCostUsd += entry.costUsd;
    if (isFiniteNumber(entry.durationMs) && entry.durationMs >= 0) {
      durations.push(entry.durationMs);
    }
    if (!entry.tampered && isFiniteNumber(entry.finalScore)) {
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
  conversationId?: string;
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
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    avatarSvg: renderBeeSvg(params.palette, {
      size: 48,
      withHexTile: true,
      status: mapMemberStatusToBeeStatus(params.status),
    }),
  };
}

/**
 * Defensively transforms live `store/pool.json` and JSONL leg logs into a complete,
 * serializable `DashboardSnapshot`. Never throws on empty or partial inputs.
 */
export function buildSnapshotFromState(input: BuildSnapshotInput): DashboardSnapshot {
  const pool = input.pool ?? null;
  const logs = (Array.isArray(input.logs) ? input.logs : []).filter(
    (entry): entry is LegLogEntry => Boolean(entry) && typeof entry === 'object',
  );
  const direction: OptimizationDirection =
    input.direction ?? pool?.direction ?? 'max';
  const rawIsLive = input.isLive ?? logs.some((entry) => entry.status === 'running');
  const connected = input.connected ?? (input.isLive === true);
  const allowPeerChat =
    input.allowPeerChat ?? logs.some((entry) => entry.peerChatEnabled);

  const metrics: ScalingMetrics =
    input.metrics ?? deriveMetricsFromLogs(logs, pool, direction);

  const history = Array.isArray(pool?.history) ? pool.history : [];
  const totalLegs = Math.max(logs.length, isFiniteNumber(metrics.totalLegs) && metrics.totalLegs >= 0 ? metrics.totalLegs : 0);
  const promotedLegs = logs.length > 0
    ? logs.filter((entry) => entry.improved).length
    : (isFiniteNumber(metrics.improvedLegs) && metrics.improvedLegs >= 0 ? metrics.improvedLegs : 0);
  const wipedLegs = logs.length > 0
    ? logs.filter((entry) => entry.wiped).length
    : (isFiniteNumber(metrics.wipedLegs) && metrics.wipedLegs >= 0 ? metrics.wipedLegs : 0);
  const tamperedLegs = logs.length > 0
    ? logs.filter((entry) => entry.tampered).length
    : (isFiniteNumber(metrics.tamperedLegs) && metrics.tamperedLegs >= 0 ? metrics.tamperedLegs : 0);

  let totalDurationMs = 0;
  for (const entry of logs) {
    if (isFiniteNumber(entry.durationMs) && entry.durationMs > 0) {
      totalDurationMs += entry.durationMs;
    }
  }

  const workerIds = new Set<number>();
  for (const entry of logs) {
    workerIds.add(isFiniteNumber(entry.workerId) ? entry.workerId : 0);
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
    const score = isFiniteNumber(entry.finalScore)
      ? (Object.is(entry.finalScore, -0) ? 0 : entry.finalScore)
      : undefined;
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
      costUsd: isFiniteNumber(entry.costUsd) && entry.costUsd >= 0 ? roundTo(entry.costUsd, 4) : 0,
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
        message:
          entry.judgeDecision?.reason ??
          (entry.wiped
            ? `第 #${legNum} 轮已被停滞裁判擦除。`
            : `第 #${legNum} 轮被停滞裁判标记为停滞。`),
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
    const isStallEdge = Boolean(entry.wiped || status === 'stalled');
    edges.push({
      id: `edge-${entry.legId || legNum}`,
      from: isStallEdge ? 'stall-judge' : workerIdStr,
      to: isStallEdge ? workerIdStr : 'coordinator',
      kind: edgeKind,
      legNumber: legNum,
      label: delta !== undefined ? `${delta >= 0 ? '+' : ''}${delta}` : verdict,
      timestamp: ts,
    });
  });

  const threads: PanelThread[] = [];
  const members: PanelMember[] = [];

  const isEmpty =
    totalLegs === 0 &&
    posts.length === 0 &&
    threads.length === 0 &&
    history.length === 0;
  const isLive = isEmpty ? false : rawIsLive;
  const lastLog = logs[logs.length - 1];
  const coordStatus: PanelMemberStatus =
    alerts.length > 0
      ? 'needs_you'
      : isLive
        ? 'active'
        : totalLegs > 0
          ? 'done'
          : 'standing_by';
  let coordinatorConversationId: string | undefined;
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const candidate = sanitizeConversationId(logs[i]?.ownerConversationId);
    if (candidate) {
      coordinatorConversationId = candidate;
      break;
    }
  }
  if (!coordinatorConversationId) {
    coordinatorConversationId = sanitizeConversationId(input.coordinatorConversationId);
  }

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
          ? `最新第 #${isFiniteNumber(lastLog.legIndex) ? lastLog.legIndex : totalLegs} 轮：${lastLog.improved ? '已晋升' : lastLog.status}。`
          : '等待接力轮次启动。'),
      legsCount: totalLegs,
      promotedCount: promotedLegs,
      wipedCount: wipedLegs,
      conversationId: coordinatorConversationId,
    }),
  );

  for (const workerId of sortedWorkerIds) {
    const memberId = `worker-${workerId}`;
    const workerLogs = logs.filter(
      (entry) => (isFiniteNumber(entry.workerId) ? entry.workerId : 0) === workerId,
    );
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

    let workerConversationId: string | undefined;
    for (let i = workerLogs.length - 1; i >= 0; i -= 1) {
      const candidate = sanitizeConversationId(workerLogs[i]?.workerConversationId);
      if (candidate) {
        workerConversationId = candidate;
        break;
      }
    }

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
        conversationId: workerConversationId,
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
          : totalLegs === 0 && isEmpty
            ? '等待接力启动后开始监控停滞状态。'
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
    connected,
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
