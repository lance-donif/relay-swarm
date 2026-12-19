#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_SCRIPT="${SCRIPT_DIR}/relay-hook.mjs"

if command -v bun >/dev/null 2>&1; then
  exec bun "$HOOK_SCRIPT" "$@"
elif [ -x /usr/local/bun/bin/bun ]; then
  exec /usr/local/bun/bin/bun "$HOOK_SCRIPT" "$@"
elif [ -x "$HOME/.local/bin/bun" ]; then
  exec "$HOME/.local/bin/bun" "$HOOK_SCRIPT" "$@"
elif command -v node >/dev/null 2>&1; then
  exec node "$HOOK_SCRIPT" "$@"
elif [ -x "$HOME/.local/bin/node" ]; then
  exec "$HOME/.local/bin/node" "$HOOK_SCRIPT" "$@"
elif [ -d "$HOME/.nvm/versions/node" ]; then
  NVM_NODE="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$NVM_NODE" ] && [ -x "$NVM_NODE" ]; then
    exec "$NVM_NODE" "$HOOK_SCRIPT" "$@"
  fi
fi

# Fail open if no JS runtime is available.
printf '{}\n'
exit 0
