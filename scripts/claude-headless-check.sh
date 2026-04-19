#!/usr/bin/env bash
# Runs Claude Code in headless mode with DEBUG telemetry enabled.
# Useful for quick proxy + Claude validation from the terminal or CI.

set -euo pipefail

if ! command -v claude >/dev/null 2>&1; then
  echo "error: claude CLI is not installed or not in PATH." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

mkdir -p logs

ENV_FILE="${CLAUDE_HEADLESS_ENV_FILE:-.env.local}"
if [ "${CLAUDE_HEADLESS_LOAD_ENV_FILE:-1}" != "0" ] && [ -f "$ENV_FILE" ]; then
  preserved_env_file="$(mktemp)"
  env | awk -F= '
    $1 ~ /^CLAUDE_HEADLESS_/ ||
    $1 ~ /^E2E_/ ||
    $1 ~ /^CODEBUFF_/ ||
    $1 ~ /^CONVEX_/ ||
    $1 == "LOG_LEVEL" ||
    $1 == "DEBUG" { print }
  ' > "$preserved_env_file"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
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

json_escape() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '%s' "$value"
}

run_proxy_preflight() {
  if [ "${CLAUDE_HEADLESS_PREFLIGHT:-1}" = "0" ]; then
    return 0
  fi

  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required for proxy preflight." >&2
    return 1
  fi

  local preflight_target="${CLAUDE_HEADLESS_PREFLIGHT_TARGET:-auto}"
  case "$preflight_target" in
    auto)
      # When E2E targets are explicit, prefer that signal first so local-only
      # runs don't unexpectedly preflight gateway just because gateway envs exist.
      local e2e_targets_normalized
      e2e_targets_normalized="$(printf '%s' "${E2E_TARGETS:-local,gateway}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
      local has_local=0
      local has_gateway=0
      if [[ ",$e2e_targets_normalized," == *",local,"* ]]; then
        has_local=1
      fi
      if [[ ",$e2e_targets_normalized," == *",gateway,"* ]]; then
        has_gateway=1
      fi

      if [ "$has_local" = "1" ] && [ "$has_gateway" = "0" ]; then
        preflight_target="local"
      elif [ "$has_gateway" = "1" ] && [ "$has_local" = "0" ]; then
        preflight_target="gateway"
      elif [ -n "${E2E_GATEWAY_BASE_URL:-}" ]; then
        preflight_target="gateway"
      else
        preflight_target="local"
      fi
      ;;
    local|gateway)
      ;;
    *)
      echo "error: CLAUDE_HEADLESS_PREFLIGHT_TARGET must be auto|local|gateway." >&2
      return 1
      ;;
  esac

  local default_base_url
  local default_chat_path
  local default_api_key
  if [ "$preflight_target" = "gateway" ]; then
    default_base_url="${E2E_GATEWAY_BASE_URL:-}"
    default_chat_path="${E2E_GATEWAY_CHAT_PATH:-/v1/chat/completions}"
    default_api_key="${E2E_GATEWAY_API_KEY:-}"
  else
    default_base_url="${E2E_LOCAL_BASE_URL:-http://127.0.0.1:3211}"
    default_chat_path="${E2E_LOCAL_CHAT_PATH:-/v1/chat/completions}"
    default_api_key="${E2E_LOCAL_API_KEY:-}"
  fi

  local base_url="${CLAUDE_HEADLESS_PREFLIGHT_BASE_URL:-$default_base_url}"
  local chat_path="${CLAUDE_HEADLESS_PREFLIGHT_CHAT_PATH:-$default_chat_path}"
  local api_key="${CLAUDE_HEADLESS_PREFLIGHT_API_KEY:-$default_api_key}"
  local model="${CLAUDE_HEADLESS_PREFLIGHT_MODEL:-${CODEBUFF_DEFAULT_REQUEST_MODEL:-z-ai/glm-5.1}}"
  local prompt="${CLAUDE_HEADLESS_PREFLIGHT_PROMPT:-Reply with exactly E2E_OK}"
  local timeout_seconds="${CLAUDE_HEADLESS_PREFLIGHT_TIMEOUT_SECONDS:-90}"

  if [ -z "$base_url" ]; then
    echo "error: missing preflight base URL. Set CLAUDE_HEADLESS_PREFLIGHT_BASE_URL or E2E_*_BASE_URL." >&2
    return 1
  fi

  local normalized_base_url="${base_url%/}"
  if [[ "$chat_path" != /* ]]; then
    chat_path="/$chat_path"
  fi
  local url="${normalized_base_url}${chat_path}"

  local escaped_model
  local escaped_prompt
  escaped_model="$(json_escape "$model")"
  escaped_prompt="$(json_escape "$prompt")"
  local payload
  payload="$(printf '{"model":"%s","stream":false,"messages":[{"role":"user","content":"%s"}]}' "$escaped_model" "$escaped_prompt")"

  local response_file
  response_file="$(mktemp)"
  local http_status
  if [ -n "$api_key" ]; then
    if ! http_status="$(curl -sS --max-time "$timeout_seconds" -o "$response_file" -w "%{http_code}" \
      -H "Content-Type: application/json" \
      -H "Authorization: Bearer $api_key" \
      -d "$payload" \
      "$url")"; then
      rm -f "$response_file"
      echo "error: proxy preflight request failed for $url" >&2
      return 1
    fi
  else
    if ! http_status="$(curl -sS --max-time "$timeout_seconds" -o "$response_file" -w "%{http_code}" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "$url")"; then
      rm -f "$response_file"
      echo "error: proxy preflight request failed for $url" >&2
      return 1
    fi
  fi

  if ! [[ "$http_status" =~ ^[0-9]{3}$ ]]; then
    rm -f "$response_file"
    echo "error: proxy preflight returned invalid HTTP status: $http_status" >&2
    return 1
  fi

  if [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
    local preview
    preview="$(head -c 300 "$response_file" | tr '\n' ' ')"
    rm -f "$response_file"
    echo "error: proxy preflight failed ($http_status) for $url" >&2
    echo "body: ${preview}" >&2
    return 1
  fi

  if ! grep -q "E2E_OK" "$response_file"; then
    echo "warn: preflight succeeded but response did not contain E2E_OK marker." >&2
  fi

  rm -f "$response_file"
  echo "+ preflight ok target=${preflight_target} url=${url} status=${http_status}" >&2
}

run_proxy_preflight

PROMPT="${CLAUDE_HEADLESS_PROMPT:-Reply with exactly E2E_OK}"
if [ $# -gt 0 ]; then
  PROMPT="$*"
fi

MODEL="${CLAUDE_HEADLESS_MODEL:-sonnet}"
OUTPUT_FORMAT="${CLAUDE_HEADLESS_OUTPUT_FORMAT:-stream-json}"
PERMISSION_MODE="${CLAUDE_HEADLESS_PERMISSION_MODE:-bypassPermissions}"
OUT_FILE="${CLAUDE_HEADLESS_OUT_FILE:-logs/claude-headless-check.jsonl}"
ERR_FILE="${CLAUDE_HEADLESS_ERR_FILE:-logs/claude-headless-check.stderr.log}"
VERBOSE="${CLAUDE_HEADLESS_VERBOSE:-1}"
DEBUG_VALUE="${DEBUG:-true}"

if [ "$OUTPUT_FORMAT" = "stream-json" ] && [ "$VERBOSE" = "0" ]; then
  echo "warn: stream-json output requires --verbose; enabling --verbose automatically." >&2
  VERBOSE="1"
fi

cmd=(
  claude
  -p
  "$PROMPT"
  --model
  "$MODEL"
  --output-format
  "$OUTPUT_FORMAT"
  --permission-mode
  "$PERMISSION_MODE"
)

if [ "$VERBOSE" != "0" ]; then
  cmd+=(--verbose)
fi

if [ -n "${CLAUDE_HEADLESS_MAX_BUDGET_USD:-}" ]; then
  cmd+=(--max-budget-usd "${CLAUDE_HEADLESS_MAX_BUDGET_USD}")
fi

echo "+ DEBUG=${DEBUG_VALUE} ${cmd[*]}" >&2
echo "+ stdout log: ${OUT_FILE}" >&2
echo "+ stderr log: ${ERR_FILE}" >&2

set +e
DEBUG="${DEBUG_VALUE}" "${cmd[@]}" \
  2> >(tee "$ERR_FILE" >&2) \
  | tee "$OUT_FILE"
command_exit_code=${PIPESTATUS[0]}
set -e

debug_log_path="$(
  {
    sed -nE 's/^[[:space:]]*Logging to:[[:space:]]*(.+)$/\1/p' "$ERR_FILE" 2>/dev/null
    sed -nE 's/^[[:space:]]*Logging to:[[:space:]]*(.+)$/\1/p' "$OUT_FILE" 2>/dev/null
  } | tail -n 1
)"
if [ -n "$debug_log_path" ]; then
  debug_log_path="${debug_log_path%;}"
  echo "+ claude debug log: ${debug_log_path}" >&2
fi

exit "$command_exit_code"
