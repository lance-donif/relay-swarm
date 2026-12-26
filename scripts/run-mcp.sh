#!/usr/bin/env bash
set -euo pipefail

SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
ENTRYPOINT="$SCRIPT_DIR/../src/mcp-server.ts"

trim_ws() {
  local val="$1"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  printf '%s' "$val"
}

# Guard against literal unexpanded ${...} or empty data-dir env vars so
# resolveDataDir() never creates a directory literally named "${PLUGIN_DATA}".
if [ -n "${RELAY_SWARM_DATA_DIR+x}" ]; then
  trimmed_relay_dir="$(trim_ws "$RELAY_SWARM_DATA_DIR")"
  if [ -z "$trimmed_relay_dir" ] || [[ "$trimmed_relay_dir" == *'${'*'}'* ]]; then
    unset RELAY_SWARM_DATA_DIR
  fi
fi
if [ -n "${PLUGIN_DATA+x}" ]; then
  trimmed_plugin_data="$(trim_ws "$PLUGIN_DATA")"
  if [ -z "$trimmed_plugin_data" ] || [[ "$trimmed_plugin_data" == *'${'*'}'* ]]; then
    unset PLUGIN_DATA
  fi
fi

NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
elif [ -x "$HOME/.local/bin/node" ]; then
  NODE_BIN="$HOME/.local/bin/node"
elif [ -d "$HOME/.nvm/versions/node" ]; then
  NVM_NODE="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$NVM_NODE" ] && [ -x "$NVM_NODE" ]; then
    NODE_BIN="$NVM_NODE"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js not found (checked PATH, \$HOME/.local/bin/node, and \$HOME/.nvm/versions/node/*/bin/node). Install Node.js >= 22.6." >&2
  exit 1
fi

NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
if [ -z "$NODE_VERSION" ]; then
  echo "Error: Failed to detect version for Node.js binary at $NODE_BIN." >&2
  exit 1
fi

NODE_MAJOR="${NODE_VERSION%%.*}"
NODE_REST="${NODE_VERSION#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ && "$NODE_MINOR" =~ ^[0-9]+$ ]]; then
  echo "Error: Unable to parse Node.js version '$NODE_VERSION' from $NODE_BIN. Install Node.js >= 22.6." >&2
  exit 1
fi

if [ "$NODE_MAJOR" -gt 23 ] || { [ "$NODE_MAJOR" -eq 23 ] && [ "$NODE_MINOR" -ge 6 ]; }; then
  exec "$NODE_BIN" "$ENTRYPOINT" "$@"
elif { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -ge 6 ]; } || { [ "$NODE_MAJOR" -eq 23 ] && [ "$NODE_MINOR" -lt 6 ]; }; then
  exec "$NODE_BIN" --experimental-strip-types "$ENTRYPOINT" "$@"
else
  echo "Error: Node.js $NODE_VERSION at $NODE_BIN is too old to execute TypeScript directly. Upgrade Node.js to >= 22.6 (or >= 23.6 for flag-free TypeScript stripping)." >&2
  exit 1
fi
