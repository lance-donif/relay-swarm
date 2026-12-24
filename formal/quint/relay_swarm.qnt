// -*- mode: Bluespec; -*-
// Quint state-machine specification for relay-swarm lifecycle & safety invariants.
// Runs against @informalsystems/quint TypeScript backend:
//   bun run ./scripts/verify-quint.ts
//   quint typecheck formal/quint/relay_swarm.qnt
//   quint run formal/quint/relay_swarm.qnt --backend=typescript --max-samples=200 --max-steps=25 --invariant=allInvariants

module relay_swarm {
  // Constants modeling a bounded optimization run across both "max" and "min" directions.
  pure val MAX_LEGS_CAP = 12
  pure val MAX_PARALLEL_CAP = 3
  pure val BUDGET_CAP = 100
  pure val LEG_COST = 10
  pure val BASELINE_SCORE = 0

  pure def isBetter(cand: int, cur: int, dir: str): bool =
    if (dir == "min") cand < cur else cand > cur

  pure def notWorse(nextVal: int, prevVal: int, dir: str): bool =
    if (dir == "min") nextVal <= prevVal else nextVal >= prevVal

  // Core lifecycle state variables
  var legCount: int
  var activeLegIds: Set[int]
  var promotedIds: Set[int]
  var rejectedIds: Set[int]
  var wipedIds: Set[int]
  var keptIds: Set[int]
  var legScores: int -> int

  var spentBudget: int
  var reservedBudget: int
  var budgetCap: int
  var maxLegs: int
  var maxParallel: int

  var direction: str
  var baselineScore: int
  var bestScore: int
  var bestId: int
  var stopped: bool

  // Ghost snapshot of the prior state (for single-step monotonicity & stop-freeze checks)
  var wasStopped: bool
  var prevLegCount: int
  var prevSpentBudget: int
  var prevReservedBudget: int
  var prevBestScore: int
  var prevBestId: int
  var prevPromotedIds: Set[int]

  // Upgraded architecture state variables (Nelson/ASHA tapering, ALPS young layers, Island Ring)
  var currentWidth: int
  var youngLayerIds: Set[int]
  var islandCount: int
  var migrationCount: int

  // Initial state: baseline snapshot 0 is already promoted and kept; direction is nondeterministic ("max" or "min").
  action init: bool = {
    nondet d = Set("max", "min").oneOf()
    nondet islands = Set(1, 2, 3).oneOf()
    all {
      legCount' = 0,
      activeLegIds' = Set(),
      promotedIds' = Set(0),
      rejectedIds' = Set(),
      wipedIds' = Set(),
      keptIds' = Set(0),
      legScores' = Map(0 -> BASELINE_SCORE),
      spentBudget' = 0,
      reservedBudget' = 0,
      budgetCap' = BUDGET_CAP,
      maxLegs' = MAX_LEGS_CAP,
      maxParallel' = MAX_PARALLEL_CAP,
      direction' = d,
      baselineScore' = BASELINE_SCORE,
      bestScore' = BASELINE_SCORE,
      bestId' = 0,
      stopped' = false,
      wasStopped' = false,
      prevLegCount' = 0,
      prevSpentBudget' = 0,
      prevReservedBudget' = 0,
      prevBestScore' = BASELINE_SCORE,
      prevBestId' = 0,
      prevPromotedIds' = Set(0),
      currentWidth' = MAX_PARALLEL_CAP,
      youngLayerIds' = Set(),
      islandCount' = islands,
      migrationCount' = 0,
    }
  }

  // Spawn a new optimization leg with a unique monotonic ID and reserve its budget.
  action spawnLeg: bool = {
    val nextId = legCount + 1
    nondet isYoung = Set(false, true).oneOf()
    all {
      not(stopped),
      legCount < maxLegs,
      activeLegIds.size() < currentWidth,
      spentBudget + reservedBudget + LEG_COST <= budgetCap,
      legCount' = nextId,
      activeLegIds' = activeLegIds.union(Set(nextId)),
      promotedIds' = promotedIds,
      rejectedIds' = rejectedIds,
      wipedIds' = wipedIds,
      keptIds' = keptIds,
      legScores' = legScores,
      spentBudget' = spentBudget,
      reservedBudget' = reservedBudget + LEG_COST,
      budgetCap' = budgetCap,
      maxLegs' = maxLegs,
      maxParallel' = maxParallel,
      direction' = direction,
      baselineScore' = baselineScore,
      bestScore' = bestScore,
      bestId' = bestId,
      stopped' = stopped,
      wasStopped' = stopped,
      prevLegCount' = legCount,
      prevSpentBudget' = spentBudget,
      prevReservedBudget' = reservedBudget,
      prevBestScore' = bestScore,
      prevBestId' = bestId,
      prevPromotedIds' = promotedIds,
      currentWidth' = currentWidth,
      youngLayerIds' = if (isYoung) youngLayerIds.union(Set(nextId)) else youngLayerIds,
      islandCount' = islandCount,
      migrationCount' = migrationCount,
    }
  }

  // Commit a strictly improving, untampered, successful candidate leg (out-of-order concurrent commits).
  action commitPromoted(legId: int, newScore: int, actualCost: int, tampered: bool, exitOk: bool): bool = all {
    not(stopped),
    activeLegIds.contains(legId),
    exitOk,
    not(tampered),
    actualCost >= 0,
    actualCost <= LEG_COST,
    isBetter(newScore, bestScore, direction),
    legCount' = legCount,
    activeLegIds' = activeLegIds.exclude(Set(legId)),
    promotedIds' = promotedIds.union(Set(legId)),
    rejectedIds' = rejectedIds,
    wipedIds' = wipedIds,
    keptIds' = keptIds.union(Set(legId)),
    legScores' = legScores.put(legId, newScore),
    spentBudget' = spentBudget + actualCost,
    reservedBudget' = reservedBudget - LEG_COST,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = newScore,
    bestId' = legId,
    stopped' = stopped,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds,
    islandCount' = islandCount,
    migrationCount' = migrationCount,
  }

  // Reject a non-improving, invalid, tampered, or post-stop candidate leg; release reservation and settle actual cost.
  action commitRejected(legId: int, newScore: int, actualCost: int, tampered: bool, exitOk: bool): bool = all {
    activeLegIds.contains(legId),
    actualCost >= 0,
    actualCost <= LEG_COST,
    stopped or not(exitOk) or tampered or not(isBetter(newScore, bestScore, direction)),
    legCount' = legCount,
    activeLegIds' = activeLegIds.exclude(Set(legId)),
    promotedIds' = promotedIds,
    rejectedIds' = rejectedIds.union(Set(legId)),
    wipedIds' = wipedIds,
    keptIds' = keptIds,
    legScores' = legScores,
    spentBudget' = spentBudget + actualCost,
    reservedBudget' = reservedBudget - LEG_COST,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = bestScore,
    bestId' = bestId,
    stopped' = stopped,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds,
    islandCount' = islandCount,
    migrationCount' = migrationCount,
  }

  // Wipe an active leg workspace without modifying promoted global best; release reservation and settle actual cost.
  action wipeLeg(legId: int, actualCost: int): bool = all {
    activeLegIds.contains(legId),
    actualCost >= 0,
    actualCost <= LEG_COST,
    legCount' = legCount,
    activeLegIds' = activeLegIds.exclude(Set(legId)),
    promotedIds' = promotedIds,
    rejectedIds' = rejectedIds,
    wipedIds' = wipedIds.union(Set(legId)),
    keptIds' = keptIds,
    legScores' = legScores,
    spentBudget' = spentBudget + actualCost,
    reservedBudget' = reservedBudget - LEG_COST,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = bestScore,
    bestId' = bestId,
    stopped' = stopped,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds.exclude(Set(legId)),
    islandCount' = islandCount,
    migrationCount' = migrationCount,
  }

  // Prune snapshots down to promoted IDs, always preserving bestId.
  action pruneSnapshots: bool = all {
    legCount' = legCount,
    activeLegIds' = activeLegIds,
    promotedIds' = promotedIds,
    rejectedIds' = rejectedIds,
    wipedIds' = wipedIds,
    keptIds' = promotedIds.union(Set(bestId)),
    legScores' = legScores,
    spentBudget' = spentBudget,
    reservedBudget' = reservedBudget,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = bestScore,
    bestId' = bestId,
    stopped' = stopped,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds,
    islandCount' = islandCount,
    migrationCount' = migrationCount,
  }

  // Request cooperative stop; forbids further spawns and promotions while allowing active legs to drain.
  action requestStop: bool = all {
    not(stopped),
    legCount' = legCount,
    activeLegIds' = activeLegIds,
    promotedIds' = promotedIds,
    rejectedIds' = rejectedIds,
    wipedIds' = wipedIds,
    keptIds' = keptIds,
    legScores' = legScores,
    spentBudget' = spentBudget,
    reservedBudget' = reservedBudget,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = bestScore,
    bestId' = bestId,
    stopped' = true,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds,
    islandCount' = islandCount,
    migrationCount' = migrationCount,
  }

  // Resolve any active leg out-of-order with improving, equal, worse, tampered, or failed outcomes.
  action resolveActiveLeg: bool = {
    all {
      activeLegIds.size() > 0,
      nondet id = activeLegIds.oneOf()
      nondet candidateScore = (bestScore - 10).to(bestScore + 10).oneOf()
      nondet actualCost = Set(0, 5, LEG_COST).oneOf()
      nondet tampered = Set(false, true).oneOf()
      nondet exitOk = Set(false, true).oneOf()
      any {
        commitPromoted(id, candidateScore, actualCost, tampered, exitOk),
        commitRejected(id, candidateScore, actualCost, tampered, exitOk),
        wipeLeg(id, actualCost),
      }
    }
  }

  // Monotonically narrow concurrency width (Nelson/ASHA tapering), never dropping below 1.
  action taperWidth: bool = {
    all {
      not(stopped),
      currentWidth > 1,
      nondet nextWidth = 1.to(currentWidth - 1).oneOf()
      all {
        legCount' = legCount,
        activeLegIds' = activeLegIds,
        promotedIds' = promotedIds,
        rejectedIds' = rejectedIds,
        wipedIds' = wipedIds,
        keptIds' = keptIds,
        legScores' = legScores,
        spentBudget' = spentBudget,
        reservedBudget' = reservedBudget,
        budgetCap' = budgetCap,
        maxLegs' = maxLegs,
        maxParallel' = maxParallel,
        direction' = direction,
        baselineScore' = baselineScore,
        bestScore' = bestScore,
        bestId' = bestId,
        stopped' = stopped,
        wasStopped' = stopped,
        prevLegCount' = legCount,
        prevSpentBudget' = spentBudget,
        prevReservedBudget' = reservedBudget,
        prevBestScore' = bestScore,
        prevBestId' = bestId,
        prevPromotedIds' = promotedIds,
        currentWidth' = nextWidth,
        youngLayerIds' = youngLayerIds,
        islandCount' = islandCount,
        migrationCount' = migrationCount,
      }
    }
  }

  // Execute a non-self-loop Island Ring migration step when at least 2 islands exist and run is active.
  action migrateRing: bool = all {
    islandCount >= 2,
    not(stopped),
    legCount' = legCount,
    activeLegIds' = activeLegIds,
    promotedIds' = promotedIds,
    rejectedIds' = rejectedIds,
    wipedIds' = wipedIds,
    keptIds' = keptIds,
    legScores' = legScores,
    spentBudget' = spentBudget,
    reservedBudget' = reservedBudget,
    budgetCap' = budgetCap,
    maxLegs' = maxLegs,
    maxParallel' = maxParallel,
    direction' = direction,
    baselineScore' = baselineScore,
    bestScore' = bestScore,
    bestId' = bestId,
    stopped' = stopped,
    wasStopped' = stopped,
    prevLegCount' = legCount,
    prevSpentBudget' = spentBudget,
    prevReservedBudget' = reservedBudget,
    prevBestScore' = bestScore,
    prevBestId' = bestId,
    prevPromotedIds' = promotedIds,
    currentWidth' = currentWidth,
    youngLayerIds' = youngLayerIds,
    islandCount' = islandCount,
    migrationCount' = migrationCount + 1,
  }

  // Next-state relation.
  action step: bool = any {
    spawnLeg,
    resolveActiveLeg,
    pruneSnapshots,
    requestStop,
    taperWidth,
    migrateRing,
  }

  // Strong safety invariants
  val budgetBounded: bool =
    spentBudget >= 0 and reservedBudget >= 0 and (spentBudget + reservedBudget <= budgetCap)

  val reservationMatchesActive: bool =
    reservedBudget == activeLegIds.size() * LEG_COST

  val parallelismBounded: bool =
    activeLegIds.size() <= maxParallel

  val legsBounded: bool =
    legCount >= 0 and legCount <= maxLegs

  val bestStepMonotonic: bool =
    notWorse(bestScore, prevBestScore, direction)

  val bestVsBaseline: bool =
    notWorse(bestScore, baselineScore, direction)

  val bestAlwaysPromotedAndKept: bool =
    promotedIds.contains(bestId) and keptIds.contains(bestId)

  val bestScoreConsistent: bool =
    legScores.keys().contains(bestId) and legScores.get(bestId) == bestScore and
    promotedIds.forall(id => legScores.keys().contains(id) and not(isBetter(legScores.get(id), bestScore, direction)))

  val lifecycleDisjoint: bool = all {
    activeLegIds.intersect(promotedIds) == Set(),
    activeLegIds.intersect(rejectedIds) == Set(),
    activeLegIds.intersect(wipedIds) == Set(),
    promotedIds.intersect(rejectedIds) == Set(),
    promotedIds.intersect(wipedIds) == Set(),
    rejectedIds.intersect(wipedIds) == Set(),
  }

  val stopMonotonic: bool =
    wasStopped implies stopped

  val stoppedFreezesSpawns: bool =
    wasStopped implies (legCount == prevLegCount and reservedBudget <= prevReservedBudget and spentBudget <= prevSpentBudget + LEG_COST)

  val stoppedFreezesPromotions: bool =
    wasStopped implies (bestScore == prevBestScore and bestId == prevBestId and promotedIds == prevPromotedIds)

  // Upgraded architecture invariants
  val widthTaperBounded: bool =
    1 <= currentWidth and currentWidth <= maxParallel and activeLegIds.size() <= maxParallel

  val youngLayerValid: bool =
    youngLayerIds.forall(id => id >= 1 and id <= legCount) and
    youngLayerIds.intersect(wipedIds) == Set()

  val islandStateValid: bool =
    islandCount >= 1 and migrationCount >= 0 and (islandCount == 1 implies migrationCount == 0)

  val allInvariants: bool = all {
    budgetBounded,
    reservationMatchesActive,
    parallelismBounded,
    legsBounded,
    bestStepMonotonic,
    bestVsBaseline,
    bestAlwaysPromotedAndKept,
    bestScoreConsistent,
    lifecycleDisjoint,
    stopMonotonic,
    stoppedFreezesSpawns,
    stoppedFreezesPromotions,
    widthTaperBounded,
    youngLayerValid,
    islandStateValid,
  }
}
