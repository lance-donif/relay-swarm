/**
 * Standalone, zero-dependency dark-mode HTML dashboard renderer for Relay Swarm.
 * Mirrors the Antigravity Swarm visual aesthetic with crisp pixel-art bee avatars,
 * four routed tabs (`Overview`, `Board`, `Members`, `Graph`), safe JSON hydration,
 * keyboard shortcuts, and optional SSE hook.
 */

import { renderBeeSvg, type BeeStatus } from './bee-avatars.ts';
import type {
  DashboardSnapshot,
  PanelBoardPost,
  PanelGraphEdge,
  PanelMember,
  PanelMemberStatus,
  PanelThread,
} from './dashboard-types.ts';

export interface RenderDashboardOptions {
  sseUrl?: string;
  stateUrl?: string;
  pollIntervalMs?: number;
  preloadJs?: boolean;
  cspMeta?: string;
}

/**
 * Escapes HTML special characters for safe inclusion in element text and attributes.
 */
export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Serializes arbitrary JSON-compatible data for safe inline `<script>` embedding.
 * Escapes `<`, `>`, `&`, and JS line/paragraph separators (0x2028, 0x2029) to prevent `</script>` XSS breakouts
 * and JS parser hazards.
 */
export function escapeJsonForScript(data: unknown): string {
  const json = data === undefined ? 'null' : JSON.stringify(data);
  if (typeof json !== 'string') return 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function formatScore(value: number | undefined | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '--';
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatDelta(value: number | undefined | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const rawRounded = Number.isInteger(value) ? String(value) : value.toFixed(1);
  const rounded = rawRounded === '-0' || rawRounded === '-0.0' ? rawRounded.slice(1) : rawRounded;
  return value > 0 ? `+${rounded}` : rounded;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0.00';
  return `$${costUsd.toFixed(2)}`;
}

function formatPercent(rate: number): string {
  if (!Number.isFinite(rate)) return '0.0%';
  const pct = Math.max(0, Math.min(100, rate * 100));
  return `${pct.toFixed(1)}%`;
}

function formatThreadStatusLabel(status: string): string {
  switch (status) {
    case 'done':
      return '已完成';
    case 'running':
      return '运行中';
    case 'stalled':
      return '停滞';
    case 'needs_you':
      return '需要你关注';
    case 'wiped':
      return '已擦除';
    default:
      return status.replace(/_/g, ' ');
  }
}

function formatMemberStatusLabel(status: string): string {
  switch (status) {
    case 'done':
      return '已完成';
    case 'active':
      return '运行中';
    case 'needs_you':
      return '需要你关注';
    case 'wiped':
      return '已擦除';
    case 'standing_by':
      return '待命中';
    default:
      return status.replace(/_/g, ' ');
  }
}

function formatEdgeKindLabel(kind: PanelGraphEdge['kind']): string {
  switch (kind) {
    case 'promoted':
      return '已晋升';
    case 'relay':
      return '接力传递';
    case 'waiting':
      return '等待中';
    case 'wiped':
      return '已擦除';
  }
}

function formatCoordinatorSnippet(
  snapshot: DashboardSnapshot,
  coordinatorMessage: string,
): string {
  const latestPost =
    snapshot.posts.length > 0 ? snapshot.posts[snapshot.posts.length - 1] : undefined;
  if (latestPost !== undefined) {
    return `#${latestPost.legNumber} 来自 ${latestPost.from}：${latestPost.summary}`;
  }
  return coordinatorMessage;
}

function statusDotClass(status: string): string {
  switch (status) {
    case 'done':
    case 'promoted':
      return 'dot-green';
    case 'needs_you':
    case 'stalled':
    case 'warning':
      return 'dot-amber';
    case 'active':
    case 'running':
    case 'relay':
    case 'info':
      return 'dot-cyan';
    case 'wiped':
    case 'tampered':
    case 'error':
      return 'dot-red';
    default:
      return 'dot-muted';
  }
}

function renderStatusPill(status: string): string {
  switch (status) {
    case 'done':
      return '<span class="pill pill-green">已完成</span>';
    case 'promoted':
      return '<span class="pill pill-green">已晋升</span>';
    case 'needs_you':
      return '<span class="pill pill-amber">需要你关注</span>';
    case 'stalled':
      return '<span class="pill pill-amber">停滞</span>';
    case 'active':
    case 'running':
      return '<span class="pill pill-cyan">运行中</span>';
    case 'wiped':
      return '<span class="pill pill-red">已擦除</span>';
    case 'tampered':
      return '<span class="pill pill-red">被篡改</span>';
    case 'rejected':
      return '<span class="pill pill-muted">已拒绝</span>';
    case 'info':
      return '<span class="pill pill-cyan">信息</span>';
    default:
      return `<span class="pill pill-muted">${escapeHtml(status.replace(/_/g, ' '))}</span>`;
  }
}

/**
 * Escapes HTML first, then wraps backtick-delimited inline code snippets
 * in crisp `<code>` chips. Zero XSS risk.
 */
function formatInlineCode(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
}

const BOARD_FILTER_DEFS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'promoted', label: '已晋升' },
  { key: 'rejected', label: '已拒绝' },
  { key: 'wiped', label: '已擦除' },
  { key: 'stalled', label: '停滞' },
  { key: 'tampered', label: '被篡改' },
];

function isEmptyRunSnapshot(snapshot: DashboardSnapshot): boolean {
  return (
    snapshot.totalLegs === 0 &&
    snapshot.posts.length === 0 &&
    snapshot.threads.length === 0 &&
    !Number.isFinite(snapshot.bestScore) &&
    !Number.isFinite(snapshot.baselineScore)
  );
}

function renderOverviewPanel(snapshot: DashboardSnapshot): string {
  const alertCount = snapshot.alerts.length;
  const totalThreads = snapshot.threads.length;
  const isEmptyRun = isEmptyRunSnapshot(snapshot);
  const hasBest =
    typeof snapshot.bestScore === 'number' && Number.isFinite(snapshot.bestScore);
  const hasBaseline =
    typeof snapshot.baselineScore === 'number' && Number.isFinite(snapshot.baselineScore);
  const rawDelta =
    hasBest && hasBaseline
      ? snapshot.direction === 'min'
        ? (snapshot.baselineScore as number) - (snapshot.bestScore as number)
        : (snapshot.bestScore as number) - (snapshot.baselineScore as number)
      : Number.NaN;
  const deltaBadgeText = Number.isFinite(rawDelta)
    ? formatDelta(rawDelta)
    : snapshot.metrics.totalDelta !== null && Number.isFinite(snapshot.metrics.totalDelta)
      ? formatDelta(snapshot.metrics.totalDelta)
      : '';
  const deltaPillClass =
    Number.isFinite(rawDelta) && rawDelta > 0
      ? 'pill-green'
      : Number.isFinite(rawDelta) && rawDelta < 0
        ? 'pill-red'
        : 'pill-muted';

  const scoreBadgeMarkup =
    hasBest || hasBaseline
      ? `<div class="goal-score-badge" aria-label="得分演进">
          <div class="score-badge-top">
            <span class="score-dir mono">${escapeHtml(snapshot.direction)}</span>
            ${
              deltaBadgeText
                ? `<span class="pill ${deltaPillClass} mono">${escapeHtml(deltaBadgeText)}</span>`
                : ''
            }
          </div>
          <div class="score-badge-vals mono">
            <span class="muted">${escapeHtml(formatScore(snapshot.baselineScore))}</span>
            <span class="score-arrow" aria-hidden="true">&rarr;</span>
            <strong>${escapeHtml(formatScore(snapshot.bestScore))}</strong>
          </div>
        </div>`
      : '';

  const alertsMarkup =
    alertCount > 0
      ? `<section id="needs-you-card" class="alert-group" aria-label="需要关注">
          <div class="alert-group-head">
            <span class="dot dot-amber"></span>
            <span class="alert-group-title">需要你关注</span>
            <span class="alert-group-count mono">${alertCount}</span>
          </div>
          <div class="alert-list">
            ${snapshot.alerts
              .map((alert) => {
                const jumpQuery =
                  alert.memberId && alert.memberId !== 'coordinator'
                    ? `@${alert.memberId}`
                    : typeof alert.legNumber === 'number' && Number.isFinite(alert.legNumber)
                      ? `#${alert.legNumber}`
                      : '';
                const legAttr =
                  typeof alert.legNumber === 'number' && Number.isFinite(alert.legNumber)
                    ? String(alert.legNumber)
                    : '';
                return `<button type="button" class="alert-item ${
                  alert.severity === 'error' ? 'alert-error' : 'alert-warning'
                }" data-jump-board="${escapeHtml(jumpQuery)}" data-leg="${escapeHtml(legAttr)}">
                  <span class="dot ${alert.severity === 'error' ? 'dot-red' : 'dot-amber'}"></span>
                  <span class="alert-copy">
                    <span class="alert-title">${escapeHtml(alert.title)}</span>
                    <span class="alert-message">${escapeHtml(alert.message)}</span>
                  </span>
                  <span class="chevron" aria-hidden="true">&rsaquo;</span>
                </button>`;
              })
              .join('')}
          </div>
        </section>`
      : '';

  const threadsMarkup =
    totalThreads > 0
      ? snapshot.threads
          .map((thread: PanelThread) => {
            const pct =
              thread.total > 0
                ? Math.max(0, Math.min(100, Math.round((thread.completed / thread.total) * 100)))
                : 0;
            const barClass =
              thread.status === 'done'
                ? 'bar-green'
                : thread.status === 'stalled' || thread.status === 'needs_you'
                  ? 'bar-amber'
                  : thread.status === 'wiped'
                    ? 'bar-red'
                    : 'bar-cyan';
            const jumpQuery = thread.memberId ? `@${thread.memberId}` : `#${thread.legNumber}`;
            return `<article class="thread-card" role="button" tabindex="0" data-member="${escapeHtml(thread.memberId)}" data-leg="${thread.legNumber}" data-jump-board="${escapeHtml(jumpQuery)}" aria-label="在动态中查看 ${escapeHtml(thread.title)}">
              <div class="thread-main">
                <div class="thread-head">
                  <div class="thread-title-wrap">
                    <span class="dot ${statusDotClass(thread.status)}"></span>
                    <span class="thread-title">${escapeHtml(thread.title)}</span>
                    <span class="thread-status muted">${escapeHtml(formatThreadStatusLabel(thread.status))}</span>
                  </div>
                  <div class="thread-progress">
                    <span class="progress-track"><span class="progress-fill ${barClass}" style="width:${pct}%"></span></span>
                    <span class="mono muted thread-ratio">${thread.completed}/${thread.total}</span>
                    <span class="chevron" aria-hidden="true">&rsaquo;</span>
                  </div>
                </div>
                <p class="thread-desc">${escapeHtml(thread.description)}</p>
              </div>
            </article>`;
          })
          .join('')
      : '<div class="empty-card muted">尚未检测到接力记录。运行 <code class="inline-code">/relay-swarm &lt;task&gt;</code> 后此处会自动更新。</div>';

  const coordinator =
    snapshot.members.find((m) => m.id === 'coordinator') ?? snapshot.members[0];
  const workerMembers = snapshot.members.filter((m) => m.id !== 'coordinator');
  const coordinatorSnippet = coordinator
    ? formatCoordinatorSnippet(snapshot, coordinator.lastMessage)
    : '';

  const costPerImp =
    snapshot.metrics.costPerImprovementUsd !== null &&
    Number.isFinite(snapshot.metrics.costPerImprovementUsd)
      ? formatCost(snapshot.metrics.costPerImprovementUsd)
      : '--';

  const telemetryStripMarkup = `<section class="telemetry-strip" aria-label="扩展遥测指标">
      <div class="telemetry-cell">
        <div class="telemetry-label">突破率</div>
        <div class="telemetry-value mono green-text">${escapeHtml(formatPercent(snapshot.metrics.breakthroughRate))}</div>
      </div>
      <div class="telemetry-cell">
        <div class="telemetry-label">擦除率</div>
        <div class="telemetry-value mono ${snapshot.metrics.wipeRate > 0 ? 'amber-text' : ''}">${escapeHtml(formatPercent(snapshot.metrics.wipeRate))}</div>
      </div>
      <div class="telemetry-cell">
        <div class="telemetry-label">中位耗时</div>
        <div class="telemetry-value mono">${escapeHtml(formatDuration(snapshot.metrics.medianDurationMs))}</div>
      </div>
      <div class="telemetry-cell">
        <div class="telemetry-label">单次改进成本</div>
        <div class="telemetry-value mono">${escapeHtml(costPerImp)}</div>
      </div>
    </section>`;

  const coordConvId = coordinator?.conversationId?.trim() ?? '';
  const coordConvAttr = coordConvId ? ` data-conv-id="${escapeHtml(coordConvId)}"` : '';
  const coordActionLabel = coordConvId ? '点击打开协调者对话' : '协调者暂无关联对话 ID';
  const teamStripMarkup = coordinator
    ? `<section class="section-block" aria-label="团队">
        <h2 class="section-heading">团队</h2>
        <button type="button" class="coordinator-card${coordConvId ? '' : ' is-no-conv'}" data-member-label="协调者"${coordConvAttr} title="${escapeHtml(coordActionLabel)}" aria-label="${escapeHtml(coordActionLabel)}">
          <span class="avatar-lg">${coordinator.avatarSvg}</span>
          <span class="coordinator-meta">
            <span class="coordinator-name">协调者</span>
            <span class="coordinator-msg muted">${escapeHtml(coordinatorSnippet)}</span>
          </span>
          <span class="chevron" aria-hidden="true">&rsaquo;</span>
        </button>
        <div class="team-tiles" role="list">
          <button type="button" class="team-tile team-tile-active" data-team-filter="all" aria-pressed="true" title="显示全部成员">
            <span class="tile-avatar">${snapshot.allBeesSvg}</span>
            <span class="tile-label">全部</span>
          </button>
          ${workerMembers
            .map((m: PanelMember) => {
              const wConvId = m.conversationId?.trim() ?? '';
              const wConvAttr = wConvId ? ` data-conv-id="${escapeHtml(wConvId)}"` : '';
              const wLabel = wConvId
                ? `点击打开 ${m.label} 的对话`
                : `${m.label} 暂无关联对话 ID`;
              return `<button type="button" class="team-tile${wConvId ? '' : ' is-no-conv'}" data-member-conv-tile="${escapeHtml(m.id)}" data-member-label="${escapeHtml(m.label)}"${wConvAttr} title="${escapeHtml(wLabel)}" aria-label="${escapeHtml(wLabel)}">
                <span class="tile-avatar">
                  ${m.avatarSvg}
                  <span class="tile-status-dot dot ${statusDotClass(m.status)}"></span>
                </span>
                <span class="tile-label">${escapeHtml(m.label)}</span>
              </button>`;
            })
            .join('')}
        </div>
      </section>`
    : '';

  return `<section class="goal-card">
      <div class="goal-card-body">
        <div class="goal-copy">
          <div class="eyebrow">目标</div>
          <h2 class="goal-title">${escapeHtml(snapshot.title)}</h2>
          <p class="goal-desc">${escapeHtml(snapshot.goal)}</p>
        </div>
        ${scoreBadgeMarkup}
      </div>
    </section>

    <div class="summary-strip">
      <div class="summary-left">
        <span class="check-badge" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>
        </span>
        <span class="summary-text"><strong>${snapshot.promotedLegs} / ${snapshot.totalLegs}</strong> 轮已晋升</span>
      </div>
      <div class="summary-right">
        ${
          alertCount > 0
            ? `<button type="button" class="summary-alert-btn amber-text" data-scroll-target="needs-you-card"><span class="dot dot-amber"></span><span>${alertCount} 项待处理</span></button>`
            : isEmptyRun
              ? `<span class="summary-healthy muted"><span class="dot dot-muted"></span><span>暂无运行</span></span>`
              : `<span class="summary-healthy green-text"><span class="dot dot-green"></span><span>运行健康</span></span>`
        }
        <span class="summary-open muted">${snapshot.openThreads} 个进行中</span>
        <span class="isolation-pill mono" title="成员间私聊隔离设置">allow_peer_chat: ${snapshot.allowPeerChat ? 'true' : 'false'}</span>
      </div>
    </div>

    <section class="section-block" aria-label="任务线程">
      <h2 class="section-heading">任务线程</h2>
      ${alertsMarkup}
      <div class="thread-list">${threadsMarkup}</div>
    </section>

    ${telemetryStripMarkup}

    ${teamStripMarkup}`;
}

function renderBoardPanel(snapshot: DashboardSnapshot): string {
  const memberAvatarMap = new Map<string, string>();
  for (const member of snapshot.members) {
    memberAvatarMap.set(member.label, member.avatarSvg);
    memberAvatarMap.set(member.id, member.avatarSvg);
    memberAvatarMap.set(`@${member.id}`, member.avatarSvg);
  }

  const statusCounts = new Map<string, number>();
  for (const def of BOARD_FILTER_DEFS) {
    statusCounts.set(def.key, 0);
  }
  statusCounts.set('all', snapshot.posts.length);
  for (const post of snapshot.posts) {
    statusCounts.set(post.status, (statusCounts.get(post.status) ?? 0) + 1);
  }

  const chipBarMarkup = `<div id="board-chip-bar" class="board-chip-bar" role="group" aria-label="按状态筛选动态">
      ${BOARD_FILTER_DEFS.map((def) => {
        const count = statusCounts.get(def.key) ?? 0;
        const isActive = def.key === 'all';
        return `<button type="button" class="filter-chip${isActive ? ' is-active' : ''}" data-status-filter="${escapeHtml(def.key)}" aria-pressed="${isActive ? 'true' : 'false'}">
          <span>${escapeHtml(def.label)}</span>
          <span class="chip-count mono" data-chip-count="${escapeHtml(def.key)}">${count}</span>
        </button>`;
      }).join('')}
      <button type="button" id="board-team-chip" class="filter-chip team-filter-chip" data-clear-team-filter="true" hidden>
        <span id="board-team-chip-label">成员</span>
        <span class="chip-close" aria-hidden="true">&times;</span>
      </button>
    </div>`;

  let renderedNewDivider = false;
  const postsMarkup =
    snapshot.posts.length > 0
      ? snapshot.posts
          .map((post: PanelBoardPost, idx: number) => {
            const avatar =
              memberAvatarMap.get(post.from) ??
              memberAvatarMap.get(post.from.replace(/^@/, '')) ??
              snapshot.coordinatorSvg;
            const legNumber =
              typeof post.legNumber === 'number' && Number.isFinite(post.legNumber)
                ? post.legNumber
                : idx + 1;
            const timestamp = post.timestamp || '--:--';
            const deltaText = formatDelta(post.delta);
            const deltaClass =
              typeof post.delta === 'number' && Number.isFinite(post.delta) && post.delta > 0
                ? 'score-delta-pos'
                : typeof post.delta === 'number' && Number.isFinite(post.delta) && post.delta < 0
                  ? 'score-delta-neg'
                  : '';
            const hasExtraVerdict = Boolean(post.verdict && post.verdict !== post.status);
            const hasDetails = Boolean(post.diffSummary || hasExtraVerdict);
            const drawerId = `post-drawer-${legNumber}-${idx}`;
            const showNewDivider = Boolean(post.isNew) && !renderedNewDivider;
            if (showNewDivider) renderedNewDivider = true;

            const searchHaystack = `${post.from} ${post.to} ${post.status} ${post.verdict} ${post.summary} ${post.diffSummary ?? ''} #${legNumber}`.toLowerCase();

            return `${
              showNewDivider ? '<div class="new-divider" data-new-divider="true"><span>新消息</span></div>' : ''
            }<article class="board-post post-${escapeHtml(post.status)}" data-search="${escapeHtml(searchHaystack)}" data-status="${escapeHtml(post.status)}" data-from="${escapeHtml(post.from)}" data-to="${escapeHtml(post.to)}" data-new="${post.isNew ? 'true' : 'false'}" data-leg="${legNumber}">
              <div class="post-avatar">${avatar}</div>
              <div class="post-body">
                <div class="post-header">
                  <div class="post-route">
                    <strong class="post-from">${escapeHtml(post.from)}</strong>
                    <span class="post-arrow muted" aria-hidden="true">&rarr;</span>
                    <span class="post-to muted">${escapeHtml(post.to)}</span>
                  </div>
                  <div class="post-time mono muted">#${legNumber} &middot; ${escapeHtml(timestamp)}</div>
                </div>
                <p class="post-summary">${formatInlineCode(post.summary)}</p>
                <div class="post-meta-row">
                  <div class="post-metrics mono muted">
                    ${renderStatusPill(post.status)}
                    ${
                      typeof post.score === 'number' && Number.isFinite(post.score)
                        ? `<span class="post-score-chip">得分 ${escapeHtml(formatScore(post.score))}${deltaText ? ` <span class="${deltaClass}">(${escapeHtml(deltaText)})</span>` : ''}</span>`
                        : ''
                    }
                    <span class="post-metric-item">${escapeHtml(formatDuration(post.durationMs))}</span>
                    <span class="post-metric-item">${escapeHtml(formatCost(post.costUsd))}</span>
                  </div>
                  ${
                    hasDetails
                      ? `<button type="button" class="post-drawer-toggle" aria-expanded="false" aria-controls="${escapeHtml(drawerId)}">
                          <span>详情</span>
                          <span class="post-drawer-chevron" aria-hidden="true">&#9662;</span>
                        </button>`
                      : ''
                  }
                </div>
                ${
                  hasDetails
                    ? `<div id="${escapeHtml(drawerId)}" class="post-drawer" hidden>
                        ${
                          hasExtraVerdict
                            ? `<div class="post-verdict-row mono"><span class="muted">裁决：</span> <span>${escapeHtml(post.verdict)}</span></div>`
                            : ''
                        }
                        ${
                          post.diffSummary
                            ? `<div class="post-diff mono">${escapeHtml(post.diffSummary)}</div>`
                            : ''
                        }
                      </div>`
                    : ''
                }
              </div>
            </article>`;
          })
          .join('')
      : '';

  const filteredEmptyMarkup = `<div id="board-empty-filtered" class="empty-card board-empty-state"${
    snapshot.posts.length === 0 ? '' : ' hidden'
  }>
      <p class="empty-title">${snapshot.posts.length === 0 ? '暂无动态记录。启动接力后将在此展示轮次动态与裁判裁决。' : '当前筛选条件下无匹配轮次。'}</p>
      ${
        snapshot.posts.length > 0
          ? '<button type="button" id="board-reset-filters" class="reset-filters-btn">重置筛选</button>'
          : ''
      }
    </div>`;

  return `<div class="board-toolbar">
      <div class="search-wrap">
        <span class="search-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>
        </span>
        <input id="board-search" class="search-input has-icon" type="search" placeholder="搜索轮次、@worker、裁决、文件..." aria-label="搜索动态" />
      </div>
      <button id="board-filter-toggle" type="button" class="filter-toggle-btn" aria-expanded="true" aria-controls="board-chip-bar" title="切换状态筛选" aria-label="切换状态筛选">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2 4h12M4.5 8h7M6.5 12h3"/></svg>
        <span id="board-filter-dot" class="filter-count-dot mono" hidden>0</span>
      </button>
    </div>
    ${chipBarMarkup}
    <div id="board-list" class="board-list">${postsMarkup}</div>
    ${filteredEmptyMarkup}`;
}

function memberGroupKey(status: PanelMemberStatus): 'needs_you' | 'active' | 'standing_by' | 'wiped' {
  switch (status) {
    case 'needs_you':
      return 'needs_you';
    case 'active':
      return 'active';
    case 'wiped':
      return 'wiped';
    case 'done':
    case 'standing_by':
    default:
      return 'standing_by';
  }
}

function renderMembersPanel(snapshot: DashboardSnapshot): string {
  const hasAlerts = snapshot.alerts.length > 0;
  const coordinator = snapshot.members.find((m) => m.id === 'coordinator');
  const workers = snapshot.members.filter((m) => m.id !== 'coordinator');

  const groups: Array<{
    key: 'needs_you' | 'active' | 'standing_by' | 'wiped';
    label: string;
    members: PanelMember[];
  }> = [
    { key: 'needs_you', label: '需要你关注', members: [] },
    { key: 'active', label: '运行中', members: [] },
    { key: 'standing_by', label: '待命中', members: [] },
    { key: 'wiped', label: '已擦除', members: [] },
  ];

  for (const worker of workers) {
    const gKey = memberGroupKey(worker.status);
    const group = groups.find((g) => g.key === gKey);
    if (group) group.members.push(worker);
  }

  const renderMemberRow = (m: PanelMember, isCoordinator: boolean): string => {
    const coordNeedsYou = isCoordinator && (m.status === 'needs_you' || hasAlerts);
    const effectiveStatus = coordNeedsYou ? 'needs_you' : m.status;
    const dotClass = coordNeedsYou
      ? 'dot-amber'
      : isCoordinator && m.status === 'standing_by' && snapshot.totalLegs > 0
        ? 'dot-green'
        : statusDotClass(m.status);
    const labelText = m.label.startsWith('@') ? m.label : `@${m.label}`;
    const lastLeg = Number.isFinite(m.lastLegNumber) ? m.lastLegNumber : 0;
    const modelText = m.modelLabel || 'model';
    const promoted = Number.isFinite(m.promotedCount) && m.promotedCount > 0 ? m.promotedCount : 0;
    const wiped = Number.isFinite(m.wipedCount) && m.wipedCount > 0 ? m.wipedCount : 0;
    const alertSnippet = coordNeedsYou && snapshot.alerts[0] ? snapshot.alerts[0].title : '';
    const msgText = m.lastMessage || alertSnippet || m.role || '';
    const groupAttr = isCoordinator ? 'coordinator' : memberGroupKey(m.status);
    const searchHaystack = `${labelText} ${m.id} ${m.role} ${modelText} ${msgText} ${effectiveStatus} ${isCoordinator ? 'coordinator' : ''}`.toLowerCase();
    const filterId = m.id.replace(/^@/, '');

    const avatarMarkup = `<div class="member-avatar${isCoordinator ? ' member-avatar-coordinator' : ''}">
        <div class="member-avatar-tile${isCoordinator ? ' is-coordinator' : ''}">${m.avatarSvg}</div>
        <span class="member-status-dot dot ${dotClass}" aria-hidden="true"></span>
      </div>`;

    const needsYouPill = coordNeedsYou
      ? '<span class="pill pill-amber member-needs-pill">需要你关注</span>'
      : '';

    const microPills = [
      promoted > 0
        ? `<span class="member-micro-pill pill-win mono">${promoted} 已晋升</span>`
        : '',
      wiped > 0
        ? `<span class="member-micro-pill pill-wipe mono">${wiped} 已擦除</span>`
        : '',
    ]
      .filter(Boolean)
      .join('');

    const legMetaLabel = lastLeg === 0 && snapshot.totalLegs === 0 ? '待命' : `#${lastLeg}`;
    const convId = typeof m.conversationId === 'string' && m.conversationId.trim() ? m.conversationId.trim() : '';
    const convAttr = convId ? ` data-conv-id="${escapeHtml(convId)}"` : '';
    const actionLabel = convId
      ? `点击打开 ${labelText} 的对话`
      : `${labelText} 暂无关联对话 ID`;

    return `<div class="member-card${isCoordinator ? ' member-card-coordinator' : ''}${convId ? '' : ' is-no-conv'}" role="button" tabindex="0" data-member-id="${escapeHtml(filterId)}" data-member-label="${escapeHtml(labelText)}"${convAttr} data-group="${escapeHtml(groupAttr)}" data-search="${escapeHtml(searchHaystack)}" title="${escapeHtml(actionLabel)}" aria-label="${escapeHtml(actionLabel)}">
      ${avatarMarkup}
      <div class="member-info">
        <div class="member-head">
          <div class="member-title-wrap">
            <strong class="member-label">${escapeHtml(labelText)}</strong>
            ${needsYouPill}
            ${m.role ? `<span class="member-role muted">${escapeHtml(m.role)}</span>` : ''}
            ${microPills}
          </div>
          <div class="member-meta mono muted">${escapeHtml(modelText)} &middot; ${escapeHtml(legMetaLabel)}</div>
        </div>
        <p class="member-msg muted">${escapeHtml(msgText)}</p>
      </div>
    </div>`;
  };

  const coordinatorMarkup = coordinator ? renderMemberRow(coordinator, true) : '';
  const groupsMarkup = groups
    .filter((g) => g.members.length > 0)
    .map(
      (g) => `<section class="members-group" data-members-group="${g.key}">
        <div class="members-group-header">
          <span>${g.label}</span>
          <span class="members-group-count mono" data-group-count="${g.key}">${g.members.length}</span>
        </div>
        <div class="members-group-rows">${g.members.map((m) => renderMemberRow(m, false)).join('')}</div>
      </section>`
    )
    .join('');

  return `<div class="toolbar">
      <div class="search-wrap">
        <span class="search-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>
        </span>
        <input id="members-search" class="search-input has-icon" type="search" placeholder="搜索成员、角色、模型..." aria-label="搜索蜂群成员" />
      </div>
    </div>
    <div id="members-list" class="members-list">
      ${coordinatorMarkup}
      ${groupsMarkup}
    </div>
    <div id="members-empty-filtered" class="empty-state members-empty-state" hidden>
      <p class="empty-title">没有匹配的成员。</p>
      <button type="button" id="members-reset-search" class="reset-filters-btn">重置搜索</button>
    </div>`;
}

function mapStatusToBee(status: PanelMemberStatus): BeeStatus {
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

function truncateLabel(text: string, maxLen: number): string {
  const clean = String(text || '').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '\u2026';
}

function wrapHexTitle(text: string, maxCharsPerLine: number = 16, maxLines: number = 2): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (lines.length >= maxLines - 1) {
        current = truncateLabel(word, maxCharsPerLine);
        break;
      }
      current = truncateLabel(word, maxCharsPerLine);
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const trimmed = lines.slice(0, maxLines);
    const tail = trimmed[maxLines - 1] ?? '';
    trimmed[maxLines - 1] = truncateLabel(tail, maxCharsPerLine);
    return trimmed;
  }
  if (words.join(' ').length > lines.join(' ').length && lines.length === maxLines) {
    const last = lines[maxLines - 1] ?? '';
    if (last && !last.endsWith('\u2026')) {
      lines[maxLines - 1] = truncateLabel(last, Math.max(1, maxCharsPerLine - 1));
    }
  }
  return lines;
}

function flatTopHexPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i;
    const x = cx + r * Math.cos(angle);
    const y = cy + r * Math.sin(angle);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return pts.join(' ');
}

function hexStrokeForStatus(status: PanelMemberStatus, hasPromoted: boolean, isCoordinator: boolean, hasAlerts: boolean): string {
  if (isCoordinator) return hasAlerts || status === 'needs_you' ? '#f59e0b' : '#4ade80';
  switch (status) {
    case 'done':
      return '#4ade80';
    case 'active':
      return '#38bdf8';
    case 'needs_you':
      return '#f59e0b';
    case 'wiped':
      return '#ef4444';
    case 'standing_by':
    default:
      return hasPromoted ? '#4ade80' : '#334155';
  }
}

function edgeColorForKind(kind: PanelGraphEdge['kind']): string {
  switch (kind) {
    case 'promoted':
      return '#22c55e';
    case 'relay':
      return '#38bdf8';
    case 'waiting':
      return '#f59e0b';
    case 'wiped':
      return '#ef4444';
  }
}

function buildBeeSpriteMap(snapshot: DashboardSnapshot): Record<string, string> {
  const map: Record<string, string> = {};
  for (const m of snapshot.members) {
    const size = m.id === 'coordinator' ? 76 : 52;
    map[m.id] = renderBeeSvg(m.palette, {
      size,
      withHexTile: false,
      status: mapStatusToBee(m.status),
    });
  }
  return map;
}

function getSortedGraphSteps(snapshot: DashboardSnapshot): number[] {
  const set = new Set<number>();
  for (const p of snapshot.posts) {
    if (Number.isFinite(p.legNumber) && p.legNumber > 0) set.add(p.legNumber);
  }
  for (const e of snapshot.edges) {
    if (Number.isFinite(e.legNumber) && e.legNumber > 0) set.add(e.legNumber);
  }
  if (set.size === 0) {
    const total = Math.max(1, Number.isFinite(snapshot.totalLegs) ? snapshot.totalLegs : 1);
    for (let i = 1; i <= total; i++) set.add(i);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function renderHiveSvgMarkup(snapshot: DashboardSnapshot): string {
  const R = 94;
  const GAP = 14;
  const SQRT3 = Math.sqrt(3);
  const dx = 1.5 * R + GAP * (SQRT3 / 2);
  const dy = (SQRT3 / 2) * R + GAP * 0.5;

  const slots: Array<{ x: number; y: number }> = [
    { x: -dx, y: -dy },
    { x: dx, y: -dy },
    { x: -dx, y: dy },
    { x: dx, y: dy },
    { x: 0, y: -2 * dy },
    { x: 0, y: 2 * dy },
    { x: -2 * dx, y: 0 },
    { x: 2 * dx, y: 0 },
  ];

  const coordinator = snapshot.members.find((m) => m.id === 'coordinator');
  const workers = snapshot.members.filter((m) => m.id !== 'coordinator').slice(0, slots.length);
  const hasAlerts = snapshot.alerts.length > 0;

  interface PlacedNode {
    member: PanelMember;
    x: number;
    y: number;
    isCoord: boolean;
  }

  const placed: PlacedNode[] = [];
  const posById = new Map<string, { x: number; y: number }>();

  if (coordinator) {
    placed.push({ member: coordinator, x: 0, y: 0, isCoord: true });
    posById.set(coordinator.id, { x: 0, y: 0 });
  }
  workers.forEach((w, idx) => {
    const slot = slots[idx] ?? { x: 0, y: 0 };
    placed.push({ member: w, x: slot.x, y: slot.y, isCoord: false });
    posById.set(w.id, slot);
  });

  if (placed.length === 0) {
    return `<svg id="hive-graph-svg" class="hive-svg" viewBox="0 0 480 260" role="img" aria-label="空蜂群拓扑图"><text x="240" y="130" text-anchor="middle" fill="#9aa6b8" font-size="14">暂无蜂群成员</text></svg>`;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of placed) {
    minX = Math.min(minX, n.x - R);
    maxX = Math.max(maxX, n.x + R);
    minY = Math.min(minY, n.y - (SQRT3 / 2) * R);
    maxY = Math.max(maxY, n.y + (SQRT3 / 2) * R);
  }
  const pad = 28;
  const vbX = (minX - pad).toFixed(1);
  const vbY = (minY - pad).toFixed(1);
  const vbW = (maxX - minX + pad * 2).toFixed(1);
  const vbH = (maxY - minY + pad * 2).toFixed(1);

  const threadByMember = new Map<string, PanelThread>();
  for (const t of snapshot.threads) {
    if (!threadByMember.has(t.memberId)) {
      threadByMember.set(t.memberId, t);
    }
  }

  const pairCounts = new Map<string, number>();
  const edgesSvg = snapshot.edges
    .map((e, idx) => {
      const fromPos = posById.get(e.from);
      const toPos = posById.get(e.to);
      if (!fromPos || !toPos || e.from === e.to) return '';
      const pairKey = [e.from, e.to].sort().join('|');
      const seen = pairCounts.get(pairKey) ?? 0;
      pairCounts.set(pairKey, seen + 1);
      const vx = toPos.x - fromPos.x;
      const vy = toPos.y - fromPos.y;
      const dist = Math.hypot(vx, vy) || 1;
      const ux = vx / dist;
      const uy = vy / dist;
      const trimStart = R * 0.78;
      const trimEnd = R * 0.84;
      const x1 = fromPos.x + ux * trimStart;
      const y1 = fromPos.y + uy * trimStart;
      const x2 = toPos.x - ux * trimEnd;
      const y2 = toPos.y - uy * trimEnd;
      const nx = -uy;
      const ny = ux;
      const curveOffset = (seen % 2 === 0 ? 1 : -1) * (18 + Math.floor(seen / 2) * 14);
      const cx = (x1 + x2) / 2 + nx * curveOffset;
      const cy = (y1 + y2) / 2 + ny * curveOffset;
      const color = edgeColorForKind(e.kind);
      const dash =
        e.kind === 'waiting'
          ? ' stroke-dasharray="6 4"'
          : e.kind === 'wiped'
            ? ' stroke-dasharray="5 4"'
            : '';
      const isLatest = idx === snapshot.edges.length - 1;
      const tip = `#${e.legNumber} ${e.from} \u2192 ${e.to}${e.label ? '：' + e.label : ''}（${formatEdgeKindLabel(e.kind)}）`;
      return `<g class="hive-edge edge-kind-${escapeHtml(e.kind)}${isLatest ? ' is-latest-edge' : ''}" data-leg="${e.legNumber}" data-from="${escapeHtml(e.from)}" data-to="${escapeHtml(e.to)}">
        <path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${color}" stroke-width="${isLatest ? '2.4' : '1.9'}" stroke-linecap="round"${dash} marker-end="url(#hive-arrow-${escapeHtml(e.kind)})" />
        <title>${escapeHtml(tip)}</title>
      </g>`;
    })
    .filter(Boolean)
    .join('');

  const nodesSvg = placed
    .map((n) => {
      const m = n.member;
      const isCoord = n.isCoord;
      const stroke = hexStrokeForStatus(m.status, m.promotedCount > 0 && m.wipedCount === 0, isCoord, hasAlerts);
      const outerStrokeWidth = isCoord ? 3.2 : 2.5;
      const glowFilter =
        isCoord || m.status === 'active' || m.status === 'needs_you'
          ? ` filter="url(#hive-glow-${isCoord ? 'green' : escapeHtml(m.status)})"`
          : '';
      const thread = threadByMember.get(m.id);
      const ratioText = thread
        ? `${thread.completed}/${Math.max(1, thread.total)}`
        : `${m.promotedCount}/${Math.max(1, m.legsCount)}`;
      const titleLines = isCoord ? [] : wrapHexTitle(thread ? thread.title : m.role || m.label, 16, 2);
      const beeSize = isCoord ? 76 : 50;
      const beeX = n.x - beeSize / 2;
      const beeY = isCoord ? n.y - 48 : n.y - 12;
      const rawBeeSvg = renderBeeSvg(m.palette, {
        size: beeSize,
        withHexTile: false,
        status: mapStatusToBee(m.status),
      });
      const nestedBee = rawBeeSvg.replace(
        '<svg ',
        `<svg x="${beeX.toFixed(1)}" y="${beeY.toFixed(1)}" `,
      );
      const nodeConvId =
        typeof m.conversationId === 'string' && m.conversationId.trim()
          ? m.conversationId.trim()
          : '';
      const nodeConvAttr = nodeConvId ? ` data-conv-id="${escapeHtml(nodeConvId)}"` : '';
      const nodeNoConvClass = nodeConvId ? '' : ' is-no-conv';
      const nodeLabel = isCoord ? '协调者' : m.label;
      const clickHint = nodeConvId ? '点击打开对话。' : '暂无关联对话 ID。';
      const ariaTitle = isCoord
        ? `协调者（${hasAlerts || m.status === 'needs_you' ? '需要你关注' : formatMemberStatusLabel(m.status)}）。${clickHint}`
        : `${m.label}：${thread ? thread.title : m.role}（${ratioText}，${formatMemberStatusLabel(m.status)}）。${clickHint}`;

      if (isCoord) {
        const showNeedsYou = hasAlerts || m.status === 'needs_you';
        return `<g class="hive-hex-node is-coordinator hex-status-${escapeHtml(m.status)}${nodeNoConvClass}" data-member-id="${escapeHtml(m.id)}" data-member-label="${escapeHtml(nodeLabel)}"${nodeConvAttr} role="button" tabindex="0" aria-label="${escapeHtml(ariaTitle)}">
          <title>${escapeHtml(ariaTitle)}</title>
          <polygon class="hex-bg" points="${flatTopHexPoints(n.x, n.y, R)}" fill="#0e1116" stroke="${stroke}" stroke-width="${outerStrokeWidth}" stroke-linejoin="round"${glowFilter} />
          <polygon class="hex-inner-ring" points="${flatTopHexPoints(n.x, n.y, R - 5)}" fill="url(#hive-coord-fill)" stroke="rgba(255,255,255,0.05)" stroke-width="1" stroke-linejoin="round" />
          ${nestedBee}
          <text x="${n.x.toFixed(1)}" y="${(n.y + 42).toFixed(1)}" text-anchor="middle" fill="#f8fafc" font-size="14" font-weight="700" font-family="var(--rs-font-sans)">协调者</text>
          ${showNeedsYou ? `<text x="${n.x.toFixed(1)}" y="${(n.y + 59).toFixed(1)}" text-anchor="middle" fill="#fbbf24" font-size="11.5" font-weight="600" font-family="var(--rs-font-sans)">需要你关注</text>` : `<text x="${n.x.toFixed(1)}" y="${(n.y + 59).toFixed(1)}" text-anchor="middle" fill="#9aa6b8" font-size="11" font-family="var(--rs-font-mono)">${escapeHtml(ratioText)} 已晋升</text>`}
        </g>`;
      }

      const titleYStart = titleLines.length === 1 ? n.y - 46 : n.y - 54;
      const titleSvg = titleLines
        .map(
          (line, li) =>
            `<text x="${n.x.toFixed(1)}" y="${(titleYStart + li * 13.5).toFixed(1)}" text-anchor="middle" fill="#f1f5f9" font-size="11.5" font-weight="700" font-family="var(--rs-font-sans)">${escapeHtml(line)}</text>`,
        )
        .join('');
      const ratioY = titleLines.length === 1 ? n.y - 30 : n.y - 25;
      const handleText = truncateLabel(m.id, 12);

      return `<g class="hive-hex-node hex-status-${escapeHtml(m.status)}${nodeNoConvClass}" data-member-id="${escapeHtml(m.id)}" data-member-label="${escapeHtml(nodeLabel)}"${nodeConvAttr} role="button" tabindex="0" aria-label="${escapeHtml(ariaTitle)}">
        <title>${escapeHtml(ariaTitle)}</title>
        <polygon class="hex-bg" points="${flatTopHexPoints(n.x, n.y, R)}" fill="#0e1116" stroke="${stroke}" stroke-width="${outerStrokeWidth}" stroke-linejoin="round"${glowFilter} />
        <polygon class="hex-inner-ring" points="${flatTopHexPoints(n.x, n.y, R - 4.5)}" fill="rgba(255,255,255,0.015)" stroke="rgba(255,255,255,0.04)" stroke-width="1" stroke-linejoin="round" />
        ${titleSvg}
        <text x="${n.x.toFixed(1)}" y="${ratioY.toFixed(1)}" text-anchor="middle" fill="#9aa6b8" font-size="10.5" font-family="var(--rs-font-mono)">${escapeHtml(ratioText)}</text>
        ${nestedBee}
        <text x="${n.x.toFixed(1)}" y="${(n.y + 52).toFixed(1)}" text-anchor="middle" fill="#9aa6b8" font-size="10.5" font-family="var(--rs-font-sans)">${escapeHtml(handleText)}</text>
      </g>`;
    })
    .join('');

  return `<svg id="hive-graph-svg" class="hive-svg mode-hive" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" preserveAspectRatio="xMidYMid meet" role="group" aria-label="蜂群蜂巢拓扑图">
    <defs>
      <radialGradient id="hive-coord-fill" cx="50%" cy="45%" r="55%">
        <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.10" />
        <stop offset="100%" stop-color="#0e1116" stop-opacity="0" />
      </radialGradient>
      <filter id="hive-glow-green" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#4ade80" flood-opacity="0.32" />
      </filter>
      <filter id="hive-glow-active" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#38bdf8" flood-opacity="0.35" />
      </filter>
      <filter id="hive-glow-needs_you" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#f59e0b" flood-opacity="0.38" />
      </filter>
      <marker id="hive-arrow-promoted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#22c55e" />
      </marker>
      <marker id="hive-arrow-relay" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#38bdf8" />
      </marker>
      <marker id="hive-arrow-waiting" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#f59e0b" />
      </marker>
      <marker id="hive-arrow-wiped" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#ef4444" />
      </marker>
    </defs>
    <g class="hive-edges-layer">${edgesSvg}</g>
    <g class="hive-nodes-layer">${nodesSvg}</g>
  </svg>`;
}

function renderGraphPanel(snapshot: DashboardSnapshot): string {
  const steps = getSortedGraphSteps(snapshot);
  const maxStepIdx = Math.max(0, steps.length - 1);
  const isEmptyRun = isEmptyRunSnapshot(snapshot);
  const isActiveLive = !isEmptyRun && snapshot.isLive;
  const graphLiveLabel = isEmptyRun ? '待启动' : snapshot.isLive ? '实时' : '快照';

  return `<div class="graph-controls">
      <div class="graph-toolbar-row1">
        <div class="graph-transport">
          <button id="graph-step-start" type="button" class="graph-icon-btn" title="回到开头" aria-label="回到开头">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2" y="3" width="2" height="10" rx="0.5"/><path d="M13 3.2L5.5 8 13 12.8V3.2z"/></svg>
          </button>
          <button id="graph-step-prev" type="button" class="graph-icon-btn" title="上一步" aria-label="上一步">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3.5L5.5 8l5 4.5"/></svg>
          </button>
          <button id="graph-play-toggle" type="button" class="graph-play-btn" aria-pressed="false" title="播放 / 暂停（空格）" aria-label="播放或暂停时间轴">
            <svg id="graph-play-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.8l9 5.2-9 5.2V2.8z"/></svg>
          </button>
          <button id="graph-step-next" type="button" class="graph-icon-btn" title="下一步" aria-label="下一步">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5L10.5 8l-5 4.5"/></svg>
          </button>
        </div>
        <div class="graph-scrubber-wrap">
          <input id="graph-scrubber" class="graph-scrubber" type="range" min="0" max="${maxStepIdx}" step="1" value="${maxStepIdx}" aria-label="拖动接力时间轴" />
        </div>
        <button id="graph-live-btn" type="button" class="graph-live-pill${isActiveLive ? ' is-live' : ''}" title="跳转到实时状态">
          <span class="dot ${isActiveLive ? 'dot-green' : 'dot-muted'}"></span>
          <span id="graph-live-label">${graphLiveLabel}</span>
        </button>
      </div>
      <div class="graph-toolbar-row2">
        <div id="graph-stats" class="graph-stats muted">
          <strong class="text-primary">${snapshot.posts.length} 条动态</strong> · 耗时 ${escapeHtml(snapshot.elapsedLabel)}
        </div>
        <div class="graph-toolbar-right">
          <div class="graph-mode-toggle" role="tablist" aria-label="拓扑视图模式">
            <button id="graph-mode-hive" type="button" class="graph-mode-btn is-active" data-graph-mode="hive" role="tab" aria-selected="true">蜂巢</button>
            <button id="graph-mode-mentions" type="button" class="graph-mode-btn" data-graph-mode="mentions" role="tab" aria-selected="false">流向</button>
          </div>
          <select id="graph-pacing-select" class="graph-select" aria-label="回放节奏">
            <option value="even" selected>均匀节奏</option>
            <option value="real">真实间隔</option>
          </select>
          <select id="graph-speed-select" class="graph-select graph-speed-select" aria-label="回放倍速">
            <option value="1" selected>1x</option>
            <option value="2">2x</option>
            <option value="4">4x</option>
          </select>
        </div>
      </div>
    </div>

    <div class="hive-stage" id="hive-stage">
      ${renderHiveSvgMarkup(snapshot)}
    </div>

    <div class="graph-legend muted">
      <span class="legend-item"><span class="legend-line legend-green"></span>已完成 / 已晋升</span>
      <span class="legend-item"><span class="legend-line legend-cyan"></span>消息 / 接力传递</span>
      <span class="legend-item"><span class="legend-arrow-amber"></span>等待中 / 停滞</span>
      <span class="legend-item"><span class="legend-line legend-red-dashed"></span>已擦除 / 已拒绝</span>
    </div>`;
}

/**
 * Renders the complete, standalone, self-contained HTML document for the
 * Relay Swarm visual dashboard.
 */
export function renderDashboardHtml(
  snapshot: DashboardSnapshot,
  options: RenderDashboardOptions = {},
): string {
  const safeStateJson = escapeJsonForScript(snapshot);
  const safeConfigJson = escapeJsonForScript({
    sseUrl: options.sseUrl ?? null,
    stateUrl: options.stateUrl ?? null,
    pollIntervalMs:
      typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs)
        ? Math.max(250, Math.round(options.pollIntervalMs))
        : null,
  });
  const safeBeeSvgsJson = escapeJsonForScript(buildBeeSpriteMap(snapshot));
  const cspMetaTag = options.cspMeta
    ? `\n  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(options.cspMeta)}" />`
    : '';
  const preloadScriptTag = options.preloadJs
    ? '\n  <script src="/preload.js"></script>'
    : '';

  const isEmptyRun = isEmptyRunSnapshot(snapshot);
  const isActiveLive = !isEmptyRun && snapshot.isLive;
  const liveIndicatorLabel = isEmptyRun ? '待启动' : snapshot.isLive ? '实时' : '快照';

  const alertBadge =
    snapshot.alerts.length > 0
      ? `<span class="tab-badge">${snapshot.alerts.length}</span>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />${cspMetaTag}
  <title>${escapeHtml(snapshot.title)} &mdash; Relay Swarm</title>${preloadScriptTag}
  <style>
    :root {
      --rs-bg: #0b0d11;
      --rs-surface: #13161c;
      --rs-surface-2: #191d26;
      --rs-border: #2a303c;
      --rs-text: #f1f5f9;
      --rs-text-secondary: #b4becd;
      --rs-muted: #9aa6b8;
      --rs-green: #4ade80;
      --rs-amber: #fbbf24;
      --rs-cyan: #38bdf8;
      --rs-red: #f87171;
      --rs-radius: 10px;
      --rs-font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Segoe UI", Inter, Roboto, sans-serif;
      --rs-font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--rs-bg) !important;
      color: var(--rs-text) !important;
      font-family: var(--rs-font-sans) !important;
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .app-shell {
      min-height: 100vh;
      max-width: 980px;
      margin: 0 auto;
      padding: 16px 20px 48px;
      background: var(--rs-bg);
      color: var(--rs-text);
    }

    .swarm-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
    }

    .swarm-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 14px 5px 8px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      border-radius: 999px;
      font-weight: 600;
      font-size: 13px;
      color: var(--rs-text);
    }

    .swarm-pill svg { display: block; width: 22px; height: 22px; }

    .header-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }

    .page-title {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }

    .live-indicator {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 500;
      color: var(--rs-green);
    }

    .live-indicator.is-idle { color: var(--rs-muted); }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }

    .live-indicator.is-live .live-dot {
      animation: pulse 1.8s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.88); }
    }

    .tabs {
      display: flex;
      align-items: center;
      gap: 20px;
      border-bottom: 1px solid var(--rs-border);
      margin-bottom: 20px;
    }

    .tab-btn {
      position: relative;
      appearance: none;
      background: transparent;
      border: 0;
      padding: 10px 2px 12px;
      color: var(--rs-text-secondary);
      font-family: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: color 0.15s ease;
    }

    .tab-btn:hover { color: var(--rs-text); }
    .tab-btn[aria-selected="true"] { color: var(--rs-text); font-weight: 600; }
    .tab-btn[aria-selected="true"]::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      bottom: -1px;
      height: 2px;
      background: var(--rs-text);
      border-radius: 2px;
    }

    .tab-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      font-size: 11px;
      font-weight: 600;
      color: var(--rs-text);
    }

    .tab-count {
      font-size: 12px;
      color: var(--rs-text-secondary);
      font-variant-numeric: tabular-nums;
    }

    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    .mono { font-family: var(--rs-font-mono); font-variant-numeric: tabular-nums; }
    .muted { color: var(--rs-muted); }
    .text-primary { color: var(--rs-text); }
    .green-text { color: var(--rs-green); }
    .amber-text { color: var(--rs-amber); }

    .dot {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .dot-green { background: var(--rs-green); }
    .dot-amber { background: var(--rs-amber); }
    .dot-cyan { background: var(--rs-cyan); }
    .dot-red { background: var(--rs-red); }
    .dot-muted { background: var(--rs-muted); }

    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid transparent;
    }
    .pill-green { color: var(--rs-green); background: rgba(34, 197, 94, 0.12); border-color: rgba(34, 197, 94, 0.3); }
    .pill-amber { color: var(--rs-amber); background: rgba(245, 158, 11, 0.12); border-color: rgba(245, 158, 11, 0.3); }
    .pill-cyan { color: var(--rs-cyan); background: rgba(56, 189, 248, 0.12); border-color: rgba(56, 189, 248, 0.3); }
    .pill-red { color: var(--rs-red); background: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.3); }
    .pill-muted { color: var(--rs-muted); background: var(--rs-surface-2); border-color: var(--rs-border); }

    .goal-card {
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 18px 20px;
      margin-bottom: 12px;
    }

    .goal-card-body {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 20px;
      flex-wrap: wrap;
    }

    .goal-copy { flex: 1; min-width: 220px; }

    .eyebrow {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--rs-muted);
      margin-bottom: 6px;
    }

    .goal-title {
      margin: 0 0 6px;
      font-size: 17px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--rs-text);
    }

    .goal-desc {
      margin: 0;
      font-size: 13px;
      color: var(--rs-text-secondary);
      line-height: 1.45;
    }

    .goal-score-badge {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      padding: 10px 14px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      border-radius: 8px;
      flex-shrink: 0;
    }

    .score-badge-top {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .score-dir {
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--rs-muted);
      padding: 2px 6px;
      border-radius: 4px;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
    }

    .score-badge-vals {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 15px;
      color: var(--rs-text);
    }

    .score-arrow { color: var(--rs-muted); font-size: 13px; }

    .kpi-chip {
      font-size: 12px;
      padding: 4px 10px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      border-radius: 6px;
      color: var(--rs-text);
    }

    .summary-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px 16px;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 11px 16px;
      margin-bottom: 22px;
    }

    .summary-left, .summary-right {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px 14px;
    }

    .summary-text { font-size: 13px; color: var(--rs-text-secondary); }
    .summary-text strong { color: var(--rs-text); font-weight: 600; }

    .summary-alert-btn {
      appearance: none;
      background: transparent;
      border: 0;
      padding: 2px 6px;
      margin: -2px -6px;
      border-radius: 6px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .summary-alert-btn:hover { background: rgba(245, 158, 11, 0.12); }

    .summary-healthy {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 600;
    }

    .summary-open { font-size: 13px; }

    .isolation-pill {
      font-size: 11px;
      color: var(--rs-muted);
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      border-radius: 999px;
      padding: 2px 9px;
    }

    .check-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      background: rgba(34, 197, 94, 0.16);
      color: var(--rs-green);
      flex-shrink: 0;
    }

    .section-block { margin-bottom: 22px; }
    .section-heading {
      margin: 0 0 12px;
      font-size: 15px;
      font-weight: 600;
      color: var(--rs-text);
    }

    .alert-group {
      background: rgba(245, 158, 11, 0.05);
      border: 1px solid rgba(245, 158, 11, 0.45);
      border-radius: var(--rs-radius);
      padding: 13px 14px;
      margin-bottom: 12px;
      transition: box-shadow 0.25s ease;
    }

    .alert-group.is-highlighted {
      box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.45);
    }

    .alert-group-head {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 13px;
      color: var(--rs-text);
      margin-bottom: 10px;
    }

    .alert-group-count {
      margin-left: auto;
      font-size: 12px;
      color: var(--rs-muted);
    }

    .alert-list { display: flex; flex-direction: column; gap: 8px; }
    .alert-item {
      appearance: none;
      width: 100%;
      text-align: left;
      font-family: inherit;
      color: inherit;
      display: flex;
      align-items: center;
      gap: 10px;
      background: rgba(30, 27, 20, 0.72);
      border: 1px solid rgba(245, 158, 11, 0.24);
      border-radius: 8px;
      padding: 11px 12px;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .alert-item:hover {
      background: rgba(42, 36, 22, 0.85);
      border-color: rgba(245, 158, 11, 0.55);
    }
    .alert-item .dot { align-self: flex-start; margin-top: 5px; }
    .alert-error { border-color: rgba(239, 68, 68, 0.4); }
    .alert-error:hover { border-color: rgba(239, 68, 68, 0.65); }
    .alert-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .alert-title { font-weight: 600; font-size: 13px; color: var(--rs-text); }
    .alert-message { color: var(--rs-text-secondary); font-size: 12px; line-height: 1.4; }

    .chevron {
      color: var(--rs-muted);
      font-size: 18px;
      line-height: 1;
      font-weight: 400;
      flex-shrink: 0;
      transition: color 0.15s ease, transform 0.15s ease;
    }

    .thread-list { display: flex; flex-direction: column; gap: 10px; }
    .thread-card {
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 14px 16px;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .thread-card:hover,
    .thread-card:focus-visible {
      background: var(--rs-surface-2);
      border-color: #3a4050;
      outline: none;
    }
    .thread-card:hover .chevron,
    .alert-item:hover .chevron,
    .coordinator-card:hover .chevron {
      color: var(--rs-text);
      transform: translateX(2px);
    }
    .thread-main { width: 100%; }
    .thread-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 4px;
    }
    .thread-title-wrap {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .thread-title { font-weight: 600; color: var(--rs-text); }
    .thread-status { font-size: 12px; }
    .thread-progress {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 12px;
      flex-shrink: 0;
    }
    .thread-ratio { min-width: 24px; text-align: right; }
    .progress-track {
      width: 52px;
      height: 4px;
      border-radius: 999px;
      background: var(--rs-surface-2);
      overflow: hidden;
    }
    .progress-fill { display: block; height: 100%; border-radius: 999px; }
    .bar-green { background: var(--rs-green); }
    .bar-amber { background: var(--rs-amber); }
    .bar-cyan { background: var(--rs-cyan); }
    .bar-red { background: var(--rs-red); }
    .thread-desc {
      margin: 0;
      padding-left: 15px;
      color: var(--rs-text-secondary);
      font-size: 13px;
    }

    .telemetry-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 24px;
    }
    @media (max-width: 640px) {
      .telemetry-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .telemetry-cell {
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: 8px;
      padding: 11px 14px;
    }
    .telemetry-label {
      font-size: 11px;
      font-weight: 500;
      color: var(--rs-muted);
      margin-bottom: 4px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .telemetry-value {
      font-size: 15px;
      font-weight: 600;
      color: var(--rs-text);
    }

    .coordinator-card {
      appearance: none;
      width: 100%;
      text-align: left;
      font-family: inherit;
      color: inherit;
      display: flex;
      align-items: center;
      gap: 14px;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 13px 16px;
      margin-bottom: 12px;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .coordinator-card:hover {
      background: var(--rs-surface-2);
      border-color: #3a4050;
    }
    .avatar-lg {
      display: block;
      width: 58px;
      height: 58px;
      border-radius: 10px;
      overflow: hidden;
      flex-shrink: 0;
    }
    .avatar-lg svg { display: block; width: 58px; height: 58px; }
    .coordinator-meta {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .coordinator-name { font-weight: 600; font-size: 15px; color: var(--rs-text); }
    .coordinator-msg {
      color: var(--rs-text-secondary);
      font-size: 13px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .team-tiles {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .team-tile {
      appearance: none;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 10px;
      padding: 4px 4px 6px;
      width: 68px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 5px;
      color: var(--rs-muted);
      cursor: pointer;
      font-family: inherit;
      font-size: 11px;
      transition: color 0.15s ease;
    }
    .team-tile:hover { color: var(--rs-text); }
    .tile-avatar {
      position: relative;
      display: block;
      width: 52px;
      height: 52px;
      border-radius: 10px;
      border: 1.5px solid var(--rs-border);
      background: var(--rs-surface);
      padding: 2px;
      overflow: visible;
      transition: border-color 0.15s ease;
    }
    .team-tile:hover .tile-avatar { border-color: #4b5563; }
    .team-tile-active .tile-avatar {
      border-color: var(--rs-text);
      box-shadow: 0 0 0 1px rgba(241, 245, 249, 0.35);
    }
    .team-tile-active { color: var(--rs-text); font-weight: 500; }
    .tile-avatar svg {
      display: block;
      width: 100%;
      height: 100%;
      border-radius: 7px;
    }
    .tile-status-dot {
      position: absolute;
      right: -2px;
      bottom: -2px;
      width: 10px;
      height: 10px;
      border: 2px solid var(--rs-bg);
    }
    .tile-label {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .toolbar { margin-bottom: 14px; }
    .board-toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
    }
    .search-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
    }
    .search-icon {
      position: absolute;
      left: 13px;
      top: 50%;
      transform: translateY(-50%);
      color: var(--rs-muted);
      pointer-events: none;
      display: inline-flex;
      align-items: center;
    }
    .search-input {
      width: 100%;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: 10px;
      padding: 10px 14px;
      color: var(--rs-text);
      font-family: inherit;
      font-size: 13px;
      outline: none;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .search-input.has-icon { padding-left: 36px; }
    .search-input::placeholder { color: var(--rs-muted); }
    .search-input:focus {
      border-color: var(--rs-cyan);
      background: #171a21;
    }
    .filter-toggle-btn {
      position: relative;
      appearance: none;
      width: 38px;
      height: 38px;
      border-radius: 10px;
      border: 1px solid var(--rs-border);
      background: var(--rs-surface);
      color: var(--rs-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
    }
    .filter-toggle-btn:hover,
    .filter-toggle-btn[aria-expanded="true"] {
      color: var(--rs-text);
      border-color: #3a4050;
      background: var(--rs-surface-2);
    }
    .filter-count-dot {
      position: absolute;
      top: -5px;
      right: -5px;
      min-width: 17px;
      height: 17px;
      padding: 0 4px;
      border-radius: 999px;
      background: var(--rs-cyan);
      color: #0b1220;
      font-size: 10px;
      font-weight: 700;
      line-height: 17px;
      text-align: center;
      border: 2px solid var(--rs-bg);
    }

    .board-chip-bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
    }
    .board-chip-bar[hidden] { display: none; }
    .filter-chip {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid var(--rs-border);
      background: var(--rs-surface);
      color: var(--rs-muted);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
    }
    .filter-chip:hover {
      color: var(--rs-text);
      border-color: #3a4050;
      background: var(--rs-surface-2);
    }
    .filter-chip.is-active {
      color: var(--rs-text);
      background: var(--rs-surface-2);
      border-color: #475569;
      font-weight: 600;
    }
    .chip-count {
      font-size: 11px;
      color: var(--rs-muted);
    }
    .filter-chip.is-active .chip-count { color: var(--rs-muted); }
    .team-filter-chip {
      color: var(--rs-cyan);
      background: rgba(56, 189, 248, 0.1);
      border-color: rgba(56, 189, 248, 0.35);
    }
    .team-filter-chip:hover {
      color: #bae6fd;
      border-color: rgba(56, 189, 248, 0.55);
      background: rgba(56, 189, 248, 0.16);
    }
    .chip-close {
      font-size: 13px;
      line-height: 1;
      opacity: 0.85;
    }

    .board-list { display: flex; flex-direction: column; gap: 10px; }
    .board-post {
      display: flex;
      gap: 12px;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 13px 15px;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .board-post:hover {
      border-color: #323846;
      background: #161920;
    }
    .post-promoted { border-left: 3px solid var(--rs-green); }
    .post-wiped, .post-tampered { border-left: 3px solid var(--rs-red); }
    .post-stalled { border-left: 3px solid var(--rs-amber); }
    .post-info { border-left: 3px solid var(--rs-cyan); }
    .post-avatar { flex-shrink: 0; }
    .post-avatar svg { display: block; width: 38px; height: 38px; border-radius: 8px; }
    .post-body { flex: 1; min-width: 0; }
    .post-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 5px;
    }
    .post-route {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
    }
    .post-from { font-weight: 650; color: var(--rs-text); }
    .post-arrow { font-size: 12px; color: var(--rs-muted); }
    .post-to { font-size: 13px; color: var(--rs-text-secondary); }
    .post-time { font-size: 12px; white-space: nowrap; color: var(--rs-muted); }
    .post-summary {
      margin: 0 0 8px;
      font-size: 13px;
      line-height: 1.55;
      color: var(--rs-text);
    }
    code.inline-code,
    .post-summary code {
      font-family: var(--rs-font-mono);
      font-size: 0.9em;
      color: #7dd3fc;
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.22);
      border-radius: 5px;
      padding: 1px 5px;
      white-space: nowrap;
    }
    .post-meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .post-metrics {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 10px;
      font-size: 12px;
    }
    .post-score-chip {
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      color: var(--rs-text);
      font-size: 11px;
    }
    .score-delta-pos { color: var(--rs-green); }
    .score-delta-neg { color: var(--rs-red); }
    .post-metric-item { font-size: 11px; }
    .post-drawer-toggle {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--rs-muted);
      font-family: inherit;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
    }
    .post-drawer-toggle:hover {
      color: var(--rs-text);
      background: var(--rs-surface-2);
      border-color: var(--rs-border);
    }
    .post-drawer-chevron {
      display: inline-block;
      transition: transform 0.15s ease;
    }
    .post-drawer-toggle[aria-expanded="true"] .post-drawer-chevron {
      transform: rotate(180deg);
    }
    .post-drawer {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--rs-border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .post-drawer[hidden] { display: none; }
    .post-verdict-row {
      font-size: 11px;
      color: var(--rs-text);
    }
    .post-diff {
      font-size: 12px;
      color: #7dd3fc;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(56, 189, 248, 0.2);
      border-radius: 6px;
      padding: 7px 10px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .new-divider {
      display: flex;
      align-items: center;
      gap: 10px;
      color: #60a5fa;
      font-size: 11px;
      font-weight: 600;
      margin: 6px 0 2px;
    }
    .new-divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: rgba(96, 165, 250, 0.45);
    }
    .board-empty-state {
      margin-top: 6px;
    }
    .board-empty-state[hidden] { display: none; }
    .empty-title {
      margin: 0 0 10px;
      color: var(--rs-text-secondary);
      font-size: 13px;
    }
    .empty-title:last-child { margin-bottom: 0; }
    .reset-filters-btn {
      appearance: none;
      padding: 6px 12px;
      border-radius: 7px;
      border: 1px solid var(--rs-border);
      background: var(--rs-surface-2);
      color: var(--rs-text);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .reset-filters-btn:hover {
      border-color: var(--rs-cyan);
      background: rgba(56, 189, 248, 0.12);
    }

    .members-list { display: flex; flex-direction: column; gap: 4px; }
    .members-group { margin-top: 12px; display: flex; flex-direction: column; gap: 2px; }
    .members-group-header {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--rs-muted);
      padding: 0 12px 6px;
    }
    .members-group-count {
      color: var(--rs-muted);
      font-weight: 600;
    }
    .members-group-rows {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .group-label {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: var(--rs-muted);
      margin-top: 8px;
    }
    .member-card {
      display: flex;
      align-items: center;
      gap: 14px;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .member-card:hover {
      background: rgba(255, 255, 255, 0.035);
      border-color: var(--rs-border);
    }
    .member-card:focus-visible {
      outline: 2px solid var(--rs-cyan);
      outline-offset: 2px;
      background: rgba(56, 189, 248, 0.06);
    }
    .member-card-coordinator {
      padding: 12px 12px;
      margin-bottom: 2px;
    }
    .member-avatar {
      position: relative;
      flex-shrink: 0;
    }
    .member-avatar-tile {
      width: 40px;
      height: 40px;
      border-radius: 10px;
      background: #141419;
      border: 1px solid #26262e;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .member-avatar-tile svg {
      display: block;
      width: 34px;
      height: 34px;
    }
    .member-avatar-tile.is-coordinator {
      width: 44px;
      height: 44px;
      background:
        radial-gradient(circle at 50% 50%, rgba(245, 158, 11, 0.08), transparent 72%),
        #141419;
      border-color: #2f2c26;
    }
    .member-avatar-tile.is-coordinator svg {
      width: 38px;
      height: 38px;
    }
    .member-status-dot {
      position: absolute;
      right: -2px;
      bottom: -2px;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      border: 2px solid var(--rs-bg);
      box-sizing: content-box;
    }
    .member-info { flex: 1; min-width: 0; }
    .member-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 3px;
    }
    .member-title-wrap {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .member-label {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--rs-text);
      white-space: nowrap;
    }
    .member-needs-pill {
      padding: 1px 7px;
      font-size: 11px;
      font-weight: 600;
    }
    .member-role {
      color: var(--rs-text-secondary);
      font-size: 12.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 420px;
    }
    .member-micro-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      white-space: nowrap;
      border: 1px solid transparent;
    }
    .pill-win {
      color: var(--rs-green);
      background: rgba(34, 197, 94, 0.12);
      border-color: rgba(34, 197, 94, 0.28);
    }
    .pill-wipe {
      color: var(--rs-red);
      background: rgba(239, 68, 68, 0.12);
      border-color: rgba(239, 68, 68, 0.28);
    }
    .member-meta {
      font-size: 11.5px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .member-msg {
      color: var(--rs-text-secondary);
      margin: 0;
      font-size: 12.5px;
      line-height: 1.4;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .members-empty-state {
      margin-top: 8px;
    }
    .members-empty-state[hidden] { display: none; }

    .graph-controls {
      display: flex;
      flex-direction: column;
      gap: 12px;
      margin-bottom: 14px;
    }
    .graph-toolbar-row1 {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: nowrap;
    }
    .graph-transport {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .graph-icon-btn {
      appearance: none;
      width: 28px;
      height: 28px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--rs-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .graph-icon-btn:hover {
      background: var(--rs-surface-2);
      color: var(--rs-text);
      border-color: var(--rs-border);
    }
    .graph-play-btn {
      appearance: none;
      width: 34px;
      height: 30px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: var(--rs-surface-2);
      color: var(--rs-text);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .graph-play-btn:hover {
      background: #232732;
      border-color: rgba(255, 255, 255, 0.28);
    }
    .graph-play-btn[aria-pressed="true"] {
      background: #f1f5f9;
      color: #0b0d11;
      border-color: #f1f5f9;
    }
    .graph-scrubber-wrap {
      flex: 1;
      display: flex;
      align-items: center;
      min-width: 120px;
    }
    .graph-scrubber {
      width: 100%;
      height: 3px;
      appearance: none;
      -webkit-appearance: none;
      background: #2e3340;
      border-radius: 999px;
      outline: none;
      cursor: pointer;
    }
    .graph-scrubber::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #f8fafc;
      border: 2px solid #0e1116;
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.25);
      cursor: pointer;
      transition: transform 100ms ease;
    }
    .graph-scrubber::-webkit-slider-thumb:hover { transform: scale(1.15); }
    .graph-scrubber::-moz-range-thumb {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #f8fafc;
      border: 2px solid #0e1116;
      cursor: pointer;
    }
    .graph-live-pill {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--rs-border);
      background: transparent;
      color: var(--rs-muted);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .graph-live-pill:hover {
      background: var(--rs-surface-2);
      color: var(--rs-text);
    }
    .graph-live-pill.is-live {
      color: var(--rs-text);
      border-color: rgba(34, 197, 94, 0.28);
      background: rgba(34, 197, 94, 0.08);
    }
    .graph-toolbar-row2 {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }
    .graph-stats {
      font-size: 12.5px;
      letter-spacing: -0.01em;
    }
    .graph-toolbar-right {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .graph-mode-toggle {
      display: inline-flex;
      align-items: center;
      background: var(--rs-surface);
      border: 1px solid var(--rs-border);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }
    .graph-mode-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--rs-muted);
      font-size: 12px;
      font-weight: 500;
      padding: 4px 12px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;
    }
    .graph-mode-btn:hover { color: var(--rs-text); }
    .graph-mode-btn.is-active {
      background: var(--rs-surface-2);
      color: var(--rs-text);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
    }
    .graph-select {
      appearance: none;
      background: var(--rs-surface);
      color: var(--rs-muted);
      border: 1px solid var(--rs-border);
      border-radius: 7px;
      padding: 4px 24px 4px 10px;
      font-size: 12px;
      font-family: var(--rs-font-sans);
      cursor: pointer;
      background-image: linear-gradient(45deg, transparent 50%, #9aa6b8 50%), linear-gradient(135deg, #9aa6b8 50%, transparent 50%);
      background-position: calc(100% - 12px) 52%, calc(100% - 8px) 52%;
      background-size: 4px 4px, 4px 4px;
      background-repeat: no-repeat;
    }
    .graph-select:hover,
    .graph-select:focus {
      color: var(--rs-text);
      border-color: #3b4252;
      outline: none;
    }
    .graph-speed-select { min-width: 58px; }

    .hive-stage {
      background: radial-gradient(circle at 50% 45%, rgba(34, 197, 94, 0.03), transparent 62%), #0b0d11;
      border: 1px solid var(--rs-border);
      border-radius: 12px;
      padding: 16px 12px;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 360px;
      overflow: hidden;
    }
    .hive-svg {
      width: 100%;
      max-width: 680px;
      height: auto;
      max-height: 490px;
      display: block;
    }
    .hive-hex-node {
      cursor: pointer;
      outline: none;
      transition: opacity 180ms ease;
    }
    .hive-hex-node .hex-bg {
      transition: fill 150ms ease, stroke-width 150ms ease, filter 150ms ease;
    }
    .hive-hex-node:hover .hex-bg,
    .hive-hex-node:focus-visible .hex-bg {
      fill: #141923;
      stroke-width: 3.4;
    }
    .hive-hex-node.is-playback-dim { opacity: 0.34; }
    .hive-hex-node.is-playback-active .hex-bg {
      fill: #161c27;
      stroke-width: 3.6;
    }
    .hive-edges-layer {
      pointer-events: auto;
      transition: opacity 180ms ease;
    }
    .hive-svg.mode-hive .hive-edges-layer {
      opacity: 0;
      pointer-events: none;
    }
    .hive-svg.mode-mentions .hive-edges-layer {
      opacity: 1;
    }
    .hive-edge.is-hidden-edge { display: none; }
    @keyframes hiveEdgePulse {
      0%, 100% { stroke-opacity: 1; }
      50% { stroke-opacity: 0.45; }
    }
    .hive-edge.is-latest-edge path {
      animation: hiveEdgePulse 1.6s ease-in-out infinite;
    }

    .graph-legend {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 18px;
      font-size: 12px;
      padding: 2px 4px;
    }
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 7px;
    }
    .legend-line {
      display: inline-block;
      width: 20px;
      height: 2px;
      border-radius: 2px;
    }
    .legend-green { background: var(--rs-green); }
    .legend-cyan { background: var(--rs-cyan); }
    .legend-red-dashed {
      height: 0;
      border-top: 2px dashed var(--rs-red);
      background: transparent;
    }
    .legend-arrow-amber {
      display: inline-block;
      width: 22px;
      height: 0;
      border-top: 2px dashed var(--rs-amber);
      position: relative;
    }
    .legend-arrow-amber::after {
      content: '';
      position: absolute;
      right: -1px;
      top: -4.5px;
      width: 0;
      height: 0;
      border-left: 6px solid var(--rs-amber);
      border-top: 3.5px solid transparent;
      border-bottom: 3.5px solid transparent;
    }

    .empty-card {
      background: var(--rs-surface);
      border: 1px dashed var(--rs-border);
      border-radius: var(--rs-radius);
      padding: 24px;
      text-align: center;
    }

    .member-card.is-no-conv,
    .coordinator-card.is-no-conv,
    .team-tile.is-no-conv,
    .hive-hex-node.is-no-conv {
      cursor: default;
    }

    .rs-toast {
      position: fixed;
      left: 50%;
      bottom: 20px;
      transform: translateX(-50%);
      z-index: 9999;
      max-width: min(92vw, 460px);
      padding: 9px 14px;
      border-radius: 999px;
      background: var(--rs-surface-2);
      border: 1px solid var(--rs-border);
      color: var(--rs-text);
      font-size: 12.5px;
      font-weight: 500;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
      pointer-events: none;
    }
  </style>
</head>
<body>
  <div class="app-shell">
    <div class="swarm-bar">
      <div class="swarm-pill">
        ${snapshot.coordinatorSvg}
        <span>蜂群 &middot; Relay Swarm</span>
      </div>
      <div class="mono muted" style="font-size:12px;">${escapeHtml(snapshot.elapsedLabel)} &middot; ${escapeHtml(snapshot.direction)}</div>
    </div>

    <header class="header-row">
      <h1 class="page-title">${escapeHtml(snapshot.title)}</h1>
      <div class="live-indicator ${isActiveLive ? 'is-live' : 'is-idle'}" id="live-indicator">
        <span class="live-dot"></span>
        <span>${liveIndicatorLabel}</span>
      </div>
    </header>

    <nav class="tabs" role="tablist" aria-label="Relay Swarm 仪表盘视图">
      <button type="button" class="tab-btn" role="tab" id="tab-overview" aria-controls="panel-overview" aria-selected="true" data-tab="overview">
        <span>概览</span>${alertBadge}
      </button>
      <button type="button" class="tab-btn" role="tab" id="tab-board" aria-controls="panel-board" aria-selected="false" data-tab="board">
        <span>动态</span><span class="tab-count">${snapshot.posts.length}</span>
      </button>
      <button type="button" class="tab-btn" role="tab" id="tab-members" aria-controls="panel-members" aria-selected="false" data-tab="members">
        <span>成员</span><span class="tab-count">${snapshot.members.length}</span>
      </button>
      <button type="button" class="tab-btn" role="tab" id="tab-graph" aria-controls="panel-graph" aria-selected="false" data-tab="graph">
        <span>拓扑</span>
      </button>
    </nav>

    <main>
      <div id="panel-overview" class="tab-panel active" role="tabpanel" aria-labelledby="tab-overview">
        ${renderOverviewPanel(snapshot)}
      </div>
      <div id="panel-board" class="tab-panel" role="tabpanel" aria-labelledby="tab-board">
        ${renderBoardPanel(snapshot)}
      </div>
      <div id="panel-members" class="tab-panel" role="tabpanel" aria-labelledby="tab-members">
        ${renderMembersPanel(snapshot)}
      </div>
      <div id="panel-graph" class="tab-panel" role="tabpanel" aria-labelledby="tab-graph">
        ${renderGraphPanel(snapshot)}
      </div>
    </main>
  </div>
  <div id="rs-toast" class="rs-toast" role="status" aria-live="polite" hidden></div>

  <script>
    window.__RELAY_STATE__ = ${safeStateJson};
    window.__RELAY_CONFIG__ = ${safeConfigJson};
    window.__RELAY_BEE_SVGS__ = ${safeBeeSvgsJson};
    window.__RELAY_GRAPH_PLAYING__ = false;

    (function () {
      var tabs = Array.prototype.slice.call(document.querySelectorAll('.tab-btn'));
      var panels = {
        overview: document.getElementById('panel-overview'),
        board: document.getElementById('panel-board'),
        members: document.getElementById('panel-members'),
        graph: document.getElementById('panel-graph')
      };
      var activeTab = 'overview';

      function setTab(name) {
        if (!panels[name]) return;
        activeTab = name;
        tabs.forEach(function (btn) {
          var isSelected = btn.getAttribute('data-tab') === name;
          btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        });
        Object.keys(panels).forEach(function (key) {
          panels[key].classList.toggle('active', key === name);
        });
        document.dispatchEvent(new CustomEvent('relay:tab-change', { detail: { tab: name } }));
      }

      tabs.forEach(function (btn) {
        btn.addEventListener('click', function () {
          setTab(btn.getAttribute('data-tab'));
        });
      });

      var tabListEl = document.querySelector('.tabs');
      if (tabListEl) {
        tabListEl.addEventListener('keydown', function (ev) {
          if (tabs.length === 0) return;
          var key = ev.key;
          if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
          var currentIdx = tabs.indexOf(ev.target);
          if (currentIdx === -1) {
            currentIdx = tabs.findIndex(function (b) { return b.getAttribute('data-tab') === activeTab; });
          }
          if (currentIdx === -1) currentIdx = 0;
          var nextIdx = currentIdx;
          if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
          else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
          else if (key === 'Home') nextIdx = 0;
          else if (key === 'End') nextIdx = tabs.length - 1;
          var nextBtn = tabs[nextIdx];
          if (nextBtn) {
            ev.preventDefault();
            setTab(nextBtn.getAttribute('data-tab'));
            if (typeof nextBtn.focus === 'function') nextBtn.focus();
          }
        });
      }

      var toastEl = document.getElementById('rs-toast');
      var toastTimer = null;

      function showToast(msg) {
        if (!toastEl) return;
        toastEl.textContent = String(msg || '');
        toastEl.hidden = false;
        if (toastTimer) {
          clearTimeout(toastTimer);
        }
        toastTimer = setTimeout(function () {
          toastEl.hidden = true;
          toastTimer = null;
        }, 3500);
      }

      function openMemberConversation(convId, label) {
        var cleanId = typeof convId === 'string' ? convId.trim() : '';
        var displayLabel = label || '该成员';
        if (!cleanId) {
          showToast(displayLabel + ' 暂无关联对话 ID');
          return;
        }
        var ui = window.sidecar && window.sidecar.ui;
        if (ui && typeof ui.toggleConversation === 'function') {
          ui.toggleConversation(cleanId);
          return;
        }
        showToast('仅在 Antigravity Sidecar 中支持打开对话');
      }

      function bindSearch(inputId, containerId, itemSelector) {
        var input = document.getElementById(inputId);
        var container = document.getElementById(containerId);
        if (!input || !container) return;
        input.addEventListener('input', function () {
          var query = String(input.value || '').trim().toLowerCase();
          var items = container.querySelectorAll(itemSelector);
          items.forEach(function (el) {
            var hay = String(el.getAttribute('data-search') || '');
            el.style.display = !query || hay.indexOf(query) !== -1 ? '' : 'none';
          });
        });
      }

      var membersSearchInput = document.getElementById('members-search');

      function applyMembersFilter() {
        var container = document.getElementById('members-list');
        if (!container) return;
        var q = membersSearchInput ? String(membersSearchInput.value || '').trim().toLowerCase() : '';
        var cards = Array.prototype.slice.call(container.querySelectorAll('.member-card'));
        var visibleTotal = 0;

        cards.forEach(function (card) {
          var hay = String(card.getAttribute('data-search') || '');
          var visible = !q || hay.indexOf(q) !== -1;
          card.style.display = visible ? '' : 'none';
          if (visible) visibleTotal += 1;
        });

        var groups = Array.prototype.slice.call(container.querySelectorAll('.members-group'));
        groups.forEach(function (group) {
          var groupCards = Array.prototype.slice.call(group.querySelectorAll('.member-card'));
          var groupVisible = 0;
          groupCards.forEach(function (c) {
            if (c.style.display !== 'none') groupVisible += 1;
          });
          group.style.display = groupVisible > 0 ? '' : 'none';
          var countEl = group.querySelector('.members-group-count');
          if (countEl) countEl.textContent = String(groupVisible);
        });

        var emptyEl = document.getElementById('members-empty-filtered');
        if (emptyEl) {
          emptyEl.hidden = visibleTotal > 0;
        }
      }

      if (membersSearchInput) {
        membersSearchInput.addEventListener('input', applyMembersFilter);
      }

      if (panels.members) {
        panels.members.addEventListener('click', function (ev) {
          var target = ev.target && ev.target.closest ? ev.target : null;
          if (!target) return;

          var resetBtn = target.closest('#members-reset-search');
          if (resetBtn) {
            if (membersSearchInput) {
              membersSearchInput.value = '';
              membersSearchInput.focus();
            }
            applyMembersFilter();
            return;
          }

          var card = target.closest('.member-card');
          if (card) {
            openMemberConversation(
              card.getAttribute('data-conv-id') || '',
              card.getAttribute('data-member-label') || card.getAttribute('data-member-id') || ''
            );
          }
        });

        panels.members.addEventListener('keydown', function (ev) {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          var target = ev.target && ev.target.closest ? ev.target.closest('.member-card') : null;
          if (!target) return;
          ev.preventDefault();
          openMemberConversation(
            target.getAttribute('data-conv-id') || '',
            target.getAttribute('data-member-label') || target.getAttribute('data-member-id') || ''
          );
        });
      }

      var activeTeamFilter = 'all';
      var activeStatusFilter = 'all';
      var boardSearchInput = document.getElementById('board-search');

      function escHtml(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function safeSvgMarkup(v) {
        var s = typeof v === 'string' ? v.trim() : '';
        if (!s) return '';
        if (s.indexOf('<svg ') !== 0 || s.lastIndexOf('</svg>') !== s.length - 6) return '';
        var svgOpens = s.match(/<svg\\b/gi);
        var svgCloses = s.match(/<\\/svg>/gi);
        if (!svgOpens || svgOpens.length !== 1 || !svgCloses || svgCloses.length !== 1) return '';
        if (/<script\\b|<foreignObject\\b|<iframe\\b|<object\\b|<embed\\b|<a\\b|<form\\b|<style\\b|<animate\\b|<set\\b|<meta\\b|\\bon[a-z]+\\s*=|\\b(?:href|xlink:href|action)\\s*=|javascript:|vbscript:|data:text\\/html/i.test(s)) return '';
        return s;
      }

      var inlineCodeRe = new RegExp('\\u0060([^\\u0060]+)\\u0060', 'g');
      function formatInlineCodeClient(v) {
        return escHtml(v).replace(inlineCodeRe, '<code class="inline-code">$1</code>');
      }

      function renderStatusPillClient(status) {
        switch (status) {
          case 'done':
            return '<span class="pill pill-green">已完成</span>';
          case 'promoted':
            return '<span class="pill pill-green">已晋升</span>';
          case 'needs_you':
            return '<span class="pill pill-amber">需要你关注</span>';
          case 'stalled':
            return '<span class="pill pill-amber">停滞</span>';
          case 'active':
          case 'running':
            return '<span class="pill pill-cyan">运行中</span>';
          case 'wiped':
            return '<span class="pill pill-red">已擦除</span>';
          case 'tampered':
            return '<span class="pill pill-red">被篡改</span>';
          case 'rejected':
            return '<span class="pill pill-muted">已拒绝</span>';
          case 'info':
            return '<span class="pill pill-cyan">信息</span>';
          default:
            return '<span class="pill pill-muted">' + escHtml(String(status || '').replace(/_/g, ' ')) + '</span>';
        }
      }

      function fmtDelta(v) {
        if (typeof v !== 'number' || !isFinite(v)) return '';
        var rawRounded = Math.floor(v) === v ? String(v) : v.toFixed(1);
        var rounded = rawRounded === '-0' || rawRounded === '-0.0' ? rawRounded.slice(1) : rawRounded;
        return v > 0 ? '+' + rounded : rounded;
      }

      function applyBoardFilters() {
        var container = document.getElementById('board-list');
        if (!container) return;
        var q = boardSearchInput ? String(boardSearchInput.value || '').trim().toLowerCase() : '';
        var posts = Array.prototype.slice.call(container.querySelectorAll('.board-post'));
        var visibleCount = 0;
        var firstVisibleNew = null;

        posts.forEach(function (el) {
          var status = String(el.getAttribute('data-status') || '');
          var hay = String(el.getAttribute('data-search') || '');
          var fromNorm = String(el.getAttribute('data-from') || '').replace(/^@/, '');
          var toNorm = String(el.getAttribute('data-to') || '').replace(/^@/, '');
          var matchStatus = activeStatusFilter === 'all' || status === activeStatusFilter;
          var matchTeam =
            activeTeamFilter === 'all' ||
            fromNorm === activeTeamFilter ||
            toNorm === activeTeamFilter;
          var matchQuery = !q || hay.indexOf(q) !== -1;
          var visible = matchStatus && matchTeam && matchQuery;
          el.style.display = visible ? '' : 'none';
          if (visible) {
            visibleCount += 1;
            if (!firstVisibleNew && el.getAttribute('data-new') === 'true') {
              firstVisibleNew = el;
            }
          }
        });

        var dividers = container.querySelectorAll('.new-divider');
        dividers.forEach(function (d) {
          d.parentNode.removeChild(d);
        });
        if (firstVisibleNew && firstVisibleNew.parentNode) {
          var newDiv = document.createElement('div');
          newDiv.className = 'new-divider';
          newDiv.setAttribute('data-new-divider', 'true');
          newDiv.innerHTML = '<span>新消息</span>';
          firstVisibleNew.parentNode.insertBefore(newDiv, firstVisibleNew);
        }

        var chipBar = document.getElementById('board-chip-bar');
        if (chipBar) {
          chipBar.querySelectorAll('[data-status-filter]').forEach(function (chip) {
            var isMatch = (chip.getAttribute('data-status-filter') || 'all') === activeStatusFilter;
            chip.classList.toggle('is-active', isMatch);
            chip.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
          });
        }

        var teamChip = document.getElementById('board-team-chip');
        var teamChipLabel = document.getElementById('board-team-chip-label');
        if (teamChip) {
          var hasTeam = activeTeamFilter !== 'all';
          teamChip.hidden = !hasTeam;
          if (hasTeam && teamChipLabel) {
            teamChipLabel.textContent = '@' + activeTeamFilter;
          }
        }

        var activeFilterCount =
          (activeStatusFilter !== 'all' ? 1 : 0) +
          (activeTeamFilter !== 'all' ? 1 : 0) +
          (q ? 1 : 0);
        var filterDot = document.getElementById('board-filter-dot');
        if (filterDot) {
          filterDot.hidden = activeFilterCount === 0;
          filterDot.textContent = String(activeFilterCount);
        }

        var emptyEl = document.getElementById('board-empty-filtered');
        if (emptyEl) {
          emptyEl.hidden = visibleCount > 0;
        }
      }

      if (boardSearchInput) {
        boardSearchInput.addEventListener('input', applyBoardFilters);
      }

      function applyBoardFilter(query) {
        if (boardSearchInput) {
          boardSearchInput.value = query || '';
        }
        applyBoardFilters();
      }

      function resetBoardFilters() {
        activeStatusFilter = 'all';
        if (boardSearchInput) {
          boardSearchInput.value = '';
        }
        applyTeamFilter('all');
      }

      function jumpToBoard(query) {
        setTab('board');
        applyBoardFilter(query || '');
      }

      function applyTeamFilter(filter) {
        activeTeamFilter = filter || 'all';
        var panel = panels.overview;
        if (panel) {
          panel.querySelectorAll('.team-tile').forEach(function (t) {
            var isMatch = (t.getAttribute('data-team-filter') || 'all') === activeTeamFilter;
            t.classList.toggle('team-tile-active', isMatch);
            t.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
          });
          panel.querySelectorAll('.thread-card').forEach(function (card) {
            var member = card.getAttribute('data-member') || '';
            card.style.display = activeTeamFilter === 'all' || member === activeTeamFilter ? '' : 'none';
          });
        }
        applyBoardFilters();
      }

      if (panels.board) {
        panels.board.addEventListener('click', function (ev) {
          var target = ev.target && ev.target.closest ? ev.target : null;
          if (!target) return;

          var filterToggle = target.closest('#board-filter-toggle');
          if (filterToggle) {
            var chipBar = document.getElementById('board-chip-bar');
            if (chipBar) {
              var nextOpen = chipBar.hidden;
              chipBar.hidden = !nextOpen;
              filterToggle.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
            }
            return;
          }

          var statusChip = target.closest('[data-status-filter]');
          if (statusChip) {
            activeStatusFilter = statusChip.getAttribute('data-status-filter') || 'all';
            applyBoardFilters();
            return;
          }

          var clearTeamBtn = target.closest('[data-clear-team-filter]');
          if (clearTeamBtn) {
            applyTeamFilter('all');
            return;
          }

          var resetBtn = target.closest('#board-reset-filters');
          if (resetBtn) {
            resetBoardFilters();
            return;
          }

          function togglePostDrawer(btn) {
            var drawerId = btn.getAttribute('aria-controls');
            var drawer = drawerId ? document.getElementById(drawerId) : null;
            if (drawer) {
              var willOpen = drawer.hidden;
              drawer.hidden = !willOpen;
              btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            }
          }

          var drawerBtn = target.closest('.post-drawer-toggle');
          if (drawerBtn) {
            togglePostDrawer(drawerBtn);
            return;
          }

          if (target.closest('button, a, input, select, textarea, code, .post-drawer')) {
            return;
          }
          var selText = window.getSelection ? String(window.getSelection() || '').trim() : '';
          if (selText.length > 0) {
            return;
          }
          var postCard = target.closest('.board-post');
          if (postCard) {
            var cardToggle = postCard.querySelector('.post-drawer-toggle');
            if (cardToggle) {
              togglePostDrawer(cardToggle);
            }
            return;
          }
        });
      }

      if (panels.overview) {
        panels.overview.addEventListener('click', function (ev) {
          var target = ev.target && ev.target.closest ? ev.target : null;
          if (!target) return;

          var scrollBtn = target.closest('[data-scroll-target]');
          if (scrollBtn) {
            var targetId = scrollBtn.getAttribute('data-scroll-target');
            var dest = targetId ? document.getElementById(targetId) : null;
            if (dest) {
              dest.scrollIntoView({ behavior: 'smooth', block: 'center' });
              dest.classList.add('is-highlighted');
              window.setTimeout(function () {
                dest.classList.remove('is-highlighted');
              }, 1200);
            }
            return;
          }

          var tile = target.closest('[data-team-filter]');
          if (tile) {
            applyTeamFilter(tile.getAttribute('data-team-filter') || 'all');
            return;
          }

          var convTile = target.closest('[data-member-conv-tile]');
          if (convTile) {
            openMemberConversation(
              convTile.getAttribute('data-conv-id') || '',
              convTile.getAttribute('data-member-label') || convTile.getAttribute('data-member-conv-tile') || ''
            );
            return;
          }

          var coordCard = target.closest('.coordinator-card');
          if (coordCard) {
            openMemberConversation(
              coordCard.getAttribute('data-conv-id') || '',
              coordCard.getAttribute('data-member-label') || '协调者'
            );
            return;
          }

          var jumpEl = target.closest('[data-jump-board]');
          if (jumpEl) {
            jumpToBoard(jumpEl.getAttribute('data-jump-board') || '');
            return;
          }
        });

        panels.overview.addEventListener('keydown', function (ev) {
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          var target = ev.target && ev.target.closest ? ev.target.closest('.thread-card[data-jump-board]') : null;
          if (!target) return;
          ev.preventDefault();
          jumpToBoard(target.getAttribute('data-jump-board') || '');
        });
      }

      function fmtScore(v) {
        if (typeof v !== 'number' || !isFinite(v)) return '--';
        return Math.floor(v) === v ? String(v) : v.toFixed(1);
      }

      function fmtPct(r) {
        if (typeof r !== 'number' || !isFinite(r)) return '0.0%';
        return Math.max(0, Math.min(100, r * 100)).toFixed(1) + '%';
      }

      function fmtDur(ms) {
        if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '0s';
        return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's';
      }

      function fmtUsd(c) {
        if (typeof c !== 'number' || !isFinite(c) || c <= 0) return '$0.00';
        return '$' + c.toFixed(2);
      }

      function updateBoardFromState(next) {
        if (!next || !panels.board || !Array.isArray(next.posts)) return;
        var boardTabCount = document.querySelector('#tab-board .tab-count');
        if (boardTabCount) {
          boardTabCount.textContent = String(next.posts.length);
        }

        var avatarMap = {};
        if (Array.isArray(next.members)) {
          next.members.forEach(function (m) {
            if (!m) return;
            avatarMap[m.label] = m.avatarSvg || '';
            avatarMap[m.id] = m.avatarSvg || '';
            avatarMap['@' + m.id] = m.avatarSvg || '';
          });
        }

        var counts = { all: next.posts.length, promoted: 0, rejected: 0, wiped: 0, stalled: 0, tampered: 0 };
        next.posts.forEach(function (p) {
          if (p && p.status && Object.prototype.hasOwnProperty.call(counts, p.status)) {
            counts[p.status] += 1;
          }
        });
        Object.keys(counts).forEach(function (k) {
          var badge = panels.board.querySelector('[data-chip-count="' + k + '"]');
          if (badge) badge.textContent = String(counts[k]);
        });

        var container = document.getElementById('board-list');
        if (!container) return;
        var coordSvg = safeSvgMarkup(next.coordinatorSvg);
        var html = next.posts.map(function (post, idx) {
          var fromStr = String(post.from || '@coordinator');
          var toStr = String(post.to || '@all');
          var statusStr = String(post.status || 'info');
          var verdictStr = String(post.verdict || '');
          var legNum = typeof post.legNumber === 'number' && isFinite(post.legNumber) ? post.legNumber : idx + 1;
          var ts = String(post.timestamp || '--:--');
          var avatar = safeSvgMarkup(avatarMap[fromStr] || avatarMap[fromStr.replace(/^@/, '')]) || coordSvg;
          var deltaText = fmtDelta(post.delta);
          var deltaClass = typeof post.delta === 'number' && isFinite(post.delta) && post.delta > 0
            ? 'score-delta-pos'
            : typeof post.delta === 'number' && isFinite(post.delta) && post.delta < 0
              ? 'score-delta-neg'
              : '';
          var hasExtraVerdict = Boolean(verdictStr && verdictStr !== statusStr);
          var hasDetails = Boolean(post.diffSummary || hasExtraVerdict);
          var drawerId = 'post-drawer-' + legNum + '-' + idx;
          var hay = (fromStr + ' ' + toStr + ' ' + statusStr + ' ' + verdictStr + ' ' + (post.summary || '') + ' ' + (post.diffSummary || '') + ' #' + legNum).toLowerCase();

          return '<article class="board-post post-' + escHtml(statusStr) + '" data-search="' + escHtml(hay) + '" data-status="' + escHtml(statusStr) + '" data-from="' + escHtml(fromStr) + '" data-to="' + escHtml(toStr) + '" data-new="' + (post.isNew ? 'true' : 'false') + '" data-leg="' + legNum + '">' +
            '<div class="post-avatar">' + avatar + '</div>' +
            '<div class="post-body">' +
              '<div class="post-header">' +
                '<div class="post-route">' +
                  '<strong class="post-from">' + escHtml(fromStr) + '</strong>' +
                  '<span class="post-arrow muted" aria-hidden="true">&rarr;</span>' +
                  '<span class="post-to muted">' + escHtml(toStr) + '</span>' +
                '</div>' +
                '<div class="post-time mono muted">#' + legNum + ' &middot; ' + escHtml(ts) + '</div>' +
              '</div>' +
              '<p class="post-summary">' + formatInlineCodeClient(post.summary || '') + '</p>' +
              '<div class="post-meta-row">' +
                '<div class="post-metrics mono muted">' +
                  renderStatusPillClient(statusStr) +
                  (typeof post.score === 'number' && isFinite(post.score)
                    ? '<span class="post-score-chip">得分 ' + escHtml(fmtScore(post.score)) + (deltaText ? ' <span class="' + deltaClass + '">(' + escHtml(deltaText) + ')</span>' : '') + '</span>'
                    : '') +
                  '<span class="post-metric-item">' + escHtml(fmtDur(post.durationMs)) + '</span>' +
                  '<span class="post-metric-item">' + escHtml(fmtUsd(post.costUsd)) + '</span>' +
                '</div>' +
                (hasDetails
                  ? '<button type="button" class="post-drawer-toggle" aria-expanded="false" aria-controls="' + escHtml(drawerId) + '"><span>详情</span><span class="post-drawer-chevron" aria-hidden="true">&#9662;</span></button>'
                  : '') +
              '</div>' +
              (hasDetails
                ? '<div id="' + escHtml(drawerId) + '" class="post-drawer" hidden>' +
                    (hasExtraVerdict ? '<div class="post-verdict-row mono"><span class="muted">裁决：</span> <span>' + escHtml(verdictStr) + '</span></div>' : '') +
                    (post.diffSummary ? '<div class="post-diff mono">' + escHtml(post.diffSummary) + '</div>' : '') +
                  '</div>'
                : '') +
            '</div>' +
          '</article>';
        }).join('');
        container.innerHTML = html;
        applyBoardFilters();
      }

      function statusDotClassClient(status) {
        switch (status) {
          case 'done':
          case 'promoted':
            return 'dot-green';
          case 'needs_you':
          case 'stalled':
          case 'warning':
            return 'dot-amber';
          case 'active':
          case 'running':
          case 'relay':
          case 'info':
            return 'dot-cyan';
          case 'wiped':
          case 'tampered':
          case 'error':
            return 'dot-red';
          default:
            return 'dot-muted';
        }
      }

      function memberGroupKeyClient(status) {
        switch (status) {
          case 'needs_you':
            return 'needs_you';
          case 'active':
            return 'active';
          case 'wiped':
            return 'wiped';
          case 'done':
          case 'standing_by':
          default:
            return 'standing_by';
        }
      }

      function updateMembersFromState(next) {
        if (!next || !panels.members || !Array.isArray(next.members)) return;
        var membersTabCount = document.querySelector('#tab-members .tab-count');
        if (membersTabCount) {
          membersTabCount.textContent = String(next.members.length);
        }

        var container = document.getElementById('members-list');
        if (!container) return;

        var alerts = Array.isArray(next.alerts) ? next.alerts : [];
        var hasAlerts = alerts.length > 0;
        var coordinator = null;
        var workers = [];
        next.members.forEach(function (m) {
          if (!m) return;
          if (m.id === 'coordinator' && !coordinator) coordinator = m;
          else workers.push(m);
        });

        var groups = [
          { key: 'needs_you', label: '需要你关注', members: [] },
          { key: 'active', label: '运行中', members: [] },
          { key: 'standing_by', label: '待命中', members: [] },
          { key: 'wiped', label: '已擦除', members: [] }
        ];
        var groupMap = {};
        groups.forEach(function (g) { groupMap[g.key] = g; });

        workers.forEach(function (w) {
          var gKey = memberGroupKeyClient(w.status);
          if (groupMap[gKey]) groupMap[gKey].members.push(w);
        });

        function renderRowClient(m, isCoord) {
          var rawId = String(m.id || '');
          var rawLabel = String(m.label || rawId || 'member');
          var labelText = rawLabel.charAt(0) === '@' ? rawLabel : '@' + rawLabel;
          var coordNeedsYou = isCoord && (m.status === 'needs_you' || hasAlerts);
          var effectiveStatus = coordNeedsYou ? 'needs_you' : String(m.status || 'standing_by');
          var dotClass = coordNeedsYou
            ? 'dot-amber'
            : (isCoord && m.status === 'standing_by' && Number(next.totalLegs) > 0 ? 'dot-green' : statusDotClassClient(m.status));
          var lastLeg = typeof m.lastLegNumber === 'number' && isFinite(m.lastLegNumber) ? m.lastLegNumber : 0;
          var modelText = String(m.modelLabel || 'model');
          var roleText = String(m.role || '');
          var promoted = typeof m.promotedCount === 'number' && isFinite(m.promotedCount) && m.promotedCount > 0 ? m.promotedCount : 0;
          var wiped = typeof m.wipedCount === 'number' && isFinite(m.wipedCount) && m.wipedCount > 0 ? m.wipedCount : 0;
          var alertSnippet = coordNeedsYou && alerts[0] && alerts[0].title ? String(alerts[0].title) : '';
          var msgText = String(m.lastMessage || alertSnippet || roleText || '');
          var groupAttr = isCoord ? 'coordinator' : memberGroupKeyClient(m.status);
          var filterId = rawId.replace(/^@/, '');
          var hay = (labelText + ' ' + rawId + ' ' + roleText + ' ' + modelText + ' ' + msgText + ' ' + effectiveStatus + (isCoord ? ' coordinator' : '')).toLowerCase();
          var avatarSvg = safeSvgMarkup(m.avatarSvg);

          var needsPill = coordNeedsYou
            ? '<span class="pill pill-amber member-needs-pill">需要你关注</span>'
            : '';
          var microPills = '';
          if (promoted > 0) {
            microPills += '<span class="member-micro-pill pill-win mono">' + escHtml(promoted) + ' 已晋升</span>';
          }
          if (wiped > 0) {
            microPills += '<span class="member-micro-pill pill-wipe mono">' + escHtml(wiped) + ' 已擦除</span>';
          }

          var legMetaLabel = lastLeg === 0 && (Number(next.totalLegs) || 0) === 0 ? '待命' : '#' + lastLeg;
          var convId = typeof m.conversationId === 'string' && m.conversationId.trim() ? m.conversationId.trim() : '';
          var convAttr = convId ? ' data-conv-id="' + escHtml(convId) + '"' : '';
          var actionLabel = convId
            ? '点击打开 ' + labelText + ' 的对话'
            : labelText + ' 暂无关联对话 ID';

          return '<div class="member-card' + (isCoord ? ' member-card-coordinator' : '') + (convId ? '' : ' is-no-conv') + '" role="button" tabindex="0" data-member-id="' + escHtml(filterId) + '" data-member-label="' + escHtml(labelText) + '"' + convAttr + ' data-group="' + escHtml(groupAttr) + '" data-search="' + escHtml(hay) + '" title="' + escHtml(actionLabel) + '" aria-label="' + escHtml(actionLabel) + '">' +
            '<div class="member-avatar' + (isCoord ? ' member-avatar-coordinator' : '') + '">' +
              '<div class="member-avatar-tile' + (isCoord ? ' is-coordinator' : '') + '">' + avatarSvg + '</div>' +
              '<span class="member-status-dot dot ' + escHtml(dotClass) + '" aria-hidden="true"></span>' +
            '</div>' +
            '<div class="member-info">' +
              '<div class="member-head">' +
                '<div class="member-title-wrap">' +
                  '<strong class="member-label">' + escHtml(labelText) + '</strong>' +
                  needsPill +
                  (roleText ? '<span class="member-role muted">' + escHtml(roleText) + '</span>' : '') +
                  microPills +
                '</div>' +
                '<div class="member-meta mono muted">' + escHtml(modelText) + ' &middot; ' + escHtml(legMetaLabel) + '</div>' +
              '</div>' +
              '<p class="member-msg muted">' + escHtml(msgText) + '</p>' +
            '</div>' +
          '</div>';
        }

        var html = coordinator ? renderRowClient(coordinator, true) : '';
        groups.forEach(function (g) {
          if (g.members.length === 0) return;
          html += '<section class="members-group" data-members-group="' + escHtml(g.key) + '">' +
            '<div class="members-group-header">' +
              '<span>' + escHtml(g.label) + '</span>' +
              '<span class="members-group-count mono" data-group-count="' + escHtml(g.key) + '">' + escHtml(g.members.length) + '</span>' +
            '</div>' +
            '<div class="members-group-rows">' + g.members.map(function (m) { return renderRowClient(m, false); }).join('') + '</div>' +
          '</section>';
        });

        container.innerHTML = html;
        applyMembersFilter();
      }

      function isEmptyRunSnapshot(next) {
        if (!next || typeof next !== 'object') return true;
        return (
          (Number(next.totalLegs) || 0) === 0 &&
          (!Array.isArray(next.posts) || next.posts.length === 0) &&
          (!Array.isArray(next.threads) || next.threads.length === 0) &&
          !(typeof next.bestScore === 'number' && isFinite(next.bestScore)) &&
          !(typeof next.baselineScore === 'number' && isFinite(next.baselineScore))
        );
      }

      function fmtThreadStatusClient(status) {
        if (status === 'done') return '已完成';
        if (status === 'stalled') return '已停滞';
        if (status === 'needs_you') return '待处理';
        if (status === 'wiped') return '已擦除';
        if (status === 'active') return '进行中';
        return '待命中';
      }

      function updateOverviewFromState(next) {
        if (!next || !panels.overview) return;
        var isEmptyRun = isEmptyRunSnapshot(next);
        var isActiveLive = !isEmptyRun && next.isLive === true;
        var statusLabel = isEmptyRun ? '待启动' : (next.isLive === true ? '实时' : '快照');
        var alerts = Array.isArray(next.alerts) ? next.alerts : [];
        var threads = Array.isArray(next.threads) ? next.threads : [];

        var goalTitle = panels.overview.querySelector('.goal-title');
        if (goalTitle && typeof next.title === 'string') goalTitle.textContent = next.title;
        var goalDesc = panels.overview.querySelector('.goal-desc');
        if (goalDesc && typeof next.goal === 'string') goalDesc.textContent = next.goal;

        var goalCardBody = panels.overview.querySelector('.goal-card-body');
        var hasBest = typeof next.bestScore === 'number' && isFinite(next.bestScore);
        var hasBaseline = typeof next.baselineScore === 'number' && isFinite(next.baselineScore);
        var existingBadge = panels.overview.querySelector('.goal-score-badge');
        if (hasBest || hasBaseline) {
          var rawDelta = hasBest && hasBaseline
            ? (next.direction === 'min' ? next.baselineScore - next.bestScore : next.bestScore - next.baselineScore)
            : NaN;
          var deltaBadgeText = isFinite(rawDelta)
            ? fmtDelta(rawDelta)
            : (next.metrics && next.metrics.totalDelta !== null && isFinite(next.metrics.totalDelta)
              ? fmtDelta(next.metrics.totalDelta)
              : '');
          var deltaPillClass = isFinite(rawDelta) && rawDelta > 0
            ? 'pill-green'
            : (isFinite(rawDelta) && rawDelta < 0 ? 'pill-red' : 'pill-muted');
          var badgeInner =
            '<div class="score-badge-top">' +
            '<span class="score-dir mono">' + escHtml(next.direction || 'max') + '</span>' +
            (deltaBadgeText ? '<span class="pill ' + deltaPillClass + ' mono">' + escHtml(deltaBadgeText) + '</span>' : '') +
            '</div>' +
            '<div class="score-badge-vals mono">' +
            '<span class="muted">' + escHtml(fmtScore(next.baselineScore)) + '</span>' +
            '<span class="score-arrow" aria-hidden="true">&rarr;</span>' +
            '<strong>' + escHtml(fmtScore(next.bestScore)) + '</strong>' +
            '</div>';
          if (existingBadge) {
            existingBadge.innerHTML = badgeInner;
          } else if (goalCardBody) {
            var badgeDiv = document.createElement('div');
            badgeDiv.className = 'goal-score-badge';
            badgeDiv.setAttribute('aria-label', '得分演进');
            badgeDiv.innerHTML = badgeInner;
            goalCardBody.appendChild(badgeDiv);
          }
        } else if (existingBadge && existingBadge.parentNode) {
          existingBadge.parentNode.removeChild(existingBadge);
        }

        var summaryText = panels.overview.querySelector('.summary-text');
        if (summaryText && typeof next.promotedLegs === 'number' && typeof next.totalLegs === 'number') {
          summaryText.innerHTML = '<strong>' + escHtml(next.promotedLegs) + ' / ' + escHtml(next.totalLegs) + '</strong> 轮已晋升';
        }
        var summaryRight = panels.overview.querySelector('.summary-right');
        if (summaryRight) {
          var statusHtml = alerts.length > 0
            ? '<button type="button" class="summary-alert-btn amber-text" data-scroll-target="needs-you-card"><span class="dot dot-amber"></span><span>' + escHtml(alerts.length) + ' 项待处理</span></button>'
            : (isEmptyRun
              ? '<span class="summary-healthy muted"><span class="dot dot-muted"></span><span>暂无运行</span></span>'
              : '<span class="summary-healthy green-text"><span class="dot ' + 'dot-green"></span><span>' + '运行健康' + '</span></span>');
          var openCount = typeof next.openThreads === 'number' ? next.openThreads : 0;
          summaryRight.innerHTML =
            statusHtml +
            '<span class="summary-open muted">' + escHtml(openCount) + ' 个进行中</span>' +
            '<span class="isolation-pill mono" title="成员间私聊隔离设置">allow_peer_chat: ' + (next.allowPeerChat ? 'true' : 'false') + '</span>';
        }

        var threadListEl = panels.overview.querySelector('.thread-list');
        if (threadListEl) {
          var existingNeeds = document.getElementById('needs-you-card');
          if (alerts.length > 0) {
            var alertItemsHtml = alerts.map(function (alert) {
              var jumpQuery = alert.memberId && alert.memberId !== 'coordinator'
                ? '@' + alert.memberId
                : (typeof alert.legNumber === 'number' && isFinite(alert.legNumber) ? '#' + alert.legNumber : '');
              var legAttr = typeof alert.legNumber === 'number' && isFinite(alert.legNumber) ? String(alert.legNumber) : '';
              return '<button type="button" class="alert-item ' + (alert.severity === 'error' ? 'alert-error' : 'alert-warning') + '" data-jump-board="' + escHtml(jumpQuery) + '" data-leg="' + escHtml(legAttr) + '">' +
                '<span class="dot ' + (alert.severity === 'error' ? 'dot-red' : 'dot-amber') + '"></span>' +
                '<span class="alert-copy"><span class="alert-title">' + escHtml(alert.title) + '</span><span class="alert-message">' + escHtml(alert.message) + '</span></span>' +
                '<span class="chevron" aria-hidden="true">&rsaquo;</span></button>';
            }).join('');
            var needsHtml =
              '<div class="alert-group-head"><span class="dot dot-amber"></span><span class="alert-group-title">需要你关注</span><span class="alert-group-count mono">' + escHtml(alerts.length) + '</span></div>' +
              '<div class="alert-list">' + alertItemsHtml + '</div>';
            if (existingNeeds) {
              existingNeeds.innerHTML = needsHtml;
            } else if (threadListEl.parentNode) {
              var sec = document.createElement('section');
              sec.id = 'needs-you-card';
              sec.className = 'alert-group';
              sec.setAttribute('aria-label', '需要关注');
              sec.innerHTML = needsHtml;
              threadListEl.parentNode.insertBefore(sec, threadListEl);
            }
          } else if (existingNeeds && existingNeeds.parentNode) {
            existingNeeds.parentNode.removeChild(existingNeeds);
          }

          if (threads.length > 0) {
            threadListEl.innerHTML = threads.map(function (thread) {
              var total = Number(thread.total) || 0;
              var completed = Number(thread.completed) || 0;
              var pct = total > 0 ? Math.max(0, Math.min(100, Math.round((completed / total) * 100))) : 0;
              var barClass = thread.status === 'done'
                ? 'bar-green'
                : (thread.status === 'stalled' || thread.status === 'needs_you'
                  ? 'bar-amber'
                  : (thread.status === 'wiped' ? 'bar-red' : 'bar-cyan'));
              var jumpQuery = thread.memberId ? '@' + thread.memberId : '#' + thread.legNumber;
              return '<article class="thread-card" role="button" tabindex="0" data-member="' + escHtml(thread.memberId) + '" data-leg="' + escHtml(thread.legNumber) + '" data-jump-board="' + escHtml(jumpQuery) + '" aria-label="在动态中查看 ' + escHtml(thread.title) + '">' +
                '<div class="thread-main"><div class="thread-head">' +
                '<div class="thread-title-wrap"><span class="dot ' + statusDotClassClient(thread.status) + '"></span>' +
                '<span class="thread-title">' + escHtml(thread.title) + '</span>' +
                '<span class="thread-status muted">' + escHtml(fmtThreadStatusClient(thread.status)) + '</span></div>' +
                '<div class="thread-progress"><span class="progress-track"><span class="progress-fill ' + barClass + '" style="width:' + pct + '%"></span></span>' +
                '<span class="mono muted thread-ratio">' + escHtml(completed) + '/' + escHtml(total) + '</span>' +
                '<span class="chevron" aria-hidden="true">&rsaquo;</span></div></div>' +
                '<p class="thread-desc">' + escHtml(thread.description) + '</p></div></article>';
            }).join('');
          } else {
            threadListEl.innerHTML = '<div class="empty-card muted">尚未检测到接力记录。运行 <code class="inline-code">/relay-swarm &lt;task&gt;</code> 后此处会自动更新。</div>';
          }
        }

        if (Array.isArray(next.members) && next.members.length > 0) {
          var coordMember = next.members.find(function (m) { return m && m.id === 'coordinator'; }) || next.members[0];
          var workerMembers = next.members.filter(function (m) { return m && m.id !== 'coordinator'; });
          var coordCardEl = panels.overview.querySelector('.coordinator-card');
          var coordMsg = panels.overview.querySelector('.coordinator-msg');
          if (coordMsg) {
            if (Array.isArray(next.posts) && next.posts.length > 0) {
              var latest = next.posts[next.posts.length - 1];
              coordMsg.textContent = '#' + latest.legNumber + ' 来自 ' + latest.from + '：' + latest.summary;
            } else if (coordMember && coordMember.lastMessage) {
              coordMsg.textContent = coordMember.lastMessage;
            }
          }
          if (coordCardEl && coordMember) {
            var nextCoordConv = typeof coordMember.conversationId === 'string' && coordMember.conversationId.trim()
              ? coordMember.conversationId.trim()
              : '';
            if (nextCoordConv) coordCardEl.setAttribute('data-conv-id', nextCoordConv);
            else coordCardEl.removeAttribute('data-conv-id');
            coordCardEl.classList.toggle('is-no-conv', !nextCoordConv);
            var nextCoordLabel = nextCoordConv ? '点击打开协调者对话' : '协调者暂无关联对话 ID';
            coordCardEl.setAttribute('title', nextCoordLabel);
            coordCardEl.setAttribute('aria-label', nextCoordLabel);
          }

          var teamTilesEl = panels.overview.querySelector('.team-tiles');
          if (teamTilesEl) {
            var allSvg = next.allBeesSvg ? safeSvgMarkup(next.allBeesSvg) : '';
            var allBtn = teamTilesEl.querySelector('[data-team-filter="all"]');
            var allTileHtml = allBtn
              ? allBtn.outerHTML
              : '<button type="button" class="team-tile team-tile-active" data-team-filter="all" aria-pressed="true" title="显示全部成员"><span class="tile-avatar">' + allSvg + '</span><span class="tile-label">全部</span></button>';
            var workerTilesHtml = workerMembers.map(function (m) {
              var wConvId = typeof m.conversationId === 'string' && m.conversationId.trim() ? m.conversationId.trim() : '';
              var wConvAttr = wConvId ? ' data-conv-id="' + escHtml(wConvId) + '"' : '';
              var wLbl = String(m.label || ('@' + m.id));
              var wTitle = wConvId ? '点击打开 ' + wLbl + ' 的对话' : wLbl + ' 暂无关联对话 ID';
              return '<button type="button" class="team-tile' + (wConvId ? '' : ' is-no-conv') + '" data-member-conv-tile="' + escHtml(m.id) + '" data-member-label="' + escHtml(wLbl) + '"' + wConvAttr + ' title="' + escHtml(wTitle) + '" aria-label="' + escHtml(wTitle) + '">' +
                '<span class="tile-avatar">' + safeSvgMarkup(m.avatarSvg) + '<span class="tile-status-dot dot ' + statusDotClassClient(m.status) + '"></span></span>' +
                '<span class="tile-label">' + escHtml(wLbl) + '</span></button>';
            }).join('');
            teamTilesEl.innerHTML = allTileHtml + workerTilesHtml;
          }
        }

        var tValues = panels.overview.querySelectorAll('.telemetry-value');
        if (tValues.length === 4 && next.metrics) {
          tValues[0].textContent = fmtPct(next.metrics.breakthroughRate);
          tValues[1].textContent = fmtPct(next.metrics.wipeRate);
          tValues[1].classList.toggle('amber-text', Number(next.metrics.wipeRate) > 0);
          tValues[2].textContent = fmtDur(next.metrics.medianDurationMs);
          tValues[3].textContent =
            next.metrics.costPerImprovementUsd !== null && isFinite(next.metrics.costPerImprovementUsd)
              ? fmtUsd(next.metrics.costPerImprovementUsd)
              : '--';
        }
        var liveEl = document.getElementById('live-indicator');
        if (liveEl) {
          liveEl.classList.toggle('is-live', isActiveLive);
          liveEl.classList.toggle('is-idle', !isActiveLive);
          var spans = liveEl.querySelectorAll('span');
          if (spans.length > 1) spans[1].textContent = statusLabel;
        }
        var graphLiveBtn = document.getElementById('graph-live-btn');
        if (graphLiveBtn) {
          graphLiveBtn.classList.toggle('is-live', isActiveLive);
          var gDot = graphLiveBtn.querySelector('.dot');
          if (gDot) {
            gDot.classList.toggle('dot-green', isActiveLive);
            gDot.classList.toggle('dot-muted', !isActiveLive);
          }
          var gLabel = document.getElementById('graph-live-label');
          if (gLabel) gLabel.textContent = statusLabel;
        }
        updateBoardFromState(next);
        updateMembersFromState(next);
        updateGraphFromState(next);
        applyTeamFilter(activeTeamFilter);
      }

      document.addEventListener('relay:state-update', function (ev) {
        updateOverviewFromState(ev.detail);
      });

      var hiveStage = document.getElementById('hive-stage');
      var scrubberEl = document.getElementById('graph-scrubber');
      var stepStartBtn = document.getElementById('graph-step-start');
      var stepPrevBtn = document.getElementById('graph-step-prev');
      var playBtn = document.getElementById('graph-play-toggle');
      var stepNextBtn = document.getElementById('graph-step-next');
      var liveBtn = document.getElementById('graph-live-btn');
      var liveLabelEl = document.getElementById('graph-live-label');
      var graphStatsEl = document.getElementById('graph-stats');
      var modeHiveBtn = document.getElementById('graph-mode-hive');
      var modeMentionsBtn = document.getElementById('graph-mode-mentions');
      var pacingSelect = document.getElementById('graph-pacing-select');
      var speedSelect = document.getElementById('graph-speed-select');

      var PLAY_SVG = '<svg id="graph-play-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.8l9 5.2-9 5.2V2.8z"/></svg>';
      var PAUSE_SVG = '<svg id="graph-play-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx="0.8"/><rect x="9.5" y="2.5" width="3" height="11" rx="0.8"/></svg>';

      function computeGraphSteps(snap) {
        var seen = {};
        var arr = [];
        var posts = snap && Array.isArray(snap.posts) ? snap.posts : [];
        var edges = snap && Array.isArray(snap.edges) ? snap.edges : [];
        posts.forEach(function (p) {
          var leg = Number(p && p.legNumber);
          if (isFinite(leg) && leg > 0 && !seen[leg]) { seen[leg] = true; arr.push(leg); }
        });
        edges.forEach(function (e) {
          var leg = Number(e && e.legNumber);
          if (isFinite(leg) && leg > 0 && !seen[leg]) { seen[leg] = true; arr.push(leg); }
        });
        arr.sort(function (a, b) { return a - b; });
        if (arr.length === 0) {
          var total = Math.max(1, Number(snap && snap.totalLegs) || 1);
          for (var i = 1; i <= total; i++) arr.push(i);
        }
        return arr;
      }

      var graphModel = {
        snapshot: window.__RELAY_STATE__ || { members: [], threads: [], posts: [], edges: [], alerts: [], totalLegs: 0, elapsedLabel: '0s', isLive: false },
        steps: [],
        stepIdx: 0,
        mode: 'hive',
        pacing: 'even',
        speed: 1,
        timer: null
      };
      graphModel.steps = computeGraphSteps(graphModel.snapshot);
      graphModel.stepIdx = Math.max(0, graphModel.steps.length - 1);

      function gEsc(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function gTrunc(text, maxLen) {
        var s = String(text || '').trim();
        return s.length <= maxLen ? s : s.slice(0, Math.max(1, maxLen - 1)).trim() + '\u2026';
      }

      function gWrap(text, maxChars, maxLines) {
        var words = String(text || '').trim().split(/\\s+/).filter(Boolean);
        if (!words.length) return [];
        var lines = [];
        var cur = '';
        for (var i = 0; i < words.length; i++) {
          var w = words[i];
          var cand = cur ? cur + ' ' + w : w;
          if (cand.length <= maxChars) {
            cur = cand;
          } else {
            if (cur) lines.push(cur);
            if (lines.length >= maxLines - 1) {
              cur = gTrunc(w, maxChars);
              break;
            }
            cur = gTrunc(w, maxChars);
          }
        }
        if (cur) lines.push(cur);
        return lines.slice(0, maxLines);
      }

      function gHexPts(cx, cy, r) {
        var pts = [];
        for (var i = 0; i < 6; i++) {
          var a = (Math.PI / 3) * i;
          pts.push((cx + r * Math.cos(a)).toFixed(1) + ',' + (cy + r * Math.sin(a)).toFixed(1));
        }
        return pts.join(' ');
      }

      function gHexStroke(status, hasPromoted, isCoord) {
        if (isCoord) return '#4ade80';
        if (status === 'done') return '#4ade80';
        if (status === 'active') return '#38bdf8';
        if (status === 'needs_you') return '#f59e0b';
        if (status === 'wiped') return '#ef4444';
        return hasPromoted ? '#4ade80' : '#334155';
      }

      function gEdgeColor(kind) {
        if (kind === 'promoted') return '#22c55e';
        if (kind === 'relay') return '#38bdf8';
        if (kind === 'waiting') return '#f59e0b';
        return '#ef4444';
      }

      function bindHexNodeClicks() {
        if (!hiveStage) return;
        var nodes = hiveStage.querySelectorAll('.hive-hex-node');
        Array.prototype.forEach.call(nodes, function (node) {
          var activate = function () {
            openMemberConversation(
              node.getAttribute('data-conv-id') || '',
              node.getAttribute('data-member-label') || node.getAttribute('data-member-id') || ''
            );
          };
          node.addEventListener('click', activate);
          node.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              ev.stopPropagation();
              activate();
            }
          });
        });
      }

      function gEdgeKindLabel(kind) {
        if (kind === 'promoted') return '已晋升';
        if (kind === 'relay') return '接力传递';
        if (kind === 'waiting') return '等待中';
        return '已擦除';
      }

      function gMemberStatusLabel(status) {
        if (status === 'done') return '已完成';
        if (status === 'active') return '运行中';
        if (status === 'needs_you') return '需要你关注';
        if (status === 'wiped') return '已擦除';
        if (status === 'standing_by') return '待命中';
        return String(status || '').replace(/_/g, ' ');
      }

      function rebuildHiveSvg(snap) {
        if (!hiveStage || !snap) return;
        var members = Array.isArray(snap.members) ? snap.members : [];
        var threads = Array.isArray(snap.threads) ? snap.threads : [];
        var edges = Array.isArray(snap.edges) ? snap.edges : [];
        var alerts = Array.isArray(snap.alerts) ? snap.alerts : [];
        var beeMap = window.__RELAY_BEE_SVGS__ || {};

        var R = 94, GAP = 14, SQRT3 = Math.sqrt(3);
        var dx = 1.5 * R + GAP * (SQRT3 / 2);
        var dy = (SQRT3 / 2) * R + GAP * 0.5;
        var slots = [
          { x: -dx, y: -dy }, { x: dx, y: -dy },
          { x: -dx, y: dy }, { x: dx, y: dy },
          { x: 0, y: -2 * dy }, { x: 0, y: 2 * dy },
          { x: -2 * dx, y: 0 }, { x: 2 * dx, y: 0 }
        ];

        var coord = members.find(function (m) { return m && m.id === 'coordinator'; });
        var workers = members.filter(function (m) { return m && m.id !== 'coordinator'; }).slice(0, slots.length);
        var placed = [];
        var posById = {};
        if (coord) {
          placed.push({ member: coord, x: 0, y: 0, isCoord: true });
          posById[coord.id] = { x: 0, y: 0 };
        }
        workers.forEach(function (w, i) {
          var s = slots[i] || { x: 0, y: 0 };
          placed.push({ member: w, x: s.x, y: s.y, isCoord: false });
          posById[w.id] = s;
        });

        if (placed.length === 0) {
          hiveStage.innerHTML = '<svg id="hive-graph-svg" class="hive-svg" viewBox="0 0 480 260" role="img" aria-label="空蜂群拓扑图"><text x="240" y="130" text-anchor="middle" fill="#9aa6b8" font-size="14">暂无蜂群成员</text></svg>';
          return;
        }

        var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        placed.forEach(function (n) {
          minX = Math.min(minX, n.x - R);
          maxX = Math.max(maxX, n.x + R);
          minY = Math.min(minY, n.y - (SQRT3 / 2) * R);
          maxY = Math.max(maxY, n.y + (SQRT3 / 2) * R);
        });
        var pad = 28;
        var vb = (minX - pad).toFixed(1) + ' ' + (minY - pad).toFixed(1) + ' ' + (maxX - minX + pad * 2).toFixed(1) + ' ' + (maxY - minY + pad * 2).toFixed(1);

        var threadByMember = {};
        threads.forEach(function (t) {
          if (t && t.memberId && !threadByMember[t.memberId]) threadByMember[t.memberId] = t;
        });

        var pairCounts = {};
        var edgesSvg = edges.map(function (e, idx) {
          var fp = posById[e.from];
          var tp = posById[e.to];
          if (!fp || !tp || e.from === e.to) return '';
          var pk = [e.from, e.to].sort().join('|');
          var seen = pairCounts[pk] || 0;
          pairCounts[pk] = seen + 1;
          var vx = tp.x - fp.x, vy = tp.y - fp.y;
          var dist = Math.hypot(vx, vy) || 1;
          var ux = vx / dist, uy = vy / dist;
          var x1 = fp.x + ux * (R * 0.78), y1 = fp.y + uy * (R * 0.78);
          var x2 = tp.x - ux * (R * 0.84), y2 = tp.y - uy * (R * 0.84);
          var nx = -uy, ny = ux;
          var off = (seen % 2 === 0 ? 1 : -1) * (18 + Math.floor(seen / 2) * 14);
          var cx = (x1 + x2) / 2 + nx * off, cy = (y1 + y2) / 2 + ny * off;
          var color = gEdgeColor(e.kind);
          var dash = e.kind === 'waiting' ? ' stroke-dasharray="6 4"' : (e.kind === 'wiped' ? ' stroke-dasharray="5 4"' : '');
          var tip = '#' + e.legNumber + ' ' + e.from + ' \u2192 ' + e.to + (e.label ? '：' + e.label : '') + '（' + gEdgeKindLabel(e.kind) + '）';
          return '<g class="hive-edge edge-kind-' + gEsc(e.kind) + (idx === edges.length - 1 ? ' is-latest-edge' : '') + '" data-leg="' + gEsc(e.legNumber) + '" data-from="' + gEsc(e.from) + '" data-to="' + gEsc(e.to) + '">' +
            '<path d="M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' Q ' + cx.toFixed(1) + ' ' + cy.toFixed(1) + ' ' + x2.toFixed(1) + ' ' + y2.toFixed(1) + '" fill="none" stroke="' + color + '" stroke-width="1.9" stroke-linecap="round"' + dash + ' marker-end="url(#hive-arrow-' + gEsc(e.kind) + ')" />' +
            '<title>' + gEsc(tip) + '</title></g>';
        }).join('');

        var hasAlerts = alerts.length > 0;
        var nodesSvg = placed.map(function (n) {
          var m = n.member;
          var isCoord = n.isCoord;
          var stroke = gHexStroke(m.status, (m.promotedCount || 0) > 0 && (m.wipedCount || 0) === 0, isCoord);
          var sw = isCoord ? 3.2 : 2.5;
          var filt = (isCoord || m.status === 'active' || m.status === 'needs_you') ? ' filter="url(#hive-glow-' + (isCoord ? 'green' : gEsc(m.status)) + ')"' : '';
          var th = threadByMember[m.id];
          var ratio = th ? (th.completed + '/' + Math.max(1, th.total)) : ((m.promotedCount || 0) + '/' + Math.max(1, m.legsCount || 1));
          var beeSize = isCoord ? 76 : 50;
          var beeX = (n.x - beeSize / 2).toFixed(1);
          var beeY = (isCoord ? n.y - 48 : n.y - 12).toFixed(1);
          var rawBee = safeSvgMarkup(beeMap[m.id] || m.avatarSvg || '');
          var nestedBee = rawBee ? rawBee.replace('<svg ', '<svg x="' + beeX + '" y="' + beeY + '" ') : '';
          var nConvId = typeof m.conversationId === 'string' && m.conversationId.trim() ? m.conversationId.trim() : '';
          var nConvAttr = nConvId ? ' data-conv-id="' + gEsc(nConvId) + '"' : '';
          var nNoConvClass = nConvId ? '' : ' is-no-conv';
          var nLabel = isCoord ? '协调者' : String(m.label || m.id || '');
          var nClickHint = nConvId ? '点击打开对话。' : '暂无关联对话 ID。';
          var aria = isCoord
            ? '协调者（' + (hasAlerts || m.status === 'needs_you' ? '需要你关注' : gMemberStatusLabel(m.status)) + '）。' + nClickHint
            : (m.label + '：' + (th ? th.title : m.role) + '（' + ratio + '，' + gMemberStatusLabel(m.status) + '）。' + nClickHint);

          if (isCoord) {
            var showNY = hasAlerts || m.status === 'needs_you';
            return '<g class="hive-hex-node is-coordinator hex-status-' + gEsc(m.status) + nNoConvClass + '" data-member-id="' + gEsc(m.id) + '" data-member-label="' + gEsc(nLabel) + '"' + nConvAttr + ' role="button" tabindex="0" aria-label="' + gEsc(aria) + '">' +
              '<title>' + gEsc(aria) + '</title>' +
              '<polygon class="hex-bg" points="' + gHexPts(n.x, n.y, R) + '" fill="#0e1116" stroke="' + stroke + '" stroke-width="' + sw + '" stroke-linejoin="round"' + filt + ' />' +
              '<polygon class="hex-inner-ring" points="' + gHexPts(n.x, n.y, R - 5) + '" fill="url(#hive-coord-fill)" stroke="rgba(255,255,255,0.05)" stroke-width="1" stroke-linejoin="round" />' +
              nestedBee +
              '<text x="' + n.x.toFixed(1) + '" y="' + (n.y + 42).toFixed(1) + '" text-anchor="middle" fill="#f8fafc" font-size="14" font-weight="700" font-family="var(--rs-font-sans)">协调者</text>' +
              (showNY ? '<text x="' + n.x.toFixed(1) + '" y="' + (n.y + 59).toFixed(1) + '" text-anchor="middle" fill="#fbbf24" font-size="11.5" font-weight="600" font-family="var(--rs-font-sans)">需要你关注</text>' : '<text x="' + n.x.toFixed(1) + '" y="' + (n.y + 59).toFixed(1) + '" text-anchor="middle" fill="#9aa6b8" font-size="11" font-family="var(--rs-font-mono)">' + gEsc(ratio) + ' 已晋升</text>') +
              '</g>';
          }
          var lines = gWrap(th ? th.title : (m.role || m.label), 16, 2);
          var ty0 = lines.length === 1 ? n.y - 46 : n.y - 54;
          var tSvg = lines.map(function (ln, li) {
            return '<text x="' + n.x.toFixed(1) + '" y="' + (ty0 + li * 13.5).toFixed(1) + '" text-anchor="middle" fill="#f1f5f9" font-size="11.5" font-weight="700" font-family="var(--rs-font-sans)">' + gEsc(ln) + '</text>';
          }).join('');
          var ry = lines.length === 1 ? n.y - 30 : n.y - 25;
          return '<g class="hive-hex-node hex-status-' + gEsc(m.status) + nNoConvClass + '" data-member-id="' + gEsc(m.id) + '" data-member-label="' + gEsc(nLabel) + '"' + nConvAttr + ' role="button" tabindex="0" aria-label="' + gEsc(aria) + '">' +
            '<title>' + gEsc(aria) + '</title>' +
            '<polygon class="hex-bg" points="' + gHexPts(n.x, n.y, R) + '" fill="#0e1116" stroke="' + stroke + '" stroke-width="' + sw + '" stroke-linejoin="round"' + filt + ' />' +
            '<polygon class="hex-inner-ring" points="' + gHexPts(n.x, n.y, R - 4.5) + '" fill="rgba(255,255,255,0.015)" stroke="rgba(255,255,255,0.04)" stroke-width="1" stroke-linejoin="round" />' +
            tSvg +
            '<text x="' + n.x.toFixed(1) + '" y="' + ry.toFixed(1) + '" text-anchor="middle" fill="#9aa6b8" font-size="10.5" font-family="var(--rs-font-mono)">' + gEsc(ratio) + '</text>' +
            nestedBee +
            '<text x="' + n.x.toFixed(1) + '" y="' + (n.y + 52).toFixed(1) + '" text-anchor="middle" fill="#9aa6b8" font-size="10.5" font-family="var(--rs-font-sans)">' + gEsc(gTrunc(m.id, 12)) + '</text>' +
            '</g>';
        }).join('');

        hiveStage.innerHTML = '<svg id="hive-graph-svg" class="hive-svg mode-' + gEsc(graphModel.mode) + '" viewBox="' + vb + '" preserveAspectRatio="xMidYMid meet" role="group" aria-label="蜂群蜂巢拓扑图">' +
          '<defs>' +
            '<radialGradient id="hive-coord-fill" cx="50%" cy="45%" r="55%"><stop offset="0%" stop-color="#f59e0b" stop-opacity="0.10" /><stop offset="100%" stop-color="#0e1116" stop-opacity="0" /></radialGradient>' +
            '<filter id="hive-glow-green" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#4ade80" flood-opacity="0.32" /></filter>' +
            '<filter id="hive-glow-active" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#38bdf8" flood-opacity="0.35" /></filter>' +
            '<filter id="hive-glow-needs_you" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#f59e0b" flood-opacity="0.38" /></filter>' +
            '<marker id="hive-arrow-promoted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#22c55e" /></marker>' +
            '<marker id="hive-arrow-relay" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#38bdf8" /></marker>' +
            '<marker id="hive-arrow-waiting" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#f59e0b" /></marker>' +
            '<marker id="hive-arrow-wiped" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#ef4444" /></marker>' +
          '</defs>' +
          '<g class="hive-edges-layer">' + edgesSvg + '</g>' +
          '<g class="hive-nodes-layer">' + nodesSvg + '</g></svg>';
        bindHexNodeClicks();
      }

      function applyGraphStep(idx) {
        var maxIdx = Math.max(0, graphModel.steps.length - 1);
        graphModel.stepIdx = Math.max(0, Math.min(maxIdx, idx));
        var activeLeg = graphModel.steps[graphModel.stepIdx] || 1;
        var atEnd = graphModel.stepIdx >= maxIdx;
        if (scrubberEl) {
          scrubberEl.max = String(maxIdx);
          scrubberEl.value = String(graphModel.stepIdx);
        }
        var svg = document.getElementById('hive-graph-svg');
        if (svg) {
          var edges = svg.querySelectorAll('.hive-edge');
          var latestEdgeEl = null;
          var activeMembers = {};
          Array.prototype.forEach.call(edges, function (el) {
            var leg = Number(el.getAttribute('data-leg')) || 0;
            var visible = leg <= activeLeg;
            el.classList.toggle('is-hidden-edge', !visible);
            el.classList.remove('is-latest-edge');
            if (visible) {
              latestEdgeEl = el;
              if (leg === activeLeg) {
                var f = el.getAttribute('data-from');
                var t = el.getAttribute('data-to');
                if (f) activeMembers[f] = true;
                if (t) activeMembers[t] = true;
              }
            }
          });
          if (latestEdgeEl) latestEdgeEl.classList.add('is-latest-edge');

          var posts = graphModel.snapshot && Array.isArray(graphModel.snapshot.posts) ? graphModel.snapshot.posts : [];
          posts.forEach(function (p) {
            if (Number(p && p.legNumber) === activeLeg) {
              if (p.from) activeMembers[String(p.from).replace(/^@/, '')] = true;
              if (p.to) activeMembers[String(p.to).replace(/^@/, '')] = true;
            }
          });

          var nodes = svg.querySelectorAll('.hive-hex-node');
          var hasActiveFilter = !atEnd && Object.keys(activeMembers).length > 0;
          Array.prototype.forEach.call(nodes, function (node) {
            var mid = node.getAttribute('data-member-id') || '';
            var isAct = !atEnd && !!activeMembers[mid];
            node.classList.toggle('is-playback-active', isAct);
            node.classList.toggle('is-playback-dim', hasActiveFilter && !isAct);
          });
        }
        if (graphStatsEl && graphModel.snapshot) {
          var allPosts = Array.isArray(graphModel.snapshot.posts) ? graphModel.snapshot.posts : [];
          var visPosts = atEnd ? allPosts.length : allPosts.filter(function (p) { return Number(p && p.legNumber) <= activeLeg; }).length;
          var elapsed = String(graphModel.snapshot.elapsedLabel || '0s');
          graphStatsEl.innerHTML = atEnd
            ? '<strong class="text-primary">' + allPosts.length + ' 条动态</strong> · 耗时 ' + gEsc(elapsed)
            : '<strong class="text-primary">' + visPosts + ' / ' + allPosts.length + ' 条动态</strong> · 第 #' + activeLeg + ' 轮';
        }
      }

      function setGraphMode(mode) {
        graphModel.mode = mode === 'mentions' ? 'mentions' : 'hive';
        var svg = document.getElementById('hive-graph-svg');
        if (svg) {
          svg.classList.toggle('mode-hive', graphModel.mode === 'hive');
          svg.classList.toggle('mode-mentions', graphModel.mode === 'mentions');
        }
        if (modeHiveBtn) {
          var ih = graphModel.mode === 'hive';
          modeHiveBtn.classList.toggle('is-active', ih);
          modeHiveBtn.setAttribute('aria-selected', ih ? 'true' : 'false');
        }
        if (modeMentionsBtn) {
          var im = graphModel.mode === 'mentions';
          modeMentionsBtn.classList.toggle('is-active', im);
          modeMentionsBtn.setAttribute('aria-selected', im ? 'true' : 'false');
        }
      }

      function stopGraphPlay() {
        if (graphModel.timer) {
          clearTimeout(graphModel.timer);
          graphModel.timer = null;
        }
        window.__RELAY_GRAPH_PLAYING__ = false;
        if (playBtn) {
          playBtn.setAttribute('aria-pressed', 'false');
          playBtn.innerHTML = PLAY_SVG;
        }
      }

      function nextFrameDelayMs() {
        var base = 900;
        if (graphModel.pacing === 'real') {
          var activeLeg = graphModel.steps[graphModel.stepIdx] || 1;
          var posts = graphModel.snapshot && Array.isArray(graphModel.snapshot.posts) ? graphModel.snapshot.posts : [];
          var post = posts.find(function (p) { return Number(p && p.legNumber) === activeLeg; });
          var dur = Number(post && post.durationMs);
          if (isFinite(dur) && dur > 0) {
            base = Math.max(300, Math.min(2200, Math.round(dur * 0.08)));
          }
        }
        return Math.max(120, Math.round(base / Math.max(1, graphModel.speed)));
      }

      function scheduleNextFrame() {
        if (!window.__RELAY_GRAPH_PLAYING__) return;
        graphModel.timer = setTimeout(function () {
          var maxIdx = Math.max(0, graphModel.steps.length - 1);
          if (graphModel.stepIdx >= maxIdx) {
            stopGraphPlay();
            return;
          }
          applyGraphStep(graphModel.stepIdx + 1);
          scheduleNextFrame();
        }, nextFrameDelayMs());
      }

      function toggleGraphPlay() {
        if (window.__RELAY_GRAPH_PLAYING__) {
          stopGraphPlay();
        } else {
          var maxIdx = Math.max(0, graphModel.steps.length - 1);
          if (graphModel.stepIdx >= maxIdx) applyGraphStep(0);
          window.__RELAY_GRAPH_PLAYING__ = true;
          if (playBtn) {
            playBtn.setAttribute('aria-pressed', 'true');
            playBtn.innerHTML = PAUSE_SVG;
          }
          scheduleNextFrame();
        }
        document.dispatchEvent(new CustomEvent('relay:graph-toggle', { detail: { playing: window.__RELAY_GRAPH_PLAYING__ } }));
      }

      function updateGraphFromState(next) {
        if (!next || typeof next !== 'object') return;
        graphModel.snapshot = next;
        graphModel.steps = computeGraphSteps(next);
        var isEmptyRun = isEmptyRunSnapshot(next);
        var isActiveLive = !isEmptyRun && next.isLive === true;
        var graphStatusLabel = isEmptyRun ? '待启动' : (isActiveLive ? '实时' : '快照');
        if (liveBtn) {
          liveBtn.classList.toggle('is-live', isActiveLive);
          var dotEl = liveBtn.querySelector('.dot');
          if (dotEl) {
            dotEl.classList.toggle('dot-green', isActiveLive);
            dotEl.classList.toggle('dot-muted', !isActiveLive);
          }
          if (liveLabelEl) liveLabelEl.textContent = graphStatusLabel;
        }
        rebuildHiveSvg(next);
        if (!window.__RELAY_GRAPH_PLAYING__) {
          applyGraphStep(Math.max(0, graphModel.steps.length - 1));
        } else {
          applyGraphStep(graphModel.stepIdx);
        }
      }

      if (playBtn) playBtn.addEventListener('click', toggleGraphPlay);
      if (stepStartBtn) stepStartBtn.addEventListener('click', function () { stopGraphPlay(); applyGraphStep(0); });
      if (stepPrevBtn) stepPrevBtn.addEventListener('click', function () { stopGraphPlay(); applyGraphStep(graphModel.stepIdx - 1); });
      if (stepNextBtn) stepNextBtn.addEventListener('click', function () { stopGraphPlay(); applyGraphStep(graphModel.stepIdx + 1); });
      if (scrubberEl) scrubberEl.addEventListener('input', function () {
        stopGraphPlay();
        applyGraphStep(Number(scrubberEl.value) || 0);
      });
      if (liveBtn) liveBtn.addEventListener('click', function () {
        stopGraphPlay();
        applyGraphStep(Math.max(0, graphModel.steps.length - 1));
      });
      if (modeHiveBtn) modeHiveBtn.addEventListener('click', function () { setGraphMode('hive'); });
      if (modeMentionsBtn) modeMentionsBtn.addEventListener('click', function () { setGraphMode('mentions'); });
      if (pacingSelect) pacingSelect.addEventListener('change', function () {
        graphModel.pacing = pacingSelect.value === 'real' ? 'real' : 'even';
      });
      if (speedSelect) speedSelect.addEventListener('change', function () {
        var sp = Number(speedSelect.value);
        graphModel.speed = isFinite(sp) && sp > 0 ? sp : 1;
      });
      bindHexNodeClicks();
      applyGraphStep(graphModel.stepIdx);

      document.addEventListener('keydown', function (ev) {
        var tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
        var isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || (ev.target && ev.target.isContentEditable);
        if (ev.key === 'Escape' && isTyping) {
          if (ev.target.id === 'board-search') {
            ev.preventDefault();
            ev.target.value = '';
            applyBoardFilters();
            return;
          }
          if (ev.target.id === 'members-search') {
            ev.preventDefault();
            ev.target.value = '';
            ev.target.dispatchEvent(new Event('input'));
            return;
          }
        }
        if (ev.key === '/' && !isTyping) {
          var searchId = activeTab === 'members' ? 'members-search' : 'board-search';
          if (activeTab !== 'board' && activeTab !== 'members') {
            setTab('board');
            searchId = 'board-search';
          }
          var el = document.getElementById(searchId);
          if (el) {
            ev.preventDefault();
            el.focus();
          }
          return;
        }
        if (isTyping) return;
        if (ev.key === '1') setTab('overview');
        else if (ev.key === '2') setTab('board');
        else if (ev.key === '3') setTab('members');
        else if (ev.key === '4') setTab('graph');
        else if (ev.code === 'Space' && activeTab === 'graph') {
          ev.preventDefault();
          toggleGraphPlay();
        } else if (
          activeTab === 'graph' &&
          (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') &&
          !(ev.target && ev.target.closest && ev.target.closest('.tabs'))
        ) {
          ev.preventDefault();
          stopGraphPlay();
          applyGraphStep(graphModel.stepIdx + (ev.key === 'ArrowRight' ? 1 : -1));
        }
      });

      var cfg = window.__RELAY_CONFIG__ || {};
      var pollingStarted = false;
      var pollTimer = null;
      var pollInFlight = false;
      var lastEtag = window.__RELAY_STATE__ && typeof window.__RELAY_STATE__.etag === 'string'
        ? window.__RELAY_STATE__.etag
        : '';

      function applyNextState(nextState) {
        if (!nextState || typeof nextState !== 'object') return;
        if (typeof nextState.etag === 'string') {
          lastEtag = nextState.etag;
        }
        if (nextState.unchanged === true) return;
        window.__RELAY_STATE__ = nextState;
        document.dispatchEvent(new CustomEvent('relay:state-update', { detail: nextState }));
      }

      function startPolling() {
        if (pollingStarted) return;
        var baseMs = typeof cfg.pollIntervalMs === 'number' && isFinite(cfg.pollIntervalMs)
          ? Math.max(250, Math.round(cfg.pollIntervalMs))
          : 0;
        if (!baseMs) return;
        var stateUrl = typeof cfg.stateUrl === 'string' && cfg.stateUrl ? cfg.stateUrl : '/api/state';
        var fetchFn = window.sidecar && typeof window.sidecar.fetch === 'function'
          ? window.sidecar.fetch.bind(window.sidecar)
          : (typeof window.fetch === 'function' ? window.fetch.bind(window) : null);
        if (!fetchFn) return;
        pollingStarted = true;

        function nextDelayMs() {
          return document.hidden ? Math.max(baseMs, 30000) : baseMs;
        }

        function scheduleNext(delayMs) {
          if (pollTimer !== null) clearTimeout(pollTimer);
          pollTimer = setTimeout(pollOnce, delayMs);
        }

        function pollOnce() {
          if (pollInFlight) {
            scheduleNext(nextDelayMs());
            return;
          }
          pollInFlight = true;
          var sep = stateUrl.indexOf('?') === -1 ? '?' : '&';
          var reqUrl = lastEtag
            ? stateUrl + sep + 'etag=' + encodeURIComponent(lastEtag)
            : stateUrl;
          Promise.resolve()
            .then(function () { return fetchFn(reqUrl, { method: 'GET', cache: 'no-store' }); })
            .then(function (res) {
              if (!res || !res.ok) return null;
              return res.json();
            })
            .then(function (data) {
              if (data) applyNextState(data);
            })
            .catch(function () {})
            .then(function () {
              pollInFlight = false;
              scheduleNext(nextDelayMs());
            });
        }

        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) {
            if (pollTimer !== null) clearTimeout(pollTimer);
            pollOnce();
          }
        });

        scheduleNext(nextDelayMs());
      }

      if (cfg.sseUrl && 'EventSource' in window) {
        try {
          var es = new EventSource(cfg.sseUrl);
          var sseErrors = 0;
          es.addEventListener('message', function (event) {
            sseErrors = 0;
            try {
              applyNextState(JSON.parse(event.data));
            } catch (_) {}
          });
          es.addEventListener('error', function () {
            sseErrors += 1;
            if (cfg.pollIntervalMs && sseErrors >= 3) {
              try { es.close(); } catch (_) {}
              startPolling();
            }
          });
        } catch (_) {
          startPolling();
        }
      } else if (cfg.pollIntervalMs) {
        startPolling();
      }
    })();
  </script>
</body>
</html>`;
}
