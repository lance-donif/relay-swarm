#!/usr/bin/env bash
set -euo pipefail

SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
HOOK_SCRIPT="${SCRIPT_DIR}/relay-hook.mjs"

if [ ! -f "$HOOK_SCRIPT" ]; then
  printf '{}\n'
  exit 0
fi

if command -v node >/dev/null 2>&1; then
  exec node "$HOOK_SCRIPT" "$@"
elif [ -x "$HOME/.local/bin/node" ]; then
  exec "$HOME/.local/bin/node" "$HOOK_SCRIPT" "$@"
elif [ -d "$HOME/.nvm/versions/node" ]; then
  NVM_NODE="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$NVM_NODE" ] && [ -x "$NVM_NODE" ]; then
    exec "$NVM_NODE" "$HOOK_SCRIPT" "$@"
  fi
fi

# Fail open if Node.js is not available.
printf '{}\n'
exit 0
