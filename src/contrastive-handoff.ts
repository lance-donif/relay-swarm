import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { OptimizationDirection, TargetAssignment } from './types.ts';

export type NegativeAttemptOutcome =
  | 'regressed'
  | 'tampered'
  | 'failed'
  | 'timed_out';

export type RephasingRole =
  | 'best'
  | 'original'
  | 'inverted'
  | 'crossover'
  | 'walk';

export type TemperatureTier = 'cold' | 'warm' | 'hot';

export interface NegativeAttemptEntry {
  legId: string;
  parentArtifactId: string;
  deltaScore: number;
  outcome: NegativeAttemptOutcome;
  shortDiffSummary: string;
  createdAt: string;
}

export interface NegativeLedgerOptions {
  /** Optional JSONL file path for persisting and reloading entries. */
  filePath?: string;
  /** Maximum number of entries retained after sorting (default: 5). */
  maxEntries?: number;
  /** Hard character limit per sanitized diff summary (default: 160). */
  maxSummaryChars?: number;
  /** Optional optimization direction metadata for contextual formatting. */
  direction?: OptimizationDirection;
}

export interface ContrastiveHandoffOptions {
  /** Clean parent artifact relative or absolute file paths. */
  artifactPaths: readonly string[];
  /** Optional identifier of the clean parent snapshot. */
  parentArtifactId?: string | null;
  /** Optional directory containing the clean parent snapshot. */
  parentArtifactDir?: string;
  /** Aggressive numerical optimization target assignment. */
  target: TargetAssignment;
  /** Rephasing perspective for this leg (default: 'best'). */
  rephasingRole?: RephasingRole;
  /** Exploration temperature tier for this leg (default: 'warm'). */
  temperatureTier?: TemperatureTier;
  /** Negative attempt entries to include as falsified counter-examples. */
  negativeAttempts?: readonly NegativeAttemptEntry[];
  /** Optional NegativeLedger instance to pull entries from. */
  negativeLedger?: NegativeLedger;
  /** Optional override for optimization direction (defaults to target.direction). */
  direction?: OptimizationDirection;
  /** Maximum negative counter-examples rendered in the brief (default: 5). */
  maxNegativeEntries?: number;
  /** Maximum characters per rendered negative summary (default: 160). */
  maxSummaryChars?: number;
  /** Hard character ceiling for the entire brief (default: 2400). */
  maxBriefChars?: number;
}

export const DEFAULT_MAX_NEGATIVE_ENTRIES = 5;
export const DEFAULT_MAX_SUMMARY_CHARS = 160;
export const DEFAULT_MAX_BRIEF_CHARS = 2400;

const VALID_OUTCOMES: ReadonlySet<NegativeAttemptOutcome> = new Set([
  'regressed',
  'tampered',
  'failed',
  'timed_out',
]);

const OUTCOME_SEVERITY_RANK: Readonly<Record<NegativeAttemptOutcome, number>> = {
  tampered: 3,
  failed: 2,
  timed_out: 1,
  regressed: 0,
};

const REPHASING_DIRECTIVES: Readonly<Record<RephasingRole, string>> = {
  best: 'REPHASING [best]: Start strictly from the current clean best snapshot and push a sharper structural or algorithmic gain beyond it without drifting into micro-tuning.',
  original:
    'REPHASING [original]: Re-examine the problem from first principles as if redesigning the original baseline, discarding sunk-cost assumptions from prior iterations.',
  inverted:
    'REPHASING [inverted]: Invert the dominant optimization hypothesis (e.g. flip memory/compute, batch/stream, pull/push, or eager/lazy trade-offs) to escape local optima.',
  crossover:
    'REPHASING [crossover]: Combine two orthogonal strengths observed across clean structure—preserve the fastest core path while grafting a distinct secondary strategy.',
  walk: 'REPHASING [walk]: Take an exploratory orthogonal step into an untried region of the design space, prioritizing novel structural structure over incremental parameter tweaks.',
};

const TEMPERATURE_DIRECTIVES: Readonly<Record<TemperatureTier, string>> = {
  cold: 'TEMPERATURE [cold]: High precision and conservative surface area. Keep edits tight, surgical, deterministic, and strictly verified against regressions.',
  warm: 'TEMPERATURE [warm]: Balanced structural iteration. Combine one targeted algorithmic change with measurable payoff and clean validation.',
  hot: 'TEMPERATURE [hot]: High exploration budget. Attempt bold architectural or algorithmic rewrites rather than small constant tweaks.',
};

const CHAT_SPEAKER_LINE_RE =
  /^\s*(?:user|assistant|human|system|tool|agent|model|worker|judge)\s*[:>]/i;
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const HTML_TAG_RE = /<\/?(?:transcript|chat|log|reasoning|thought|justification|history)[^>]*>/gi;
function stripAnsiAndControlChars(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 0x1b && input.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < input.length) {
        const c = input.charCodeAt(j);
        if ((c >= 0x30 && c <= 0x39) || c === 0x3b) {
          j += 1;
        } else {
          break;
        }
      }
      if (j < input.length) {
        const end = input.charCodeAt(j);
        if ((end >= 0x41 && end <= 0x5a) || (end >= 0x61 && end <= 0x7a)) {
          i = j + 1;
          continue;
        }
      }
    }
    if (
      (code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      out += ' ';
    } else {
      out += input[i] ?? '';
    }
    i += 1;
  }
  return out;
}
const SCRIPT_PATH_RE =
  /(?:[A-Za-z]:)?(?:~|\.{1,2})?(?:\/[\w.@+-]+)+\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|mts|cts|ipynb|ps1|bat|pl|rb)\b/gi;
const BARE_TUNING_SCRIPT_RE =
  /\b(?:tune|tuning|sweep|grid[_-]?search|hyperparam|optuna|auto[_-]?tune|scratch|debug|bench[_-]?run|eval[_-]?hack)[\w.-]*\.(?:py|sh|bash|js|mjs|ts|ipynb)\b/gi;
const NARRATIVE_SENTENCE_RE =
  /\b(?:i tried|i thought|i believed?|i apologize|sorry|unfortunately|because\b|due to\b|in my opinion|hopefully|to explain|the reason was|should have worked|it seemed like|as you can see|just wanted to|let me explain|my rationale)\b/i;
const NARRATIVE_ZH_RE =
  /(?:因为|由于|我认为|我觉得|原本以为|应该可以|抱歉|很遗憾|解释一下|尝试过|为了说明|辩护)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  maxAllowed?: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  const floored = Math.floor(value);
  return maxAllowed !== undefined ? Math.min(floored, maxAllowed) : floored;
}

function truncateHard(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Strips chat transcripts, tuning script paths, and defensive/narrative prose
 * from a negative attempt summary, then enforces a hard character ceiling.
 */
export function sanitizeNegativeSummary(
  raw: string,
  maxChars: number = DEFAULT_MAX_SUMMARY_CHARS,
): string {
  const limit = clampPositiveInt(
    maxChars,
    DEFAULT_MAX_SUMMARY_CHARS,
    DEFAULT_MAX_SUMMARY_CHARS,
  );
  if (typeof raw !== 'string' || raw.length === 0) {
    return truncateHard('[no diff summary]', limit);
  }

  let cleaned = stripAnsiAndControlChars(raw)
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(HTML_TAG_RE, ' ');

  const lines = cleaned.split(/\r?\n/);
  const keptLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (CHAT_SPEAKER_LINE_RE.test(trimmed)) continue;
    // Strip embedded script paths and known tuning script filenames.
    const withoutPaths = trimmed
      .replace(SCRIPT_PATH_RE, '')
      .replace(BARE_TUNING_SCRIPT_RE, '')
      .trim();
    if (withoutPaths.length === 0) continue;
    keptLines.push(withoutPaths);
  }

  const joined = keptLines.join(' ');
  const clauses = joined
    .split(/(?<=[.!?。！？;；])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const objectiveClauses = clauses.filter(
    (clause) => !NARRATIVE_SENTENCE_RE.test(clause) && !NARRATIVE_ZH_RE.test(clause),
  );

  const normalized = objectiveClauses
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.!?-]+|[\s,;:.!?-]+$/g, '')
    .trim();

  if (normalized.length === 0) {
    return truncateHard('[filtered: non-objective summary]', limit);
  }

  return truncateHard(normalized, limit);
}

function normalizeDelta(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function summaryDedupKey(entry: NegativeAttemptEntry): string {
  const normalized = entry.shortDiffSummary
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
  return `${entry.parentArtifactId}::${entry.outcome}::${normalized}`;
}

/**
 * Compares two negative attempts so the most severe degradation sorts first:
 * 1. `tampered` always precedes non-tampered integrity-clean attempts.
 * 2. Lower (more negative) finite `deltaScore` precedes higher values.
 * 3. Higher outcome severity (`tampered > failed > timed_out > regressed`).
 * 4. Newer `createdAt` timestamp, then deterministic `legId`.
 */
export function compareNegativeAttempts(
  a: NegativeAttemptEntry,
  b: NegativeAttemptEntry,
): number {
  const aTampered = a.outcome === 'tampered' ? 1 : 0;
  const bTampered = b.outcome === 'tampered' ? 1 : 0;
  if (aTampered !== bTampered) return bTampered - aTampered;

  const aDelta = normalizeDelta(a.deltaScore);
  const bDelta = normalizeDelta(b.deltaScore);
  if (aDelta !== bDelta) return aDelta - bDelta;

  const aRank = OUTCOME_SEVERITY_RANK[a.outcome];
  const bRank = OUTCOME_SEVERITY_RANK[b.outcome];
  if (aRank !== bRank) return bRank - aRank;

  if (a.createdAt !== b.createdAt) {
    return a.createdAt > b.createdAt ? -1 : 1;
  }
  return a.legId.localeCompare(b.legId);
}

function normalizeEntry(
  raw: NegativeAttemptEntry,
  maxSummaryChars: number,
): NegativeAttemptEntry | null {
  if (!VALID_OUTCOMES.has(raw.outcome)) return null;
  const legId = typeof raw.legId === 'string' ? raw.legId.trim() : '';
  const parentArtifactId =
    typeof raw.parentArtifactId === 'string' ? raw.parentArtifactId.trim() : '';
  if (legId.length === 0 || parentArtifactId.length === 0) return null;

  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt.trim().length > 0
      ? raw.createdAt.trim()
      : new Date().toISOString();

  return {
    legId,
    parentArtifactId,
    deltaScore: normalizeDelta(raw.deltaScore),
    outcome: raw.outcome,
    shortDiffSummary: sanitizeNegativeSummary(
      raw.shortDiffSummary,
      maxSummaryChars,
    ),
    createdAt,
  };
}

function parseJsonlLine(
  line: string,
  maxSummaryChars: number,
): NegativeAttemptEntry | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const legId = parsed['legId'];
  const parentArtifactId = parsed['parentArtifactId'];
  const deltaScore = parsed['deltaScore'];
  const outcome = parsed['outcome'];
  const shortDiffSummary = parsed['shortDiffSummary'];
  const createdAt = parsed['createdAt'];

  if (
    typeof legId !== 'string' ||
    typeof parentArtifactId !== 'string' ||
    typeof deltaScore !== 'number' ||
    typeof outcome !== 'string' ||
    !VALID_OUTCOMES.has(outcome as NegativeAttemptOutcome) ||
    typeof shortDiffSummary !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    return null;
  }

  return normalizeEntry(
    {
      legId,
      parentArtifactId,
      deltaScore,
      outcome: outcome as NegativeAttemptOutcome,
      shortDiffSummary,
      createdAt,
    },
    maxSummaryChars,
  );
}

function deduplicateAndBound(
  entries: readonly NegativeAttemptEntry[],
  maxEntries: number,
): NegativeAttemptEntry[] {
  const byLegId = new Map<string, NegativeAttemptEntry>();
  for (const entry of entries) {
    const existing = byLegId.get(entry.legId);
    if (!existing || compareNegativeAttempts(entry, existing) < 0) {
      byLegId.set(entry.legId, entry);
    }
  }

  const bySignature = new Map<string, NegativeAttemptEntry>();
  for (const entry of byLegId.values()) {
    const key = summaryDedupKey(entry);
    const existing = bySignature.get(key);
    if (!existing || compareNegativeAttempts(entry, existing) < 0) {
      bySignature.set(key, entry);
    }
  }

  return [...bySignature.values()]
    .sort(compareNegativeAttempts)
    .slice(0, maxEntries);
}

/**
 * Bounded JSONL-backed ledger of falsified negative optimization attempts.
 * Keeps only sanitized, deduplicated, most-severe entries to prevent context rot
 * and anchoring bias across cleanroom relay handoffs.
 */
export class NegativeLedger {
  readonly filePath?: string;
  readonly maxEntries: number;
  readonly maxSummaryChars: number;
  readonly direction?: OptimizationDirection;

  private entries: NegativeAttemptEntry[] = [];

  constructor(options: NegativeLedgerOptions = {}) {
    this.filePath = options.filePath;
    this.maxEntries = clampPositiveInt(
      options.maxEntries,
      DEFAULT_MAX_NEGATIVE_ENTRIES,
    );
    this.maxSummaryChars = clampPositiveInt(
      options.maxSummaryChars,
      DEFAULT_MAX_SUMMARY_CHARS,
      DEFAULT_MAX_SUMMARY_CHARS,
    );
    this.direction = options.direction;
    if (this.filePath && existsSync(this.filePath)) {
      this.load();
    }
  }

  /**
   * Records a negative attempt, sanitizes its summary, deduplicates, re-sorts
   * by severity, truncates to `maxEntries`, and persists to JSONL if configured.
   */
  record(entry: NegativeAttemptEntry): NegativeAttemptEntry | null {
    const normalized = normalizeEntry(entry, this.maxSummaryChars);
    if (!normalized) return null;

    this.entries = deduplicateAndBound(
      [...this.entries, normalized],
      this.maxEntries,
    );
    if (this.filePath) {
      this.save();
    }
    return { ...normalized };
  }

  /** Records multiple attempts in a single batch and persists once if configured. */
  recordMany(entries: readonly NegativeAttemptEntry[]): NegativeAttemptEntry[] {
    const accepted: NegativeAttemptEntry[] = [];
    for (const entry of entries) {
      const normalized = normalizeEntry(entry, this.maxSummaryChars);
      if (normalized) {
        accepted.push(normalized);
      }
    }
    if (accepted.length === 0) return [];

    this.entries = deduplicateAndBound(
      [...this.entries, ...accepted],
      this.maxEntries,
    );
    if (this.filePath) {
      this.save();
    }
    return accepted.map((e) => ({ ...e }));
  }

  /** Returns shallow copies of current entries ordered from most severe to least. */
  getEntries(): NegativeAttemptEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /**
   * Loads entries from the configured JSONL file, ignoring blank, malformed,
   * or schema-invalid lines.
   */
  load(): NegativeAttemptEntry[] {
    if (!this.filePath || !existsSync(this.filePath)) {
      this.entries = [];
      return [];
    }

    const content = readFileSync(this.filePath, 'utf8');
    const parsed: NegativeAttemptEntry[] = [];
    for (const line of content.split(/\r?\n/)) {
      const entry = parseJsonlLine(line, this.maxSummaryChars);
      if (entry) {
        parsed.push(entry);
      }
    }

    this.entries = deduplicateAndBound(parsed, this.maxEntries);
    return this.getEntries();
  }

  /** Persists the current bounded entries as JSONL (creating parent directories if needed). */
  save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload =
      this.entries.length === 0
        ? ''
        : `${this.entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
    writeFileSync(this.filePath, payload, 'utf8');
  }

  /** Clears all in-memory entries and truncates the JSONL file if configured. */
  clear(): void {
    this.entries = [];
    if (this.filePath) {
      this.save();
    }
  }
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0)) return '0';
  if (Number.isInteger(value)) return String(value);
  const formatted = value.toFixed(4).replace(/\.?0+$/, '');
  return formatted === '-0' ? '0' : formatted;
}

function formatDelta(deltaScore: number): string {
  const normalized = normalizeDelta(deltaScore);
  const sign = normalized > 0 ? '+' : '';
  return `${sign}${formatNumber(normalized)}`;
}

function formatTargetSection(
  target: TargetAssignment,
  direction: OptimizationDirection,
): string {
  const directionLabel = direction === 'min' ? 'minimize' : 'maximize';
  const parts = [
    `TARGET: ${directionLabel} (${target.profile})`,
    `baseline=${formatNumber(target.baselineScore)}`,
    `target=${formatNumber(target.targetScore)}`,
    `aggressiveness=${formatNumber(target.aggressiveness)}`,
  ];
  if (
    target.theoreticalOptimum !== undefined &&
    Number.isFinite(target.theoreticalOptimum)
  ) {
    parts.push(`optimum=${formatNumber(target.theoreticalOptimum)}`);
  }
  return parts.join(' | ');
}

function formatNegativeEntries(
  entries: readonly NegativeAttemptEntry[],
  maxEntries: number,
  maxSummaryChars: number,
): string[] {
  const normalized: NegativeAttemptEntry[] = [];
  for (const entry of entries) {
    const clean = normalizeEntry(entry, maxSummaryChars);
    if (clean) normalized.push(clean);
  }
  const bounded = deduplicateAndBound(normalized, maxEntries);
  return bounded.map(
    (entry, index) =>
      `${index + 1}. [${entry.outcome} Δ=${formatDelta(entry.deltaScore)} leg=${entry.legId} parent=${entry.parentArtifactId}] ${entry.shortDiffSummary}`,
  );
}

/**
 * Builds a compact, objective, cleanroom contrastive handoff brief combining:
 * - Clean parent artifact paths
 * - Numerical aggressive target (`TargetAssignment`)
 * - Rephasing role directive (`best` | `original` | `inverted` | `crossover` | `walk`)
 * - Temperature tier directive (`cold` | `warm` | `hot`)
 * - Top-N falsified negative attempts ("已证伪的负收益改动，避免重复踩坑")
 *
 * Enforces a hard character ceiling (`maxBriefChars`, default 2400).
 */
export function buildContrastiveHandoffBrief(
  options: ContrastiveHandoffOptions,
): string {
  const maxBriefChars = clampPositiveInt(
    options.maxBriefChars,
    DEFAULT_MAX_BRIEF_CHARS,
  );
  const maxNegativeEntries = clampPositiveInt(
    options.maxNegativeEntries,
    DEFAULT_MAX_NEGATIVE_ENTRIES,
  );
  const maxSummaryChars = clampPositiveInt(
    options.maxSummaryChars,
    DEFAULT_MAX_SUMMARY_CHARS,
    DEFAULT_MAX_SUMMARY_CHARS,
  );

  const direction = options.direction ?? options.target.direction;
  const rephasingRole: RephasingRole = options.rephasingRole ?? 'best';
  const temperatureTier: TemperatureTier = options.temperatureTier ?? 'warm';

  const cleanPaths = [...new Set(options.artifactPaths.map((p) => p.trim()).filter(Boolean))];
  const rawNegatives: NegativeAttemptEntry[] = [];
  if (options.negativeLedger) {
    rawNegatives.push(...options.negativeLedger.getEntries());
  }
  if (options.negativeAttempts) {
    rawNegatives.push(...options.negativeAttempts);
  }

  const headerLines = [
    `CLEANROOM HANDOFF (worker=${options.target.workerId}, leg=${options.target.legIndex}${options.parentArtifactId ? `, parent=${options.parentArtifactId}` : ''})`,
    formatTargetSection(options.target, direction),
    REPHASING_DIRECTIVES[rephasingRole],
    TEMPERATURE_DIRECTIVES[temperatureTier],
  ];

  const artifactHeader = options.parentArtifactDir
    ? `CLEAN PARENT ARTIFACTS (dir=${options.parentArtifactDir}):`
    : 'CLEAN PARENT ARTIFACTS:';
  const artifactLines =
    cleanPaths.length > 0
      ? cleanPaths.map((p) => `- ${p}`)
      : ['- (none specified)'];

  const negativeHeader = 'NEGATIVE LEDGER — 已证伪的负收益改动，避免重复踩坑:';
  const negativeLines = formatNegativeEntries(
    rawNegatives,
    maxNegativeEntries,
    maxSummaryChars,
  );
  const footerLine =
    'RULE: Work solely from the clean parent artifacts. Do not repeat falsified changes above.';

  const assemble = (
    includedArtifacts: string[],
    includedNegatives: string[],
    includeFooter: boolean,
  ): string => {
    const sections = [
      ...headerLines,
      '',
      artifactHeader,
      ...includedArtifacts,
    ];
    if (includedNegatives.length > 0) {
      sections.push('', negativeHeader, ...includedNegatives);
    }
    if (includeFooter) {
      sections.push('', footerLine);
    }
    return sections.join('\n');
  };

  let keptArtifacts = [...artifactLines];
  let keptNegatives = [...negativeLines];
  let includeFooter = true;

  let brief = assemble(keptArtifacts, keptNegatives, includeFooter);
  if (brief.length <= maxBriefChars) {
    return brief;
  }

  // Drop lowest-severity negative entries first to protect core handoff context.
  while (brief.length > maxBriefChars && keptNegatives.length > 0) {
    keptNegatives.pop();
    brief = assemble(keptArtifacts, keptNegatives, includeFooter);
  }

  // Trim trailing artifact lines if still over budget.
  while (brief.length > maxBriefChars && keptArtifacts.length > 1) {
    keptArtifacts.pop();
    brief = assemble(keptArtifacts, keptNegatives, includeFooter);
  }

  if (brief.length > maxBriefChars && includeFooter) {
    includeFooter = false;
    brief = assemble(keptArtifacts, keptNegatives, includeFooter);
  }

  return brief.length <= maxBriefChars ? brief : truncateHard(brief, maxBriefChars);
}
