import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { scoreDelta, type LegLogEntry, type OptimizationDirection } from "./types.ts";

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function normalizeFiniteOrSame(n: number): number {
  return Number.isFinite(n) ? normalizeZero(n) : n;
}

function normalizeEntryNumbers(entry: LegLogEntry): LegLogEntry {
  const target = entry.target
    ? {
        ...entry.target,
        baselineScore: normalizeFiniteOrSame(entry.target.baselineScore),
        targetScore: normalizeFiniteOrSame(entry.target.targetScore),
        aggressiveness: normalizeFiniteOrSame(entry.target.aggressiveness),
        ...(entry.target.theoreticalOptimum !== undefined
          ? { theoreticalOptimum: normalizeFiniteOrSame(entry.target.theoreticalOptimum) }
          : {}),
      }
    : entry.target;
  const evalResult = entry.evalResult
    ? {
        ...entry.evalResult,
        score: normalizeFiniteOrSame(entry.evalResult.score),
      }
    : entry.evalResult;
  return {
    ...entry,
    costUsd: normalizeFiniteOrSame(entry.costUsd),
    durationMs: normalizeFiniteOrSame(entry.durationMs),
    finalScore: entry.finalScore === null ? null : normalizeFiniteOrSame(entry.finalScore),
    target,
    evalResult,
  };
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.split(/\r?\n/);
}

/**
 * Compute added and removed line counts between two file versions using a line-frequency diff.
 */
function lineDelta(prevContent: string, nextContent: string): { added: number; removed: number } {
  const prevLines = splitLines(prevContent);
  const nextLines = splitLines(nextContent);

  const counts = new Map<string, number>();
  for (const line of prevLines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }

  let added = 0;
  for (const line of nextLines) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) {
      counts.set(line, remaining - 1);
    } else {
      added += 1;
    }
  }

  let removed = 0;
  for (const remaining of counts.values()) {
    removed += remaining;
  }

  return { added, removed };
}

function formatFileList(files: string[], maxShown = 5): string {
  if (files.length <= maxShown) return files.join(", ");
  return `${files.slice(0, maxShown).join(", ")}, +${files.length - maxShown} more`;
}

/**
 * Compute a concise diff summary reporting added, modified, and removed files plus line delta.
 */
export function computeSimpleDiffSummary(
  prevFiles: Record<string, string>,
  nextFiles: Record<string, string>,
): string {
  const allKeys = [...new Set([...Object.keys(prevFiles), ...Object.keys(nextFiles)])].sort((a, b) =>
    a.localeCompare(b),
  );

  const addedFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const removedFiles: string[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const file of allKeys) {
    const prevContent = Object.prototype.hasOwnProperty.call(prevFiles, file)
      ? prevFiles[file]
      : undefined;
    const nextContent = Object.prototype.hasOwnProperty.call(nextFiles, file)
      ? nextFiles[file]
      : undefined;

    if (prevContent === undefined && nextContent !== undefined) {
      addedFiles.push(file);
      totalAdded += splitLines(nextContent).length;
    } else if (prevContent !== undefined && nextContent === undefined) {
      removedFiles.push(file);
      totalRemoved += splitLines(prevContent).length;
    } else if (prevContent !== undefined && nextContent !== undefined && prevContent !== nextContent) {
      modifiedFiles.push(file);
      const delta = lineDelta(prevContent, nextContent);
      totalAdded += delta.added;
      totalRemoved += delta.removed;
    }
  }

  if (addedFiles.length === 0 && modifiedFiles.length === 0 && removedFiles.length === 0) {
    return "no changes";
  }

  const parts: string[] = [];
  if (addedFiles.length > 0) parts.push(`added: [${formatFileList(addedFiles)}]`);
  if (modifiedFiles.length > 0) parts.push(`modified: [${formatFileList(modifiedFiles)}]`);
  if (removedFiles.length > 0) parts.push(`removed: [${formatFileList(removedFiles)}]`);

  const net = totalAdded - totalRemoved;
  const netStr = net >= 0 ? `+${net}` : `${net}`;
  return `${parts.join(", ")} (+${totalAdded}/-${totalRemoved} lines, net ${netStr})`;
}

export interface ScoreTrajectoryPoint {
  legIndex: number;
  workerId: number;
  score: number | null;
  costUsd: number;
  cumulativeCostUsd: number;
}

export interface RelayLogSummary {
  totalLegs: number;
  improvedLegs: number;
  wipedLegs: number;
  totalCostUsd: number;
  totalDurationMs: number;
  bestScore: number | null;
}

export interface ScalingMetrics {
  totalLegs: number;
  improvedLegs: number;
  wipedLegs: number;
  tamperedLegs: number;
  breakthroughRate: number;
  wipeRate: number;
  medianDurationMs: number;
  totalCostUsd: number;
  costPerImprovementUsd: number | null;
  baselineScore: number | null;
  bestScore: number | null;
  totalDelta: number | null;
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

function computeScalingMetrics(
  entries: LegLogEntry[],
  direction: OptimizationDirection = "min",
): { metrics: ScalingMetrics; totalDurationMs: number } {
  let improvedLegs = 0;
  let wipedLegs = 0;
  let tamperedLegs = 0;
  let totalCostUsd = 0;
  let totalDurationMs = 0;
  const durations: number[] = [];
  let bestScore: number | null = null;
  let baselineScore: number | null = null;

  const firstEntry = entries[0];
  const isColdStartSyntheticZero =
    firstEntry !== undefined &&
    firstEntry.parentArtifactId === null &&
    firstEntry.target?.baselineKnown === false;
  if (
    firstEntry !== undefined &&
    !isColdStartSyntheticZero &&
    typeof firstEntry.target?.baselineScore === "number" &&
    Number.isFinite(firstEntry.target.baselineScore)
  ) {
    baselineScore = firstEntry.target.baselineScore;
  }

  for (const entry of entries) {
    if (entry.improved) improvedLegs += 1;
    if (entry.wiped) wipedLegs += 1;
    if (entry.tampered) tamperedLegs += 1;
    if (typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd)) {
      totalCostUsd += entry.costUsd;
    }
    if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) {
      totalDurationMs += entry.durationMs;
      durations.push(entry.durationMs);
    }
    if (
      !entry.wiped &&
      !entry.tampered &&
      typeof entry.finalScore === "number" &&
      Number.isFinite(entry.finalScore)
    ) {
      if (baselineScore === null) {
        baselineScore = entry.finalScore;
      }
      if (bestScore === null) {
        bestScore = entry.finalScore;
      } else if (direction === "min" ? entry.finalScore < bestScore : entry.finalScore > bestScore) {
        bestScore = entry.finalScore;
      }
    }
  }

  const totalLegs = entries.length;
  const breakthroughRate = totalLegs === 0 ? 0 : improvedLegs / totalLegs;
  const wipeRate = totalLegs === 0 ? 0 : wipedLegs / totalLegs;
  const medianDurationMs = normalizeZero(computeMedian(durations));
  const normalizedTotalCostUsd = normalizeZero(totalCostUsd);
  const costPerImprovementUsd = improvedLegs === 0 ? null : normalizeZero(normalizedTotalCostUsd / improvedLegs);
  const normalizedBaselineScore = baselineScore === null ? null : normalizeZero(baselineScore);
  const normalizedBestScore = bestScore === null ? null : normalizeZero(bestScore);

  let totalDelta: number | null = null;
  if (normalizedBaselineScore !== null && normalizedBestScore !== null) {
    const rawDelta = scoreDelta(normalizedBestScore, normalizedBaselineScore, direction);
    totalDelta = Number.isFinite(rawDelta) ? normalizeZero(rawDelta) : null;
  }

  return {
    metrics: {
      totalLegs,
      improvedLegs,
      wipedLegs,
      tamperedLegs,
      breakthroughRate,
      wipeRate,
      medianDurationMs,
      totalCostUsd: normalizedTotalCostUsd,
      costPerImprovementUsd,
      baselineScore: normalizedBaselineScore,
      bestScore: normalizedBestScore,
      totalDelta,
    },
    totalDurationMs: normalizeZero(totalDurationMs),
  };
}

/**
 * Append-only JSONL audit logger storing leg records at <dataDir>/logs/legs.jsonl.
 */
export class RelayLogger {
  private readonly logFilePath: string;

  constructor(dataDir: string) {
    this.logFilePath = path.join(dataDir, "logs", "legs.jsonl");
  }

  getLogPath(): string {
    return this.logFilePath;
  }

  append(entry: LegLogEntry): void {
    const dir = path.dirname(this.logFilePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(this.logFilePath, `${JSON.stringify(normalizeEntryNumbers(entry))}\n`, "utf8");
  }

  readAll(): LegLogEntry[] {
    if (!fs.existsSync(this.logFilePath)) return [];
    const content = fs.readFileSync(this.logFilePath, "utf8");
    if (content.trim().length === 0) return [];

    const entries: LegLogEntry[] = [];
    let skippedLines = 0;
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        entries.push(JSON.parse(trimmed) as LegLogEntry);
      } catch {
        skippedLines += 1;
      }
    }
    if (skippedLines > 0) {
      process.stderr.write(
        `[RelayLogger] Skipped ${skippedLines} corrupted JSONL line(s) in ${this.logFilePath}\n`,
      );
    }
    return entries;
  }

  getScoreTrajectory(): ScoreTrajectoryPoint[] {
    const entries = this.readAll();
    let cumulativeCostUsd = 0;

    return entries.map((entry) => {
      const costUsd = typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd)
        ? normalizeZero(entry.costUsd)
        : 0;
      cumulativeCostUsd = normalizeZero(cumulativeCostUsd + costUsd);
      const score =
        typeof entry.finalScore === "number" && Number.isFinite(entry.finalScore)
          ? normalizeZero(entry.finalScore)
          : null;

      return {
        legIndex: entry.legIndex,
        workerId: entry.workerId,
        score,
        costUsd,
        cumulativeCostUsd,
      };
    });
  }

  getSummary(direction: OptimizationDirection = "min"): RelayLogSummary {
    const entries = this.readAll();
    let improvedLegs = 0;
    let wipedLegs = 0;
    let totalCostUsd = 0;
    let totalDurationMs = 0;
    let bestScore: number | null = null;

    for (const entry of entries) {
      if (entry.improved) improvedLegs += 1;
      if (entry.wiped) wipedLegs += 1;
      if (typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd)) {
        totalCostUsd += entry.costUsd;
      }
      if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) {
        totalDurationMs += entry.durationMs;
      }
      if (
        !entry.wiped &&
        !entry.tampered &&
        typeof entry.finalScore === "number" &&
        Number.isFinite(entry.finalScore)
      ) {
        if (bestScore === null) {
          bestScore = entry.finalScore;
        } else if (direction === "min" ? entry.finalScore < bestScore : entry.finalScore > bestScore) {
          bestScore = entry.finalScore;
        }
      }
    }

    return {
      totalLegs: entries.length,
      improvedLegs,
      wipedLegs,
      totalCostUsd: normalizeZero(totalCostUsd),
      totalDurationMs: normalizeZero(totalDurationMs),
      bestScore: bestScore === null ? null : normalizeZero(bestScore),
    };
  }

  getScalingMetrics(direction: OptimizationDirection = "min"): ScalingMetrics {
    return computeScalingMetrics(this.readAll(), direction).metrics;
  }

  generateMarkdownReport(direction: OptimizationDirection = "min"): string {
    const entries = this.readAll();
    const { metrics, totalDurationMs } = computeScalingMetrics(entries, direction);

    const formatScore = (score: number | null): string =>
      score !== null && Number.isFinite(score) ? String(score) : "N/A";
    const formatDelta = (delta: number | null): string => {
      if (delta === null || !Number.isFinite(delta)) return "N/A";
      return delta > 0 ? `+${delta}` : String(delta);
    };
    const formatPct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;
    const formatDuration = (ms: number): string =>
      ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
    const escapeCell = (value: string): string =>
      value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
    const deriveVerdict = (entry: LegLogEntry): string => {
      if (entry.tampered) return "tampered";
      if (entry.wiped) return "wiped";
      if (entry.improved) return "improved";
      if (entry.status === "timed_out") return "timed_out";
      if (entry.status === "aborted") return "aborted";
      if (entry.status === "failed") return "failed";
      return "no_improve";
    };

    const lines: string[] = [
      "# Relay Swarm Run Report",
      "",
      `- **Direction:** \`${direction}\``,
      `- **Total legs:** ${metrics.totalLegs}`,
      `- **Improved / Wiped / Tampered:** ${metrics.improvedLegs} / ${metrics.wipedLegs} / ${metrics.tamperedLegs}`,
      `- **Rates (Breakthrough / Wipe):** ${formatPct(metrics.breakthroughRate)} / ${formatPct(metrics.wipeRate)}`,
      `- **Baseline vs Best score:** ${formatScore(metrics.baselineScore)} -> ${formatScore(metrics.bestScore)} (delta: ${formatDelta(metrics.totalDelta)})`,
      `- **Total cost USD:** $${metrics.totalCostUsd.toFixed(4)} (cost/improvement: ${metrics.costPerImprovementUsd === null ? "N/A" : `$${metrics.costPerImprovementUsd.toFixed(4)}`})`,
      `- **Duration (Total / Median):** ${formatDuration(totalDurationMs)} / ${formatDuration(metrics.medianDurationMs)}`,
      "",
      "| legId | workerId | score | costUsd | verdict | wiped | diffSummary |",
      "| --- | ---: | ---: | ---: | --- | --- | --- |",
    ];

    for (const entry of entries) {
      const score =
        typeof entry.finalScore === "number" && Number.isFinite(entry.finalScore)
          ? String(entry.finalScore)
          : "N/A";
      const costUsd =
        typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd)
          ? `$${entry.costUsd.toFixed(4)}`
          : "$0.0000";
      lines.push(
        `| ${escapeCell(entry.legId)} | ${entry.workerId} | ${score} | ${costUsd} | ${deriveVerdict(entry)} | ${entry.wiped ? "yes" : "no"} | ${escapeCell(entry.diffSummary ?? "")} |`,
      );
    }

    if (entries.length === 0) {
      lines.push("", "_No legs recorded._");
    }

    return `${lines.join("\n")}\n`;
  }

  writeMarkdownReport(direction: OptimizationDirection = "min", reportPath?: string): string {
    const targetPath = reportPath ?? path.join(path.dirname(this.logFilePath), "run-report.md");
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const content = this.generateMarkdownReport(direction);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
    return targetPath;
  }
}
