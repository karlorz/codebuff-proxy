#!/usr/bin/env bash
# Wrapper for `convex dev` that conditionally passes --local-cloud-port
# and --local-site-port when both CONVEX_LOCAL_CLOUD_PORT and
# CONVEX_LOCAL_SITE_PORT are set.
#
# This lets you change the port of the auto-started local Convex backend,
# e.g.  CONVEX_LOCAL_CLOUD_PORT=4210 CONVEX_LOCAL_SITE_PORT=4211 bun run dev
#
# When these vars are unset, `convex dev` uses its default ports (3210/3211).
# NOTE: Both ports must be set together; the script also passes --local
# (required by the convex CLI when using --local-* port flags).
#
# Cloud monitoring:
#   bun run dev --cloud
#   Connects to a Convex Cloud deployment using CONVEX_DEPLOY_KEY from
#   .env.deploy (or the environment). Logs go to logs/convex-cloud.log.

set -euo pipefail

# Colors for console output
BLUE='\033[0;34m'
NC='\033[0m' # No Color

prefix_output() {
  local label="$1"
  local color="$2"
  trap '' PIPE
  while IFS= read -r line 2>/dev/null || [[ -n "$line" ]]; do
    echo -e "${color}[${label}]${NC} $line" 2>/dev/null || break
  done
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLOUD_PORT="${CONVEX_LOCAL_CLOUD_PORT:-3210}"
SITE_PORT="${CONVEX_LOCAL_SITE_PORT:-3211}"
CLOUD_MODE=false

# Parse flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cloud)
      CLOUD_MODE=true
      shift
      ;;
    *)
      # Passthrough to convex dev
      break
      ;;
  esac
done

mkdir -p logs
export LOG_DIR="${PWD}/logs"

# Resolve convex from local node_modules (bun/npm add node_modules/.bin to PATH
# for the parent script, but this subshell may not inherit it).
CONVEX_BIN="${PWD}/node_modules/.bin/convex"
CONVEX_CMD=()
if [ ! -x "$CONVEX_BIN" ]; then
  CONVEX_CMD=(npx --yes convex)
else
  CONVEX_CMD=("$CONVEX_BIN")
fi

args=("${CONVEX_CMD[@]}" dev)

if [ "$CLOUD_MODE" = "true" ]; then
  LOG_FILE="$LOG_DIR/convex-cloud.log"
  # Cloud mode: no --local flags, convex dev connects via CONVEX_DEPLOY_KEY.
  # Prefer .env.deploy for the deploy key.
  if [ -f "${PWD}/.env.deploy" ]; then
    # shellcheck disable=SC1091
    set -a; . "${PWD}/.env.deploy"; set +a
  fi
  if [ -z "${CONVEX_DEPLOY_KEY:-}" ]; then
    echo "error: --cloud requires CONVEX_DEPLOY_KEY (set it in .env.deploy or env)" >&2
    exit 1
  fi
  echo "+ cloud mode: convex dev (CONVEX_DEPLOY_KEY set)" >&2
else
  LOG_FILE="$LOG_DIR/convex.log"

  # Local mode: auto-clean any lingering Convex dev processes before starting.
  if ! bash "$SCRIPT_DIR/dev-clean.sh"; then
    echo "error: Failed to clean previous Convex dev processes." >&2
    exit 1
  fi

  # Verify requested local backend ports are free.
  port_in_use() {
    lsof -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null || true
  }
  if [ -n "$(port_in_use "$CLOUD_PORT")" ] || [ -n "$(port_in_use "$SITE_PORT")" ]; then
    echo "error: Ports $CLOUD_PORT/$SITE_PORT are in use by another process." >&2
    lsof -nP -iTCP:"$CLOUD_PORT" -iTCP:"$SITE_PORT" -sTCP:LISTEN 2>/dev/null || true
    exit 1
  fi

  if [ -n "${CONVEX_LOCAL_CLOUD_PORT:-}" ] && [ -n "${CONVEX_LOCAL_SITE_PORT:-}" ]; then
    args+=(--local --local-cloud-port "$CONVEX_LOCAL_CLOUD_PORT" --local-site-port "$CONVEX_LOCAL_SITE_PORT")
  elif [ -n "${CONVEX_LOCAL_CLOUD_PORT:-}" ] || [ -n "${CONVEX_LOCAL_SITE_PORT:-}" ]; then
    echo "error: CONVEX_LOCAL_CLOUD_PORT and CONVEX_LOCAL_SITE_PORT must both be set (or both unset)" >&2
    exit 1
  fi
fi

# Additional passthrough args (e.g. --once, --typecheck=disable, etc.)
if [ $# -gt 0 ]; then
  args+=("$@")
fi

echo "+ ${args[*]}" >&2
"${args[@]}" 2>&1 | tee "$LOG_FILE" | prefix_output "CONVEX" "$BLUE"
