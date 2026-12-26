import type { OptimizationDirection } from './types.ts';

// ---------------------------------------------------------------------------
// ShinkaEvolve-style zero-dependency novelty rejection gate
// ---------------------------------------------------------------------------

export interface NoveltyRejectionGateConfig {
  /** Reject candidates when maxSimilarity >= similarityThreshold (default 0.94). */
  similarityThreshold?: number;
  /** Token/character shingle size k (default 3). */
  shingleK?: number;
  /** Weight assigned to TF-IDF cosine similarity; Jaccard gets (1 - cosineWeight) (default 0.5). */
  cosineWeight?: number;
}

export interface NoveltyEvaluationResult {
  maxSimilarity: number;
  nearestIndex: number;
  noveltyScore: number;
  accepted: boolean;
  reason: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokenize(normalized: string): string[] {
  if (normalized.length === 0) return [];
  const wordMatches = normalized.match(/[\p{L}\p{N}_]+/gu);
  if (wordMatches && wordMatches.length > 0) {
    return wordMatches;
  }
  // Fallback for punctuation-only or symbol-heavy snippets
  return normalized.replace(/\s+/g, '').split('');
}

function buildShingleCounts(
  normalized: string,
  tokens: string[],
  k: number,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (normalized.length === 0) return counts;

  const safeK = Math.max(1, Math.floor(k));
  if (tokens.length >= safeK) {
    for (let i = 0; i <= tokens.length - safeK; i += 1) {
      const shingle = tokens.slice(i, i + safeK).join('\u0000');
      counts.set(shingle, (counts.get(shingle) ?? 0) + 1);
    }
    return counts;
  }

  // Fallback to character k-shingles for very short / single-line snippets
  if (normalized.length >= safeK) {
    for (let i = 0; i <= normalized.length - safeK; i += 1) {
      const shingle = normalized.slice(i, i + safeK);
      counts.set(shingle, (counts.get(shingle) ?? 0) + 1);
    }
    return counts;
  }

  counts.set(normalized, 1);
  return counts;
}

function buildTokenCounts(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  return counts;
}

function multisetJaccard(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  let union = 0;

  for (const [term, countA] of a) {
    const countB = b.get(term) ?? 0;
    intersection += Math.min(countA, countB);
    union += Math.max(countA, countB);
  }
  for (const [term, countB] of b) {
    if (!a.has(term)) {
      union += countB;
    }
  }

  return union === 0 ? 0 : intersection / union;
}

function computeTfIdfVector(
  shingleCounts: Map<string, number>,
  idfMap: Map<string, number>,
): { weights: Map<string, number>; norm: number } {
  let total = 0;
  for (const count of shingleCounts.values()) {
    total += count;
  }

  const weights = new Map<string, number>();
  if (total === 0) {
    return { weights, norm: 0 };
  }

  let sumSq = 0;
  for (const [term, count] of shingleCounts) {
    const tf = count / total;
    const idf = idfMap.get(term) ?? 1;
    const w = tf * idf;
    weights.set(term, w);
    sumSq += w * w;
  }

  return { weights, norm: Math.sqrt(sumSq) };
}

function cosineSimilarity(
  a: { weights: Map<string, number>; norm: number },
  b: { weights: Map<string, number>; norm: number },
): number {
  if (a.norm === 0 || b.norm === 0) return 0;

  const smaller = a.weights.size <= b.weights.size ? a.weights : b.weights;
  const larger = a.weights.size <= b.weights.size ? b.weights : a.weights;

  let dot = 0;
  for (const [term, wSmall] of smaller) {
    const wLarge = larger.get(term);
    if (wLarge !== undefined) {
      dot += wSmall * wLarge;
    }
  }

  return clamp01(dot / (a.norm * b.norm));
}

export class NoveltyRejectionGate {
  readonly similarityThreshold: number;
  readonly shingleK: number;
  readonly cosineWeight: number;
  readonly jaccardWeight: number;

  constructor(config: NoveltyRejectionGateConfig = {}) {
    const threshold = config.similarityThreshold ?? 0.94;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError('similarityThreshold must be a finite number in [0, 1]');
    }
    const k = config.shingleK ?? 3;
    if (!Number.isInteger(k) || k < 1) {
      throw new RangeError('shingleK must be a positive integer');
    }
    const cosineWeight = config.cosineWeight ?? 0.5;
    if (!Number.isFinite(cosineWeight) || cosineWeight < 0 || cosineWeight > 1) {
      throw new RangeError('cosineWeight must be a finite number in [0, 1]');
    }

    this.similarityThreshold = threshold;
    this.shingleK = k;
    this.cosineWeight = cosineWeight;
    this.jaccardWeight = 1 - cosineWeight;
  }

  evaluateNovelty(candidateText: string, archiveTexts: readonly string[]): NoveltyEvaluationResult {
    if (archiveTexts.length === 0) {
      return {
        maxSimilarity: 0,
        nearestIndex: -1,
        noveltyScore: 1,
        accepted: true,
        reason: 'Archive is empty; candidate accepted for evaluation.',
      };
    }

    const candNorm = normalizeText(candidateText);
    const candTokens = tokenize(candNorm);
    const candShingles = buildShingleCounts(candNorm, candTokens, this.shingleK);
    const candBag = buildTokenCounts(candTokens);

    const archiveEntries = archiveTexts.map((text) => {
      const norm = normalizeText(text);
      const tokens = tokenize(norm);
      return {
        norm,
        shingles: buildShingleCounts(norm, tokens, this.shingleK),
        bag: buildTokenCounts(tokens),
      };
    });

    // Document frequency across [candidate, ...archive] with smoothed IDF
    const totalDocs = 1 + archiveEntries.length;
    const dfMap = new Map<string, number>();
    for (const term of candShingles.keys()) {
      dfMap.set(term, (dfMap.get(term) ?? 0) + 1);
    }
    for (const entry of archiveEntries) {
      for (const term of entry.shingles.keys()) {
        dfMap.set(term, (dfMap.get(term) ?? 0) + 1);
      }
    }

    const idfMap = new Map<string, number>();
    for (const [term, df] of dfMap) {
      idfMap.set(term, Math.log((totalDocs + 1) / (df + 1)) + 1);
    }

    const candVec = computeTfIdfVector(candShingles, idfMap);

    let maxSimilarity = 0;
    let nearestIndex = 0;

    for (let i = 0; i < archiveEntries.length; i += 1) {
      const entry = archiveEntries[i];
      if (!entry) continue;

      let combined: number;
      if (candNorm.length === 0 && entry.norm.length === 0) {
        combined = 1;
      } else if (candNorm.length === 0 || entry.norm.length === 0) {
        combined = 0;
      } else if (candNorm === entry.norm) {
        combined = 1;
      } else {
        const archiveVec = computeTfIdfVector(entry.shingles, idfMap);
        const cos = cosineSimilarity(candVec, archiveVec);
        const jac = multisetJaccard(candBag, entry.bag);
        combined = clamp01(this.cosineWeight * cos + this.jaccardWeight * jac);
      }

      if (i === 0 || combined > maxSimilarity) {
        maxSimilarity = combined;
        nearestIndex = i;
      }
    }

    const noveltyScore = clamp01(1 - maxSimilarity);
    const accepted = maxSimilarity < this.similarityThreshold;
    const reason = accepted
      ? `Accepted: maxSimilarity=${maxSimilarity.toFixed(4)} < threshold=${this.similarityThreshold.toFixed(4)} (nearestIndex=${nearestIndex}, noveltyScore=${noveltyScore.toFixed(4)}).`
      : `Rejected: maxSimilarity=${maxSimilarity.toFixed(4)} >= threshold=${this.similarityThreshold.toFixed(4)} (nearestIndex=${nearestIndex}, noveltyScore=${noveltyScore.toFixed(4)}).`;

    return {
      maxSimilarity,
      nearestIndex,
      noveltyScore,
      accepted,
      reason,
    };
  }
}

// ---------------------------------------------------------------------------
// Optuna-style Wilcoxon paired signed-rank pruner & PatientPruner wrapper
// ---------------------------------------------------------------------------

export interface PruneDecision {
  shouldPrune: boolean;
  reason: string;
  pValue?: number;
  rawPValue?: number;
  statistic?: number;
  nPaired?: number;
  nEffective?: number;
  direction?: OptimizationDirection;
  pocockFactor?: number;
  consecutivePruneCount?: number;
}

export interface PairwisePruner {
  shouldPrune(
    candidateScores: Readonly<Record<string, number>>,
    bestScores: Readonly<Record<string, number>>,
  ): PruneDecision;
  reset?(): void;
}

export interface WilcoxonPrunerConfig {
  direction: OptimizationDirection;
  /** Significance threshold for one-sided pruning test (default 0.1). */
  pThreshold?: number;
  /** Minimum number of paired instances required before pruning can trigger (default 2). */
  minStartupSteps?: number;
  /** Optional Pocock sequential testing correction factor (>= 1). Default 1 (no adjustment). */
  pocockFactor?: number;
  /** Optional continuity correction for normal approximation (default true). */
  continuityCorrection?: boolean;
}

interface RankComputation {
  wPlus: number;
  wMinus: number;
  tieSizes: number[];
  hasTies: boolean;
}

function computeTieAveragedRanks(diffs: readonly number[]): RankComputation {
  const indexed = diffs.map((d, idx) => ({ abs: Math.abs(d), sign: d > 0 ? 1 : -1, idx }));
  indexed.sort((a, b) => a.abs - b.abs);

  let wPlus = 0;
  let wMinus = 0;
  const tieSizes: number[] = [];
  let hasTies = false;

  let i = 0;
  while (i < indexed.length) {
    let j = i;
    const current = indexed[i];
    if (!current) break;

    while (j + 1 < indexed.length) {
      const next = indexed[j + 1];
      if (!next || next.abs !== current.abs) break;
      j += 1;
    }

    const groupSize = j - i + 1;
    if (groupSize > 1) {
      hasTies = true;
      tieSizes.push(groupSize);
    }

    // 1-based average rank for [i..j]
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k += 1) {
      const item = indexed[k];
      if (!item) continue;
      if (item.sign > 0) {
        wPlus += avgRank;
      } else {
        wMinus += avgRank;
      }
    }

    i = j + 1;
  }

  return { wPlus, wMinus, tieSizes, hasTies };
}

/**
 * Complementary error function erfc(x) using Abramowitz & Stegun 7.1.26.
 * Max absolute error < 1.5e-7 across all real x.
 */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

function normalUpperTail(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 0 : 1;
  return clamp01(0.5 * erfc(z / Math.SQRT2));
}

/**
 * Exact one-sided upper-tail p-value P(W+ >= wObs) for n <= 20 with no ties.
 */
function exactWilcoxonUpperTail(n: number, wObs: number): number {
  const maxSum = (n * (n + 1)) / 2;
  const threshold = Math.ceil(wObs - 1e-12);
  if (threshold <= 0) return 1;
  if (threshold > maxSum) return 0;

  let dp = new Float64Array(maxSum + 1);
  dp[0] = 1;

  for (let rank = 1; rank <= n; rank += 1) {
    const next = new Float64Array(maxSum + 1);
    for (let s = 0; s <= maxSum; s += 1) {
      const count = dp[s] ?? 0;
      if (count === 0) continue;
      next[s] = (next[s] ?? 0) + count;
      const target = s + rank;
      if (target <= maxSum) {
        next[target] = (next[target] ?? 0) + count;
      }
    }
    dp = next;
  }

  let tailCount = 0;
  for (let s = threshold; s <= maxSum; s += 1) {
    tailCount += dp[s] ?? 0;
  }

  return clamp01(tailCount / Math.pow(2, n));
}

export class WilcoxonPruner implements PairwisePruner {
  readonly direction: OptimizationDirection;
  readonly pThreshold: number;
  readonly minStartupSteps: number;
  readonly pocockFactor: number;
  readonly continuityCorrection: boolean;

  constructor(config: WilcoxonPrunerConfig) {
    const pThreshold = config.pThreshold ?? 0.1;
    if (!Number.isFinite(pThreshold) || pThreshold <= 0 || pThreshold > 1) {
      throw new RangeError('pThreshold must be a finite number in (0, 1]');
    }
    const minStartupSteps = config.minStartupSteps ?? 2;
    if (!Number.isInteger(minStartupSteps) || minStartupSteps < 1) {
      throw new RangeError('minStartupSteps must be a positive integer');
    }
    const pocockFactor = config.pocockFactor ?? 1;
    if (!Number.isFinite(pocockFactor) || pocockFactor < 1) {
      throw new RangeError('pocockFactor must be a finite number >= 1');
    }

    this.direction = config.direction;
    this.pThreshold = pThreshold;
    this.minStartupSteps = minStartupSteps;
    this.pocockFactor = pocockFactor;
    this.continuityCorrection = config.continuityCorrection ?? true;
  }

  shouldPrune(
    candidateScores: Readonly<Record<string, number>>,
    bestScores: Readonly<Record<string, number>>,
  ): PruneDecision {
    const pairedDiffs: number[] = [];
    let nPaired = 0;

    for (const instanceId of Object.keys(candidateScores)) {
      if (!Object.prototype.hasOwnProperty.call(bestScores, instanceId)) {
        continue;
      }
      const cand = candidateScores[instanceId];
      const best = bestScores[instanceId];
      if (cand === undefined || best === undefined) continue;

      nPaired += 1;

      // Optuna safety convention: never prune when any paired score is NaN or Infinity.
      if (!Number.isFinite(cand) || !Number.isFinite(best)) {
        return {
          shouldPrune: false,
          reason: `Non-finite score detected for instance "${instanceId}" (candidate=${String(cand)}, best=${String(best)}); skipping prune for safety.`,
          pValue: 1,
          rawPValue: 1,
          statistic: 0,
          nPaired,
          nEffective: 0,
          direction: this.direction,
          pocockFactor: this.pocockFactor,
        };
      }

      // Positive diff always means candidate is WORSE than best.
      const diff = this.direction === 'min' ? cand - best : best - cand;
      pairedDiffs.push(diff);
    }

    if (nPaired < this.minStartupSteps) {
      return {
        shouldPrune: false,
        reason: `Insufficient paired instances: nPaired=${nPaired} < minStartupSteps=${this.minStartupSteps}.`,
        pValue: 1,
        rawPValue: 1,
        statistic: 0,
        nPaired,
        nEffective: 0,
        direction: this.direction,
        pocockFactor: this.pocockFactor,
      };
    }

    const nonZeroDiffs = pairedDiffs.filter((d) => d !== 0);
    const nEffective = nonZeroDiffs.length;

    if (nEffective === 0) {
      return {
        shouldPrune: false,
        reason: `All ${nPaired} paired differences are zero; candidate matches best.`,
        pValue: 1,
        rawPValue: 1,
        statistic: 0,
        nPaired,
        nEffective: 0,
        direction: this.direction,
        pocockFactor: this.pocockFactor,
      };
    }

    const { wPlus, tieSizes, hasTies } = computeTieAveragedRanks(nonZeroDiffs);

    let rawPValue: number;
    if (nEffective <= 20 && !hasTies) {
      rawPValue = exactWilcoxonUpperTail(nEffective, wPlus);
    } else {
      const mean = (nEffective * (nEffective + 1)) / 4;
      let variance = (nEffective * (nEffective + 1) * (2 * nEffective + 1)) / 24;
      if (hasTies) {
        let tieCorrection = 0;
        for (const t of tieSizes) {
          tieCorrection += t * t * t - t;
        }
        variance -= tieCorrection / 48;
      }

      if (variance <= 0) {
        rawPValue = 1;
      } else {
        const correction = this.continuityCorrection ? 0.5 : 0;
        const z = (wPlus - mean - correction) / Math.sqrt(variance);
        rawPValue = normalUpperTail(z);
        if (nEffective <= 20) {
          rawPValue = Math.max(rawPValue, 1 / Math.pow(2, nEffective));
        }
      }
    }

    const pValue = clamp01(rawPValue * this.pocockFactor);
    const shouldPrune = pValue < this.pThreshold;

    const reason = shouldPrune
      ? `Prune: candidate is significantly worse than best under ${this.direction} (W+=${wPlus.toFixed(2)}, nPaired=${nPaired}, nEffective=${nEffective}, rawP=${rawPValue.toExponential(3)}, pValue=${pValue.toExponential(3)} < threshold=${this.pThreshold}, pocock=${this.pocockFactor}).`
      : `Continue: insufficient evidence that candidate is worse under ${this.direction} (W+=${wPlus.toFixed(2)}, nPaired=${nPaired}, nEffective=${nEffective}, rawP=${rawPValue.toExponential(3)}, pValue=${pValue.toExponential(3)} >= threshold=${this.pThreshold}, pocock=${this.pocockFactor}).`;

    return {
      shouldPrune,
      reason,
      pValue,
      rawPValue,
      statistic: wPlus,
      nPaired,
      nEffective,
      direction: this.direction,
      pocockFactor: this.pocockFactor,
    };
  }
}

export class PatientPruner implements PairwisePruner {
  readonly wrapped: PairwisePruner;
  readonly patience: number;
  private consecutivePruneCount = 0;

  constructor(wrapped: PairwisePruner, patience: number) {
    if (!Number.isInteger(patience) || patience < 1) {
      throw new RangeError('patience must be a positive integer');
    }
    this.wrapped = wrapped;
    this.patience = patience;
  }

  getConsecutiveCount(): number {
    return this.consecutivePruneCount;
  }

  reset(): void {
    this.consecutivePruneCount = 0;
    this.wrapped.reset?.();
  }

  shouldPrune(
    candidateScores: Readonly<Record<string, number>>,
    bestScores: Readonly<Record<string, number>>,
  ): PruneDecision {
    const inner = this.wrapped.shouldPrune(candidateScores, bestScores);

    if (inner.shouldPrune) {
      this.consecutivePruneCount += 1;
      const triggered = this.consecutivePruneCount >= this.patience;
      return {
        ...inner,
        shouldPrune: triggered,
        consecutivePruneCount: this.consecutivePruneCount,
        reason: triggered
          ? `PatientPruner triggered (${this.consecutivePruneCount}/${this.patience}): ${inner.reason}`
          : `PatientPruner waiting (${this.consecutivePruneCount}/${this.patience}): ${inner.reason}`,
      };
    }

    this.consecutivePruneCount = 0;
    return {
      ...inner,
      shouldPrune: false,
      consecutivePruneCount: 0,
    };
  }
}
