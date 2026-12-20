/**
 * Test-only dashboard snapshot fixture.
 * Never imported by runtime code (`src/`, `sidecars/`, `scripts/`) or packaged
 * into plugin artifacts.
 */

import {
  pickPaletteForWorker,
  renderAllBeesClusterSvg,
  renderBeeSvg,
  type BeePalette,
  type BeeStatus,
} from '../../src/bee-avatars.ts';
import type {
  DashboardSnapshot,
  PanelAlert,
  PanelBoardPost,
  PanelGraphEdge,
  PanelMember,
  PanelMemberStatus,
  PanelThread,
} from '../../src/dashboard-types.ts';
import type { ScalingMetrics } from '../../src/logger.ts';
import type { OptimizationDirection } from '../../src/types.ts';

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

function createFixtureMember(params: {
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
    ...params,
    avatarSvg: renderBeeSvg(params.palette, {
      size: 48,
      withHexTile: true,
      status: mapMemberStatusToBeeStatus(params.status),
    }),
  };
}

/**
 * Generates a populated 8-leg snapshot strictly for unit, XSS, WCAG, and PBT
 * regression tests.
 */
export function createTestDashboardSnapshot(): DashboardSnapshot {
  const direction: OptimizationDirection = 'max';
  const baselineScore = 62.4;
  const bestScore = 79.8;

  const members: PanelMember[] = [
    createFixtureMember({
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
    createFixtureMember({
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
    createFixtureMember({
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
    createFixtureMember({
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
    createFixtureMember({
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
    createFixtureMember({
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
    { id: 'edge-1', from: 'coordinator', to: 'worker-0', kind: 'promoted', legNumber: 2, label: 'art_002 (+4.7)', timestamp: '14:09' },
    { id: 'edge-2', from: 'coordinator', to: 'worker-1', kind: 'relay', legNumber: 3, label: '派发', timestamp: '14:15' },
    { id: 'edge-3', from: 'coordinator', to: 'worker-3', kind: 'promoted', legNumber: 5, label: 'art_005 (+4.2)', timestamp: '14:29' },
    { id: 'edge-4', from: 'worker-1', to: 'coordinator', kind: 'promoted', legNumber: 6, label: 'art_006 (+5.1)', timestamp: '14:38' },
    { id: 'edge-5', from: 'worker-0', to: 'coordinator', kind: 'promoted', legNumber: 7, label: 'art_007 (+3.4)', timestamp: '14:46' },
    { id: 'edge-6', from: 'stall-judge', to: 'worker-2', kind: 'wiped', legNumber: 8, label: 'stall_micro_tuning', timestamp: '14:52' },
    { id: 'edge-7', from: 'coordinator', to: 'worker-2', kind: 'waiting', legNumber: 8, label: '等待重启', timestamp: '14:52' },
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
    totalDelta: Math.round((bestScore - baselineScore) * 10000) / 10000,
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
