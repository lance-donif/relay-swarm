/-
  RelaySwarmProofs.lean
  Self-contained, zero-Mathlib Lean 4 formal safety proofs for the core
  invariants of `relay-swarm`.

  Properties proved (zero `sorry`, zero custom axioms, Lean 4 core only):
    1. Best-score monotonicity (`best_monotone_min`, `best_monotone_max`, `run_monotone`)
    2. Invalid/tampered/aborted/stopped non-promotion (`invalid_never_promotes`)
    3. Budget & leg-count guardrail invariant (`admit_preserves_guardrails`,
       `run_preserves_guardrails`, `stopped_never_admits`)
    4. Peer-chat isolation (`peer_chat_disabled_empty`)
    5. Workspace wipe containment (`wipe_requires_ownership`, `wipe_implies_owned`)
-/

namespace RelaySwarm

/-! ## 1 & 2. Best-Score Monotonicity and Invalid Non-Promotion Safety -/

/-- Optimization direction, matching `OptimizationDirection` in `src/types.ts`. -/
inductive Direction where
  | min
  | max
  deriving DecidableEq, Repr

/-- Strict improvement predicate over finite integer scores. -/
def isBetter (cand base : Int) : Direction → Bool
  | .min => decide (cand < base)
  | .max => decide (cand > base)

/-- Non-strict improvement order (`next` is at least as good as `prev`). -/
def atLeastAsGood (dir : Direction) (next prev : Int) : Prop :=
  match dir with
  | .min => next ≤ prev
  | .max => prev ≤ next

theorem atLeastAsGood_refl (dir : Direction) (x : Int) :
    atLeastAsGood dir x x := by
  cases dir <;> exact Int.le_refl x

theorem atLeastAsGood_trans (dir : Direction) {a b c : Int}
    (hab : atLeastAsGood dir a b) (hbc : atLeastAsGood dir b c) :
    atLeastAsGood dir a c := by
  cases dir
  · exact Int.le_trans hab hbc
  · exact Int.le_trans hbc hab

/-- Outcome fields governing whether a leg's evaluated score may be promoted. -/
structure Candidate where
  score : Int
  exitCode : Int
  tampered : Bool
  aborted : Bool
  stopRequested : Bool
  deriving DecidableEq, Repr

/-- Promotion eligibility guard. -/
def canCommit (c : Candidate) : Bool :=
  decide (c.exitCode = 0) && !c.tampered && !c.aborted && !c.stopRequested

/-- Single-step best-score transition. -/
def commitCandidate (dir : Direction) (bestScore : Int) (c : Candidate) : Int :=
  if canCommit c && isBetter c.score bestScore dir then
    c.score
  else
    bestScore

/-- Folding `commitCandidate` over any finite list of candidate legs. -/
def runCandidates (dir : Direction) (initialBest : Int) (cs : List Candidate) : Int :=
  cs.foldl (commitCandidate dir) initialBest

/-- Under minimization, `commitCandidate` never increases `bestScore`. -/
theorem best_monotone_min (bestScore : Int) (c : Candidate) :
    commitCandidate .min bestScore c ≤ bestScore := by
  unfold commitCandidate
  cases hc : canCommit c
  · simp
  · simp only [isBetter, Bool.true_and]
    by_cases hlt : c.score < bestScore
    · simp [hlt, Int.le_of_lt hlt]
    · simp [hlt]

/-- Under maximization, `commitCandidate` never decreases `bestScore`. -/
theorem best_monotone_max (bestScore : Int) (c : Candidate) :
    bestScore ≤ commitCandidate .max bestScore c := by
  unfold commitCandidate
  cases hc : canCommit c
  · simp
  · simp only [isBetter, Bool.true_and]
    by_cases hgt : c.score > bestScore
    · simp [hgt, Int.le_of_lt hgt]
    · simp [hgt]

/-- Single-step monotonicity unified across both directions. -/
theorem commit_preserves_order (dir : Direction) (bestScore : Int) (c : Candidate) :
    atLeastAsGood dir (commitCandidate dir bestScore c) bestScore := by
  cases dir
  · exact best_monotone_min bestScore c
  · exact best_monotone_max bestScore c

/-- Finite-trace monotonicity: no sequence of candidate legs can regress `bestScore`. -/
theorem run_monotone (dir : Direction) (initialBest : Int) (cs : List Candidate) :
    atLeastAsGood dir (runCandidates dir initialBest cs) initialBest := by
  unfold runCandidates
  induction cs generalizing initialBest with
  | nil =>
      exact atLeastAsGood_refl dir initialBest
  | cons c rest ih =>
      simp only [List.foldl_cons]
      have hStep : atLeastAsGood dir (commitCandidate dir initialBest c) initialBest :=
        commit_preserves_order dir initialBest c
      have hRest :
          atLeastAsGood dir (rest.foldl (commitCandidate dir) (commitCandidate dir initialBest c))
            (commitCandidate dir initialBest c) :=
        ih (commitCandidate dir initialBest c)
      exact atLeastAsGood_trans dir hRest hStep

theorem run_monotone_min (initialBest : Int) (cs : List Candidate) :
    runCandidates .min initialBest cs ≤ initialBest :=
  run_monotone .min initialBest cs

theorem run_monotone_max (initialBest : Int) (cs : List Candidate) :
    initialBest ≤ runCandidates .max initialBest cs :=
  run_monotone .max initialBest cs

/-- Non-zero exit code, tampering, abort, or stop request strictly prevents promotion. -/
theorem invalid_never_promotes (dir : Direction) (bestScore : Int) (c : Candidate)
    (h : c.exitCode ≠ 0 ∨ c.tampered = true ∨ c.aborted = true ∨ c.stopRequested = true) :
    commitCandidate dir bestScore c = bestScore := by
  have hFalse : canCommit c = false := by
    unfold canCommit
    rcases h with hExit | hTamp | hAbort | hStop
    · simp [hExit]
    · simp [hTamp]
    · simp [hAbort]
    · simp [hStop]
  simp [commitCandidate, hFalse]

/-! ## 3. Budget & Leg-Count Guardrail Invariant -/

/-- Scheduler admission state modeled with nonnegative counts/budgets. -/
structure State where
  spent : Nat
  globalBudget : Nat
  legs : Nat
  maxLegs : Nat
  stopRequested : Bool
  deriving DecidableEq, Repr

/-- Inductive safety invariant for global budget and leg cap. -/
def GuardrailInvariant (s : State) : Prop :=
  s.spent ≤ s.globalBudget ∧ s.legs ≤ s.maxLegs

/-- Admission guard checked before launching a new worker leg with cost `reserve`. -/
def admitLeg (s : State) (reserve : Nat) : Bool :=
  !s.stopRequested && decide (s.legs < s.maxLegs) && decide (s.spent + reserve ≤ s.globalBudget)

/-- Single admission transition; leaves state unchanged when `admitLeg` is false. -/
def stepAdmit (s : State) (reserve : Nat) : State :=
  if admitLeg s reserve then
    { s with spent := s.spent + reserve, legs := s.legs + 1 }
  else
    s

/-- Execute a finite sequence of admission requests. -/
def runAdmits (s : State) (reserves : List Nat) : State :=
  reserves.foldl stepAdmit s

/-- Every single admission step preserves `spent ≤ globalBudget ∧ legs ≤ maxLegs`. -/
theorem admit_preserves_guardrails (s : State) (reserve : Nat)
    (hInv : GuardrailInvariant s) :
    GuardrailInvariant (stepAdmit s reserve) := by
  unfold stepAdmit
  split
  · rename_i hAdmit
    unfold admitLeg at hAdmit
    simp [Bool.and_eq_true] at hAdmit
    rcases hAdmit with ⟨⟨_, hLegsLt⟩, hBudgetLe⟩
    exact ⟨hBudgetLe, Nat.succ_le_of_lt hLegsLt⟩
  · exact hInv

/-- Any finite sequence of admission steps preserves the guardrail invariant. -/
theorem run_preserves_guardrails (s : State) (reserves : List Nat)
    (hInv : GuardrailInvariant s) :
    GuardrailInvariant (runAdmits s reserves) := by
  unfold runAdmits
  induction reserves generalizing s with
  | nil => exact hInv
  | cons r rest ih =>
      simp only [List.foldl_cons]
      exact ih (stepAdmit s r) (admit_preserves_guardrails s r hInv)

/-- Once `stopRequested = true`, no new leg can ever be admitted. -/
theorem stopped_never_admits (s : State) (reserve : Nat)
    (hStop : s.stopRequested = true) :
    admitLeg s reserve = false := by
  simp [admitLeg, hStop]

/-- Corollary: `stepAdmit` is a strict no-op when `stopRequested = true`. -/
theorem stopped_step_unchanged (s : State) (reserve : Nat)
    (hStop : s.stopRequested = true) :
    stepAdmit s reserve = s := by
  simp [stepAdmit, stopped_never_admits s reserve hStop]

/-! ## 4. Peer-Chat Isolation -/

/-- Minimal peer message model matching `PeerMessage` in `src/types.ts`. -/
structure PeerMessage where
  fromWorkerId : Nat
  toWorkerId : Option Nat  -- `none` denotes broadcast
  payload : String
  deriving DecidableEq, Repr

/-- Peer message delivery gated by `allowPeerChat`. -/
def deliverPeerMessages (allowPeerChat : Bool) (pending : List PeerMessage) : List PeerMessage :=
  if allowPeerChat then pending else []

/-- Whenever peer chat is disabled, zero messages are delivered regardless of `pending`. -/
theorem peer_chat_disabled_empty (pending : List PeerMessage) :
    deliverPeerMessages false pending = [] := by
  rfl

/-! ## 5. Workspace Wipe Containment -/

/-- Wipe authorization guard: target must be recorded or strictly inside workspaces root. -/
def canWipe (isRecorded : Bool) (isInsideWorkspaces : Bool) : Bool :=
  isRecorded || isInsideWorkspaces

/-- An unrecorded external directory can never be wiped. -/
theorem wipe_requires_ownership (isRecorded isInsideWorkspaces : Bool)
    (hRec : isRecorded = false) (hIn : isInsideWorkspaces = false) :
    canWipe isRecorded isInsideWorkspaces = false := by
  simp [canWipe, hRec, hIn]

/-- Contrapositive: any wipe permission implies recorded ownership or workspace containment. -/
theorem wipe_implies_owned (isRecorded isInsideWorkspaces : Bool)
    (h : canWipe isRecorded isInsideWorkspaces = true) :
    isRecorded = true ∨ isInsideWorkspaces = true := by
  cases isRecorded <;> cases isInsideWorkspaces <;> simp [canWipe] at h ⊢

end RelaySwarm
