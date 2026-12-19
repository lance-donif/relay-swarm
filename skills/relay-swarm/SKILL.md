---
name: relay-swarm
description: >-
  Run an isolated, clean-artifact multi-agent relay optimization swarm with a
  single `/relay-swarm <task>` prompt—no manual init/status steps required. Use
  when the user invokes `/relay-swarm` or asks to optimize an artifact using
  parallel isolated relay workers and stall-judge termination.
---

# Relay Swarm

Mirror the zero-ceremony UX of built-in `/swarm <task>`: the user gives **one task description**, and you (the coordinator) handle initialization, defaults, snapshotting, worker dispatch, stall judging, promotion, cleanup, and the final summary automatically.

## Primary User Entrypoint

```text
/relay-swarm <task>
```

Do **not** ask the user to run `init`, `config`, or `status` subcommands manually.

Optional convenience phrases (never required):
- `/relay-swarm board` or natural phrases like `"show progress"` / `"看进度"` — call `relay_status` (and `relay_get_logs` if detailed telemetry helps) and render a compact progress board.
- `/relay-swarm panel` or natural phrases like `"show panel"` / `"打开面板"` — call `relay_panel` to write a standalone Swarm/Hive visual dashboard HTML file (default `<dataDir>/logs/relay-panel.html`), or suggest `bun run ./scripts/open-panel.ts --data-dir <dir>` for the live SSE view.
- `"stop"` / `"停下来"` — call `relay_stop` with a brief `reason`, wait for active legs to exit cleanly, and report the best verified artifact.

## Internal Agent-Driven Execution Loop

Call the `relay_swarm` MCP tools behind the scenes to drive the full run:

1. **Infer & Initialize (`relay_init`)**
   - Inspect the repo/workspace first to infer the target artifact path, deterministic evaluation command, and optimization direction (`min`/`max`).
   - Only ask the user a brief clarifying question if an objective evaluation command or metric **cannot** be inferred from the repository.
   - Call `relay_init` automatically to record the baseline score and create the clean read-only artifact store.
2. **Apply Sensible Defaults (`relay_configure`)**
   - Keep `allow_peer_chat: false` by default to prevent coordination drift across parallel legs.
   - Configure sensible defaults for parallelism `K`, `stall_patience`, and aggressive target factor via `relay_configure` only when the task warrants tuning beyond defaults.
3. **Prepare Next Isolated Leg (`relay_next_leg_spec`)**
   - Call `relay_next_leg_spec` to obtain the next leg's immutable clean-artifact snapshot, assigned aggressive target score, and scratch workspace instructions.
   - Dispatch each worker using `agents/relay-worker.md` in a fresh sandbox—never leak prior chat transcripts, failed branches, or tuning scripts.
4. **Judge & Commit (`relay_commit_leg`)**
   - Evaluate candidate artifacts strictly via the isolated evaluation command declared at `relay_init`.
   - Use `agents/stall-judge.md` on the score trajectory and edit behavior (`structural` vs. `micro_tuning`) to emit `continue`, `stall_micro_tuning`, or `stall_plateau`.
   - Call `relay_commit_leg` to promote only verified, strictly improved artifacts into the clean store (and record rejections/stalls cleanly), then wipe scratch workspaces.
5. **Monitor & Stop (`relay_status`, `relay_get_logs`, `relay_stop`)**
   - Use `relay_status` and `relay_get_logs` internally to track best score, leg history, and stall verdicts—or to answer `/relay-swarm board` / `"看进度"`.
   - Call `relay_stop` (writes `<dataDir>/stop.flag`) automatically when the target score is met, budget is exhausted, or consecutive plateaus occur, or immediately if the user says `"stop"` / `"停下来"`.
6. **Final Summary**
   - Report baseline vs. best verified score, number of legs run, key structural wins promoted, any stalls/rejections, and the clean artifact path.

## Safety & Isolation Guardrails

- Never mount prior worker chat transcripts, tuning scripts, or failed scratch directories into a new leg.
- Only promote artifacts verified by the isolated evaluation command declared at `relay_init`.
- Keep `allow_peer_chat: false` unless the user explicitly asks workers to share notes.
