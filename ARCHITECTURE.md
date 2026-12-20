# Relay Swarm Architecture

## 1. Theoretical Basis: Paradigm Swarm Scaling Laws

`relay-swarm` is motivated by the clean-artifact relay pattern and cost model in Paradigm's [Swarm Scaling Laws](https://www.paradigm.xyz/writing/swarm-scaling-laws). The article is an empirical and modeling study on specific automated-research benchmarks, not a universal law, and `relay-swarm` does not claim to reproduce its benchmark results. The [reading notes and Appendix A summary](./docs/references/swarm-scaling-laws.md) record the exact definitions, conditions, and statistical caveats.

$$
C(y, K) = c_p (y - y_*)^{-\alpha} K^{1 - \lambda} + c_i (y - y_*)^{-\beta} / K
$$

Where:
- $C(y, K)$: **total dollar spend / expected hitting cost** to reach target score $y$ with $K$ parallel relays. Appendix A derives the median hitting cost with the same two-term form (only the architectural constant differs by a factor of $\ln 2$); it is not wall-clock time alone.
- $y$: target score; $y_*$: theoretical optimum / performance floor; $y - y_*$: remaining distance to the floor. Applying this model to maximize-oriented metrics requires an explicit direction and measure transform.
- $c_p (y - y_*)^{-\alpha} K^{1 - \lambda}$: **baseline polishing cost of an ideal design**. Even an ideal architecture still requires polishing spend; with $K$ parallel workers, wall-clock speed scales roughly as $K^\lambda$ while tokens are consumed $K$ times faster, so total polishing spend scales as $K^{1-\lambda}$ ($\lambda \in [0, 1]$ captures repeated work and overlap).
- $c_i (y - y_*)^{-\beta} / K$: **excess cost from suboptimal architectural ideas** after selecting the best of $K$ early designs. Best-of-K selection shrinks this architectural penalty as $1/K$ (Appendix A takes $\beta > \alpha$).

For easier targets the first term dominates and larger $K$ raises total spend. For harder targets closer to $y_*$, the best-of-K architectural benefit can dominate, allowing a larger swarm to be both faster and cheaper. The cost curve is U-shaped in $K$; Appendix A discusses the cost-minimizing width, Nelson tapering (start wide, then narrow to $K=1$ or $2$ for late polishing), and crowding-out when greedy one-leg scores prematurely discard higher-ceiling architectures. These are modeling predictions and testable hypotheses, not a universal scheduler.

### Design Implications

1. **Limited peer communication (`allow_peer_chat: false` as cautious default)**: The article observed the best performance when workers did not communicate directly and only passed best solutions, but reported a small sample with statistically non-significant results (likewise the 4-relay parallel edge reported `p = 0.31–0.46`). `relay-swarm` keeps `allow_peer_chat: false` by default (`peerMessages: []`); when explicitly enabled (`true`), it broadcasts promoted best summaries and supports optional `peerMessage` delivery across legs.
2. **Short-lived clean-artifact relays**: Long-running agents accumulate tuning debris and can get locked into polishing one architecture. Each leg starts from a read-only clean snapshot with only verified artifact files and a numeric target, and owned scratch state is wiped after completion.
3. **Stall detection interrupts local polishing**: Detecting `stall_micro_tuning` or `stall_plateau` is used to stop unproductive local tuning and reset cleanly. The current MCP path defaults to the local `HeuristicStallJudge`, not Paradigm's reviewer LLM or nanoclimb's real-time referee.
4. **Verified promotion gate**: Only candidates passing isolated evaluation with a strict improvement replace the canonical artifact.

### Relation to nanoclimb and Current Capability Boundaries

[`nanoclimb`](https://github.com/paradigmxyz/nanoclimb) (source-reading snapshot `0.4.0`, commit `bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43`; see [`docs/references/nanoclimb.md`](./docs/references/nanoclimb.md)) is a separate Rust optimization runner for `nanocode`, not a Codex/Claude native plugin. `relay-swarm` shares the clean-artifact relay principles and host-side verification goal, but is not a port or equivalent implementation. Current boundaries:

- **Stall judging**: the default MCP `relay_commit_leg` path runs `HeuristicStallJudge` over auto-derived log/score/diff-line observations (or explicitly supplied, schema-validated observations). It does not implement nanoclimb's stateless LLM Two-Gate Referee, +5% context / 12-minute checks, or 80-score reset gate.
- **Promotion timing and evaluator isolation**: verified promotion occurs in `relay_commit_leg` after a leg finishes. `relay-swarm` does not have nanoclimb's host-isolated `nanoclimb-eval` file-IPC evaluator or mid-leg promotion of in-flight breakthroughs into the shared best pool.
- **Worker runtime and credential isolation**: `relay-swarm` isolates clean artifact snapshots and evaluation directories, but does not implement nanoclimb's disposable per-leg `NANOCODE_HOME` / `CLAUDE_CONFIG_DIR` / `TMPDIR`, OAuth credential-copy strategy, or `nanocode exec --resume` continuation.
- **Local strategy ownership**: deterministic target profiles via `targetAggressiveness`, `backtrackProb`/`topK` sampling, and `HeuristicStallJudge` are local hybrid/experimental strategies, not verified reproductions of nanoclimb or the Paradigm results. See the [coordinator reference](./skills/relay-swarm/references/swarm-scaling.md).

## 2. Module Boundaries

| Layer | Path | Responsibility |
| --- | --- | --- |
| Antigravity Plugin Manifest | `plugin.json` | Minimal Antigravity plugin metadata, branding, and starter prompts (`$schema`, `license`, and `keywords` removed per built-in plugin spec). |
| Antigravity MCP Config | `mcp_config.json` | Launches stdio server `relay_swarm` via cross-platform `node` + `${PLUGIN_ROOT}/scripts/run-mcp.mjs` with persistent `RELAY_SWARM_DATA_DIR=${PLUGIN_DATA}`. |
| Codex Plugin Manifest | `.codex-plugin/plugin.json` | Codex compatibility manifest (skills + MCP + bundled hooks) selected after Codex falls back from the Antigravity-schema root `plugin.json`. Declares `"hooks": "./hooks/hooks.json"`. |
| Codex Marketplace | `.agents/plugins/marketplace.json` | Repo-level local Codex marketplace exposing `relay-swarm` from the repository root (`source.path: "./"`). |
| Codex MCP Config | `.mcp.json` | Cross-platform stdio launch via `bun run ./scripts/codex-mcp.mjs` with `cwd: "."` and forwarded optional `RELAY_SWARM_DATA_DIR` / `PLUGIN_DATA` (`env_vars`). The launcher derives the canonical `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm` directory when no explicit data env is supplied. |
| Codex Hook Config & Adapter | `hooks/hooks.json`, `scripts/codex-hook.mjs`, `scripts/codex-hook-core.mjs` | Codex `PreToolUse` and `Stop` command handlers with POSIX `${PLUGIN_ROOT}` and Windows `%PLUGIN_ROOT%` (`commandWindows`). Emits Codex wire output, protects the read-only store, and coordinates Stop with MCP active-leg/stop-flag state; fail-open diagnostics on malformed input. |
| Shared Skill | `skills/relay-swarm/SKILL.md` | Zero-ceremony `$relay-swarm:relay-swarm <task>` (Codex namespaced skill or `@relay-swarm` plugin mention) / `/relay-swarm <task>` (Antigravity) coordinator loop, with optional progress board, stop triggers, and Codex hook guidance. |
| Knowledge References | `docs/references/`, `skills/relay-swarm/references/swarm-scaling.md` | Reading notes for the Paradigm scaling model and the nanoclimb snapshot, plus coordinator operating principles and capability-boundary notes. |
| Subagent Templates | `agents/relay-worker.md`, `agents/stall-judge.md` | Antigravity role-separated worker (sandboxed, no MCP/history) and judge (read-only, JSON verdict). Codex does not auto-register plugin `agents/`. |
| Isolation Rule | `rules/AGENTS.md` | Frontmatter-free Antigravity rule enforcing clean snapshots, `allow_peer_chat: false`, isolated eval, and clean wipes. Not auto-loaded by Codex. |
| Antigravity Lifecycle Hook | `hooks.json`, `scripts/relay-hook.mjs` (plus legacy `scripts/relay-hook.sh`) | Zero-dependency Antigravity hook enforcing native `PreToolUse` (`deny`) and `Stop` (`continue`) decisions over `active-legs*.json`, `store/pool.json`, and `stop.flag` via `node ./scripts/relay-hook.mjs` (supports AGY `toolCall.{name,args}` and `terminationReason`). |
| Dynamic Verifier | `scripts/verify-dynamic.ts` | End-to-end dynamic verification suite (`bun run verify:dynamic`) covering workspace safety, `relay_stop`, re-initialization, and MCP flows. |
| Core Types & Config | `src/types.ts`, `src/config.ts` | Shared types, `DEFAULT_CONFIG`, validation (including `spawnHoldMs` in `[0, 300000]` ms, `judge.enabled`, `judge.backend: "heuristic" | "cli"`, `judge.patienceSteps`, `relativeEpsilon`, `mode: "relay" | "fleet"`, `evalHarnessDir`, `isolateEnv`, `verifySeed`, and `pruneKeepCount`). |
| Artifact Store | `src/artifact-store.ts` | Immutable read-only snapshot pool, Top-K tracking, `pruneOldSnapshots(keepCount?)`, and automatic `pool.json.bak` recovery if `pool.json` is corrupt. |
| Target Generator | `src/target-generator.ts` | Computes dynamic aggressive target scores and `rationale` for each relay leg from the current frontier and `targetAggressiveness` (local strategy, distinct from `nanoclimb`'s tiered `2%/5%/9%`). |
| Scheduler | `src/scheduler.ts` | Parallel leg admission (`mode: "relay" | "fleet"`), budget/leg-count guardrails, `spawnHoldMs` pacing, real `allow_peer_chat` broadcast/`peerMessage` queue, and abort propagation on `relay_stop` or leg timeout. Passes `controller.signal` to `runIsolatedEval` so cancellation kills the evaluation process tree. |
| Isolated Evaluator | `src/evaluator.ts` | Runs `evalCommand` in a temp directory (`TMPDIR` if set, otherwise `os.tmpdir()`), using `sh -c` on POSIX and `cmd.exe /d /s /c` on Windows, with optional `evalHarnessDir`, `isolateEnv`, and `verifySeed` isolation hooks. Supports `AbortSignal`, asynchronously kills process trees on timeout/cancel (POSIX group signals; Windows async `taskkill /T /F` with retry, PID verification, and direct-kill fallback), and validates exit code, score parsing, and tamper checks. |
| Stall Judge | `src/judge.ts` | Heuristic and CLI-backed stall judge (`judge.enabled`, `judge.backend: "heuristic" | "cli"` via `createCliJudgeBackend`) emitting `continue`, `stall_micro_tuning`, or `stall_plateau` (plus `budget_exhausted` in the protocol type). |
| Logger & Reporter | `src/logger.ts` | Structured trajectory logging and Markdown summary generation (`run-report.md`). |
| MCP Server | `src/mcp-server.ts` | Stdio MCP server exposing 9 tools (`relay_init`, `relay_configure`, `relay_status`, `relay_next_leg_spec`, `relay_commit_leg`, `relay_get_logs`, `relay_report`, `relay_stop`, `relay_panel`). Resolves data dir as `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`, uses `fileURLToPath` for Windows-safe direct-entry detection, persists `ownerConversationId`-scoped `<dataDir>/active-legs*.json` for Stop hooks, maintains the `allow_peer_chat` queue, surfaces cold-start `baselineKnown: false`, caller-reported `costWarning`, and `plasticityWarning` (`totalLegs >= 15`), and runs the configured judge on valid commits (`buildAutoJudgeObservations` preserves the initial `baseline` observation, or strictly validates explicit observations). Invalid evaluations produce `status: "failed"`, `judgeDecision: null`, and are never reclassified as aborted stalls. |
| Dashboard & Sidecar | `src/dashboard-types.ts`, `src/dashboard-server.ts`, `src/dashboard.ts`, `sidecars/relay_board/` | Read-only live Swarm/Hive panel (`--rs-*` isolated CSS variables, WCAG 2.1 AA >= 5.85:1). Empty state with zero legs/posts/threads/artifacts truthfully reports `isLive: false` (with optional `connected: true` indicating listener health), rendering `待启动` / `暂无运行` instead of fake demo data or misleading green `实时` indicators. |
| Public Entrypoint | `src/index.ts` | Re-exports core modules including `createCliJudgeBackend`. |
| Formal Proofs | `formal/RelaySwarmProofs.lean`, `formal/README.md` | Self-contained, zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs of core safety invariants. |
| Assets | `assets/logo.svg` | 128×128 square SVG icon legible on light and dark themes. |

## 3. Data Flow Diagram

```mermaid
flowchart TD
    U["User: $relay-swarm:relay-swarm &lt;task&gt; (Codex) / /relay-swarm &lt;task&gt; (Antigravity)"] --> C["Coordinator Agent (SKILL.md)"]
    C -->|"relay_init / relay_configure"| M["MCP Server: relay_swarm (stdio)"]
    M --> S["Read-Only Clean Artifact Store (pool.json + pool.json.bak)"]
    M --> CFG["Config (K, mode, spawnHoldMs, judge.patienceSteps, allow_peer_chat=false)"]
    M -->|"active-legs.json / stop.flag"| H["Codex Hook Adapter (PreToolUse + Stop)"]
    H -->|"deny store/ writes"| S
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

## 4. Lifecycle Hook Contracts

### 4.1 Antigravity Native Lifecycle Hook (`hooks.json`, `scripts/relay-hook.mjs`)

- Primary entrypoint declared in root `hooks.json`: `node ./scripts/relay-hook.mjs --event <pre-tool-use|stop> [--legacy-decision]` (zero-dependency and bash-free on Windows `cmd /c` and POSIX `sh -c`). Legacy wrapper `scripts/relay-hook.sh` is retained solely for compatibility reference.
- Reads event JSON on `stdin`, exits `0`, and writes a single JSON line to `stdout`:
  - **`PreToolUse` (`--event pre-tool-use`)**: Handles native AGY `toolCall.{name,args}` (plus legacy `toolName`/`toolInput`) and checks write/edit/shell/MCP tools targeting `<dataDir>/store/` (`snapshots/`, `pool.json(.bak)`). Returns `{"decision": "deny", "reason": "..."}` by default (native Antigravity hook schema), or `{"decision": "block", "reason": "..."}` when `--legacy-decision` is passed. All other tools/paths return `{}`.
  - **`Stop` (`--event stop`)**: Returns `{}` immediately when `continuationActive === true` (or `continuation_active === true`) or when `terminationReason` is non-`NO_TOOL_CALL` to prevent infinite continuation loops. If no `stop.flag` exists and active-leg markers (`active-legs*.json`, scoped by `ownerConversationId` when present, or fallback `store/pool.json` / `pool.json`) report an active leg, returns `{"decision": "continue", "reason": "..."}` (or `"block"` with `--legacy-decision`).
  - **Fail-open guarantee**: Empty stdin, malformed JSON, unknown events, or unreadable state files return `{}` with exit code `0`.

### 4.2 Codex Bundled Hook Adapter (`hooks/hooks.json`, `scripts/codex-hook.mjs`, `scripts/codex-hook-core.mjs`)

- **Manifest wiring (verified against Codex `0.171.0-alpha.13.2` source and installed CLI)**: `.codex-plugin/plugin.json` sets `"hooks": "./hooks/hooks.json"` (contained relative path). The hook file is the standard `HooksFile` JSON shape with `description` and `hooks.PreToolUse` / `hooks.Stop` matcher groups containing `type: "command"` handlers. Codex loads plugin hooks from enabled plugins and exposes them in app-server `hooks/list`.
- **Cross-platform command**: Each command handler has `command` (`bun "${PLUGIN_ROOT}/scripts/codex-hook.mjs"`) for POSIX and `commandWindows` (`bun "%PLUGIN_ROOT%\scripts\codex-hook.mjs"`) for Windows. Codex injects `PLUGIN_ROOT` and `PLUGIN_DATA` (plus `CLAUDE_PLUGIN_ROOT` / `CLAUDE_PLUGIN_DATA` compatibility aliases) into plugin hook processes. On Windows Codex invokes the command through the host `cmd.exe /C` mechanism with its raw-quoted command form; this was reproduced with installed-cache `commandWindows` tests. No `bash` or `sh` is used.
- **Shared state**: Codex injects `PLUGIN_DATA` into hooks, but legacy compatibility `.mcp.json` launchers do not receive it automatically. `scripts/codex-mcp.mjs` derives `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm` from the canonical installed cache path when neither `RELAY_SWARM_DATA_DIR` nor `PLUGIN_DATA` is set, so MCP and hooks read/write the same data directory. Priority is `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` > `~/.relay-swarm`.
- **PreToolUse wire protocol**: Stdin is Codex hook input (`hook_event_name: "PreToolUse"`, `cwd`, `tool_name`, `tool_input`, etc.). Deny output is exactly `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}`; allow output is `{}`. Codex rejects `continue:false`, `stopReason`, and `suppressOutput` for `PreToolUse`, so the adapter never emits them.
  - `apply_patch` paths are extracted from `*** Add File:`, `*** Update File:`, `*** Delete File:`, and `*** Move to:` lines, supporting string or `{command|patch|input}` tool input.
  - Shell tools (`Bash`, `exec_command`, `shell`, `terminal`, `run_command`) are tokenized for redirections, `cd`/`Set-Location`, nested `bash -c` / `cmd /c` / PowerShell, delete/move/copy/create/content commands, `tee`/`sed -i`/`ln`, and write API fallbacks.
  - Write-like MCP tools extract path/file/target/source/destination/output/folder/dir/URI fields; read-only MCP tools (`read_*`, `list_*`, etc.) and safe writes outside `<dataDir>/store` are allowed.
  - Path checks canonicalize relative `cwd` paths, `..`, Windows slashes and case, `file:` URIs, environment-variable forms, and symlink/junction prefixes. The protected root is `<dataDir>/store` (all snapshots and pool state); workspace paths `<dataDir>/workspaces/...` and unrelated repo files are allowed.
- **Stop wire protocol**: Stdin is Codex hook input (`hook_event_name: "Stop"`, `stop_hook_active`, `cwd`, etc.). While `<dataDir>/active-legs.json` has an active leg and no `<dataDir>/stop.flag` exists, output is `{"decision":"block","reason":"<non-empty>"}`. `stop_hook_active: true` (also camel-case variants), no active leg, unreadable/malformed state, or `stop.flag` returns `{}`.
- **MCP lifecycle synchronization**: `relay_next_leg_spec` atomically writes active legs; `relay_commit_leg` removes the active leg in `finally`; `relay_stop` writes `stop.flag` and syncs state; `relay_init` clears stale state and `stop.flag`; server shutdown clears active state. State directory is shared with hooks via the launcher above.
- **Fail-open and diagnostics**: Unknown event names, malformed JSON, non-object payloads, malformed `tool_input`, or missing command strings return `{}` on stdout with exit 0 and a diagnostic line on stderr.
- **Trust and installation**: Codex reports bundled plugin hooks as `enabled: true`, `trustStatus: "untrusted"` until the user reviews/trusts them in `/hooks` or Settings > Hooks / Review hooks. This plugin validates hooks through local/manual marketplace installation only; public/curated catalog installation has restrictions on bundled lifecycle hooks and must be reviewed under its own policy.

## 5. Formal Verification (`formal/RelaySwarmProofs.lean`)

Zero-Mathlib, zero-`sorry`, zero-custom-axiom Lean 4 proofs cover five core safety invariants:

1. **Best-Score Monotonicity** (`best_monotone_min`, `best_monotone_max`, `run_monotone`) — `commitCandidate` and finite `runCandidates` traces never regress `bestScore`.
2. **Invalid / Tampered / Aborted / Stopped Non-Promotion** (`invalid_never_promotes`) — non-zero exit, tampering, abort, or stop leaves `bestScore` unchanged.
3. **Budget & Leg-Count Guardrails** (`admit_preserves_guardrails`, `run_preserves_guardrails`, `stopped_never_admits`) — `spent ≤ globalBudget ∧ legs ≤ maxLegs` is inductive, and `stopRequested = true` blocks admission.
4. **Peer-Chat Isolation** (`peer_chat_disabled_empty`) — `allowPeerChat = false` yields empty peer message delivery.
5. **Workspace Wipe Containment** (`wipe_requires_ownership`, `wipe_implies_owned`) — unrecorded external directories can never satisfy `canWipe`.

## 6. Codex Adapter (Skills + MCP + Hooks)

- **Manifest fallback**: the root `plugin.json` remains an Antigravity schema manifest and is not modified in semantics. Codex's manifest resolver treats that schema as unrelated and falls back to `.codex-plugin/plugin.json`. Both manifests share the same name/version/description and the same `assets/logo.svg`, `skills/relay-swarm/SKILL.md`, and MCP tool surface.
- **Marketplace**: `.agents/plugins/marketplace.json` is a repo-scoped local Codex marketplace. Its single entry uses `source: { "source": "local", "path": "./" }` so the repository root itself is the plugin root and no duplicate plugin tree is required.
- **MCP launch and shared data directory**: `.mcp.json` uses `bun` directly (`args: ["run", "./scripts/codex-mcp.mjs"]`, `cwd: "."`), avoiding `bash` / `sh` on Windows. In Codex `0.171.0-alpha.13.2`, portable Agent Plugins get automatic `PLUGIN_ROOT`/`PLUGIN_DATA` expansion and MCP `PLUGIN_DATA` injection; the compatibility `.mcp.json` path does not. `scripts/codex-mcp.mjs` therefore derives `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm` from `<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>` when both `RELAY_SWARM_DATA_DIR` and `PLUGIN_DATA` are absent, matching Codex's legacy `plugin_data_root`. Explicit `RELAY_SWARM_DATA_DIR` > `PLUGIN_DATA` takes precedence; outside the canonical cache path with no env, MCP falls back to `~/.relay-swarm`. Bun must be available on `PATH`; no fragile shell-based Node fallback is installed (Node direct-entry support is verified by tests).
- **Codex hooks**: `.codex-plugin/plugin.json` declares `"hooks": "./hooks/hooks.json"`. The file defines `PreToolUse` and `Stop` command handlers with `${PLUGIN_ROOT}` on POSIX and `%PLUGIN_ROOT%` in `commandWindows` on Windows. The adapter is independent from `scripts/relay-hook.mjs`, so Antigravity hook semantics remain unchanged. See section 4.2 for wire protocol, protected paths, stop-state lifecycle, anti-loop behavior, and fail-open rules.
- **Trust / local install**: plugin hooks are reported as `untrusted` by Codex until reviewed in the Hooks UI; local/manual installation is required, and public/curated plugin directory restrictions for lifecycle hooks apply. No real user Codex config is altered by tests or verification.
- **Protocol and entrypoint**: `src/mcp-server.ts` keeps the existing newline-delimited JSON-RPC 2.0 stdio protocol (protocol version `2024-11-05`, 9 tools). Direct execution detection uses `fileURLToPath` plus Windows-aware path comparison instead of `new URL(import.meta.url).pathname`, fixing Windows drive-letter and percent-encoding failures.
- **Windows evaluation and process-tree cleanup**: `src/evaluator.ts` creates isolated directories under `TMPDIR` when set or `os.tmpdir()` otherwise (ensuring the base exists; never hard-coding `/tmp`). POSIX keeps `sh -c` with a detached process group and SIGTERM/SIGKILL escalation. Windows uses `cmd.exe /d /s /c` with outer-quoted raw arguments so inner quotes, spaces, and operators survive. On timeout/cancellation, Windows runs `taskkill /PID <pid> /T /F` asynchronously (no short synchronous timeout), waits for completion, verifies the root PID disappears, retries failures, and only then falls back to a direct kill; `runIsolatedEval` does not resolve until termination completes. Scheduler passes its `AbortController.signal` to `runIsolatedEval`.
- **Stall judge on commit**: `relay_commit_leg` evaluates first; valid evaluations run `HeuristicStallJudge` on explicitly supplied (strictly schema-validated) observations or an automatically derived trajectory from current-run logs plus the current candidate. Returned payloads include top-level `judgeDecision` and `entry.judgeDecision`; `shouldWipe` aborts the leg and blocks promotion. Changes under 4 added+removed diff lines are non-structural micro-tuning, so repeated stagnant single-line parameter tweaks produce `stall_micro_tuning`. Invalid/timed-out/canceled/tampered evaluations take the `failed` path with `judgeDecision: null`; failure state outranks wipe/abort, the best artifact is unchanged, and failed records are excluded from auto-judge history.
- **Explicit exclusions**: Codex still does not auto-register `agents/` or `rules/`; the shared skill carries those guardrails. The hook parser is a defensive safeguard for common write paths, not a substitute for sandboxing; unknown/encoded command inputs fail open with diagnostics and remain subject to Codex's normal approval/sandbox policy.

## 7. Verification Strategy

- `tests/codex-plugin.test.ts` covers Codex manifest/marketplace contracts, manifest reference/identity consistency, data-directory precedence, Bun and required Node direct entrypoints, native shell launch specs, OS temp-base creation, MCP initialize/list/call, the Windows MCP `relay_init -> relay_next_leg_spec -> relay_commit_leg` promotion chain with a non-null default `judgeDecision`, single-line micro-tuning stall detection, consecutive failed/timed-out state priority, Scheduler cancellation signal propagation, timeout/cancellation, and descendant process-tree cleanup (with `try/finally` PID cleanup). PBT seed: `0x5eeda11`.
- `tests/codex-hooks.test.ts` covers Codex `hooks/hooks.json` contract and `commandWindows` execution with Codex-style raw `cmd.exe` quoting, `apply_patch` and shell/MCP write protection, Windows/case/slash/traversal/URI/symlink paths, Stop active-leg/stop-flag/`stop_hook_active` behavior, MCP active-leg/stop-flag lifecycle synchronization, malformed-input fail-open diagnostics, unchanged Antigravity `relay-hook.mjs` behavior, and PBT/state-model invariants. PBT seed: `0x5eeda11` (`99539473`).
- Full suite on native Windows (`bun test --timeout=30000`, Bun `1.3.14`, Node `24.24.0`, Codex CLI `0.171.0-alpha.13.2`) currently reports **72 passed / 3 failed**. The three failures are pre-existing legacy native-Windows/POSIX harness limitations, not Codex adapter/hook regressions:
  - Pillar 5 scheduler fuzz hard-codes `legTimeoutMs = 250`, shorter than Windows `cmd.exe + node` startup; valid candidates time out before evaluation. Codex E2E tests use realistic timeouts and pass.
  - Pillar 6 MCP stdio smoke spawns `bash scripts/run-mcp.sh`; native Windows `bash.exe` is the WSL stub and does not provide POSIX bash/sh.
  - Round 2 `run-mcp.sh` Node-fallback version guard spawns `bash`, so it is POSIX-only.
- Codex adapter-only tests: `bun test tests/codex-plugin.test.ts --timeout=30000` = 22 passed / 0 failed; `tests/codex-hooks.test.ts` = all 14 cases passed within `bun test --timeout=30000` (dedicated pre-final run 13/13); `bun run typecheck` passes.
- Isolated real-CLI verification (temporary `CODEX_HOME`, `HOME`, `USERPROFILE`; no real user config touched): Codex `plugin marketplace add`, `plugin list --available --json`, `plugin add relay-swarm@relay-swarm --json`, and `plugin list --json` succeeded from a lean staging copy excluding `.git`/`node_modules`. Direct installation from the repo was slow because Codex `copy_dir_recursive` copies all directories including this workspace's ~190 MB / ~25k-entry `node_modules`; the original `node_modules` was left untouched. Installed cache contained all nine required files.
- Isolated host checks: `codex debug prompt-input` loaded the installed skill and `mcp__relay_swarm`; app-server `hooks/list` listed plugin `preToolUse` and `stop` handlers (`source: "plugin"`, `pluginId: "relay-swarm@relay-swarm"`, `enabled: true`, `trustStatus: "untrusted"`, `sourcePath` in installed cache). Installed-cache MCP E2E with no explicit data env derived `<CODEX_HOME>/plugins/data/relay-swarm-relay-swarm`, evaluated `exitCode: 0` score `42.5`, promoted `publishedArtifact` with score `42.5`, and returned `judgeDecision` (`continue`). Installed-cache hooks invoked through `commandWindows` (Codex raw `cmd.exe /C` quoting, injected `PLUGIN_ROOT`/`PLUGIN_DATA`) blocked Stop during an active leg, denied an `apply_patch` to the seeded snapshot, and allowed Stop after commit.
- Not verified in this session: live model-driven Codex turns after interactive hook trust approval; real Antigravity `agy` CLI (not installed); POSIX `bash`/`sh` smoke scripts on a POSIX host; Lean 4 re-proof. Protocol payload/command tests of installed hooks are distinct from live model event triggers; no claim is made that interactive trust was approved.
- `.gitignore` excludes `node_modules/`, local `.relay-swarm*` state, and temporary `*.tmp` files without ignoring plugin sources/manifests.

## 8. File Manifest

- `plugin.json` — Antigravity plugin manifest (trimmed to built-in plugin fields)
- `mcp_config.json` — Antigravity `relay_swarm` stdio MCP server config (`node` + `scripts/run-mcp.mjs`)
- `hooks.json` — Antigravity root `PreToolUse` + `Stop` command hook declarations (`node ./scripts/relay-hook.mjs`)
- `.codex-plugin/plugin.json` — Codex compatibility manifest (skills + MCP + hooks)
- `.agents/plugins/marketplace.json` — repo-level local Codex marketplace
- `.mcp.json` — Codex cross-platform Bun stdio MCP config via `scripts/codex-mcp.mjs`
- `hooks/hooks.json` — Codex `PreToolUse` + `Stop` command hook declarations
- `scripts/codex-hook.mjs`, `scripts/codex-hook-core.mjs` — Codex hook adapter and path/command analysis core
- `scripts/codex-mcp.mjs` — Codex MCP launcher with canonical plugin data-directory derivation
- `scripts/relay-hook.mjs` (legacy wrapper `scripts/relay-hook.sh`) — Antigravity lifecycle hook
- `scripts/run-mcp.mjs` (legacy wrapper `scripts/run-mcp.sh`) — Antigravity MCP launchers
- `scripts/build-agy-plugin.ts` — Builds clean AGY staging bundle at `dist/agy-plugin/relay-swarm/`
- `assets/logo.svg` — 128×128 square SVG plugin icon
- `skills/relay-swarm/SKILL.md` — Shared zero-ceremony `$relay-swarm:relay-swarm` / `/relay-swarm` runbook
- `skills/relay-swarm/references/swarm-scaling.md` — Coordinator reference for width/budget planning, anti-lock-in guidance, and capability boundaries
- `docs/references/` — Paradigm scaling-law notes, fixed-commit nanoclimb notes, and reference index
- `agents/relay-worker.md`, `agents/stall-judge.md` — Antigravity worker and judge subagent templates
- `rules/AGENTS.md` — Frontmatter-free Antigravity artifact & peer-chat isolation rule
- `src/` — `types.ts`, `config.ts`, `artifact-store.ts`, `target-generator.ts`, `scheduler.ts`, `evaluator.ts`, `judge.ts`, `logger.ts`, `mcp-server.ts`, `index.ts`
- `scripts/verify-dynamic.ts`, `scripts/verify-quint.ts`, `scripts/verify-z3.ts`, `scripts/verify-lemmascript.ts`, `scripts/verify-formal.ts` — dynamic/formal verification scripts
- `formal/` — `RelaySwarmProofs.lean`, `README.md`, Quint/LemmaScript proof artifacts
- `.gitignore` — ignores local `node_modules/`, `.relay-swarm*` state, and `*.tmp` artifacts
- `tests/` — Unit, integration, Codex adapter/hook contract, and PBT/state-model suite (`tests/codex-plugin.test.ts`, `tests/codex-hooks.test.ts`, `tests/relay-swarm.test.ts`, `tests/dashboard.test.ts`, `tests/pbt-harness.ts`)
- `ARCHITECTURE.md` — This architecture design document
- `README.md` — Quick start, config reference, hook trust notes, knowledge references, and verification guide
