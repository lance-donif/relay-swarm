# Relay Swarm

Standalone Google Antigravity (`agy`) plugin for running isolated, clean-artifact multi-agent relay swarms grounded in Paradigm's Swarm Scaling Laws.

## Prerequisites

- **Google Antigravity CLI (`agy`)**: v1.2+ (for `agy plugin validate`, `agy plugin install`, and `agy plugin list`).
- **Bun**: v1.0+ installed and available on `PATH` (used by `scripts/run-mcp.sh` and `scripts/verify-dynamic.ts`; Node.js 18+ also supported for `scripts/relay-hook.mjs`).
- **Lean 4** *(optional)*: required only to re-verify formal proofs in `formal/RelaySwarmProofs.lean`.

## Quick Start (Zero-Ceremony UX)

Invoke the plugin with a single prompt — mirroring built-in `/swarm <task>`:

```text
/relay-swarm <task>
```

No manual `init`, `config`, or `status` subcommands are required. The coordinator automatically infers the target artifact, deterministic evaluation command, and optimization direction (`min`/`max`), snapshots the baseline, dispatches isolated `relay-worker` legs, runs the independent `stall-judge`, promotes verified wins, cleans up workspaces, and summarizes results.

Optional convenience phrases:
- `/relay-swarm board` (or `"show progress"`) — inspect live status, best score, and leg telemetry.
- `/relay-swarm panel` (or `"show panel"`) — generate the standalone Swarm/Hive visual dashboard via `relay_panel`.
- `"stop"` — request a graceful stop via `relay_stop` (`<dataDir>/stop.flag`).

## Installation

From the repository root containing `plugins/relay-swarm`:

```bash
# 1. Strictly validate manifests, skill naming, and assets
agy plugin validate --strict ./plugins/relay-swarm

# 2. Install locally into your Antigravity profile
agy plugin install ./plugins/relay-swarm

# 3. Verify the plugin and its components are discovered
agy plugin list --json
```

## Included Components

- **Slash Skill**: `/relay-swarm` (`skills/relay-swarm/SKILL.md`) — zero-ceremony `/relay-swarm <task>` coordinator loop.
- **MCP Server**: `relay_swarm` (`mcp_config.json`, `scripts/run-mcp.sh`, `src/mcp-server.ts`), exposing 9 tools:
  - `relay_init` — initialize config, clear any stale `stop.flag`, reset run counters, and seed initial clean snapshot.
  - `relay_configure` — read or update runtime configuration (`allow_peer_chat`, `concurrency`, `direction`, `spawnHoldMs`, budgets, etc.).
  - `relay_status` — report current best artifact, score, Top-K count, spent/remaining budget, and total legs.
  - `relay_next_leg_spec` — materialize an isolated scratch workspace from a sampled Top-K/best snapshot with a dynamic aggressive target score.
  - `relay_commit_leg` — evaluate a candidate via `runIsolatedEval`, run stall judging, promote strictly improved clean artifacts, wipe owned scratch workspaces, and append structured logs.
  - `relay_get_logs` — return score trajectory and summary statistics from `RelayLogger`.
  - `relay_report` — generate/retrieve the Markdown run summary report (`run-report.md` via `RelayLogger`).
  - `relay_stop` — write `<dataDir>/stop.flag` so external runners and `relay_next_leg_spec` halt gracefully.
  - `relay_panel` — generate the standalone Swarm/Hive visual dashboard HTML (`<dataDir>/logs/relay-panel.html` by default; falls back to demo snapshot when empty unless `demo: false`).
- **Subagents**:
  - `relay-worker` (`agents/relay-worker.md`) — short-lived isolated worker reading only a clean artifact snapshot.
  - `stall-judge` (`agents/stall-judge.md`) — independent read-only judge outputting JSON verdicts (`continue`, `stall_micro_tuning`, `stall_plateau`), with an optional CLI-backed judge backend (`createCliJudgeBackend` in `src/judge.ts`).
- **Rule**: `rules/relay-isolation.md` — enforces read-only artifact snapshots, `allow_peer_chat: false`, isolated evaluation, and clean-wipe discipline.
- **Lifecycle Hook**: `scripts/relay-hook.sh` / `scripts/relay-hook.mjs` — zero-dependency Antigravity hook using the native decision schema:
  - `PreToolUse` returns `{"decision": "deny", "reason": "..."}` when a write/edit targets a read-only `snapshots/` directory.
  - `Stop` returns `{"decision": "continue", "reason": "..."}` if an active leg remains in `pool.json` without `stop.flag` (strictly returning `{}` when `continuationActive === true` to prevent infinite loops).
  - Pass `--legacy-decision` if a caller expects `"block"` instead of `"deny"` / `"continue"`.
  - Fails open (`{}`, exit `0`) on empty, malformed, or unrelated stdin JSON.
- **Resilience & Reporting**:
  - `pool.json.bak` automatic backup/recovery on corrupt `pool.json` (`src/artifact-store.ts`).
  - `pruneOldSnapshots(keepCount?)` to bound snapshot disk usage (`src/artifact-store.ts`).
  - `spawnHoldMs` configurable delay before spawning legs (`src/config.ts`, `src/types.ts`).
  - `run-report.md` Markdown summary generation alongside structured logs (`src/logger.ts`).
- **Formal Proofs**: `formal/RelaySwarmProofs.lean` — zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs of core safety invariants (see [`formal/README.md`](./formal/README.md)).

## Swarm / Hive Visual Panel

Zero-dependency standalone HTML dashboard styled after the Swarm/Hive view with a **pixel-art Queen Bee logo** and color-coded worker bee avatars:

- **4 Tabs**:
  - **Overview** — run goal, task progress summary, `Needs you` alert cards, thread cards, and team bee roster.
  - **Board** — searchable feed of leg dispatches, evaluation results, and promoted wins with worker filters.
  - **Members** — coordinator and worker bees with status indicators, current task, and latest post.
  - **Graph** — interactive **Hive** hexagonal layout centered on the Queen Bee with **Mentions** toggle and **playback scrubber** (play/pause, step, pacing, speed, live indicator).
- **Static Export (`relay_panel`)**: call the `relay_panel` MCP tool (or `/relay-swarm panel`) to write a self-contained HTML file to `<dataDir>/logs/relay-panel.html` (optional `outputPath`, `demo`, `title`, `goal`).
- **Live SSE Server**: stream updates live over loopback HTTP + SSE:

```bash
bun run ./scripts/open-panel.ts --data-dir <dir>
```

Pass `--demo` to preview with sample data, `--port <n>` to choose a port, or `--out <file.html>` for a one-shot static export.

## Configuration Reference

Runtime state is persisted in `${PLUGIN_DATA}` via `RELAY_SWARM_DATA_DIR` (configured in `mcp_config.json`; default `.relay-swarm`). Defaults come from `DEFAULT_CONFIG` in `src/config.ts`:

| Parameter | Default | Description |
| --- | --- | --- |
| `evalCommand` | `""` | Deterministic isolated command used to verify and score every candidate artifact. |
| `artifactPaths` | `[]` | Relative artifact file/directory paths snapshotted and evaluated each leg. |
| `direction` | `"min"` | Optimization direction (`"min"` or `"max"`). |
| `concurrency` | `4` | Number of parallel isolated relay legs (`K`). |
| `allow_peer_chat` | `false` | Disables cross-worker chat/context sharing to avoid coordination drift. |
| `backtrackProb` | `0.15` | Probability of backtracking to a non-best Top-K snapshot. |
| `topK` | `5` | Number of top clean artifacts retained in the pool. |
| `legTimeoutMs` | `120000` | Per-leg execution/evaluation timeout (ms). |
| `spawnHoldMs` | `0` | Optional hold delay before spawning a worker leg (`[0, 300000]` ms). |
| `legBudgetUsd` | `10` | Per-leg budget cap (USD). |
| `globalBudgetUsd` | `100` | Global run budget cap (USD). |
| `maxTotalLegs` | `20` | Maximum total legs allowed per run. |
| `targetAggressiveness` | `0.15` | Aggressiveness factor for dynamic target score generation. |
| `judge.enabled` | `true` | Enable independent stall judging (`createCliJudgeBackend` or heuristic). |
| `judge.minObservations` | `3` | Minimum observations before a stall verdict can fire. |
| `judge.patienceSteps` | `3` | Consecutive non-improving checkpoints before flagging a stall. |
| `judge.minImprovementEpsilon` | `0.005` | Minimum score delta counted as meaningful progress. |
| `judge.microTuneRatioThreshold` | `0.75` | Threshold for flagging `stall_micro_tuning`. |

## Verification & Smoke Tests

```bash
cd ./plugins/relay-swarm

# 1. Typecheck and unit tests
bun run typecheck
bun test

# 2. End-to-end dynamic verification harness
bun run verify:dynamic   # runs ./scripts/verify-dynamic.ts

# 3. Validate JSON manifests
python3 -m json.tool plugin.json > /dev/null
python3 -m json.tool mcp_config.json > /dev/null

# 4. Validate with Antigravity CLI
agy plugin validate --strict .

# 5. Re-check Lean 4 formal proofs (requires Lean 4 / elan)
lean formal/RelaySwarmProofs.lean
```

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the scaling-law derivation, module boundaries, data flow diagram, hook contract, and formal proof summary.
