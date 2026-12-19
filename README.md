# Relay Swarm

Standalone Google Antigravity (`agy`) plugin for running isolated, clean-artifact multi-agent relay swarms grounded in Paradigm's Swarm Scaling Laws.

## Prerequisites

- **Google Antigravity CLI (`agy`)**: v1.2+ (for `agy plugin validate`, `agy plugin install`, and `agy plugin list`).
- **Bun**: installed and available on `PATH` (used by the bundled MCP server runtime in `scripts/run-mcp.sh`).

## Installation

From the repository or plugin directory containing `relay-swarm`:

```bash
# 1. Strictly validate manifests, hooks, skill naming, and assets
agy plugin validate --strict ./plugins/relay-swarm

# 2. Install locally into your Antigravity profile
agy plugin install ./plugins/relay-swarm

# 3. Verify the plugin and its components are discovered
agy plugin list --json
```

## Included Components

- **Slash Skill**: `/relay-swarm` (`skills/relay-swarm/SKILL.md`) supporting `init`, `run`, `status`, `config`, `logs`, and `stop`.
- **MCP Server**: `relay_swarm` (`mcp_config.json`), exposing:
  - `relay_init`
  - `relay_run_leg`
  - `relay_run_swarm`
  - `relay_status`
  - `relay_configure`
  - `relay_get_logs`
  - `relay_stop`
- **Subagents**:
  - `relay-worker` (`agents/relay-worker.md`) — short-lived isolated worker reading only a clean artifact snapshot.
  - `stall-judge` (`agents/stall-judge.md`) — independent read-only judge outputting JSON verdicts (`continue`, `stall_micro_tuning`, `stall_plateau`).
- **Rule**: `rules/relay-isolation.md` — enforces read-only artifact snapshots, `allow_peer_chat: false`, isolated evaluation, and clean-wipe discipline.
- **Hooks**: `hooks.json` — lightweight `PreToolUse` / `PostToolUse` guard scoped to `relay_swarm` tool calls.

## Configuration Reference

Runtime state is persisted in `${PLUGIN_DATA}` via the `RELAY_SWARM_DATA_DIR` environment variable set in `mcp_config.json`.

| Parameter | Default | Description |
| --- | --- | --- |
| `K` | *(configured at `init`/`config`)* | Number of parallel isolated relay legs per wave. |
| `allow_peer_chat` | `false` | Disables cross-worker chat/context sharing to avoid coordination drift. |
| `eval_command` | *(required at `init`)* | Deterministic isolated command used to verify and score every candidate artifact. |
| `stall_patience` | *(configured at `init`/`config`)* | Consecutive non-improving checkpoints before `stall-judge` flags a stall. |
| `direction` | *(required at `init`)* | Optimization direction (`min` or `max`). |

## Smoke Test

1. Validate JSON syntax of all manifests:
   ```bash
   python3 -m json.tool ./plugins/relay-swarm/plugin.json > /dev/null
   python3 -m json.tool ./plugins/relay-swarm/mcp_config.json > /dev/null
   python3 -m json.tool ./plugins/relay-swarm/hooks.json > /dev/null
   ```
2. Validate with Antigravity CLI:
   ```bash
   agy plugin validate --strict ./plugins/relay-swarm
   ```
3. In Antigravity chat, run:
   - `/relay-swarm init` — initialize against a small benchmark script and isolated eval command.
   - `/relay-swarm status` — confirm baseline score and `allow_peer_chat: false` are reported.
   - `/relay-swarm logs` — confirm structured logs are persisted under `${PLUGIN_DATA}`.

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the scaling-law derivation, module boundaries, and data flow diagram.
