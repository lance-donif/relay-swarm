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
| Lifecycle Hooks | `hooks.json` | Synchronous `PreToolUse` / `PostToolUse` guard group (`relay-isolation-guard`) invoking relative path `./scripts/run-mcp.sh`. |
| Slash Skill | `skills/relay-swarm/SKILL.md` | User-facing `/relay-swarm` runbook routing `init`, `run`, `status`, `config`, `logs`, and `stop` to MCP tools. |
| Subagent Templates | `agents/relay-worker.md`, `agents/stall-judge.md` | Role-separated worker (sandboxed, no MCP/history) and judge (read-only, JSON verdict). |
| Isolation Rule | `rules/relay-isolation.md` | `model_decision` rule enforcing clean snapshots, `allow_peer_chat: false`, isolated eval, and clean wipes. |
| Assets | `assets/logo.svg` | 128×128 square SVG icon legible on light and dark themes. |
| Server Runtime *(external to this doc slice)* | `scripts/run-mcp.sh`, `src/`, `tests/` | Stdio MCP server implementing `relay_init`, `relay_run_leg`, `relay_run_swarm`, `relay_status`, `relay_configure`, `relay_get_logs`, and hook modes (`--hook pre-tool-use` / `--hook post-tool-use`). |

## 3. Data Flow Diagram

```mermaid
flowchart TD
    U["User / /relay-swarm Skill"] --> M["MCP Server: relay_swarm (stdio)"]
    M --> S["Read-Only Clean Artifact Store (PLUGIN_DATA)"]
    M --> C["Run Config (K, stall_patience, allow_peer_chat=false)"]
    S -->|"Immutable Snapshot"| W1["relay-worker Leg 1 (Fresh Sandbox)"]
    S -->|"Immutable Snapshot"| WK["relay-worker Leg K (Fresh Sandbox)"]
    W1 -->|"Candidate Artifact"| E["Isolated Eval Command"]
    WK -->|"Candidate Artifact"| E
    E -->|"Verified Score + Diff Summary"| J["stall-judge (Read-Only)"]
    J -->|"continue"| W1
    J -->|"stall_micro_tuning / stall_plateau"| X["Wipe Scratch Workspace"]
    E -->|"Strict Improvement Verified"| P["Promote to Clean Artifact Store"]
    P --> S
    M -->|"relay_status / relay_get_logs"| U
```

## 4. Hook Contract (`hooks.json`)

- Uses relative script paths (`./scripts/run-mcp.sh`) with no `${PLUGIN_ROOT}` expansion inside `hooks.json`, per Antigravity strict validation rules.
- Scoped via matcher `"relay_swarm_.*|call_mcp_tool"` with a 5-second timeout so unrelated tools incur zero overhead.
- Expected contract: read event JSON on `stdin`, exit `0`, write JSON response to `stdout` (`{}` for no-op, or `{"decision": "deny", "reason": "..."}` in `PreToolUse` on isolation violations).

## 5. File Manifest

- `plugin.json` — Antigravity plugin manifest
- `mcp_config.json` — `relay_swarm` stdio MCP server config
- `hooks.json` — Declarative `PreToolUse` / `PostToolUse` isolation hooks
- `assets/logo.svg` — 128×128 square SVG plugin icon
- `skills/relay-swarm/SKILL.md` — `/relay-swarm` operational runbook
- `agents/relay-worker.md` — Isolated short-lived worker subagent template
- `agents/stall-judge.md` — Independent read-only stall judge template
- `rules/relay-isolation.md` — Artifact & peer-chat isolation rule
- `ARCHITECTURE.md` — This architecture design document
- `README.md` — Pre-install documentation, config reference, and smoke tests
