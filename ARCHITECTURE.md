# Relay Swarm Architecture

## 1. Theoretical Basis: Paradigm Swarm Scaling Laws

`relay-swarm` packages the clean-artifact relay optimization pattern grounded in Paradigm's Swarm Scaling Laws for multi-agent iterative optimization:

$$
C(y, K) = c_p (y - y_*)^{-\alpha} K^{1 - \lambda} + c_i (y - y_*)^{-\beta} / K
$$

Where:
- $C(y, K)$: total wall-clock / compute cost to reach target score $y$ with parallelism $K$.
- $y_*$: irreducible frontier score (asymptote for the task and evaluator).
- $c_p (y - y_*)^{-\alpha} K^{1 - \lambda}$: parallel coordination and redundant exploration overhead as $K$ scales ($\lambda$ captures sublinear parallel efficiency).
- $c_i (y - y_*)^{-\beta} / K$: sequential iteration cost amortized across $K$ independent parallel legs.

### Design Implications

1. **Eliminate coordination drift (`allow_peer_chat: false`)**: Peer chatter inflates $c_p$ and degrades $\lambda$ by homogenizing worker search trajectories. Keeping workers strictly isolated preserves diversity across $K$ parallel legs.
2. **Short-lived clean-artifact relays**: Long-running agents accumulate tuning debris and stall in local minima. Starting every leg from a read-only clean snapshot resets context overhead so each leg targets an aggressive score jump.
3. **Independent stall detection (`stall-judge`)**: Detecting `stall_micro_tuning` or `stall_plateau` early cuts unproductive sequential iterations from the $c_i$ term before wasting budget.
4. **Verified promotion gate**: Only candidates passing the isolated evaluation command with a strict improvement replace the canonical artifact.

## 2. Module Boundaries

| Layer | Path | Responsibility |
| --- | --- | --- |
| Plugin Manifest | `plugin.json` | Antigravity v1 schema metadata, branding, starter prompts, keywords. |
| MCP Config | `mcp_config.json` | Launches stdio server `relay_swarm` via `${PLUGIN_ROOT}/scripts/run-mcp.sh` with persistent `RELAY_SWARM_DATA_DIR=${PLUGIN_DATA}`. |
| Slash Skill | `skills/relay-swarm/SKILL.md` | Zero-ceremony `/relay-swarm <task>` coordinator loop (mirroring built-in `/swarm`), with optional progress board and stop triggers. |
| Subagent Templates | `agents/relay-worker.md`, `agents/stall-judge.md` | Role-separated worker (sandboxed, no MCP/history) and judge (read-only, JSON verdict). |
| Isolation Rule | `rules/relay-isolation.md` | `model_decision` rule enforcing clean snapshots, `allow_peer_chat: false`, isolated eval, and clean wipes. |
| Lifecycle Hook | `scripts/relay-hook.sh`, `scripts/relay-hook.mjs` | Zero-dependency Bun/Node 18+ hook enforcing native Antigravity `PreToolUse` (`deny`) and `Stop` (`continue`) decisions. |
| Dynamic Verifier | `scripts/verify-dynamic.ts` | End-to-end dynamic verification suite (`bun run verify:dynamic`) covering workspace safety, `relay_stop`, re-initialization, and MCP flows. |
| Core Types & Config | `src/types.ts`, `src/config.ts` | Shared types, `DEFAULT_CONFIG`, validation (including `spawnHoldMs` in `[0, 300000]` ms and `judge` thresholds). |
| Artifact Store | `src/artifact-store.ts` | Immutable read-only snapshot pool, Top-K tracking, `pruneOldSnapshots(keepCount?)`, and automatic `pool.json.bak` recovery if `pool.json` is corrupt. |
| Target Generator | `src/target-generator.ts` | Computes dynamic aggressive target scores for each relay leg from the current frontier and `targetAggressiveness`. |
| Scheduler | `src/scheduler.ts` | Parallel leg admission, budget/leg-count guardrails, `spawnHoldMs` pacing, abort propagation on `relay_stop`. |
| Isolated Evaluator | `src/evaluator.ts` | Runs the configured `evalCommand` in isolation and validates exit code, score parsing, and tamper checks. |
| Stall Judge | `src/judge.ts` | Heuristic and CLI-backed stall judge (`createCliJudgeBackend`) emitting `continue`, `stall_micro_tuning`, or `stall_plateau`. |
| Logger & Reporter | `src/logger.ts` | Structured trajectory logging and Markdown summary generation (`run-report.md`). |
| MCP Server | `src/mcp-server.ts` | Stdio MCP server exposing `relay_init`, `relay_configure`, `relay_status`, `relay_next_leg_spec`, `relay_commit_leg`, `relay_get_logs`, `relay_report`, and `relay_stop`. |
| Public Entrypoint | `src/index.ts` | Re-exports core modules including `createCliJudgeBackend`. |
| Formal Proofs | `formal/RelaySwarmProofs.lean`, `formal/README.md` | Self-contained, zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs of core safety invariants. |
| Assets | `assets/logo.svg` | 128×128 square SVG icon legible on light and dark themes. |

## 3. Data Flow Diagram

```mermaid
flowchart TD
    U["User: /relay-swarm &lt;task&gt;"] --> C["Coordinator Agent (SKILL.md)"]
    C -->|"relay_init / relay_configure"| M["MCP Server: relay_swarm (stdio)"]
    M --> S["Read-Only Clean Artifact Store (pool.json + pool.json.bak)"]
    M --> CFG["Config (K, spawnHoldMs, stall_patience, allow_peer_chat=false)"]
    S -->|"relay_next_leg_spec (Immutable Snapshot + Target)"| W1["relay-worker Leg 1 (Fresh Sandbox)"]
    S -->|"relay_next_leg_spec (Immutable Snapshot + Target)"| WK["relay-worker Leg K (Fresh Sandbox)"]
    W1 -->|"Candidate Artifact"| E["Isolated Eval Command (evaluator.ts)"]
    WK -->|"Candidate Artifact"| E
    E -->|"Verified Score + Trajectory"| J["stall-judge / createCliJudgeBackend (judge.ts)"]
    J -->|"continue"| W1
    J -->|"stall_micro_tuning / stall_plateau"| X["Wipe Owned Scratch Workspace"]
    E -->|"Strict Improvement Verified"| P["Promote to Clean Artifact Store (relay_commit_leg)"]
    P --> S
    S -->|"pruneOldSnapshots"| S
    M -->|"relay_status / relay_get_logs / relay_report (run-report.md)"| U
    M -->|"relay_stop (stop.flag)"| X
```

## 4. Native Hook Contract (`scripts/relay-hook.mjs`)

- Invoked via `./scripts/relay-hook.sh --event <pre-tool-use|stop> [--legacy-decision]` (auto-selects `bun`, `/usr/local/bun/bin/bun`, or `node`; fails open `{}` if no runtime is available).
- Reads event JSON on `stdin`, exits `0`, and writes a single JSON line to `stdout`:
  - **`PreToolUse` (`--event pre-tool-use`)**: Checks write/edit tools targeting `snapshots/` paths under `.relay-swarm` or `relay-swarm`. Returns `{"decision": "deny", "reason": "..."}` by default (native Antigravity hook schema), or `{"decision": "block", "reason": "..."}` when `--legacy-decision` is passed. All other tools/paths return `{}`.
  - **`Stop` (`--event stop`)**: Returns `{}` immediately when `continuationActive === true` (or `continuation_active === true`) to prevent infinite continuation loops. If no `stop.flag` exists and `pool.json` reports an active leg, returns `{"decision": "continue", "reason": "..."}` (or `"block"` with `--legacy-decision`).
  - **Fail-open guarantee**: Empty stdin, malformed JSON, unknown events, or unreadable `pool.json` return `{}` with exit code `0`.

## 5. Formal Verification (`formal/RelaySwarmProofs.lean`)

Zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs cover five core safety invariants:

1. **Best-Score Monotonicity** (`best_monotone_min`, `best_monotone_max`, `run_monotone`) — `commitCandidate` and finite `runCandidates` traces never regress `bestScore`.
2. **Invalid / Tampered / Aborted / Stopped Non-Promotion** (`invalid_never_promotes`) — non-zero exit, tampering, abort, or stop leaves `bestScore` unchanged.
3. **Budget & Leg-Count Guardrails** (`admit_preserves_guardrails`, `run_preserves_guardrails`, `stopped_never_admits`) — `spent ≤ globalBudget ∧ legs ≤ maxLegs` is inductive, and `stopRequested = true` blocks admission.
4. **Peer-Chat Isolation** (`peer_chat_disabled_empty`) — `allowPeerChat = false` yields empty peer message delivery.
5. **Workspace Wipe Containment** (`wipe_requires_ownership`, `wipe_implies_owned`) — unrecorded external directories can never satisfy `canWipe`.

## 6. File Manifest

- `plugin.json` — Antigravity plugin manifest
- `mcp_config.json` — `relay_swarm` stdio MCP server config
- `assets/logo.svg` — 128×128 square SVG plugin icon
- `skills/relay-swarm/SKILL.md` — Zero-ceremony `/relay-swarm <task>` runbook
- `agents/relay-worker.md` — Isolated short-lived worker subagent template
- `agents/stall-judge.md` — Independent read-only stall judge template
- `rules/relay-isolation.md` — Artifact & peer-chat isolation rule
- `src/` — `types.ts`, `config.ts`, `artifact-store.ts`, `target-generator.ts`, `scheduler.ts`, `evaluator.ts`, `judge.ts`, `logger.ts`, `mcp-server.ts`, `index.ts`
- `scripts/` — `run-mcp.sh`, `relay-hook.sh`, `relay-hook.mjs`, `verify-dynamic.ts`
- `formal/` — `RelaySwarmProofs.lean`, `README.md`
- `tests/` — Unit and integration test suite
- `ARCHITECTURE.md` — This architecture design document
- `README.md` — Quick start, config reference, and verification guide
