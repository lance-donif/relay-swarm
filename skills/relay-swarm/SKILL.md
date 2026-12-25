---
name: relay-swarm
description: >-
  Use when invoking $relay-swarm:relay-swarm or /relay-swarm to optimize an
  artifact with isolated parallel relay workers and stall-judge gating.
metadata:
  author: Lance
  version: "0.1.0"
  tags:
    - swarm
    - relay
    - optimization
    - multi-agent
    - mcp
---

# Relay Swarm

## Purpose

Run an isolated, clean-artifact multi-agent relay optimization swarm from a single task prompt. You (the coordinator) handle initialization, baseline snapshotting, worker dispatch, objective evaluation, stall judging, promotion, cleanup, and final reporting automatically—never asking the user to run manual `init`, `config`, or `status` steps.

## Prerequisites

- **Runtime**: Node.js `>= 22.6.0` (`>= 23.6.0` for flag-free TypeScript execution).
- **Host MCP server**: The `relay_swarm` stdio MCP server registered via the plugin (`mcp_config.json` on Antigravity, `.mcp.json` on Codex).
- **Evaluation command**: A deterministic command in the target workspace that prints a numeric score (e.g., `SCORE=42.5` or `{"score": 42.5}`).

## Instructions

### Entrypoints & Convenience Phrases

- **Codex**: `$relay-swarm:relay-swarm <task>` (or `@relay-swarm` in the composer)
- **Antigravity**: `/relay-swarm <task>`
- **Progress board** (`board`, `"show progress"`, `"看进度"`): call `relay_status` (and `relay_get_logs` when detail helps) and render a compact board.
- **Visual panel** (`panel`, `"show panel"`, `"打开面板"`): call `relay_panel` to write `<dataDir>/logs/relay-panel.html`, or suggest `node ./scripts/open-panel.ts --data-dir <dir>` for the live SSE view. On Antigravity, surface `[Relay Swarm](sidecar://relay-swarm/relay_board/)` only when the `relay_board` sidecar is installed, enabled, and running; on Codex/Gemini CLI, report `panelPath`.
- **Stop** (`"stop"`, `"停下来"`): call `relay_stop` with a brief `reason`, wait for active legs to exit cleanly, and report the best verified artifact.

### Agent-Driven Execution Loop

Call the `relay_swarm` MCP tools behind the scenes to drive the full run:

1. **Infer & Initialize (`relay_init`)**
   - Inspect the workspace to infer `artifactPaths`, a deterministic `evalCommand`, and `direction` (`min` or `max`). Ask one brief clarifying question only if no objective metric can be inferred.
   - Call `relay_init` to record the baseline score and create the read-only artifact store. Omit `dataDir` by default so state stays in the host `PLUGIN_DATA` directory (`RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`) and the `relay_board` sidecar updates automatically. Only pass a custom `dataDir` when strict isolation is required (`active-run.json` points the sidecar at it, and omitting `dataDir` on a later `relay_init` clears the pointer). Pass `ownerConversationId` when known.
2. **Apply Sensible Defaults (`relay_configure`)**
   - Keep `allow_peer_chat: false` by default (`peerMessages` is `[]` to prevent drift). Enable it only when the user explicitly asks workers to share notes.
   - Tune optional parameters only when needed: `concurrency` (`K`), `judge.patienceSteps` (not `stall_patience`), `judge.backend` (`"heuristic" | "cli"`), `judge.enabled`, `relativeEpsilon`, `mode` (`"relay" | "fleet"`), `evalHarnessDir`, `isolateEnv`, `verifySeed`, `pruneKeepCount`, `spawnHoldMs`, `targetAggressiveness`, `backtrackProb`, `topK`.
3. **Prepare Next Isolated Leg (`relay_next_leg_spec`)**
   - Call `relay_next_leg_spec` (passing `ownerConversationId` and `workerConversationId` when known) to materialize an immutable clean snapshot, numeric target score, and scratch workspace.
   - If `target.baselineKnown === false` (`target.targetScore === null`), do not treat the fallback score as a measured improvement.
   - Dispatch each worker in a fresh sandbox—never pass prior transcripts, failed branches, or tuning scripts. Use `agents/relay-worker.md` on Antigravity; on Codex, pass only the clean snapshot path and target to each fresh subagent (or run legs sequentially).
4. **Judge & Commit (`relay_commit_leg`)**
   - Candidate artifacts are scored strictly by `evalCommand` via the host shell (`sh -c` on POSIX, `cmd.exe /d /s /c` on Windows—avoid POSIX-only syntax on Windows).
   - Call `relay_commit_leg` with `{ legId }` (plus optional `workerConversationId`, `costUsd`, `architectureTag`, `peerMessage`, or validated `observations`). When `observations` is omitted, the server derives the trajectory from current-run logs and returns a non-null `judgeDecision` (`continue`, `stall_micro_tuning`, or `stall_plateau`). Single-line parameter tweaks (`<4` diff lines) count as non-structural micro-tuning.
   - Invalid evaluations (non-zero exit, timeout, cancellation, tamper, or unparsable score) record as `failed` with `judgeDecision: null` and are never promoted or fed into judge history.
   - Promote only verified, strictly improved artifacts when the judge does not call a stall; `shouldWipe` aborts the leg and wipes its scratch workspace.
5. **Monitor & Stop (`relay_status`, `relay_get_logs`, `relay_stop`)**
   - Track best score, leg history, and stall verdicts with `relay_status` and `relay_get_logs`. If `plasticityWarning` appears (`totalLegs >= 15`), branch or switch architecture rather than micro-tuning the same lineage.
   - Call `relay_stop` (writes `<dataDir>/stop.flag`) automatically on target hit, budget exhaustion, consecutive plateaus, or user stop request.
6. **Final Summary**
   - Report baseline vs. best verified score, legs run, structural wins promoted, stalls/rejections, clean artifact path, and wall-clock time separately from caller-reported `costUsd`.

### Safety & Isolation Guardrails

- Never edit `<dataDir>/store` (including `snapshots/` and `pool.json`) directly. Materialize a leg via `relay_next_leg_spec`, edit only that scratch workspace, and submit through `relay_commit_leg`.
- Never mount prior worker transcripts, tuning scripts, or failed scratch directories into a new leg.
- Read [`references/swarm-scaling.md`](references/swarm-scaling.md) for coordinator guidance on width `K`, budgets, deceptive landscapes, and clean-artifact handoffs.
- **Codex Hook Behavior**: Once trusted in `/hooks`, `PreToolUse` denies writes targeting `<dataDir>/store` (do not bypass it), and `Stop` returns `{"decision":"block"}` while an active leg exists without `stop.flag` (commit via `relay_commit_leg` or call `relay_stop`). Hooks return `{}` when `stop_hook_active` is true and fail open on malformed input.

## Examples

### Run an Optimization Swarm

```text
/relay-swarm Reduce latency of src/router.ts below 2ms using `npm run bench`
```

```text
$relay-swarm:relay-swarm Maximize pass rate in eval/score.py
```

### Coordinator MCP Call Sequence

```json
// 1. Initialize baseline and clean artifact store
{"tool": "relay_init", "arguments": {"workspaceDir": ".", "artifactPaths": ["src/router.ts"], "evalCommand": "node scripts/bench.mjs", "direction": "min"}}

// 2. Materialize an isolated leg
{"tool": "relay_next_leg_spec", "arguments": {"workerId": 0}}

// 3. Evaluate, judge, and conditionally promote
{"tool": "relay_commit_leg", "arguments": {"legId": "<legId>", "costUsd": 0.12}}
```

### Open the Live Dashboard Locally

```bash
node ./scripts/open-panel.ts --data-dir ~/.relay-swarm
```

## Limitations

- **Heuristic stall judge**: Default `HeuristicStallJudge` uses score deltas and diff line counts (`<4` lines = non-structural); it does not perform semantic code review and differs from upstream `nanoclimb`'s real-time Two-Gate Referee.
- **Local defaults are experimental**: `backtrackProb: 0.15` and `targetAggressiveness: 0.15` are local hybrid defaults, not guaranteed universal optima; no mid-leg promotion or host-isolated evaluator IPC is provided on the MCP path.
- **Self-reported cost**: `costUsd` defaults to `0` and is caller-reported, not host-billed token metering.
- **Codex host differences**: Codex does not auto-load `agents/` or `rules/`, and bundled hooks start as `trustStatus: "untrusted"` until the user reviews and trusts them in `/hooks`.

## Troubleshooting

- **Error**: `PreToolUse` denies a file write or shell command targeting `<dataDir>/store`.
  - **Cause**: The clean artifact store and snapshots are strictly read-only to tools.
  - **Solution**: Call `relay_next_leg_spec` to get an isolated scratch workspace, edit only inside that workspace, and commit via `relay_commit_leg`.
- **Error**: `Stop` hook blocks turn exit with an active-leg reminder.
  - **Cause**: `<dataDir>/active-legs.json` still lists an uncommitted leg and `<dataDir>/stop.flag` is absent.
  - **Solution**: Finish the leg with `relay_commit_leg` or end the run explicitly with `relay_stop`.
- **Error**: Leg finishes as `failed` with `judgeDecision: null`.
  - **Cause**: `evalCommand` exited non-zero, timed out, failed harness integrity checks, or printed no parsable numeric score.
  - **Solution**: Verify `evalCommand` runs cleanly in the host shell (avoid POSIX-only syntax on Windows) and outputs `SCORE=<number>` or `{"score": <number>}`.
- **Error**: `relay_board` sidecar does not reflect a custom `dataDir`.
  - **Cause**: `relay_init` was bypassed or `active-run.json` points elsewhere.
  - **Solution**: Omit `dataDir` on `relay_init` to use the default `PLUGIN_DATA` directory, or re-run `relay_init` so `<defaultDataDir>/active-run.json` updates atomically.
