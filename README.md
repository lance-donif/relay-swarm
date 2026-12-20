# Relay Swarm

Multi-host plugin for Google Antigravity (`agy`), Codex, and Gemini CLI, running isolated, clean-artifact multi-agent relay swarms inspired by Paradigm's Swarm Scaling Laws.

## Install from GitHub (For Agents & Humans)

Repository URL: `https://github.com/lance-donif/relay-swarm`

### Prerequisites

- **Google Antigravity (`agy`)**: `Node.js >= 22.6` (`>= 23.6` recommended so the `relay_board` sidecar and `scripts/build-agy-plugin.ts` execute `.ts` directly without flags; no `bash` required), `git`, and `agy` CLI. `Bun >= 1.0` is optional (for running tests or `bun run build:agy`).
- **Codex**: `Bun >= 1.0` on `PATH` (required by `.mcp.json` and Codex hooks; `Node.js >= 22.6` is supported for direct-entry tests), `git`, and `codex` CLI or Desktop App.
- **Gemini CLI**: `bash` (runs `scripts/run-mcp.sh`), `Bun >= 1.0` or `Node.js >= 22.6`, `git`, and Gemini CLI.
- **Lean 4** *(optional)*: required only to re-verify formal proofs in `formal/RelaySwarmProofs.lean`.

### If you are Antigravity (`agy`) — Recommended Pure Staging Install

> **Why clone + stage instead of direct URL install?** `agy plugin validate` (v1.5.25) accepts local directories, `.zip` archives, and GitHub URLs, but direct `agy plugin install <github-url>` was not confirmed on v1.5.25 and `dist/` is gitignored. Clone the repo, build the clean 29-file staging bundle (fixed output: `dist/agy-plugin/relay-swarm`; no `--out` flag), validate strictly, and install that directory.

**POSIX shell (`bash` / `zsh`):**

```bash
git clone https://github.com/lance-donif/relay-swarm.git && \
cd relay-swarm && \
(bun run build:agy || node ./scripts/build-agy-plugin.ts) && \
agy plugin validate --strict dist/agy-plugin/relay-swarm && \
agy plugin install dist/agy-plugin/relay-swarm && \
agy plugin list --json
```

**Windows PowerShell 5.1 (no `&&`):**

```powershell
git clone https://github.com/lance-donif/relay-swarm.git
if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
Set-Location relay-swarm
if (Get-Command bun -ErrorAction SilentlyContinue) { bun run build:agy } else { node ./scripts/build-agy-plugin.ts }
if ($LASTEXITCODE -ne 0) { throw "build-agy-plugin failed" }
agy plugin validate --strict dist/agy-plugin/relay-swarm
if ($LASTEXITCODE -ne 0) { throw "strict validation failed" }
agy plugin install dist/agy-plugin/relay-swarm
if ($LASTEXITCODE -ne 0) { throw "plugin install failed" }
agy plugin list --json
```

- **Sidecar health check**: inspect `<appData>/sidecar_data/relay-swarm/relay_board/logs/sidecar.log` (on Windows: `%USERPROFILE%\.gemini\antigravity\sidecar_data\relay-swarm\relay_board\logs\sidecar.log`) for `[sidecar] listening on 127.0.0.1:<port>` with no errors.
- **Node-only build verified**: `node ./scripts/build-agy-plugin.ts` runs flag-free on `Node.js >= 23.6` (verified on `v24.15.0`) and always writes to `dist/agy-plugin/relay-swarm`.
- **Fallback (repo root)**: running non-strict `agy plugin validate .` / `agy plugin install .` loads the plugin, **but** pulls in `tests/`, `formal/`, `docs/`, `.mcp.json`, `commands/`, and `hooks/hooks.json`, producing 3 cross-host warnings (`--strict` exits `1`).
- **Windows upgrade / reinstall lock caveat**: if `relay-swarm` is already installed and running, overwriting it in place can fail with `Access is denied` / file-in-use locks. Fully quit Antigravity Desktop App first, run `agy plugin install dist/agy-plugin/relay-swarm`, reopen the App, and re-enable the plugin in the Plugins panel if needed.

### If you are Codex

- Do **not** use a single-file `raw.githubusercontent.com` URL, and do **not** use `--sparse .agents/plugins` (because `.agents/plugins/marketplace.json` points `source.path` at `"./"`, the full repository root).
- **CLI (GitHub source)**: run `codex plugin --help` first because Codex CLI versions differ between `codex plugin install relay-swarm --source relay-swarm` and `codex plugin add relay-swarm@relay-swarm`.

```bash
codex plugin --help
codex plugin marketplace add lance-donif/relay-swarm
# Or full Git URL with explicit ref:
# codex plugin marketplace add https://github.com/lance-donif/relay-swarm.git --ref main

# Use whichever subcommand your CLI's `codex plugin --help` shows:
codex plugin add relay-swarm@relay-swarm --json
# Or:
# codex plugin install relay-swarm --source relay-swarm

codex plugin list --json
```

- **Desktop App**: open **Plugins** → **`+ Add More...` / `Add Marketplace`** → paste `https://github.com/lance-donif/relay-swarm`, then enable `relay-swarm`.
- **Local clone fallback** (if your CLI version does not accept a GitHub URL directly):

```bash
git clone https://github.com/lance-donif/relay-swarm.git
cd relay-swarm
codex plugin marketplace add . --json
codex plugin list --available --json
codex plugin add relay-swarm@relay-swarm --json
codex plugin list --json
```

- **Mandatory hook-trust notice**: Codex loads bundled plugin hooks as `trustStatus: "untrusted"`. The user **must** review and trust them in `/hooks` or **Settings > Hooks / Review hooks** before `PreToolUse` / `Stop` guardrails enforce anything. Codex does **not** auto-load `agents/` or `rules/`.

### If you are Gemini CLI

Use the root `gemini-extension.json` extension manifest (loads `CONTEXT.md`, `commands/relay-swarm/*.toml`, and `mcpServers.relay_swarm` via `scripts/run-mcp.sh`), and optionally configure `RELAY_SWARM_DATA_DIR` to isolate persistent state (`~/.relay-swarm` when unset).

## Quick Start (Zero-Ceremony UX)

Invoke the plugin with one task prompt:

- **Codex**: `$relay-swarm:relay-swarm <task>` (explicit skill; or select the `relay-swarm` plugin with `@relay-swarm` in the composer)
- **Google Antigravity**: `/relay-swarm <task>`

No manual `init`, `config`, or `status` subcommands are required. The coordinator automatically infers the target artifact, deterministic evaluation command, and optimization direction (`min`/`max`), snapshots the baseline, prepares isolated legs, runs stall judging, promotes verified wins, cleans up workspaces, and summarizes results.

Optional convenience phrases:
- `$relay-swarm:relay-swarm board` / `/relay-swarm board` (or `"show progress"`) — inspect live status, best score, and leg telemetry.
- `$relay-swarm:relay-swarm panel` / `/relay-swarm panel` (or `"show panel"`) — generate the standalone Swarm/Hive visual dashboard via `relay_panel`.
- `"stop"` — request a graceful stop via `relay_stop` (`<dataDir>/stop.flag`).

## Installation

The repository root is the plugin root for both hosts. The root `plugin.json` remains the Antigravity manifest; Codex uses the thin `.codex-plugin/plugin.json` adapter.

### Google Antigravity

Always build and install the clean staging bundle (see **Install from GitHub** above for PowerShell 5.1, Windows reinstall lock, and non-strict repo-root fallback notes):

```bash
# 1. Build clean 29-file staging bundle (outputs to dist/agy-plugin/relay-swarm)
bun run build:agy
# Bun-free alternative (Node.js >= 23.6):
# node ./scripts/build-agy-plugin.ts

# 2. Strictly validate manifests, sidecar, skill naming, links, and assets
agy plugin validate --strict dist/agy-plugin/relay-swarm

# 3. Install the clean staging bundle into your Antigravity profile
agy plugin install dist/agy-plugin/relay-swarm

# 4. Verify the plugin and its components are discovered
agy plugin list --json
```

### Codex (Skills + MCP + Hooks)

```bash
# 1. Register this repository (or a lean staging copy) as a local Codex marketplace
codex plugin marketplace add . --json

# 2. Confirm marketplace discovery and install the plugin
codex plugin list --available --json
codex plugin add relay-swarm@relay-swarm --json

# 3. Confirm the installed and enabled plugin
codex plugin list --json
```

Start a new Codex chat, then invoke `$relay-swarm:relay-swarm <task>` (the plugin-namespaced skill name shown by Codex), or mention `@relay-swarm` in the composer and describe the task.

After installation, **review and trust the plugin hooks** before expecting them to enforce anything:
- Codex exposes plugin hooks in `/hooks` or Settings > Hooks / Review hooks. Hooks are untrusted until reviewed and trusted by the user.
- Review `hooks/hooks.json`, `scripts/codex-hook.mjs`, and `scripts/codex-hook-core.mjs` before trusting them.
- Plugin lifecycle hooks are supported here through **local/manual installation** only. Public/curated plugin catalogs have submission and execution restrictions for bundled lifecycle hooks; do not assume a public catalog install grants or bypasses hook trust.

**Lean staging note:** For isolated validation, copy the repo to a temporary staging directory excluding `.git` and `node_modules`, then run `codex plugin marketplace add <staging-dir>`. The copy retains `docs/references/` and `skills/relay-swarm/references/`; do not delete the original `node_modules` to make the copy.

**Codex launcher and data directory:** Plugin hooks receive `PLUGIN_ROOT` and `PLUGIN_DATA`, but the compatibility `.mcp.json` launcher does not receive `PLUGIN_DATA` automatically. Therefore:
- `.mcp.json` launches `bun run ./scripts/codex-mcp.mjs` with `cwd: "."`.
- When `RELAY_SWARM_DATA_DIR` and `PLUGIN_DATA` are both unset, `scripts/codex-mcp.mjs` detects the canonical installed cache layout `<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>` and derives `PLUGIN_DATA=<CODEX_HOME>/plugins/data/<plugin>-<marketplace>` (for this plugin: `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm`). MCP and the bundled Codex hooks then share `<dataDir>/active-legs.json` and `<dataDir>/stop.flag`.
- Outside the canonical cache layout, explicit `RELAY_SWARM_DATA_DIR` or `PLUGIN_DATA` should be supplied; otherwise MCP falls back to `~/.relay-swarm`.
- State priority is always `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`.
- Bun must be available on `PATH` for both the MCP launcher and Codex hook commands; there is no shell-based Node fallback. Node.js direct-entry support is still covered by tests.

To isolate Codex state explicitly before launching Codex:

```powershell
$env:RELAY_SWARM_DATA_DIR = "$env:USERPROFILE\.relay-swarm-codex"
codex
```

## Included Components

- **Shared Skill** (`skills/relay-swarm/SKILL.md`): `$relay-swarm:relay-swarm` on Codex / `/relay-swarm` on Antigravity — zero-ceremony coordinator loop.
- **MCP Server** (`src/mcp-server.ts`): `relay_swarm` exposes 9 tools:
  - `relay_init` — initialize config, clear stale `stop.flag`, clear active-leg state, reset run counters, and seed the initial clean snapshot.
  - `relay_configure` — read or update runtime configuration (`allow_peer_chat`, `concurrency`, `direction`, `spawnHoldMs`, budgets, etc.).
  - `relay_status` — report best artifact, score, Top-K count, spent/remaining budget, active legs, stop state, and total legs.
  - `relay_next_leg_spec` — materialize an isolated scratch workspace, persist its active-leg state for Stop hooks, and return a dynamic target.
  - `relay_commit_leg` — evaluate via `runIsolatedEval`, run `HeuristicStallJudge` (auto-derived valid observations when `observations` is omitted/empty, or strictly validated explicit observations), return `judgeDecision` for normal commits, promote strictly improved clean artifacts unless stalled, wipe owned workspaces, and append structured logs.
  - `relay_get_logs` — return score trajectory and summary statistics.
  - `relay_report` — generate/retrieve the Markdown run summary (`run-report.md`).
  - `relay_stop` — write `<dataDir>/stop.flag` and share stop state with Codex Stop hooks.
  - `relay_panel` — generate the standalone Swarm/Hive HTML dashboard.
- **Antigravity Lifecycle Hook** (`hooks.json`, `scripts/relay-hook.mjs`; legacy shell wrapper `scripts/relay-hook.sh` retained for compatibility): zero-dependency native Antigravity hook, independent of the Codex adapter:
  - Root `hooks.json` invokes `node ./scripts/relay-hook.mjs --event <pre-tool-use|stop>` (bash-free on Windows `cmd /c` and POSIX `sh -c`).
  - `PreToolUse` handles AGY `toolCall.{name,args}` (plus legacy `toolName`/`toolInput`) and returns `{"decision":"deny","reason":"..."}` for write/edit/shell/MCP tools targeting `<dataDir>/store/` (`snapshots/`, `pool.json(.bak)`).
  - `Stop` returns `{"decision":"continue","reason":"..."}` if active-leg markers (or fallback `store/pool.json` / `pool.json`) report an active leg without `stop.flag`; `continuationActive === true` or non-`NO_TOOL_CALL` `terminationReason` returns `{}` to prevent loops.
  - `--legacy-decision` emits `"block"` instead of `"deny"` / `"continue"`; malformed input fails open with `{}` and exit 0.
- **Codex Lifecycle Hooks** (`hooks/hooks.json`, `scripts/codex-hook.mjs`, `scripts/codex-hook-core.mjs`):
  - Declared by `.codex-plugin/plugin.json` via `"hooks": "./hooks/hooks.json"`. The hook file uses `PreToolUse` and `Stop` command handlers; `commandWindows` uses `%PLUGIN_ROOT%`, POSIX `command` uses `${PLUGIN_ROOT}` (injected by Codex), and there is no `bash`/`sh` dependency.
  - `PreToolUse` returns Codex wire output `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}`, or `{}` when allowed. It protects `<dataDir>/store` (all snapshots and pool state) from `apply_patch`, shell/Bash/`exec_command` writes, redirections, moves, copies, deletes, nested shells, PowerShell write commands, and write-like MCP tools. Paths are normalized for Windows backslashes/casing, relative `cwd`, `..`, `file:` URIs, and symlink/junction escapes. Read-only tools and writes to `<dataDir>/workspaces/...` or elsewhere outside `store/` are allowed.
  - `Stop` returns `{"decision":"block","reason":"..."}` while `<dataDir>/active-legs.json` contains an active leg, no `<dataDir>/stop.flag` exists, and `stop_hook_active` is false. It returns `{}` for `stop_hook_active: true` (anti-loop), no active leg, or after `relay_stop`.
  - Unknown events, malformed JSON, malformed `tool_input`, unreadable state, and unexpected exceptions fail open with `{}` on stdout, exit 0, and a diagnostic on stderr.
  - Codex hooks are local/manual-install features and require user review/trust; Codex does not auto-load `agents/` or `rules/`.
- **Antigravity Subagents** (not auto-registered by Codex):
  - `relay-worker` (`agents/relay-worker.md`) — short-lived isolated worker reading only a clean artifact snapshot.
  - `stall-judge` (`agents/stall-judge.md`) — independent read-only judge outputting JSON verdicts.
- **Antigravity Rule** (not auto-loaded by Codex): `rules/AGENTS.md` — frontmatter-free rule enforcing read-only snapshots, `allow_peer_chat: false`, isolated evaluation, and clean-wipe discipline.
- **AGY Staging Build**: `bun run build:agy` (`scripts/build-agy-plugin.ts`) builds a clean, self-contained bundle at `dist/agy-plugin/relay-swarm/` for `agy plugin validate --strict` and `agy plugin install`.
- **Resilience & Reporting**: `pool.json.bak` recovery (`src/artifact-store.ts`), `pruneOldSnapshots`, configurable `spawnHoldMs`, and Markdown run reports (`src/logger.ts`).
- **Formal Proofs**: `formal/RelaySwarmProofs.lean` — zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs (see repo file `formal/README.md`).
- **Codex Adapter details**:
  - `.codex-plugin/plugin.json` — Codex compatibility manifest with identity, author/homepage/repository/license, `skills`, `mcpServers`, `hooks`, and `interface` metadata. It is selected after Codex ignores the Antigravity-schema root `plugin.json`.
  - `.agents/plugins/marketplace.json` — repo-level local Codex marketplace pointing at `./`.
  - `.mcp.json` — cross-platform Bun stdio launcher (`bun run ./scripts/codex-mcp.mjs`, `cwd: "."`) forwarding optional `RELAY_SWARM_DATA_DIR` and `PLUGIN_DATA` names.
  - `hooks/hooks.json` — Codex wire-ready hook declarations with `commandWindows` for native Windows `cmd.exe` execution.
  - `src/evaluator.ts` — `TMPDIR` or `os.tmpdir()` (never hard-coded `/tmp`); POSIX uses `sh -c` with a detached process group; Windows uses `cmd.exe /d /s /c` with outer-quoted raw arguments (keep `evalCommand` Windows-shell-safe without unescaped inner quotes or POSIX-only paths). Timeout/cancellation asynchronously terminates the full process tree (`taskkill /PID <pid> /T /F` with retries/PID verification and direct-kill fallback on Windows; SIGTERM then SIGKILL on POSIX) and does not resolve until cleanup completes. `runIsolatedEval` accepts `AbortSignal`, and Scheduler passes its per-leg signal through.
  - `src/mcp-server.ts` vs `src/scheduler.ts`: the MCP server drives agent-coordinated legs (tracking `ownerConversationId` in active-leg markers, preserving the initial baseline observation in `buildAutoJudgeObservations`, maintaining the `allow_peer_chat` broadcast/`peerMessage` queue, surfacing `baselineKnown: false` on cold start, `costWarning` for caller-reported `costUsd`, and `plasticityWarning` when `totalLegs >= 15`); `RelaySwarmScheduler` drives programmatic parallel worker loops (`mode: "relay" | "fleet"`, `spawnHoldMs`, budget/leg-count guardrails, and per-leg `AbortSignal`).
  - `relay_commit_leg` treats invalid evaluations (non-zero exit, timeout, cancellation, tamper, unparsable score) as `failed` with `judgeDecision: null`; failure state takes precedence over any wipe/abort flag and such legs never pollute auto-judge history. Changes below 4 diff lines (`+1/-1` etc.) are non-structural micro-tuning; repeated single-line tuning with stagnant score produces `stall_micro_tuning`.

## Swarm / Hive Visual Panel

Zero-dependency standalone HTML dashboard with a pixel-art Queen Bee logo and color-coded worker avatars:

- **Tabs**: Overview, Board, Members, Graph (Hive playback, search, filters).
- **Static Export (`relay_panel`)**: writes to `<dataDir>/logs/relay-panel.html` by default; optional `outputPath`, `title`, `goal`.
- **Live SSE Server**: `bun run ./scripts/open-panel.ts --data-dir <dir>` (`--port <n>`, `--out <file.html>`).

## Configuration Reference

Runtime state is persisted under the resolved Codex data directory (`RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > canonical-cache derived `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm` > `~/.relay-swarm`) or `${PLUGIN_DATA}` for Antigravity. Defaults come from `DEFAULT_CONFIG` in `src/config.ts`:

| Parameter | Default | Description |
| --- | --- | --- |
| `evalCommand` | `""` | Deterministic isolated command used to verify and score every candidate artifact. |
| `artifactPaths` | `[]` | Relative artifact file/directory paths snapshotted and evaluated each leg. |
| `direction` | `"min"` | Optimization direction (`"min"` or `"max"`). |
| `concurrency` | `4` | Number of parallel isolated relay legs (`K`). |
| `allow_peer_chat` | `false` | When `false`, `peerMessages` is strictly `[]`. When `true`, broadcasts promoted best summaries and supports optional `peerMessage` delivery across legs. |
| `backtrackProb` | `0.15` | Probability of backtracking to a non-best Top-K snapshot (local hybrid strategy, not pure greedy relay). |
| `topK` | `5` | Number of top clean artifacts retained in the pool. |
| `legTimeoutMs` | `120000` | Per-leg execution/evaluation timeout (ms). |
| `spawnHoldMs` | `0` | Optional hold delay before spawning workers `> 0` (`[0, 300000]` ms). |
| `legBudgetUsd` | `10` | Per-leg budget cap (USD; caller-reported `costUsd` defaults to `0`, see `costWarning`). |
| `globalBudgetUsd` | `100` | Global run budget cap (USD; caller-reported, not host-billed metering). |
| `maxTotalLegs` | `20` | Maximum total legs allowed per run (`plasticityWarning` surfaces at `totalLegs >= 15`). |
| `targetAggressiveness` | `0.15` | Local aggressiveness factor for dynamic target score generation + `rationale` (differs from `nanoclimb`'s tiered `2%/5%/9%` targets). |
| `judge.enabled` | `true` | Enable independent stall judging (`judge.backend`: `"heuristic"` default or `"cli"` via `createCliJudgeBackend`). Normal valid commits return `judgeDecision`; invalid evaluations return `null`. |
| `judge.minObservations` | `3` | Minimum observations before a stall verdict can fire. |
| `judge.patienceSteps` | `3` | Consecutive non-improving checkpoints before flagging a stall (there is no `stall_patience` key). |
| `judge.minImprovementEpsilon` | `0.005` | Minimum score delta counted as meaningful progress. |
| `judge.microTuneRatioThreshold` | `0.75` | Threshold for flagging `stall_micro_tuning`. |

Optional advanced config fields (when supported/passed in config): `mode` (`"relay" | "fleet"`), `judge.backend` (`"heuristic" | "cli"`), `relativeEpsilon`, `evalHarnessDir`, `isolateEnv`, `verifySeed`, `pruneKeepCount`, `theoreticalOptimum`, and `seed`. Per-call `relay_next_leg_spec` also accepts optional `ownerConversationId` so multi-agent `Stop` hooks isolate active legs per conversation.

## Knowledge & References

These sources are design references and sources of inspiration, not evidence that `relay-swarm` reproduces `nanoclimb`, the Paradigm experiments, or their benchmark numbers. The strategies implemented here—including deterministic target profiles via `targetAggressiveness` (`0.15` vs `nanoclimb`'s tiered `2%/5%/9%`), Top-K backtracking via `backtrackProb`/`topK` (`0.15` vs pure greedy relay), and the default `HeuristicStallJudge`—are local hybrid/experimental choices. Paradigm also notes that the 4-relay parallel advantage (`p = 0.31–0.46`) and no-peer-chat advantage came from small samples and were statistically non-significant. See the notes for exact capabilities and limitations.

- [Paradigm — Swarm Scaling Laws](https://www.paradigm.xyz/writing/swarm-scaling-laws) — original article on solos, fleets, swarms, relays, and the swarm cost scaling model.
- Reading notes (repo): `docs/references/swarm-scaling-laws.md` — key findings, scaling-law formula terminology, Appendix A closed forms, Nelson tapering/crowding-out, applicability boundaries, and statistical caveats.
- [`nanoclimb` on GitHub](https://github.com/paradigmxyz/nanoclimb) (source-reading notes in repo: `docs/references/nanoclimb.md`) — standalone Rust optimization runner, clean-leg isolation, Two-Gate Referee, tiered numeric targets, and current `relay-swarm` capability boundaries.
- [Coordinator reference: `skills/relay-swarm/references/swarm-scaling.md`](./skills/relay-swarm/references/swarm-scaling.md) — operating principles for width/budget planning, avoiding goal lock-in, and clean-artifact handoff.
- Knowledge index (repo): `docs/references/README.md` — index and reading conventions for these references.

## Verification & Smoke Tests

```bash
# Run from the repository root

# 1. Static typecheck and Codex adapter/hook tests
bun run typecheck
bun test tests/codex-plugin.test.ts --timeout=30000
bun test tests/codex-hooks.test.ts --timeout=30000

# 2. Full cross-platform-capable suite (native Windows needs a larger per-test timeout)
bun test --timeout=30000

# 3. End-to-end dynamic verification harness (POSIX bash/sh required)
bun run verify:dynamic

# 4. Build and validate clean AGY staging bundle
bun run build:agy
agy plugin validate --strict dist/agy-plugin/relay-swarm

# 5. Re-check Lean 4 formal proofs (requires Lean 4 / elan)
lean formal/RelaySwarmProofs.lean
```

`tests/codex-plugin.test.ts` covers Codex manifest/marketplace JSON contracts, manifest/reference identity, data-directory precedence, Bun and required Node direct entrypoints, native shell launch specs, OS temp base, MCP initialize/list/call, the Windows `relay_init -> relay_next_leg_spec -> relay_commit_leg` promotion chain with a non-null default `judgeDecision`, single-line micro-tuning stall detection, consecutive failed/timed-out state priority, Scheduler cancellation propagation, timeout/cancellation, and descendant tree cleanup with `try/finally` guards. `tests/codex-hooks.test.ts` covers Codex hook manifest/handler contracts, `commandWindows` raw `cmd.exe` execution, `apply_patch`/shell/MCP write protection, Windows/relative/traversal/URI/symlink paths, Stop active-leg/stop-flag/`stop_hook_active` behavior, shared MCP lifecycle state, malformed-input fail-open diagnostics, Antigravity hook regression, and PBT/state-model invariants (replayable seed `0x5eeda11` = `99539473`).

### Verification Status

The commands above are verification guidance, not a record of completed checks. Results depend on host and tool versions; run them in the target environment before release.

For an isolated Codex discovery/install smoke test in PowerShell, using a lean staging copy when `node_modules` is large:

```powershell
$root = Join-Path ([IO.Path]::GetTempPath()) ("relay-codex-smoke-" + [guid]::NewGuid().ToString("N"))
$codexHome = Join-Path $root "codex-home"
$staging = Join-Path $root "plugin-source"
New-Item -ItemType Directory -Force -Path $codexHome, $staging | Out-Null
Get-ChildItem -Force | Where-Object { $_.Name -notin @(".git", "node_modules", ".relay-swarm", ".relay-swarm-codex") } |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $staging -Recurse -Force }
$env:CODEX_HOME = $codexHome
codex plugin marketplace add $staging --json
codex plugin list --available --json
codex plugin add relay-swarm@relay-swarm --json
codex plugin list --json
Remove-Item Env:CODEX_HOME
Remove-Item -LiteralPath $root -Recurse -Force
```

See repo file `ARCHITECTURE.md` for scaling-law formula terminology and scope, module boundaries, hook contracts, data flow, and formal proof summary.
