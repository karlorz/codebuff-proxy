#!/usr/bin/env bash
# Runs chat e2e and Claude headless check in one pass.
# Unlike a plain "cmd1 && cmd2", this always executes both checks and returns
# non-zero if either check fails.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

chat_exit_code=0
headless_exit_code=0

if bun run test:e2e:chat; then
  :
else
  chat_exit_code=$?
fi

# Preserve explicit DEBUG when provided; otherwise default to true for telemetry.
if DEBUG="${DEBUG:-true}" bash "${SCRIPT_DIR}/run-with-local-dev.sh" bun run claude:headless:check; then
  :
else
  headless_exit_code=$?
fi

if [ "$chat_exit_code" -ne 0 ] || [ "$headless_exit_code" -ne 0 ]; then
  echo "full e2e failed: chat_exit_code=${chat_exit_code} headless_exit_code=${headless_exit_code}" >&2
  exit 1
fi
