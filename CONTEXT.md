# Relay Swarm — Gemini CLI Extension Context

You have access to the `relay_swarm` MCP server for running isolated, clean-artifact multi-agent relay optimization swarms based on Paradigm scaling laws, aggressive target assignment, stall-judge termination, and reproducible evaluation gates.

## Zero-Ceremony Workflow (`/relay-swarm <task>`)

When the user invokes `/relay-swarm <task>` (or asks to run an optimization swarm), drive the full loop automatically using the 9 `relay_swarm` MCP tools—do **not** ask the user to run manual init, config, or status steps:

1. **Infer & Initialize (`relay_init`)** — Inspect the workspace to infer target artifact path(s), deterministic `evalCommand`, and optimization direction (`min`/`max`). Only ask a clarifying question if an objective evaluation command cannot be inferred. `relay_init` records the baseline score, initializes the read-only artifact store, and clears stale `stop.flag`/active-leg state.
2. **Configure (`relay_configure`)** — Adjust parallelism `K`, `judge.patienceSteps`, or target aggressiveness only when needed. Keep `allow_peer_chat: false` by default to prevent coordination drift.
3. **Dispatch Isolated Leg (`relay_next_leg_spec`)** — Fetch the next leg's immutable clean-artifact snapshot, aggressive target score, and scratch workspace instructions. Launch each worker with only the clean snapshot and target—never pass prior chat transcripts, failed branches, or tuning scripts.
4. **Evaluate & Commit (`relay_commit_leg`)** — Run the declared `evalCommand` strictly inside the isolated workspace and call `relay_commit_leg` with `{ legId }`. When `observations` is omitted or empty, the server automatically computes the judge trajectory and returns `judgeDecision` (`continue`, `stall_micro_tuning`, or `stall_plateau`). Invalid evaluations are recorded as `failed` with `judgeDecision: null` and are never promoted.
5. **Monitor (`relay_status`, `relay_get_logs`)** — Track best verified score, active legs, judge verdicts, and scaling metrics.
6. **Dashboard (`relay_panel`)** — Export the standalone Swarm/Hive visual dashboard HTML (`<dataDir>/logs/relay-panel.html`). For live SSE updates, suggest:
   ```bash
   bun run ./scripts/open-panel.ts --data-dir <dir>
   ```
7. **Stop (`relay_stop`)** — Write `<dataDir>/stop.flag` automatically when the target score is met, budget is exhausted, or consecutive plateaus occur, or immediately when requested by the user.
8. **Report (`relay_report`)** — Summarize baseline vs. best verified score, legs executed, promoted structural wins, stalls/failures, and the clean artifact path.

## Hard Isolation Rules

- **Fresh clean-code-only legs**: Never mount or paste prior worker chat transcripts, failed scratch directories, or ad-hoc tuning scripts into a new leg.
- **No peer chat by default**: Keep `allow_peer_chat: false` unless the user explicitly opts in.
- **Read-only artifact store**: Both `<dataDir>/store/snapshots/` AND `<dataDir>/store/pool.json` (plus `pool.json.bak`) are strictly read-only. Edit only inside the scratch workspace returned by `relay_next_leg_spec` and submit via `relay_commit_leg`.
- **MCP-owned active-leg state**: `<dataDir>/active-legs*.json` is owned solely by the `relay_swarm` MCP server. Never edit or delete these files directly.
- **Data directory precedence**: `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`.

## Convenience Slash Commands

- `/relay-swarm <task>` — Run the full zero-ceremony isolated relay optimization loop.
- `/relay-swarm:board` — Inspect current status, recent logs, best verified score, and scaling metrics.
- `/relay-swarm:panel` — Call `relay_panel` to export the Swarm/Hive visual dashboard HTML.
- `/relay-swarm:stop [reason]` — Safely stop active legs via `relay_stop` and report the best verified artifact.

## Hook Integration

Where the host supports lifecycle hooks, `scripts/relay-hook.sh` (wrapper around `scripts/relay-hook.mjs`) provides fail-open guardrails that block direct writes to `<dataDir>/store` (`snapshots/`, `pool.json(.bak)`) and remind the coordinator to commit or stop active legs before exiting.
