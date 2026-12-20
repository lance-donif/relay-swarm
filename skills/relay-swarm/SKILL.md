---
name: relay-swarm
description: >-
  Run an isolated, clean-artifact multi-agent relay optimization swarm with one
  task prompt—no manual init/status steps required. Use when the user invokes
  `$relay-swarm:relay-swarm` (Codex), `/relay-swarm` (Antigravity), mentions the
  `relay-swarm` plugin, or asks to optimize an artifact using parallel isolated
  relay workers and stall-judge termination.
---

# Relay Swarm

Mirror the zero-ceremony UX of built-in `/swarm <task>`: the user gives **one task description**, and you (the coordinator) handle initialization, defaults, snapshotting, worker dispatch, stall judging, promotion, cleanup, and the final summary automatically.

## Primary User Entrypoint

- **Codex**: `$relay-swarm:relay-swarm <task>` (or select the `relay-swarm` plugin with `@relay-swarm` in the composer)
- **Antigravity**: `/relay-swarm <task>`

Do **not** ask the user to run `init`, `config`, or `status` subcommands manually.

Optional convenience phrases (never required):
- `$relay-swarm:relay-swarm board` / `/relay-swarm board` or natural phrases like `"show progress"` / `"看进度"` — call `relay_status` (and `relay_get_logs` if detailed telemetry helps) and render a compact progress board.
- `$relay-swarm:relay-swarm panel` / `/relay-swarm panel` or natural phrases like `"show panel"` / `"打开面板"` — call `relay_panel` to write a standalone Swarm/Hive visual dashboard HTML file (default `<dataDir>/logs/relay-panel.html`), or suggest `bun run ./scripts/open-panel.ts --data-dir <dir>` for the live SSE view. In Antigravity, if (and only if) the `relay-swarm` plugin's `relay_board` sidecar is installed, enabled, and running, you may also surface the one-click side-pane pill `[Relay Swarm](sidecar://relay-swarm/relay_board/)`; never emit a `sidecar://` pill when the sidecar is not running, and continue using `panelPath` on Codex/Gemini CLI and other hosts.
- `"stop"` / `"停下来"` — call `relay_stop` with a brief `reason`, wait for active legs to exit cleanly, and report the best verified artifact.

## Internal Agent-Driven Execution Loop

Call the `relay_swarm` MCP tools behind the scenes to drive the full run:

1. **Infer & Initialize (`relay_init`)**
   - Inspect the repo/workspace first to infer the target artifact path, deterministic evaluation command, and optimization direction (`min`/`max`).
   - Only ask the user a brief clarifying question if an objective evaluation command or metric **cannot** be inferred from the repository.
   - Call `relay_init` automatically to record the baseline score and create the clean read-only artifact store. **Do not override `dataDir` by default**—leaving `dataDir` omitted keeps state under the server's default `PLUGIN_DATA` directory (priority: `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`; the Codex MCP launcher derives `PLUGIN_DATA=<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm` when launched from the canonical Codex cache so MCP and bundled hooks share state. Antigravity uses `${PLUGIN_DATA}` from `mcp_config.json`), which lets the `relay_board` sidecar update automatically. Only pass a custom `dataDir` when strict isolation is required (the server atomically writes `<defaultDataDir>/active-run.json` outside `store/` so `relay_board` follows the run, and omitting `dataDir` on a later `relay_init` clears the pointer and returns to the default directory). Optionally pass `ownerConversationId` (if known) so the pointer records the coordinating conversation. `relay_init` clears `stop.flag` and active-leg state for a fresh run.
2. **Apply Sensible Defaults (`relay_configure`)**
   - Keep `allow_peer_chat: false` by default (`peerMessages` is strictly `[]` to prevent coordination drift). When explicitly set to `true`, the server broadcasts promoted best summaries and supports optional `peerMessage` delivery across legs.
   - Tune optional parameters via `relay_configure` only when the task warrants going beyond defaults:
     - `concurrency` (`K`), `judge.patienceSteps` (note: **not** `stall_patience`), `judge.backend: "heuristic" | "cli"`, `judge.enabled`, `relativeEpsilon`
     - `mode: "relay" | "fleet"` (`relay` shares promoted snapshots; `fleet` runs independent chains)
     - `evalHarnessDir`, `isolateEnv` (controls stripping credential-like env vars during evaluation), `verifySeed`, `pruneKeepCount`, `spawnHoldMs`, `targetAggressiveness`, `backtrackProb`, `topK`
   - Note local strategy differences vs upstream: default `backtrackProb: 0.15` is a local hybrid Top-K strategy (not pure greedy relay), default `targetAggressiveness: 0.15` differs from `nanoclimb`'s tiered `2%/5%/9%` targets, and Paradigm's parallel-relay advantage (`p = 0.31–0.46`) and no-peer-chat win are small-sample, statistically non-significant observations—treat them as cautious defaults, not guarantees.
3. **Prepare Next Isolated Leg (`relay_next_leg_spec`)**
   - Call `relay_next_leg_spec` (always passing `ownerConversationId` when known so multi-agent `Stop` hooks scope reminders to the owning conversation and the dashboard coordinator bee resolves accurately) to obtain the next leg's immutable clean-artifact snapshot, assigned numeric target score + `rationale`, optional `peerMessages`, and scratch workspace instructions. When calling `relay_next_leg_spec` or `relay_commit_leg`, **pass `workerConversationId`** (the subagent conversation ID returned by `invoke_subagent`) so clicking that worker's bee in the `relay_board` panel opens its real conversation. The MCP server persists the active leg to `<dataDir>/active-legs.json` (or private `active-legs.<uuid>.json`) for Stop-hook coordination.
   - Check cold-start baseline signal returned by `relay_next_leg_spec`: if `target.baselineKnown === false`, no verified baseline exists yet (`target.targetScore` is serialized as `null`), so do not treat the fallback score as a measured improvement.
   - Dispatch each worker in a fresh sandbox—never leak prior chat transcripts, failed branches, or tuning scripts. On hosts that auto-register plugin agents (Antigravity), use `agents/relay-worker.md`. Codex does not auto-register plugin `agents/`; if Codex subagents are available, give each fresh subagent only the clean snapshot path and target from `relay_next_leg_spec`; otherwise run legs sequentially in their isolated workspaces.
4. **Judge & Commit (`relay_commit_leg`)**
   - Evaluate candidate artifacts strictly via the isolated evaluation command declared at `relay_init`. Commands run through the host shell (`sh -c` on POSIX, `cmd.exe /d /s /c` on Windows with outer-quoted raw arguments—avoid POSIX-only syntax like `&&` assumptions with unescaped quotes or `/tmp` literals on Windows).
   - Call `relay_commit_leg` with `{ legId }` (and optional `workerConversationId` if not already supplied at `relay_next_leg_spec`, `costUsd`, `architectureTag`, `peerMessage`, or explicit `observations`). When `observations` is omitted or empty, the server automatically builds a `JudgeObservation` trajectory from current-run log history (preserving the initial baseline observation) and the current evaluation, runs the configured judge (`judge.backend: "heuristic" | "cli"`), and returns a non-null `judgeDecision` (`continue`, `stall_micro_tuning`, or `stall_plateau`). Single-line parameter tweaks (`<4` added+removed diff lines) are non-structural micro-tuning, so repeated stagnant tweaks produce `stall_micro_tuning`. If you supply `observations` explicitly, every record is validated and malformed input is rejected with a clear error.
   - Respect `costWarning`: `costUsd` is caller-reported (default `0`), not host-billed token metering; report wall-clock time and self-reported cost separately.
   - An invalid evaluation (non-zero exit, timeout, cancellation, tamper, or unparsable score) is recorded as `failed` with `judgeDecision: null` and is never reclassified as an `aborted` stall or promoted. Failed outcomes also do not enter auto-derived judge history.
   - Only verified, strictly improved artifacts are promoted when the judge does not call a stall; a `shouldWipe` verdict marks the leg aborted, prevents promotion, and wipes owned scratch workspaces. On Antigravity, `agents/stall-judge.md` documents the same judge criteria.
5. **Monitor & Stop (`relay_status`, `relay_get_logs`, `relay_stop`)**
   - Use `relay_status` and `relay_get_logs` internally to track best score, leg history, and stall verdicts—or to answer `$relay-swarm:relay-swarm board` / `/relay-swarm board` / `"看进度"`. If `relay_status` surfaces `plasticityWarning` (triggered when `totalLegs >= 15`), consider resetting/branching or switching architecture instead of continuing to micro-tune the same lineage.
   - Call `relay_stop` (writes `<dataDir>/stop.flag`) automatically when the target score is met, budget is exhausted, or consecutive plateaus occur, or immediately if the user says `"stop"` / `"停下来"`.
6. **Final Summary**
   - Report baseline vs. best verified score, number of legs run, key structural wins promoted, any stalls/rejections, and the clean artifact path.

## Safety & Isolation Guardrails

- Never mount prior worker chat transcripts, tuning scripts, or failed scratch directories into a new leg.
- Only promote artifacts verified by the isolated evaluation command declared at `relay_init`.
- Keep `allow_peer_chat: false` unless the user explicitly asks workers to share notes.
- Never edit the clean artifact store (`<dataDir>/store`, including `snapshots/`) directly. Materialize a leg with `relay_next_leg_spec`, edit only that workspace, and submit through `relay_commit_leg`.
- Codex currently loads this skill, the `relay_swarm` MCP server, and bundled local `PreToolUse`/`Stop` hooks. Codex reports bundled hooks as **`trustStatus: "untrusted"`** until the user explicitly reviews and trusts them in `/hooks` or Settings > Hooks / Review hooks—never assume untrusted hooks are actively blocking writes or stops. `agents/` and `rules/` are **not** auto-loaded by Codex, so the coordinator must enforce these guardrails itself.

## Scaling Reference for Coordinators

- When planning worker width `K` or budgets, avoiding goal lock-in / deceptive landscapes, or checking clean-artifact handoff discipline, read [`references/swarm-scaling.md`](references/swarm-scaling.md) (path relative to this `SKILL.md`).
- Treat it as design guidance only: `targetAggressiveness`, `backtrackProb`/`topK`, and `HeuristicStallJudge` are local hybrid/experimental strategies, not a verified reproduction of `nanoclimb` or the Paradigm article; this skill and MCP path do not provide nanoclimb's real-time Two-Gate Referee, mid-leg promotion, or full credential isolation.

## Codex Hook Behavior (Do Not Fight It)

- Once trusted, the Codex `PreToolUse` hook denies write-like tools targeting `<dataDir>/store` (including snapshot files and `store/snapshots/...`). This covers `apply_patch`, shell/Bash write-style commands, redirections, nested shells, PowerShell write commands, and write-like MCP tools; read-only tools and workspace writes are allowed. If denied, do not bypass the block—use the clean workspace and `relay_commit_leg`.
- The Codex `Stop` hook returns `{"decision":"block","reason":"..."}` while an active leg exists in `<dataDir>/active-legs.json` and no `<dataDir>/stop.flag` is set. When this happens, call `relay_commit_leg` for the active leg or call `relay_stop`; do not discard the leg silently.
- The hook returns `{}` when `stop_hook_active` is true (Codex's anti-loop protection), when there is no active leg, or when `relay_stop` wrote `stop.flag`. Unknown or malformed hook input fails open with diagnostics; the hooks are a guardrail, not a replacement for the workflow above.
