#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_SCRIPT="${SCRIPT_DIR}/relay-hook.mjs"

if command -v bun >/dev/null 2>&1; then
  exec bun "$HOOK_SCRIPT" "$@"
elif [ -x /usr/local/bun/bin/bun ]; then
  exec /usr/local/bun/bin/bun "$HOOK_SCRIPT" "$@"
elif command -v node >/dev/null 2>&1; then
  exec node "$HOOK_SCRIPT" "$@"
else
  # Fail open if no JS runtime is available.
  printf '{}\n'
  exit 0
fi
