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
EOF
} | lean --stdin
```
