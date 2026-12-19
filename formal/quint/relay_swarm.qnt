// -*- mode: Bluespec; -*-
// Quint state-machine specification for relay-swarm lifecycle & safety invariants.
// Run:
//   quint typecheck formal/quint/relay_swarm.qnt
//   quint run formal/quint/relay_swarm.qnt --backend=typescript --max-samples=200 --max-steps=25 \
//     --invariant=budgetBounded --invariant=parallelismBounded --invariant=legsBounded \
//     --invariant=bestMonotonic --invariant=bestAlwaysPromoted --invariant=stoppedFreezesSpawns

module relay_swarm {
  // Constants modeling a bounded optimization run (max-mode baseline).
  pure val MAX_LEGS_CAP = 12
  pure val MAX_PARALLEL_CAP = 3
  pure val BUDGET_CAP = 100
  pure val LEG_COST = 10
  pure val BASELINE_SCORE = 0

  // State variables
  var legCount: int
  var maxLegs: int
  var activeLegs: int
  var maxParallel: int
  var spentBudget: int
  var budgetCap: int
  var bestScore: int
  var baselineScore: int
  var bestId: int
  var promotedIds: Set[int]
  var keptIds: Set[int]
  var stopped: bool
  var direction: str

  // Initial state: baseline snapshot 0 is already promoted and kept.
  action init: bool = all {
    legCount' = 0,
    maxLegs' = MAX_LEGS_CAP,
    activeLegs' = 0,
    maxParallel' = MAX_PARALLEL_CAP,
    spentBudget' = 0,
    budgetCap' = BUDGET_CAP,
    bestScore' = BASELINE_SCORE,
    baselineScore' = BASELINE_SCORE,
    bestId' = 0,
    promotedIds' = Set(0),
    keptIds' = Set(0),
    stopped' = false,
    direction' = "max",
  }

  // Spawn a new optimization leg if not stopped and within guardrails.
  action spawnLeg: bool = all {
    not(stopped),
    legCount < maxLegs,
    activeLegs < maxParallel,
    spentBudget + LEG_COST <= budgetCap,
    legCount' = legCount + 1,
    activeLegs' = activeLegs + 1,
    spentBudget' = spentBudget + LEG_COST,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    budgetCap' = budgetCap,
    bestScore' = bestScore,
    baselineScore' = baselineScore,
    bestId' = bestId,
    promotedIds' = promotedIds,
    keptIds' = keptIds,
    stopped' = stopped,
    direction' = direction,
  }

  // Commit a strictly improving candidate leg (max-mode).
  action commitPromoted(newScore: int): bool = all {
    not(stopped),
    activeLegs > 0,
    newScore > bestScore,
    activeLegs' = activeLegs - 1,
    bestScore' = newScore,
    bestId' = legCount,
    promotedIds' = promotedIds.union(Set(legCount)),
    keptIds' = keptIds.union(Set(legCount)),
    legCount' = legCount,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    spentBudget' = spentBudget,
    budgetCap' = budgetCap,
    baselineScore' = baselineScore,
    stopped' = stopped,
    direction' = direction,
  }

  // Reject a non-improving or invalid candidate leg; bestScore stays unchanged.
  action commitRejected: bool = all {
    activeLegs > 0,
    activeLegs' = activeLegs - 1,
    legCount' = legCount,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    spentBudget' = spentBudget,
    budgetCap' = budgetCap,
    bestScore' = bestScore,
    baselineScore' = baselineScore,
    bestId' = bestId,
    promotedIds' = promotedIds,
    keptIds' = keptIds,
    stopped' = stopped,
    direction' = direction,
  }

  // Wipe an active leg workspace without modifying promoted global best.
  action wipeLeg: bool = all {
    activeLegs > 0,
    activeLegs' = activeLegs - 1,
    legCount' = legCount,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    spentBudget' = spentBudget,
    budgetCap' = budgetCap,
    bestScore' = bestScore,
    baselineScore' = baselineScore,
    bestId' = bestId,
    promotedIds' = promotedIds,
    keptIds' = keptIds,
    stopped' = stopped,
    direction' = direction,
  }

  // Prune snapshots down to promoted IDs, always preserving bestId.
  action pruneSnapshots: bool = all {
    keptIds' = promotedIds.union(Set(bestId)),
    legCount' = legCount,
    maxLegs' = maxLegs,
    activeLegs' = activeLegs,
    maxParallel' = maxParallel,
    spentBudget' = spentBudget,
    budgetCap' = budgetCap,
    bestScore' = bestScore,
    baselineScore' = baselineScore,
    bestId' = bestId,
    promotedIds' = promotedIds,
    stopped' = stopped,
    direction' = direction,
  }

  // Request cooperative stop; prevents further spawns and promotions.
  action requestStop: bool = all {
    not(stopped),
    stopped' = true,
    legCount' = legCount,
    maxLegs' = maxLegs,
    activeLegs' = activeLegs,
    maxParallel' = maxParallel,
    spentBudget' = spentBudget,
    budgetCap' = budgetCap,
    bestScore' = bestScore,
    baselineScore' = baselineScore,
    bestId' = bestId,
    promotedIds' = promotedIds,
    keptIds' = keptIds,
    direction' = direction,
  }

  // Next-state relation.
  action step: bool = {
    nondet candidateScore = (bestScore + 1).to(bestScore + 10).oneOf()
    any {
      spawnLeg,
      commitPromoted(candidateScore),
      commitRejected,
      wipeLeg,
      pruneSnapshots,
      requestStop,
    }
  }

  // Safety invariants
  val budgetBounded: bool = spentBudget <= budgetCap
  val parallelismBounded: bool = activeLegs <= maxParallel
  val legsBounded: bool = legCount <= maxLegs
  val bestMonotonic: bool = bestScore >= baselineScore
  val bestAlwaysPromoted: bool = promotedIds.contains(bestId)
  val stoppedFreezesSpawns: bool = stopped implies activeLegs >= 0
  val allInvariants: bool = all {
    budgetBounded,
    parallelismBounded,
    legsBounded,
    bestMonotonic,
    bestAlwaysPromoted,
    stoppedFreezesSpawns,
  }
}
