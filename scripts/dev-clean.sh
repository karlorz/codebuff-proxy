#!/usr/bin/env bash
# Stop lingering convex dev processes and free dev ports.
# Adapted from trends/scripts/clean-dev.sh.
#
# Usage: bun run dev:clean
# (or: bash scripts/dev-clean.sh)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

PORTS=(
  "${CONVEX_LOCAL_CLOUD_PORT:-3210}"
  "${CONVEX_LOCAL_SITE_PORT:-3211}"
  "${CONVEX_LOCAL_DASHBOARD_PORT:-6790}"
  "${CONVEX_LOCAL_DASHBOARD_API_PORT:-6791}"
)

# Newline-delimited PID list (bash 3.2 compatible — no associative arrays).
TARGET_PIDS=""

add_pid() {
  local pid="$1"
  [ -z "${pid:-}" ] && return
  case "$pid" in
    *[!0-9]*) return ;;
  esac
  [ "$pid" -le 1 ] 2>/dev/null && return
  [ "$pid" -eq "$$" ] && return
  # Deduplicate: skip if already present (newline-delimited exact match)
  local padded
  padded="
${TARGET_PIDS}
"
  case "$padded" in
    *"$pid"*) return ;;
  esac
  if [ -z "$TARGET_PIDS" ]; then
    TARGET_PIDS="$pid"
  else
    TARGET_PIDS="$TARGET_PIDS
$pid"
  fi
}

count_pids() {
  if [ -z "$TARGET_PIDS" ]; then
    echo 0
  else
    printf '%s\n' "$TARGET_PIDS" | wc -l | tr -d ' '
  fi
}

list_child_pids() {
  local parent_pid="$1"
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -P "$parent_pid" 2>/dev/null || true
  else
    ps -eo pid=,ppid= | awk -v p="$parent_pid" '$2 == p { print $1 }'
  fi
}

pid_cwd() {
  local pid="$1"
  lsof -a -d cwd -p "$pid" -Fn 2>/dev/null | awk '/^n/ { print substr($0, 2); exit }'
}

pid_in_project_root() {
  local pid="$1"
  local cwd
  cwd="$(pid_cwd "$pid")"
  [ -n "$cwd" ] && [ "$cwd" = "$PROJECT_ROOT" ]
}

is_project_dev_pid() {
  local pid="$1"
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [ -n "$cmd" ] || return 1

  case "$cmd" in
    *"$PROJECT_ROOT/scripts/dev.sh"*|*"$PROJECT_ROOT/node_modules/.bin/convex"*|*"$PROJECT_ROOT/node_modules/convex/"*)
      return 0
      ;;
    *"bash scripts/dev.sh"*|*"npx --yes convex dev"*)
      if pid_in_project_root "$pid"; then
        return 0
      fi
      ;;
  esac

  return 1
}

kill_process_tree() {
  local pid="$1"
  local signal="$2"
  local child

  while read -r child; do
    [ -n "$child" ] || continue
    kill_process_tree "$child" "$signal"
  done < <(list_child_pids "$pid")

  kill "$signal" "$pid" 2>/dev/null || true
}

collect_port_pids() {
  local port
  local pid
  for port in "${PORTS[@]}"; do
    while read -r pid; do
      [ -n "$pid" ] || continue
      if is_project_dev_pid "$pid"; then
        add_pid "$pid"
      fi
    done < <(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
  done
}

collect_known_dev_pids() {
  local pid
  local pattern
  local patterns=(
    "$PROJECT_ROOT/scripts/dev.sh"
    "$PROJECT_ROOT/node_modules/.bin/convex dev"
    "$PROJECT_ROOT/node_modules/convex/"
    "bash scripts/dev.sh"
    "npx --yes convex dev"
  )

  for pattern in "${patterns[@]}"; do
    while read -r pid; do
      [ -n "$pid" ] || continue
      if is_project_dev_pid "$pid"; then
        add_pid "$pid"
      fi
    done < <(pgrep -f "$pattern" 2>/dev/null || true)
  done
}

print_targets() {
  local pid
  echo "Cleaning dev services in $PROJECT_ROOT"
  while read -r pid; do
    [ -n "$pid" ] || continue
    local cmd
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    if [ -n "$cmd" ]; then
      echo "  - PID $pid: $cmd"
    else
      echo "  - PID $pid"
    fi
  done <<< "$TARGET_PIDS"
}

cleanup_targets() {
  local pid
  local signal="$1"
  while read -r pid; do
    [ -n "$pid" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      kill_process_tree "$pid" "$signal"
    fi
  done <<< "$TARGET_PIDS"
}

collect_surviving_pids() {
  local pid
  local survivors=""
  while read -r pid; do
    [ -n "$pid" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      if [ -z "$survivors" ]; then
        survivors="$pid"
      else
        survivors="$survivors
$pid"
      fi
    fi
  done <<< "$TARGET_PIDS"
  printf '%s' "$survivors"
}

print_port_listeners() {
  local port
  local found=0
  local output
  for port in "${PORTS[@]}"; do
    output="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
    [ -n "$output" ] || continue
    if [ "$found" -eq 0 ]; then
      printf '%s\n' "$output"
      found=1
    else
      printf '%s\n' "$output" | tail -n +2
    fi
  done
  if [ "$found" -eq 0 ]; then
    echo "  (none)"
  fi
}

# Collect PIDs from port listeners and known dev process patterns
collect_port_pids
collect_known_dev_pids

if [ "$(count_pids)" -eq 0 ]; then
  echo "No dev services detected."
  exit 0
fi

print_targets

echo "Sending SIGTERM..."
cleanup_targets "-TERM"
sleep 2

REMAINING_PIDS="$(collect_surviving_pids)"

if [ -n "$REMAINING_PIDS" ]; then
  echo "Force killing remaining processes..."
  TARGET_PIDS="$REMAINING_PIDS"
  cleanup_targets "-KILL"
  sleep 1
fi

STUCK_PIDS="$(collect_surviving_pids)"
if [ -n "$STUCK_PIDS" ]; then
  echo "error: Could not terminate the following Convex dev process(es):"
  while read -r pid; do
    [ -n "$pid" ] || continue
    local_cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    if [ -n "$local_cmd" ]; then
      echo "  - PID $pid: $local_cmd"
    else
      echo "  - PID $pid"
    fi
  done <<< "$STUCK_PIDS"
  echo "These are often stuck in an uninterruptible OS wait state; restart the machine before retrying."
  echo "Current listeners on tracked dev ports:"
  print_port_listeners
  exit 1
fi

# Optional: truncate stale log files.
if [ "${CLEAN_LOGS:-}" = "1" ]; then
  echo "Truncating log files..."
  for f in "$PROJECT_ROOT/logs/"*.log; do
    [ -f "$f" ] && : > "$f" && echo "  - truncated $f"
  done
fi

echo "Done. Current listeners on tracked dev ports:"
print_port_listeners
