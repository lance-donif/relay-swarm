import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { buildSanitizedEnv, terminateProcessTree } from "./evaluator.ts";
import {
  scoreDelta,
  type JudgeConfig,
  type JudgeDecision,
  type JudgeObservation,
  type JudgeVerdict,
  type OptimizationDirection,
} from "./types.ts";

const VALID_VERDICTS: ReadonlySet<JudgeVerdict> = new Set([
  "continue",
  "stall_micro_tuning",
  "stall_plateau",
  "budget_exhausted",
]);

export interface JudgeBackend {
  evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision>;
}

/**
 * Find the best (highest-improving) finite score in a list of observations.
 */
function bestScoreIn(
  observations: JudgeObservation[],
  direction: OptimizationDirection,
): number | null {
  let best: number | null = null;
  for (const obs of observations) {
    if (!Number.isFinite(obs.score)) continue;
    if (best === null || scoreDelta(obs.score, best, direction) > 0) {
      best = obs.score;
    }
  }
  return best;
}

/**
 * Sanitize action summaries so the judge never receives multi-line reasoning or noisy tool artifacts.
 */
function sanitizeActionSummary(summary: string): string {
  const collapsed = summary.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (collapsed.length <= 160) return collapsed;
  return `${collapsed.slice(0, 157)}...`;
}

/**
 * Build a clean, context-free prompt for an independent LLM stall judge.
 * Strips worker chat history and tooling artifacts, exposing only metrics and edit structure.
 */
export function createJudgePrompt(
  observations: JudgeObservation[],
  direction: OptimizationDirection,
  config: JudgeConfig,
): string {
  let runningBest: number | null = null;
  const rows = observations.map((obs) => {
    const finite = Number.isFinite(obs.score);
    let deltaStr = "n/a";
    if (finite) {
      if (runningBest === null) {
        runningBest = obs.score;
        deltaStr = "0.000000 (baseline)";
      } else {
        const delta = scoreDelta(obs.score, runningBest, direction);
        deltaStr = `${delta >= 0 ? "+" : ""}${delta.toFixed(6)}`;
        if (delta > 0) runningBest = obs.score;
      }
    }
    const kind = obs.isStructuralChange ? "structural" : "micro";
    const scoreStr = finite ? String(obs.score) : "NaN";
    const summary = sanitizeActionSummary(obs.actionSummary);
    return `| ${obs.step} | ${scoreStr} | ${deltaStr} | ${obs.diffLines} | ${kind} | ${summary} |`;
  });

  return [
    "You are an independent stall judge for an iterative optimization worker.",
    "You have zero access to worker reasoning or chat history. Decide strictly from the metrics below.",
    "",
    `Optimization direction: ${direction} (positive delta = improvement)`,
    `Thresholds:`,
    `- minObservations: ${config.minObservations}`,
    `- patienceSteps: ${config.patienceSteps}`,
    `- minImprovementEpsilon: ${config.minImprovementEpsilon}`,
    `- microTuneRatioThreshold: ${config.microTuneRatioThreshold}`,
    "",
    "Observations:",
    "| step | score | delta_vs_best | diff_lines | change_type | action_summary |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "Rules:",
    `- Never wipe when observations count (${observations.length}) < minObservations (${config.minObservations}).`,
    "- Return 'stall_micro_tuning' if recent edits are predominantly non-structural micro-tuning AND score progress is stagnant.",
    "- Return 'stall_plateau' if the last patienceSteps observations show improvement <= minImprovementEpsilon.",
    "- Return 'budget_exhausted' only if progress is explicitly exhausted with no viable structural gain remaining.",
    "- Return 'continue' otherwise.",
    "",
    "Respond ONLY with a single JSON object matching:",
    '{"verdict":"continue"|"stall_micro_tuning"|"stall_plateau"|"budget_exhausted","reason":"<concise justification>","confidence":0.0}',
  ].join("\n");
}

/**
 * Deterministic, offline-safe heuristic stall judge implementing the Paradigm criteria.
 */
export class HeuristicStallJudge implements JudgeBackend {
  async evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision> {
    if (!config.enabled) {
      return {
        verdict: "continue",
        reason: "Stall judge disabled by config.",
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    if (observations.length < config.minObservations) {
      return {
        verdict: "continue",
        reason: `Insufficient observations (${observations.length}/${config.minObservations}) to trigger wipe.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const windowSize = Math.max(1, config.patienceSteps);
    const recent = observations.slice(-windowSize);
    const prior = observations.slice(0, Math.max(0, observations.length - windowSize));

    const bestRecent = bestScoreIn(recent, direction);
    if (bestRecent === null) {
      return {
        verdict: "continue",
        reason: "No finite scores in recent window to evaluate plateau.",
        confidence: 1.0,
        shouldWipe: false,
      };
    }
    const priorBest = prior.length > 0 ? bestScoreIn(prior, direction) : null;

    let referenceScore: number | null;
    if (priorBest !== null) {
      referenceScore = priorBest;
    } else {
      const finiteRecent = recent.filter((obs) => Number.isFinite(obs.score));
      if (finiteRecent.length < 2) {
        return {
          verdict: "continue",
          reason: `Insufficient finite scores (${finiteRecent.length}/2) in recent window to evaluate plateau.`,
          confidence: 1.0,
          shouldWipe: false,
        };
      }
      referenceScore = finiteRecent[0]!.score;
    }

    const recentImprovement =
      bestRecent !== null && referenceScore !== null
        ? scoreDelta(bestRecent, referenceScore, direction)
        : 0;
    const effectiveEpsilon =
      config.relativeEpsilon && referenceScore !== null
        ? config.minImprovementEpsilon * Math.max(1, Math.abs(referenceScore))
        : config.minImprovementEpsilon;
    const isStagnant = recentImprovement <= effectiveEpsilon;

    const nonStructuralCount = recent.filter((obs) => !obs.isStructuralChange).length;
    const microTuneRatio = recent.length > 0 ? nonStructuralCount / recent.length : 0;

    if (microTuneRatio >= config.microTuneRatioThreshold && isStagnant) {
      return {
        verdict: "stall_micro_tuning",
        reason: `Micro-tuning ratio ${microTuneRatio.toFixed(2)} >= ${config.microTuneRatioThreshold.toFixed(2)} over last ${recent.length} steps with stagnant improvement (${recentImprovement.toFixed(6)} <= ${effectiveEpsilon}).`,
        confidence: Math.min(1, 0.7 + 0.3 * microTuneRatio),
        shouldWipe: true,
      };
    }

    if (recent.length >= windowSize && isStagnant) {
      return {
        verdict: "stall_plateau",
        reason: `Score plateau detected over last ${recent.length} steps (improvement ${recentImprovement.toFixed(6)} <= ${effectiveEpsilon}).`,
        confidence: 0.85,
        shouldWipe: true,
      };
    }

    return {
      verdict: "continue",
      reason: `Progress active over last ${recent.length} steps (improvement ${recentImprovement.toFixed(6)}, micro-tune ratio ${microTuneRatio.toFixed(2)}).`,
      confidence: 0.8,
      shouldWipe: false,
    };
  }
}

/**
 * Extract all balanced top-level `{...}` object candidates from arbitrary text,
 * respecting JSON string literals and backslash escapes.
 */
function extractBalancedObjects(text: string): Array<{ text: string; endIndex: number }> {
  const candidates: Array<{ text: string; endIndex: number }> = [];
  const openStack: number[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      if (openStack.length > 0) inString = true;
    } else if (ch === "{") {
      openStack.push(i);
    } else if (ch === "}") {
      const start = openStack.pop();
      if (start !== undefined) {
        candidates.push({ text: text.slice(start, i + 1), endIndex: i + 1 });
      }
    }
  }

  return candidates;
}

/**
 * Validate a parsed JSON value as a JudgeDecision payload.
 */
function validateDecisionPayload(parsed: unknown): JudgeDecision | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const verdict = obj.verdict;
  const reason = obj.reason;
  const confidence = obj.confidence;

  if (typeof verdict !== "string" || !VALID_VERDICTS.has(verdict as JudgeVerdict)) {
    return null;
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    return null;
  }
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
    return null;
  }

  const typedVerdict = verdict as JudgeVerdict;
  return {
    verdict: typedVerdict,
    reason: reason.trim(),
    confidence: Math.max(0, Math.min(1, confidence)),
    shouldWipe: typedVerdict !== "continue",
  };
}

/**
 * Extract and validate a JudgeDecision JSON payload from raw model output.
 * Collects all fenced JSON blocks and balanced `{...}` object candidates from prose,
 * returning the last candidate (by end position) that passes schema validation.
 */
function parseModelVerdict(raw: string): JudgeDecision | null {
  const candidates: Array<{ text: string; endIndex: number }> = [];

  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1];
    const startIndex = match.index;
    if (inner !== undefined && startIndex !== undefined) {
      candidates.push({
        text: inner.trim(),
        endIndex: startIndex + match[0].length,
      });
    }
  }

  for (const objCandidate of extractBalancedObjects(raw)) {
    candidates.push(objCandidate);
  }

  candidates.sort((a, b) => a.endIndex - b.endIndex);

  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i];
    if (candidate === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(candidate.text);
      const validated = validateDecisionPayload(parsed);
      if (validated !== null) return validated;
    } catch {
      // Ignore invalid JSON candidate and continue checking earlier candidates.
    }
  }

  return null;
}

/**
 * Independent LLM judge adapter that operates with zero worker chat history.
 * Automatically falls back to HeuristicStallJudge on invocation failure or malformed JSON.
 */
export class ModelStallJudge implements JudgeBackend {
  private readonly invokeModel: (prompt: string) => Promise<string>;
  private readonly fallback: JudgeBackend;

  constructor(
    invokeModel: (prompt: string) => Promise<string>,
    fallback: JudgeBackend = new HeuristicStallJudge(),
  ) {
    this.invokeModel = invokeModel;
    this.fallback = fallback;
  }

  async evaluate(
    observations: JudgeObservation[],
    config: JudgeConfig,
    direction: OptimizationDirection,
  ): Promise<JudgeDecision> {
    if (!config.enabled) {
      return {
        verdict: "continue",
        reason: "Stall judge disabled by config.",
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    if (observations.length < config.minObservations) {
      return {
        verdict: "continue",
        reason: `Insufficient observations (${observations.length}/${config.minObservations}) to trigger wipe.`,
        confidence: 1.0,
        shouldWipe: false,
      };
    }

    const prompt = createJudgePrompt(observations, direction, config);
    try {
      const response = await this.invokeModel(prompt);
      const parsed = parseModelVerdict(response);
      if (parsed) return parsed;
    } catch {
      // Fall through to deterministic heuristic fallback.
    }

    return this.fallback.evaluate(observations, config, direction);
  }
}

const DEFAULT_CLI_JUDGE_COMMAND = "agy";
const DEFAULT_CLI_JUDGE_ARGS: readonly string[] = ["-p", "--no-server"];
const DEFAULT_CLI_JUDGE_TIMEOUT_MS = 30_000;
const DEFAULT_CLI_JUDGE_MAX_PROMPT_BYTES = 65_536;
const TRUNCATION_MARKER = "\n... [truncated earlier observations] ...\n";

export interface CliJudgeOptions {
  /** CLI executable to invoke. Defaults to `"agy"`. */
  command?: string;
  /** Arguments passed to `command`. Defaults to `["-p", "--no-server"]`. */
  args?: string[];
  /** Hard timeout in milliseconds before killing the process group. Defaults to `30_000`. */
  timeoutMs?: number;
  /** Maximum UTF-8 byte length of the prompt piped to CLI stdin. Defaults to `65_536`. */
  maxPromptBytes?: number;
  /** Optional environment variables merged over `process.env` when spawning the CLI. */
  env?: Record<string, string>;
  /** When true, strip credential/token environment variables before spawning the CLI. */
  isolateEnv?: boolean;
}

/**
 * Slice a UTF-8 string from the start so its encoded byte length is at most `maxBytes`
 * without splitting a Unicode surrogate pair.
 */
function sliceUtf8Start(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end);
}

/**
 * Slice a UTF-8 string from the end so its encoded byte length is at most `maxBytes`
 * without splitting a Unicode surrogate pair.
 */
function sliceUtf8End(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const chars = Array.from(text);
  let bytes = 0;
  let startIdx = chars.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i];
    if (ch === undefined) continue;
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    startIdx = i;
  }
  return chars.slice(startIdx).join("");
}

/**
 * Truncate an oversized judge prompt to fit strictly within `maxBytes` (UTF-8),
 * preserving the header and trailing recent observations (plus rules footer) when present.
 */
function truncatePromptUtf8(prompt: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(prompt, "utf8") <= maxBytes) return prompt;

  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  if (maxBytes <= markerBytes) {
    return sliceUtf8Start(prompt, maxBytes);
  }

  const availableBytes = maxBytes - markerBytes;
  const lines = prompt.split("\n");
  const sepIndex = lines.findIndex((line) => line.startsWith("| --- |"));
  const rulesIndex = lines.findIndex((line, idx) => idx > sepIndex && line.trim() === "Rules:");

  if (sepIndex !== -1 && rulesIndex !== -1) {
    const headerText = lines.slice(0, sepIndex + 1).join("\n");
    const headerBytes = Buffer.byteLength(headerText, "utf8");
    const obsLines = lines.slice(sepIndex + 1, rulesIndex);
    const footerText = lines.slice(rulesIndex).join("\n");
    const footerBytes = Buffer.byteLength(footerText, "utf8");

    if (headerBytes + footerBytes + 1 <= availableBytes) {
      const remainingForObs = availableBytes - headerBytes - footerBytes - 1; // -1 for "\n" joining obs and footer
      const keptObs: string[] = [];
      let usedObsBytes = 0;
      for (let i = obsLines.length - 1; i >= 0; i--) {
        const line = obsLines[i];
        if (line === undefined) continue;
        const addedBytes = Buffer.byteLength(line, "utf8") + (keptObs.length > 0 ? 1 : 0);
        if (usedObsBytes + addedBytes > remainingForObs) break;
        usedObsBytes += addedBytes;
        keptObs.push(line);
      }
      keptObs.reverse();
      const tailText = keptObs.length > 0 ? `${keptObs.join("\n")}\n${footerText}` : footerText;
      const candidate = `${headerText}${TRUNCATION_MARKER}${tailText}`;
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        return candidate;
      }
    }
  }

  const headBudget = Math.floor(availableBytes * 0.4);
  const tailBudget = availableBytes - headBudget;
  return `${sliceUtf8Start(prompt, headBudget)}${TRUNCATION_MARKER}${sliceUtf8End(prompt, tailBudget)}`;
}

function killProcessGroup(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
): void {
  void terminateProcessTree(child, "SIGKILL").then((diag) => {
    if (diag) process.stderr.write(`[judge] process termination warning: ${diag}\n`);
  });
}

function invokeCliPrompt(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  maxPromptBytes: number,
  env: Record<string, string> | undefined,
  isolateEnv: boolean,
  prompt: string,
): Promise<string> {
  const boundedPrompt = truncatePromptUtf8(prompt, maxPromptBytes);
  const spawnEnv = isolateEnv
    ? buildSanitizedEnv(process.env, env)
    : env
      ? { ...process.env, ...env }
      : undefined;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      ...(spawnEnv ? { env: spawnEnv } : {}),
    });

    const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      killProcessGroup(child);
      reject(new Error(`CLI judge timed out after ${timeoutMs}ms (${command}).`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb();
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (stdoutBytes >= MAX_CLI_OUTPUT_BYTES) return;
      const slice = stdoutBytes + buf.byteLength > MAX_CLI_OUTPUT_BYTES
        ? buf.subarray(0, MAX_CLI_OUTPUT_BYTES - stdoutBytes)
        : buf;
      stdoutChunks.push(slice);
      stdoutBytes += slice.byteLength;
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (stderrBytes >= MAX_CLI_OUTPUT_BYTES) return;
      const slice = stderrBytes + buf.byteLength > MAX_CLI_OUTPUT_BYTES
        ? buf.subarray(0, MAX_CLI_OUTPUT_BYTES - stderrBytes)
        : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before consuming stdin.
    });

    child.on("error", (err: Error) => {
      finish(() => reject(err));
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0 && signal === null) {
        const output = Buffer.concat(stdoutChunks).toString("utf8");
        finish(() => resolve(output));
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${code ?? "null"}`;
      const suffix = stderr.length > 0 ? `: ${stderr}` : "";
      finish(() =>
        reject(new Error(`CLI judge (${command}) ${detail}${suffix}`)),
      );
    });

    child.stdin.end(boundedPrompt, "utf8");
  });
}

/**
 * Create a {@link ModelStallJudge} backed by a non-interactive CLI executable (default: `agy`).
 * Passes the sanitized (and byte-bounded) judge prompt via stdin, enforces a hard timeout with
 * detached POSIX process-group kill, and automatically falls back to {@link HeuristicStallJudge}
 * on any spawn error, timeout, non-zero exit, or malformed JSON output.
 */
export function createCliJudgeBackend(
  options: CliJudgeOptions = {},
): ModelStallJudge {
  const command = options.command ?? DEFAULT_CLI_JUDGE_COMMAND;
  const args = options.args ? [...options.args] : [...DEFAULT_CLI_JUDGE_ARGS];
  const rawTimeout = options.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_CLI_JUDGE_TIMEOUT_MS;
  const rawMaxPromptBytes = options.maxPromptBytes;
  const maxPromptBytes =
    typeof rawMaxPromptBytes === "number" &&
    Number.isFinite(rawMaxPromptBytes) &&
    rawMaxPromptBytes > 0
      ? Math.floor(rawMaxPromptBytes)
      : DEFAULT_CLI_JUDGE_MAX_PROMPT_BYTES;
  const env = options.env ? { ...options.env } : undefined;
  const isolateEnv = options.isolateEnv === true;

  return new ModelStallJudge((prompt) =>
    invokeCliPrompt(command, args, timeoutMs, maxPromptBytes, env, isolateEnv, prompt),
  );
}
