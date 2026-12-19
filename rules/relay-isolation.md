---
trigger: model_decision
description: >-
  Enforce clean-artifact read-only isolation, allow_peer_chat: false defaults,
  isolated evaluation commands, and clean-wipe discipline for relay-swarm runs.
---

# Relay Swarm Isolation Rule

Apply these invariants whenever initializing, configuring, running, or judging a `relay-swarm` optimization run.

1. **Read-only clean artifact store**: Workers MUST start from an immutable snapshot copied out of the clean artifact store. Both `<dataDir>/store/snapshots/` AND `<dataDir>/store/pool.json(.bak)` are strictly read-only to tools/workers; `<dataDir>/active-legs*.json` is managed solely by the MCP server (`relay_next_leg_spec` / `relay_commit_leg`). Never let a worker write directly to the canonical artifact store.
2. **No peer chat by default (`allow_peer_chat: false`)**: Sibling workers in a parallel wave (`K > 1`) MUST NOT share chat history, intermediate diffs, or ad-hoc heuristics unless the user explicitly overrides `allow_peer_chat` to `true` via `relay_configure`.
3. **Isolated evaluation command**: Every candidate artifact MUST be scored by the single deterministic evaluation command declared at `relay_init`, run outside the worker's self-reported summary. Unverified self-reported scores are rejected.
4. **Clean-wipe discipline**: After each leg completes or is halted by `stall-judge` (`stall_micro_tuning` or `stall_plateau`), promote at most the single best verified artifact into the clean store and wipe scratch directories, temporary tuning scripts, and worker transcripts before launching the next leg.
5. **Aggressive target framing**: Relay legs operate on explicit target scores and exit cleanly on target hit, budget exhaustion, or stall verdict—never carry stale partial edits into a fresh leg as unverified baseline state.
