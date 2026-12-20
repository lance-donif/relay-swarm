/**
 * LemmaScript contract-annotated mirror of relay-swarm's core invariants.
 *
 * Kept outside src/ so runtime modules remain strictly zero-dependency.
 * Uses authentic LemmaScript `//@ requires` / `//@ ensures` / `//@ invariant`
 * specification annotations.
 *
 * Full machine-checked compilation requires LemmaScript's Lean backend
 * (Velvet 2 on branch `lemma2`) or Dafny >= 4.x.
 */

export type Direction = 'min' | 'max';

//@ ensures (!Number.isFinite(candidate) ==> result === false)
//@ ensures (Number.isFinite(candidate) && !Number.isFinite(baseline) ==> result === true)
//@ ensures (Number.isFinite(candidate) && Number.isFinite(baseline) ==> result === (direction === 'min' ? candidate < baseline : candidate > baseline))
export function isBetterScore(
  candidate: number,
  baseline: number,
  direction: Direction
): boolean {
  if (!Number.isFinite(candidate)) return false;
  if (!Number.isFinite(baseline)) return true;
  return direction === 'min' ? candidate < baseline : candidate > baseline;
}

//@ requires Number.isFinite(currentBest) && Number.isFinite(candidate)
//@ ensures direction === 'max' ==> result >= currentBest
//@ ensures direction === 'min' ==> result <= currentBest
//@ ensures (exitCode !== 0 || tampered || aborted || stopRequested) ==> result === currentBest
export function promoteIfBetter(
  currentBest: number,
  candidate: number,
  direction: Direction,
  exitCode: number,
  tampered: boolean,
  aborted: boolean,
  stopRequested: boolean
): number {
  if (exitCode !== 0 || tampered || aborted || stopRequested) {
    return currentBest;
  }
  return isBetterScore(candidate, currentBest, direction) ? candidate : currentBest;
}

//@ requires spentBudget >= 0 && legCost >= 0 && budgetCap >= 0
//@ requires legCount >= 0 && maxLegs >= 0 && activeLegs >= 0 && maxParallel >= 0
//@ ensures result ==> !stopRequested && spentBudget + legCost <= budgetCap && legCount < maxLegs && activeLegs < maxParallel
export function canSpawnLeg(
  spentBudget: number,
  legCost: number,
  budgetCap: number,
  legCount: number,
  maxLegs: number,
  activeLegs: number,
  maxParallel: number,
  stopRequested: boolean
): boolean {
  if (stopRequested) return false;
  if (spentBudget + legCost > budgetCap) return false;
  if (legCount >= maxLegs) return false;
  if (activeLegs >= maxParallel) return false;
  return true;
}

//@ requires minVal <= maxVal
//@ ensures result >= minVal && result <= maxVal
export function clampTarget(value: number, minVal: number, maxVal: number): number {
  if (value < minVal) return minVal;
  if (value > maxVal) return maxVal;
  return value;
}

//@ requires current >= 0
//@ ensures result === current + 1 && result > current
export function nextLegId(current: number): number {
  return current + 1;
}

//@ requires bestId >= 0
//@ requires pool.includes(bestId)
//@ ensures result.includes(bestId)
//@ ensures result.every((id) => pool.includes(id))
//@ ensures keep.every((id) => pool.includes(id) ==> result.includes(id))
//@ ensures result.length <= pool.length
export function pruneSnapshotIds(
  pool: readonly number[],
  keep: readonly number[],
  bestId: number
): number[] {
  const keepSet = new Set<number>(keep);
  keepSet.add(bestId);
  return pool.filter((id) => keepSet.has(id));
}
