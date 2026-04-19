# codebuff-proxy

Convex-based OpenAI-compatible proxy for Codebuff.

This project exposes `v1`-style endpoints (chat/models/ads/web-search/freebuff-session) and forwards chat traffic to:

- `https://www.codebuff.com/api/v1/chat/completions`

## TL;DR

- OpenAI-compatible chat routes are available at:
  - `POST /v1/chat/completions`
  - `POST /api/v1/chat/completions`
- Codebuff web-search mirror routes are available at:
  - `POST /v1/web-search`
  - `POST /api/v1/web-search`
- Freebuff session mirror routes are available at:
  - `GET|POST|DELETE /v1/freebuff/session`
  - `GET|POST|DELETE /api/v1/freebuff/session`
- Chat `model` is pass-through (no alias remapping).
- If `run_id` is missing, proxy auto-creates one via `POST /api/v1/agent-runs`.
- Auto-created `run_id` values are cached per same client + same agent + same upstream account.
- If an auto-created `run_id` is stale (`400/404`), proxy retries once with a fresh run.
- `cost_mode` defaults to `free` unless caller explicitly overrides.
- In free mode, proxy auto-recovers freebuff waiting-room sessions (`409/410/426/428/429`) and retries chat once with a fresh `freebuff_instance_id`.
- Recovered freebuff sessions are cached per upstream API key (hashed) so each account/token gets its own preserved session.
- `bun run dev` writes logs to `./logs/convex.log` (overwritten on each run).
- Local convenience scripts: `dev`, `dev:clean`, `dev:local`, `dev:cloud`, `test`, `test:local`, `claude:headless:check`.
- Prod helper scripts: `deploy:prod`, `env:list:prod`, `env:push:prod` (use `.env.deploy`).
- Convex runtime env override pattern: `bun run --env-file .env <script>` (for example, `bun run --env-file .env dev`).
- `convex deploy` does **not** push local `.env*` values into Convex cloud env vars.
- Update Convex cloud env vars explicitly with `convex env set --from-file` (see `env:push:prod`).

## API Surface

| Route | Method | Behavior |
|---|---|---|
| `/v1/chat/completions` | `POST` | OpenAI-compatible chat proxy to Codebuff chat endpoint |
| `/api/v1/chat/completions` | `POST` | Mirror path for Codebuff-style clients |
| `/v1/models` | `GET` | Static model list from `CODEBUFF_MODELS` |
| `/api/v1/models` | `GET` | Mirror path for models list |
| `/v1/ads` | `POST` | Proxy to Codebuff ads endpoint with optional body defaults |
| `/api/v1/ads` | `POST` | Mirror path for ads |
| `/v1/web-search` | `POST` | Proxy to Codebuff web-search endpoint |
| `/api/v1/web-search` | `POST` | Mirror path for web-search |
| `/v1/freebuff/session` | `GET` | Proxy to Codebuff freebuff waiting-room session endpoint |
| `/v1/freebuff/session` | `POST` | Proxy to Codebuff freebuff waiting-room session endpoint |
| `/v1/freebuff/session` | `DELETE` | Proxy to Codebuff freebuff waiting-room session endpoint |
| `/api/v1/freebuff/session` | `GET` | Mirror path for freebuff waiting-room session |
| `/api/v1/freebuff/session` | `POST` | Mirror path for freebuff waiting-room session |
| `/api/v1/freebuff/session` | `DELETE` | Mirror path for freebuff waiting-room session |
| `/api/anthropic/v1/messages` | `POST` | Anthropic-compatible reference route (unused — Codebuff endpoint only) |
| `/api/anthropic/v1/messages/count_tokens` | `POST` | Anthropic-compatible reference route (unused — Codebuff endpoint only) |

## Core Behavior

### Auth routing

- Request key sources (in priority):
  1. `x-api-key`
  2. `x-codebuff-api-key`
  3. `Authorization: Bearer <key>`
- Fallback: `CODEBUFF_PLATFORM_API_KEY`
- Placeholder handling: if request key equals `CODEBUFF_PROXY_PLACEHOLDER_API_KEY`, proxy falls back to platform key.

### Model handling

- Chat request `model` is forwarded as-is.
- If caller omits `model` (or sends blank), proxy falls back to `CODEBUFF_DEFAULT_REQUEST_MODEL`, then hard default `z-ai/glm-5.1`.

### User-agent handling

- If caller sends `User-Agent`, proxy forwards it.
- Else if `CODEBUFF_CLIENT_USER_AGENT` is set, proxy uses it exactly.
- Else proxy builds default shape `ai-sdk/openai-compatible/${version}/codebuff` using:
  1. `CODEBUFF_OPENAI_COMPAT_UA_VERSION` (resolved once at startup/module load)
  2. fallback version `0.0.0-test`

### Auto `run_id` creation

If `codebuff_metadata.run_id` is missing:

1. proxy calls `POST /api/v1/agent-runs` with `{"action":"START","agentId":...}`
2. returned `run_id` is injected into outbound chat payload
3. response includes header `x-codebuff-run-id`

If run creation fails, request returns `502`.
If an auto-created run is stale and upstream returns `400/404`, proxy re-creates a run once and retries chat once.

Agent Run cache behavior (for auto-created `run_id`):

- Proxy keeps a Convex-backed cache and reuses `run_id` for the same cache key across requests.
- Cache key is `<hashed-upstream-api-key, agentId, client-identity>`. API keys are hashed (FNV-1a with salt) so plaintext secrets are never persisted in the cache table.
- Client identity resolution order (for cache key only):
  1. `x-codebuff-client-id` header (always trusted — caller explicitly sent it)
  2. `codebuff_metadata.client_id` (trusted only if it differs from `CODEBUFF_DEFAULT_CLIENT_ID`, to prevent env-default identity collapse)
  3. hashed request API key fingerprint (`api_key:<hash>`), excluding placeholder key
  4. if none resolves, cache is skipped for safety (no cross-client guessing)
- Cache entries have a configurable TTL (`CODEBUFF_AGENT_RUN_CACHE_TTL_MS`, default 30 min). After expiry, a fresh `run_id` is created. This provides session isolation across Claude Code restarts.
- When cached run becomes stale (`400/404`), proxy evicts that cache entry, creates a fresh run once, and retries once.
- Cache can be disabled with `CODEBUFF_AGENT_RUN_CACHE=0`.
- Cache entry cap is configurable via `CODEBUFF_AGENT_RUN_CACHE_MAX_ENTRIES` (default `512`, least-recently-used entries are retained by insertion refresh).
- Concurrent writes for the same cache key are deduped; the newest row is kept.

Default auto-created run `agentId` selection:

1. `x-codebuff-agent-id` header
2. request `codebuff_metadata.agent_id`
3. `CODEBUFF_RUN_AGENT_ID` env override
4. if request resolves to `cost_mode=free`, model-based free defaults (`base2-free`/`file-picker`/`file-picker-max`/`thinker-with-files-gemini`)
5. otherwise paid default `base2`

### `cost_mode` default and override

`cost_mode` resolution order:

1. `x-codebuff-cost-mode` header (explicit override)
2. existing `codebuff_metadata.cost_mode` in request body
3. `CODEBUFF_DEFAULT_COST_MODE`
4. hard default: `free`

This means minimal OpenAI-style calls work without adding a `cost_mode` header.

### Freebuff session auto-recovery

When chat runs in free mode (`cost_mode=free`), the proxy can self-heal freebuff waiting-room/session errors without requiring caller-side `attach/join` orchestration.

- Enabled by default via `CODEBUFF_AUTO_FREEBUFF_SESSION=1`.
- Trigger statuses: `409`, `410`, `426`, `428`, `429`.
- Recovery flow:
  1. Clear cached freebuff instance id for this upstream API key (if caching enabled).
  2. `POST /api/v1/freebuff/session` to request/refresh a session.
  3. Poll `GET /api/v1/freebuff/session` until active (bounded by wait/poll envs).
  4. Inject `codebuff_metadata.freebuff_instance_id` and retry chat once.
- On success, response includes `x-freebuff-instance-id`.
- Freebuff session cache key is token-scoped: `freebuff_session\0<hashed-upstream-api-key>`.
- Cache can be disabled with `CODEBUFF_FREEBUFF_SESSION_CACHE=0`.

This is independent from E2E runner modes (`E2E_FREEBUFF_SESSION_MODE=off|attach|join`). For normal proxy usage, keep E2E mode `off` and let proxy auto-recovery handle session setup.

### `/v1/models`

- Models endpoint is static and configurable via `CODEBUFF_MODELS` (comma-separated).
- It does not query upstream models dynamically.

### Streaming keepalive

- For streaming chat/messages, the proxy injects SSE keepalive comments (`: keepalive`) while relaying upstream output.
- Default heartbeat interval is `15000` ms.
- Interval override precedence:
  1. codebuff route override (`CODEBUFF_SSE_HEARTBEAT_INTERVAL_MS`)
  2. shared override (`PROXY_SSE_HEARTBEAT_INTERVAL_MS`)
  3. default `15000`
- Set interval to `0` to disable proxy keepalive comments.

### Upstream fetch timeouts

Convex HTTP actions have a hard 600s timeout. The proxy self-imposes deadlines well before that limit so it can return proper HTTP error responses (504) instead of being terminated externally.

- **Connect timeout** (`CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS`, default 30s): Max ms to wait for upstream response headers. Applies to all Codebuff upstream fetches.
- **Stream connect timeout override** (`CODEBUFF_STREAM_CONNECT_TIMEOUT_MS`, default 30s): Optional stream-only override for chat completions when `stream=true`. Falls back to `CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS` when unset.
- For non-streaming chat requests, a 2× multiplier is applied to `CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS` (default 60s total) to cover body download.
- For cloud/gateway paths with freebuff queue pressure (for example transient `502/524` at edge), set `CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS=60000` in Convex cloud env to reduce early aborts.
- **Idle timeout** (`CODEBUFF_UPSTREAM_IDLE_TIMEOUT_MS`, default 2 min): Max ms without data from upstream during SSE stream relay. Uses per-read `Promise.race()` — resets each time data arrives. If upstream stalls mid-stream, proxy aborts the relay with a `chat.stream_idle_timeout` log entry.
- **Run creation timeout** (`CODEBUFF_RUN_CREATE_TIMEOUT_MS`, default 30s): Max ms for `POST /api/v1/agent-runs` requests.
- When a timeout fires, proxy returns `504 Upstream response timeout` instead of hanging until Convex kills the action.
- `req.signal` is NOT used — Convex's default runtime does not implement it.

### Tool/function calling and structured output

- Proxy is payload pass-through for OpenAI-style chat body fields.
- Function/tool calling and structured output behavior depends on upstream model/provider support.

### Grounding/web search note

- This proxy does not add a dedicated OpenAI-style grounding bridge inside chat completions.
- For Codebuff ecosystems, web search is a separate capability; this proxy mirrors it at `/v1/web-search` and `/api/v1/web-search`.

### Metadata emulation (`CODEBUFF_EMULATE_CLI_METADATA`)

- When enabled (default), the proxy injects Codebuff CLI-style `codebuff_metadata` defaults (client_id, session_id, device info) into outbound chat payloads if they're missing.
- If `x-freebuff-instance-id` is present and `codebuff_metadata.freebuff_instance_id` is missing, the proxy mirrors the header into metadata for freebuff waiting-room compatibility.
- Set `CODEBUFF_EMULATE_CLI_METADATA=0` to disable all metadata injection and forward only what the caller provides.

## Logs

When running `bun run dev`, proxy logs are written to `logs/{type}.log`:

- convex.log: Single-line key=value output from the Codebuff proxy (Convex HTTP actions, local backend). Each request emits `chat.request_started` / `chat.request_completed` pairs keyed by `req`.
- convex-cloud.log: Same output, but from a cloud deployment session (`bun run dev --cloud`).

Console output is color-prefixed with `[CONVEX]`. Log files are uncolored single-line format (no JSON blobs).

Key fields: `req` (request ID), `model`, `stream`, `hasRun`, `run` (run ID), `agent`, `status`, `dur` (duration ms), `wait` (upstream header wait ms).

Log files are overwritten on each run. Use `tail -f logs/convex.log` to follow live output.

## Gotchas

- **Convex hard timeout**: Convex HTTP actions have a 600s hard limit. The proxy self-imposes earlier deadlines (30s connect, 2min idle, 30s run-create) so it can return `504` instead of being killed externally.
- **`req.signal` not available**: Convex's default runtime does not implement `AbortSignal`. Timeouts use `Promise.race()` with `setTimeout` instead.
- **`convex deploy` does not push env vars**: Deploying only pushes functions. Use `convex env set --from-file .env` (or `bun run env:push:prod`) to sync env vars explicitly.
- **Placeholder API key fallback**: If the request key equals `CODEBUFF_PROXY_PLACEHOLDER_API_KEY` (default: `cmux-use-platform-key`), the proxy falls back to `CODEBUFF_PLATFORM_API_KEY` — useful for clients that must send *some* key but don't have their own.
- **Cache key hashing**: Agent run cache keys hash API keys with FNV-1a + salt so plaintext secrets are never persisted in the Convex table.

## Repository Layout

```
convex/
  http.ts                           # Route registration (edit to add/remove HTTP routes)
  codebuff_openai_proxy_http.ts     # Main OpenAI-compatible proxy (chat/models/ads/web-search/freebuff-session)
  agent_run_cache.ts                # Internal Convex run cache query/mutation helpers
  anthropic_proxy_http.ts           # Anthropic-compatible reference proxy (unused — Codebuff endpoint only)
  schema.ts                         # Convex schema for agent_run_cache table
  *.test.ts                         # Vitest suites (no network; see tests for mock patterns)
  _generated/                       # Autogenerated by `convex dev` — do NOT edit
scripts/
  dev.sh                            # Convex dev launcher with log appending
  dev-clean.sh                      # Kill lingering project convex dev processes; checks local backend + dashboard ports
  run-with-local-dev.sh             # E2E wrapper: auto-start local Convex dev when local target is enabled
  chat-completions-e2e.ts           # Network/integration E2E runner
  claude-headless-check.sh          # Claude Code headless debug check (DEBUG=true + stream-json)
  freebuff-proxy.py                 # Standalone Python proxy (aiohttp-based; independent of Convex)
```

`CLAUDE.md` and `AGENTS.md` are symlinks to `README.md` — edit `README.md` only.

## Quick Start

```bash
cp .env.example .env.local
# optional source file for env:push:prod:
cp .env.example .env
# create .env.deploy with CONVEX_DEPLOY_KEY for prod helper scripts
bun install
bun run test
# first-time local deployment setup (creates isolated backend with own DB):
npx convex dev --local --once
bun run dev
# or run with explicit env file overrides:
bun run dev:local
# sync cloud env vars explicitly (deploy does not do this):
bun run env:list:prod
bun run env:push:prod
```

`bun run dev` starts Convex locally (default HTTP port `3211`, cloud port `3210`) and writes runtime output to `./logs/convex.log` (overwritten each run).
**Local deployment isolation**: `npx convex dev --local --once` creates a project-specific local deployment with its own SQLite database. The `CONVEX_DEPLOYMENT` value in `.env.local` (e.g. `anonymous:anonymous-codebuff-proxy`) uniquely identifies this project's backend — separate projects get separate deployment names and databases, preventing schema/data collisions. Other `convex dev` flows without `--local` may prompt for a cloud account and deploy to Convex Cloud instead. See [Convex local deployments docs](https://docs.convex.dev/cli/local-deployments).
Override local backend ports by setting `CONVEX_LOCAL_CLOUD_PORT` and `CONVEX_LOCAL_SITE_PORT` together (both required; this also passes `--local` to `convex dev`), e.g. `CONVEX_LOCAL_CLOUD_PORT=4210 CONVEX_LOCAL_SITE_PORT=4211 bun run dev`.
Use `bun run dev:local` (`.env.local`) for local env-file overrides, or the generic pattern `bun run --env-file .env <script>` when needed.
`bun run dev --cloud` (or `bun run dev:cloud`) connects to a Convex Cloud deployment using `CONVEX_DEPLOY_KEY` from `.env.deploy` and writes to `./logs/convex-cloud.log`. Useful for monitoring live prod traffic.
Use `.env.deploy` (for `CONVEX_DEPLOY_KEY`) with `bun run env:list:prod` / `bun run env:push:prod`; `env:push:prod` reads values from `.env`.

## Minimal OpenAI-style Example

```bash
curl http://127.0.0.1:3211/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{
    "model": "z-ai/glm-5.1",
    "messages": [
      { "role": "user", "content": "Hello" }
    ],
    "stream": true
  }'
```

Optional override example:

```bash
curl http://127.0.0.1:3211/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "x-codebuff-cost-mode: paid" \
  -d '{
    "model": "minimax/minimax-m2.7",
    "messages": [
      { "role": "user", "content": "Reply with exactly: OK" }
    ],
    "stream": false
  }'
```

## Environment Variables

### Codebuff proxy

- `CODEBUFF_PROXY_BASE_URL`
- `CODEBUFF_PLATFORM_API_KEY`
- `CODEBUFF_PROXY_PLACEHOLDER_API_KEY`
- `CODEBUFF_MODELS` (default: `z-ai/glm-5.1,minimax/minimax-m2.7,google/gemini-2.5-flash-lite,google/gemini-3.1-flash-lite-preview,google/gemini-3.1-pro-preview`)
- `CODEBUFF_OPENAI_COMPAT_UA_VERSION`
- `CODEBUFF_CLIENT_USER_AGENT`
- `CODEBUFF_PROXY_LOG_LEVEL` (or `LOG_LEVEL`)
- `CODEBUFF_EMULATE_CLI_METADATA`
- `CODEBUFF_DEFAULT_CLIENT_ID`
- `CODEBUFF_DEFAULT_RUN_ID`
- `CODEBUFF_DEFAULT_COST_MODE`
- `CODEBUFF_AUTO_CREATE_RUN_ID`
- `CODEBUFF_AGENT_RUN_CACHE` (`0` disables; default enabled)
- `CODEBUFF_AGENT_RUN_CACHE_MAX_ENTRIES` (default `512`)
- `CODEBUFF_AGENT_RUN_CACHE_TTL_MS` (default `1800000` = 30 min)
- `CODEBUFF_CACHE_KEY_SALT` (default `cmux-use-platform-key`)
- `CODEBUFF_RUN_AGENT_ID`
- `CODEBUFF_DEFAULT_REQUEST_MODEL` (hard default: `z-ai/glm-5.1`)
- `CODEBUFF_AUTO_FREEBUFF_SESSION` (`0` disables freebuff auto-recovery; default enabled)
- `CODEBUFF_FREEBUFF_SESSION_CACHE` (`0` disables freebuff instance cache; default enabled)
- `CODEBUFF_FREEBUFF_SESSION_TTL_MS` (default `3300000` = 55 min)
- `CODEBUFF_FREEBUFF_SESSION_WAIT_MS` (default `120000` = 2 min; `0` disables polling wait loop)
- `CODEBUFF_FREEBUFF_SESSION_POLL_MS` (default `5000`; `0` disables polling wait loop)
- `CODEBUFF_SSE_HEARTBEAT_INTERVAL_MS`
- `CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS` (default `30000` = 30s)
- `CODEBUFF_STREAM_CONNECT_TIMEOUT_MS` (default `30000` = 30s; stream chat only)
- `CODEBUFF_UPSTREAM_IDLE_TIMEOUT_MS` (default `120000` = 2 min)
- `CODEBUFF_RUN_CREATE_TIMEOUT_MS` (default `30000` = 30s)
- `CODEBUFF_DEFAULT_SESSION_ID`
- `CODEBUFF_DEVICE_OS`
- `CODEBUFF_DEVICE_TIMEZONE`
- `CODEBUFF_DEVICE_LOCALE`
- `PROXY_SSE_HEARTBEAT_INTERVAL_MS`

### Convex dev

- `CONVEX_LOCAL_CLOUD_PORT` (local backend cloud port override; must pair with `CONVEX_LOCAL_SITE_PORT`)
- `CONVEX_LOCAL_SITE_PORT` (local backend site/HTTP port override; must pair with `CONVEX_LOCAL_CLOUD_PORT`)

### Chat E2E runner

- `E2E_TARGETS` (`local,gateway` by default)
- `E2E_TIMEOUT_MS` (request timeout; default `240000`)
- `E2E_LOCAL_BASE_URL` (default `http://127.0.0.1:3211`)
- `E2E_LOCAL_CHAT_PATH` (default `/v1/chat/completions`)
- `E2E_LOCAL_API_KEY` (optional)
- `E2E_GATEWAY_BASE_URL` (required for `gateway` target)
- `E2E_GATEWAY_CHAT_PATH` (default `/v1/chat/completions`)
- `E2E_GATEWAY_API_KEY` (required for `gateway` target)
- `E2E_AUTO_START_LOCAL_DEV` (`1` by default; auto-starts local Convex dev when `E2E_TARGETS` includes `local` and local proxy is unreachable)
- `E2E_LOCAL_DEV_LOAD_ENV_FILE` (`1` by default; loads `E2E_LOCAL_DEV_ENV_FILE` before readiness checks and local-dev startup)
- `E2E_LOCAL_DEV_ENV_FILE` (default `.env.local`; env file used when auto-starting local Convex dev)
- `E2E_LOCAL_DEV_HEALTH_PATH` (default `/v1/models`; readiness probe path for local proxy)
- `E2E_LOCAL_DEV_READY_TIMEOUT_SECONDS` (default `90`)
- `E2E_LOCAL_DEV_READY_POLL_INTERVAL_SECONDS` (default `1`)
- `E2E_LOCAL_DEV_LOG_FILE` (default `logs/convex.log`; local auto-start dev output log)
- `E2E_LOCAL_DEV_CLEAR_LOG` (`1` truncates `E2E_LOCAL_DEV_LOG_FILE` before start; default `0`)
- `E2E_LOCAL_DEV_KEEP_RUNNING` (`1` keeps auto-started local Convex dev running after wrapper exits; default `0`)
- `E2E_TRANSIENT_RETRY_ATTEMPTS` (default `2`; total attempts for JSON/SSE cases)
- `E2E_TRANSIENT_RETRY_STATUSES` (default `502,524`; use `none` to disable status-based retries)
- `E2E_TRANSIENT_RETRY_BASE_DELAY_MS` (default `1500`; exponential backoff base delay)
- `E2E_CLIENT_ID` (default `codebuff-proxy-e2e`; runner appends `-local` / `-gateway`)
- `E2E_CLIENT_ID_TRANSPORT` (`metadata` by default; options: `metadata`, `header`, `both`)
- `E2E_ASSERT_RUN_CACHE` (`0` disables run-cache reuse assertions; default enabled)
- `E2E_FREEBUFF_SESSION_MODE` (`off` by default; options: `off`, `attach`, `join`)
- `E2E_FREEBUFF_SESSION_TARGETS` (`local` by default; options: `local,gateway`, `all`, `none`; controls which targets perform `join` session orchestration)
- `E2E_FREEBUFF_INSTANCE_ID` (shared instance ID for `attach` mode)
- `E2E_LOCAL_FREEBUFF_INSTANCE_ID` (target-specific override for local `attach` mode)
- `E2E_GATEWAY_FREEBUFF_INSTANCE_ID` (target-specific override for gateway `attach` mode)
- `E2E_FREEBUFF_SESSION_PATH` (default `/v1/freebuff/session`; used by `join` mode)
- `E2E_FREEBUFF_SESSION_POLL_INTERVAL_MS` (default `5000`)
- `E2E_FREEBUFF_SESSION_WAIT_MS` (default `120000`)
- `E2E_FREEBUFF_SESSION_CLEANUP` (`0` disables `DELETE /freebuff/session`; default enabled)
- `E2E_STRICT_RUN_CACHE_TARGETS` (default `local`; options: `local,gateway`, `all`, `none`)

`join` mode now logs each session snapshot while polling (`status`, `position`, `etaSeconds`, `instanceId`, `elapsedMs`) so long waiting-room queues are visible during E2E runs.

OpenAI-compatible chat gateways (for example NewAPI chat-only deployments) commonly **do not expose** `/v1/freebuff/session` or `/api/v1/freebuff/session`. Keep `E2E_FREEBUFF_SESSION_TARGETS=local` unless your gateway explicitly proxies Freebuff session routes.
When `E2E_TARGETS` includes `local`, E2E wrappers now auto-start local Convex dev if needed (using `.env.local` by default), wait for readiness, then run tests.

Safety note: `join` mode can supersede an active freebuff CLI session on the same account. Use `off` or `attach` unless you are running E2E on a dedicated test account/session.
For proxy integration tests, `off` is the safest default because proxy freebuff auto-recovery already handles waiting-room setup.

### Claude headless check

- `CLAUDE_HEADLESS_PROMPT` (default `Reply with exactly E2E_OK`)
- `CLAUDE_HEADLESS_MODEL` (default `sonnet`)
- `CLAUDE_HEADLESS_OUTPUT_FORMAT` (default `stream-json`)
- `CLAUDE_HEADLESS_PERMISSION_MODE` (default `bypassPermissions`)
- `CLAUDE_HEADLESS_VERBOSE` (`0` disables `--verbose`; default enabled)
- `CLAUDE_HEADLESS_MAX_BUDGET_USD` (optional)
- `CLAUDE_HEADLESS_OUT_FILE` (default `logs/claude-headless-check.jsonl`)
- `CLAUDE_HEADLESS_ERR_FILE` (default `logs/claude-headless-check.stderr.log`)
- `CLAUDE_HEADLESS_ENV_FILE` (default `.env.local`; auto-loaded when present)
- `CLAUDE_HEADLESS_LOAD_ENV_FILE` (`0` disables env-file auto-load; default enabled)

When `CLAUDE_HEADLESS_LOAD_ENV_FILE=1`, explicit environment variables passed at invocation time still take precedence (for example `CLAUDE_HEADLESS_PREFLIGHT=0`, `E2E_TARGETS=local`, `DEBUG=true`).
- `CLAUDE_HEADLESS_PREFLIGHT` (`0` disables proxy preflight; default enabled)
- `CLAUDE_HEADLESS_PREFLIGHT_TARGET` (`auto`, `local`, `gateway`; default `auto`)
- `CLAUDE_HEADLESS_PREFLIGHT_BASE_URL` (override preflight base URL)
- `CLAUDE_HEADLESS_PREFLIGHT_CHAT_PATH` (default target chat path or `/v1/chat/completions`)
- `CLAUDE_HEADLESS_PREFLIGHT_API_KEY` (override preflight API key)
- `CLAUDE_HEADLESS_PREFLIGHT_MODEL` (default `CODEBUFF_DEFAULT_REQUEST_MODEL` or `z-ai/glm-5.1`)
- `CLAUDE_HEADLESS_PREFLIGHT_PROMPT` (default `Reply with exactly E2E_OK`)
- `CLAUDE_HEADLESS_PREFLIGHT_TIMEOUT_SECONDS` (default `90`)
- `DEBUG` (script defaults to `true` if unset)

### Anthropic reference proxy (unused — Codebuff endpoint only)

- `ANTHROPIC_PROXY_BASE_URL`
- `ANTHROPIC_PLATFORM_API_KEY`
- `ANTHROPIC_PROXY_PLACEHOLDER_API_KEY`
- `ANTHROPIC_VERSION`

Note: The Anthropic proxy routes have **no self-imposed timeouts** (unlike the Codebuff proxy which uses `AbortController` + `setTimeout`). They rely solely on Convex's 600s hard limit.

## Dev and Verification

```bash
bun run test
bun run test:local                # test with .env.local
bun run test:e2e                  # real network chat E2E (local + gateway)
bun run test:e2e:smoke            # e2e with run-cache assertions disabled
bun run test:e2e:chat             # real network chat E2E (local + gateway; auto-starts local dev if needed)
bun run test:e2e:chat:local       # local target only (auto-starts local dev if needed)
bun run test:e2e:chat:gateway     # gateway target only
bun run test:e2e:chat:gateway:prod # gateway chat E2E with run-cache assertions disabled
bun run claude:headless:check     # headless Claude debug check (DEBUG=true)
bun run test:e2e:full             # always runs chat E2E and headless Claude check; auto-manages local dev if local target is enabled; fails if either fails
bun run test:e2e:prod             # gateway chat E2E + headless Claude check for prod validation
bun run typecheck
bun run typecheck:env             # typecheck with .env
bun run dev                       # convex dev (local backend)
bun run dev:clean                 # stop lingering convex dev processes (backend + dashboard); exits non-zero if a process is unkillable
bun run dev:local                 # convex dev with .env.local
bun run dev:cloud                 # convex dev against cloud deployment (reads CONVEX_DEPLOY_KEY from .env.deploy)
bun run deploy:prod               # convex deploy using .env.deploy
bun run env:list:prod             # list cloud env vars using .env.deploy
bun run env:push:prod            # push .env vars to cloud prod deployment
# equivalent generic pattern:
bun run --env-file .env deploy
```

Chat E2E examples:

```bash
# local dev server only
E2E_TARGETS=local \
E2E_LOCAL_BASE_URL=http://127.0.0.1:3211 \
E2E_CLIENT_ID=codebuff-proxy-e2e \
bun run test:e2e:chat

# force header transport for proxy-debugging
E2E_CLIENT_ID_TRANSPORT=header bun run test:e2e:chat

# gateway only
E2E_TARGETS=gateway \
E2E_GATEWAY_BASE_URL=https://newapi.example.com \
E2E_GATEWAY_API_KEY=YOUR_KEY \
bun run test:e2e:chat

# gateway prod validation profile (safe freebuff mode, relaxed run-cache checks)
bun run test:e2e:chat:gateway:prod

# run freebuff waiting-room join flow explicitly (can take over active freebuff CLI)
# default join targets are local only; gateway targets are skipped unless explicitly enabled
E2E_FREEBUFF_SESSION_MODE=join bun run test:e2e:chat

# enable join orchestration for every target (only if gateway proxies /freebuff/session)
E2E_FREEBUFF_SESSION_MODE=join \
E2E_FREEBUFF_SESSION_TARGETS=all \
bun run test:e2e:chat

# attach to an existing freebuff instance without joining/taking over
E2E_FREEBUFF_SESSION_MODE=attach \
E2E_FREEBUFF_INSTANCE_ID=YOUR_EXISTING_INSTANCE_ID \
bun run test:e2e:chat

# disable run cache assertions (debug only)
E2E_ASSERT_RUN_CACHE=0 bun run test:e2e:chat

# include headless Claude check after chat e2e
bun run test:e2e:full

# include headless Claude check after gateway prod profile
bun run test:e2e:prod
```

Current local test suite:

- `convex/codebuff_openai_proxy_http.test.ts`
- `convex/anthropic_proxy_http.test.ts`
- `scripts/chat-completions-e2e.ts` (network/integration runner for `z-ai/glm-5.1` + `minimax/minimax-m2.7`, including run_id cache reuse assertions)
