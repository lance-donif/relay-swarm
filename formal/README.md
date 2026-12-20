# `relay-swarm` Formal Safety Proofs (Lean 4)

Self-contained, **zero-Mathlib**, **zero-`sorry`**, **zero-custom-axiom** Lean 4 proofs covering the core safety invariants of `relay-swarm`.

## Files

- `RelaySwarmProofs.lean` — Pure Lean 4 core (`Init`/`Std` only) formal model and machine-checked proofs.

## Proved Theorems

| # | Invariant | Theorems | What is proved |
|---|-----------|----------|----------------|
| 1 | Best-Score Monotonicity | `best_monotone_min`, `best_monotone_max`, `commit_preserves_order`, `run_monotone`, `run_monotone_min`, `run_monotone_max` | Single-step `commitCandidate` and any finite `runCandidates` trace never regress `bestScore` under either `.min` or `.max`. |
| 2 | Invalid / Tampered / Aborted / Stopped Non-Promotion | `invalid_never_promotes` | If `exitCode ≠ 0 ∨ tampered = true ∨ aborted = true ∨ stopRequested = true`, `commitCandidate` leaves `bestScore` strictly unchanged. |
| 3 | Budget & Leg-Count Guardrails | `admit_preserves_guardrails`, `run_preserves_guardrails`, `stopped_never_admits`, `stopped_step_unchanged` | `spent ≤ globalBudget ∧ legs ≤ maxLegs` is an inductive invariant across any sequence of admitted steps, and `stopRequested = true → admitLeg = false`. |
| 4 | Peer-Chat Isolation | `peer_chat_disabled_empty` | Whenever `allowPeerChat = false`, `deliverPeerMessages` returns `[]` for any pending message list. |
| 5 | Workspace Wipe Containment | `wipe_requires_ownership`, `wipe_implies_owned` | An unrecorded external directory (`isRecorded = false ∧ isInsideWorkspaces = false`) can never satisfy `canWipe`. |
| 6 | Snapshot Pruning Preserves Global Best | `prune_preserves_best`, `prune_preserves_kept`, `prune_subset` | Pruning via `prunePool keep bestId pool` retains `bestId` (and every id in `keep`) whenever present in `pool`, and never introduces new ids. |
| 7 | Bounded Target Stepping Validity | `bounded_target_valid_min`, `bounded_target_valid_max`, `bounded_target_valid` | Discrete integer stepping (`stepTowardMin` / `stepTowardMax`) with `delta > 0` strictly improves from `base` toward `yStar` without crossing `yStar`. |

## Verification

With Lean 4 installed (e.g., via `elan` in `$HOME/.elan`):

```bash
export PATH="$HOME/.elan/bin:$PATH"
lean formal/RelaySwarmProofs.lean
grep -n "sorry" formal/RelaySwarmProofs.lean
```

To inspect axiom dependencies of every top-level theorem without modifying `RelaySwarmProofs.lean`, run:

```bash
{
  cat formal/RelaySwarmProofs.lean
  cat << 'EOF'
#print axioms RelaySwarm.best_monotone_min
#print axioms RelaySwarm.best_monotone_max
#print axioms RelaySwarm.run_monotone
#print axioms RelaySwarm.invalid_never_promotes
#print axioms RelaySwarm.admit_preserves_guardrails
#print axioms RelaySwarm.run_preserves_guardrails
#print axioms RelaySwarm.stopped_never_admits
#print axioms RelaySwarm.peer_chat_disabled_empty
#print axioms RelaySwarm.wipe_requires_ownership
#print axioms RelaySwarm.prune_preserves_best
#print axioms RelaySwarm.prune_preserves_kept
#print axioms RelaySwarm.prune_subset
#print axioms RelaySwarm.bounded_target_valid_min
#print axioms RelaySwarm.bounded_target_valid_max
#print axioms RelaySwarm.bounded_target_valid
EOF
} | lean --stdin
```

---

## TypeScript-Native Formal Verification Stack (Quint + z3-solver + LemmaScript)

In addition to the Lean 4 proofs above, `relay-swarm` uses a three-tool TypeScript-native formal verification stack (installed as `devDependencies` so `src/` remains strictly zero-dependency):

| Tool | Role | Entry File | Command |
|------|------|------------|---------|
| **Quint** (`@informalsystems/quint`) | State-machine modeling & randomized invariant simulation (`--backend=typescript`) | [`formal/quint/relay_swarm.qnt`](quint/relay_swarm.qnt) | `bun run verify:quint` |
| **z3-solver** (Z3 WASM) | SMT refutation proofs (Node.js worker threads, `unsat` = PROVEN) | [`scripts/verify-z3.ts`](../scripts/verify-z3.ts) | `npm run verify:z3` |
| **LemmaScript** (`lemmascript`) | Contract-annotated TypeScript (`//@ requires`/`ensures`/`invariant`) mirror & config audit | [`formal/lemmascript/relay_contracts.ts`](lemmascript/relay_contracts.ts), [`lemmascript.json`](../lemmascript.json) | `npm run verify:lemmascript` |

### 1. Quint State-Machine Specification

Models the `relay-swarm` lifecycle (`init`, `spawnLeg`, `commitPromoted`, `commitRejected`, `wipeLeg`, `pruneSnapshots`, `requestStop`, `step`) under both `"max"` and `"min"` directions using `@informalsystems/quint`'s TypeScript backend (`--backend=typescript`) and checks `allInvariants` (`budgetBounded`, `reservationMatchesActive`, `parallelismBounded`, `legsBounded`, `bestStepMonotonic`, `bestVsBaseline`, `bestAlwaysPromotedAndKept`, `bestScoreConsistent`, `lifecycleDisjoint`, `stopMonotonic`, `stoppedFreezesSpawns`, `stoppedFreezesPromotions`):

```bash
bun run ./scripts/verify-quint.ts
# Equivalent direct commands:
./node_modules/.bin/quint typecheck formal/quint/relay_swarm.qnt
./node_modules/.bin/quint run formal/quint/relay_swarm.qnt --backend=typescript --max-samples=200 --max-steps=25 --invariant=allInvariants
```

### 2. z3-solver (WASM) SMT Refutation Proofs

Proves 11 core arithmetic & ordering invariants by refutation (negated claim asserted `unsat`) using official Z3 WebAssembly under **Node.js** (Bun's `worker_threads` Emscripten runtime currently hits an upstream assertion failure on `z3-solver@5.5.0`):

- `isBetterScore_irreflexive_{min,max}`
- `isBetterScore_asymmetric_{min,max}`
- `isBetterScore_transitive_{min,max}`
- `promote_if_better_monotone_{min,max}`
- `budget_can_spawn_bounded`
- `clamp_target_in_bounds`
- `leg_counter_next_strictly_increasing`

```bash
node ./scripts/verify-z3.ts
```

### 3. LemmaScript Contract Annotations

[`formal/lemmascript/relay_contracts.ts`](lemmascript/relay_contracts.ts) provides a non-invasive contract-annotated mirror of `relay-swarm`'s core functions using `//@ requires`, `//@ ensures`, and `//@ invariant` annotations. `scripts/verify-lemmascript.ts` validates `lemmascript.json` via `lsc config`, audits annotations, and runs `lsc check` automatically when a backend (Dafny >= 4.x or Velvet 2 on branch `lemma2`) is installed:

```bash
bun run ./scripts/verify-lemmascript.ts
```

### Run Full Stack

```bash
npm run verify:formal
```

