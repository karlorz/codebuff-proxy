#!/usr/bin/env bash
# Runs a command and auto-starts local Convex dev only when E2E targets include
# `local` and the local proxy is not already reachable.
#
# This wrapper avoids `scripts/dev.sh` in auto-start mode so it does not invoke
# `dev-clean` and accidentally terminate unrelated cloud monitor sessions.

set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "error: run-with-local-dev.sh requires a command to execute." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

local_env_file="${E2E_LOCAL_DEV_ENV_FILE:-.env.local}"
if [ "${E2E_LOCAL_DEV_LOAD_ENV_FILE:-1}" != "0" ] && [ -f "$local_env_file" ]; then
  preserved_env_file="$(mktemp)"
  env | awk -F= '
    $1 ~ /^E2E_/ ||
    $1 ~ /^CONVEX_/ ||
    $1 ~ /^CODEBUFF_/ ||
    $1 ~ /^CLAUDE_HEADLESS_/ ||
    $1 == "LOG_LEVEL" ||
    $1 == "DEBUG" { print }
  ' > "$preserved_env_file"
  set -a
  # shellcheck disable=SC1090
  . "$local_env_file"
  set +a
  if [ -s "$preserved_env_file" ]; then
    while IFS= read -r env_line; do
      [ -z "$env_line" ] && continue
      env_name="${env_line%%=*}"
      env_value="${env_line#*=}"
      export "$env_name=$env_value"
    done < "$preserved_env_file"
  fi
  rm -f "$preserved_env_file"
fi

auto_start_local_dev="${E2E_AUTO_START_LOCAL_DEV:-1}"
local_dev_keep_running="${E2E_LOCAL_DEV_KEEP_RUNNING:-0}"
local_ready_timeout_seconds="${E2E_LOCAL_DEV_READY_TIMEOUT_SECONDS:-90}"
local_ready_poll_interval_seconds="${E2E_LOCAL_DEV_READY_POLL_INTERVAL_SECONDS:-1}"
local_health_path="${E2E_LOCAL_DEV_HEALTH_PATH:-/v1/models}"
local_dev_log_file="${E2E_LOCAL_DEV_LOG_FILE:-logs/convex.log}"
local_dev_clear_log="${E2E_LOCAL_DEV_CLEAR_LOG:-0}"
local_base_url="${E2E_LOCAL_BASE_URL:-http://127.0.0.1:3211}"
local_base_url="${local_base_url%/}"

if [[ "$local_health_path" != /* ]]; then
  local_health_path="/$local_health_path"
fi
local_health_url="${local_base_url}${local_health_path}"

if [[ "$local_dev_log_file" != /* ]]; then
  local_dev_log_file="${REPO_ROOT}/${local_dev_log_file}"
fi

local_dev_started=0
local_dev_pid=""

normalize_targets() {
  printf '%s' "${E2E_TARGETS:-local,gateway}" \
    | tr '[:upper:]' '[:lower:]' \
    | tr -d '[:space:]'
}

targets_include_local() {
  local normalized
  normalized="$(normalize_targets)"
  case ",${normalized}," in
    *,local,*) return 0 ;;
    *) return 1 ;;
  esac
}

probe_local_proxy_ready() {
  if ! command -v curl >/dev/null 2>&1; then
    return 1
  fi
  local http_status
  http_status="$(
    curl -sS --max-time 2 -o /dev/null -w "%{http_code}" "${local_health_url}" || true
  )"
  case "$http_status" in
    2??) return 0 ;;
    *) return 1 ;;
  esac
}

print_local_dev_log_tail() {
  echo "log tail (${local_dev_log_file}):" >&2
  tail -n 80 "$local_dev_log_file" >&2 || true
}

collect_child_pids() {
  local parent_pid="$1"
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -P "$parent_pid" 2>/dev/null || true
  else
    ps -eo pid=,ppid= | awk -v p="$parent_pid" '$2 == p { print $1 }'
  fi
}

kill_process_tree() {
  local pid="$1"
  local signal="$2"
  local child_pid

  while read -r child_pid; do
    [ -n "$child_pid" ] || continue
    kill_process_tree "$child_pid" "$signal"
  done < <(collect_child_pids "$pid")

  kill "$signal" "$pid" 2>/dev/null || true
}

cleanup_local_dev() {
  if [ "$local_dev_started" != "1" ]; then
    return
  fi
  if [ "$local_dev_keep_running" = "1" ]; then
    echo "+ keeping auto-started local Convex dev running (pid=${local_dev_pid})" >&2
    return
  fi

  if [ -n "$local_dev_pid" ] && kill -0 "$local_dev_pid" 2>/dev/null; then
    echo "+ stopping auto-started local Convex dev (pid=${local_dev_pid})" >&2
    kill_process_tree "$local_dev_pid" "-TERM"
    sleep 1
    if kill -0 "$local_dev_pid" 2>/dev/null; then
      kill_process_tree "$local_dev_pid" "-KILL"
    fi
  fi
}

trap cleanup_local_dev EXIT INT TERM

ensure_local_dev_if_needed() {
  if ! targets_include_local; then
    return 0
  fi

  if probe_local_proxy_ready; then
    echo "+ local proxy already reachable at ${local_health_url}" >&2
    return 0
  fi

  if [ "$auto_start_local_dev" = "0" ]; then
    echo "error: local target is enabled but local proxy is unreachable: ${local_health_url}" >&2
    echo "hint: start it with 'bun run dev:local' or enable auto-start (E2E_AUTO_START_LOCAL_DEV=1)." >&2
    return 1
  fi

  mkdir -p "$(dirname "$local_dev_log_file")"
  if [ "$local_dev_clear_log" = "1" ]; then
    : > "$local_dev_log_file"
  fi
  {
    echo ""
    echo "===== e2e-local-dev start $(date -u +"%Y-%m-%dT%H:%M:%SZ") ====="
  } >>"$local_dev_log_file"

  local convex_cmd=(
    bun
    run
    --env-file
    "$local_env_file"
    convex
    dev
    --local
  )
  if [ -n "${CONVEX_LOCAL_CLOUD_PORT:-}" ] && [ -n "${CONVEX_LOCAL_SITE_PORT:-}" ]; then
    convex_cmd+=(--local-cloud-port "$CONVEX_LOCAL_CLOUD_PORT" --local-site-port "$CONVEX_LOCAL_SITE_PORT")
  elif [ -n "${CONVEX_LOCAL_CLOUD_PORT:-}" ] || [ -n "${CONVEX_LOCAL_SITE_PORT:-}" ]; then
    echo "error: CONVEX_LOCAL_CLOUD_PORT and CONVEX_LOCAL_SITE_PORT must both be set (or both unset)." >&2
    return 1
  fi

  echo "+ auto-starting local Convex dev for E2E targets (log=${local_dev_log_file})" >&2
  (
    cd "$REPO_ROOT"
    "${convex_cmd[@]}"
  ) >>"$local_dev_log_file" 2>&1 &
  local_dev_pid=$!
  local_dev_started=1

  local start_epoch
  start_epoch="$(date +%s)"
  while true; do
    if probe_local_proxy_ready; then
      local elapsed
      elapsed="$(( $(date +%s) - start_epoch ))"
      echo "+ local proxy ready after ${elapsed}s (${local_health_url})" >&2
      return 0
    fi

    if ! kill -0 "$local_dev_pid" 2>/dev/null; then
      echo "error: auto-started local Convex dev exited before becoming ready." >&2
      print_local_dev_log_tail
      return 1
    fi

    local now_epoch
    now_epoch="$(date +%s)"
    if [ "$(( now_epoch - start_epoch ))" -ge "$local_ready_timeout_seconds" ]; then
      echo "error: local Convex dev did not become ready within ${local_ready_timeout_seconds}s (${local_health_url})." >&2
      print_local_dev_log_tail
      return 1
    fi

    sleep "$local_ready_poll_interval_seconds"
  done
}

ensure_local_dev_if_needed

echo "+ running command: $*" >&2
"$@"
