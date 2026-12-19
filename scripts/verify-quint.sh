#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$HOME/.elan/bin:/usr/local/bun/bin:$REPO_ROOT/node_modules/.bin:$PATH"

SPEC="$REPO_ROOT/formal/quint/relay_swarm.qnt"
MAX_SAMPLES="${QUINT_MAX_SAMPLES:-200}"
MAX_STEPS="${QUINT_MAX_STEPS:-25}"
BACKEND="${QUINT_BACKEND:-typescript}"

if ! command -v quint >/dev/null 2>&1; then
  echo "ERROR: quint CLI not found. Install @informalsystems/quint as a devDependency." >&2
  exit 1
fi

if [[ ! -f "$SPEC" ]]; then
  echo "ERROR: Missing Quint spec: $SPEC" >&2
  exit 1
fi

echo "==> Quint version: $(quint --version)"
echo "==> Typechecking: formal/quint/relay_swarm.qnt"
quint typecheck "$SPEC"

echo "==> Simulating: max-samples=$MAX_SAMPLES, max-steps=$MAX_STEPS, backend=$BACKEND"
quint run "$SPEC" \
  --backend="$BACKEND" \
  --max-samples="$MAX_SAMPLES" \
  --max-steps="$MAX_STEPS" \
  --invariant=allInvariants

echo "==> Quint verification passed."
