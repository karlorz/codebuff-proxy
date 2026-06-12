import { httpActionGeneric } from "convex/server";

type JsonRecord = Record<string, unknown>;

type UpstreamApiKeySource = "request" | "platform";

type UpstreamConfig = {
  baseUrl: string;
  apiKey: string;
  apiKeySource: UpstreamApiKeySource;
};

const DEFAULT_CODEBUFF_BASE_URL = "https://www.codebuff.com";
const DEFAULT_PLACEHOLDER_KEY = "cmux-use-platform-key";
// Matches the published @codebuff/sdk fallback when build-time version injection is absent.
const DEFAULT_OPENAI_COMPAT_UA_VERSION = "0.0.0-test";
const DEFAULT_USER_AGENT = buildCodebuffUserAgent(
  resolveOpenAiCompatUaVersion(process.env.CODEBUFF_OPENAI_COMPAT_UA_VERSION),
);
const DEFAULT_CODEBUFF_MODELS = [
  "minimax/minimax-m2.7",
  "z-ai/glm-5.1",
  "google/gemini-2.5-flash-lite",
  "google/gemini-3.1-flash-lite-preview",
] as const;
const DEFAULT_RUN_AGENT_ID = "base2-free";
const DEFAULT_PAID_RUN_AGENT_ID = "base2";
const DEFAULT_COST_MODE = "free";
const DEFAULT_REQUEST_MODEL = "z-ai/glm-5.1";
const DEFAULT_LOG_LEVEL = "info";
const DEFAULT_SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_AGENT_RUN_CACHE_MAX_ENTRIES = 512;
const DEFAULT_AGENT_RUN_CACHE_TTL_MS = 1_800_000; // 30 minutes
const DEFAULT_CACHE_KEY_SALT = DEFAULT_PLACEHOLDER_KEY;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS = DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS;
const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 120_000; // 2 minutes
const DEFAULT_RUN_CREATE_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_FREEBUFF_SESSION_CACHE_TTL_MS = 3_300_000; // 55 minutes
const DEFAULT_FREEBUFF_SESSION_WAIT_MS = 120_000; // 2 minutes
const DEFAULT_FREEBUFF_SESSION_POLL_MS = 5_000; // 5 seconds
const SSE_HEARTBEAT_PAYLOAD = new TextEncoder().encode(": keepalive\n\n");
const RUN_CACHE_GET_QUERY = "agent_run_cache:getByCacheKey";
const RUN_CACHE_UPSERT_MUTATION = "agent_run_cache:upsertByCacheKey";
const RUN_CACHE_DELETE_MUTATION = "agent_run_cache:deleteByCacheKey";
const FREEBUFF_SESSION_CACHE_PREFIX = "freebuff_session";
const FREE_MODE_MODEL_AGENT_IDS: Record<string, string> = {
  "minimax/minimax-m2.7": "base2-free",
  "z-ai/glm-5.1": "base2-free",
  "google/gemini-2.5-flash-lite": "file-picker",
  "google/gemini-3.1-flash-lite-preview": "file-picker-max",
};

type ActionRunContext = {
  runQuery: (...args: any[]) => Promise<any>;
  runMutation: (...args: any[]) => Promise<any>;
};

type ProxyLogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LOG_LEVEL_WEIGHTS: Record<ProxyLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

function normalizeLogLevel(level: unknown): ProxyLogLevel {
  if (typeof level !== "string") {
    return DEFAULT_LOG_LEVEL;
  }
  const normalized = level.trim().toLowerCase();
  if ((Object.keys(LOG_LEVEL_WEIGHTS) as string[]).includes(normalized)) {
    return normalized as ProxyLogLevel;
  }
  return DEFAULT_LOG_LEVEL;
}

const CACHED_LOG_LEVEL: ProxyLogLevel = normalizeLogLevel(
  process.env.CODEBUFF_PROXY_LOG_LEVEL ?? process.env.LOG_LEVEL,
);

function shouldLog(level: ProxyLogLevel): boolean {
  return LOG_LEVEL_WEIGHTS[level] >= LOG_LEVEL_WEIGHTS[CACHED_LOG_LEVEL];
}

function logErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function proxyLog(
  level: Exclude<ProxyLogLevel, "silent">,
  message: string,
  metadata?: JsonRecord,
): void {
  if (!shouldLog(level)) {
    return;
  }
  const parts = [message];
  if (metadata) {
    for (const [k, v] of Object.entries(metadata)) {
      if (v === undefined || v === null) continue;
      parts.push(`${k}=${v}`);
    }
  }
  const line = parts.join(" ");
  const logFn: (...args: unknown[]) => void =
    ({ debug: console.debug, info: console.info, warn: console.warn } as Record<string, typeof console.error>)[level] ??
    console.error;
  logFn("[codebuff-proxy]", line);
}

function createRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${Date.now().toString(36)}-${rand}`;
}

const BASE_PATH_SUFFIXES = [
  "/api/v1/chat/completions",
  "/api/v1/ads",
  "/api/v1/web-search",
  "/api/v1",
  "/v1/chat/completions",
  "/v1/models",
  "/v1/ads",
  "/v1/web-search",
  "/v1",
] as const;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function stripKnownBaseSuffix(value: string): string {
  let current = value;
  while (true) {
    const lower = current.toLowerCase();
    const matched = BASE_PATH_SUFFIXES.find((suffix) => lower.endsWith(suffix));
    if (!matched) {
      return current;
    }
    current = current.slice(0, current.length - matched.length);
    current = trimTrailingSlash(current);
  }
}

export function normalizeCodebuffBaseUrl(input?: string): string {
  const raw = (input ?? "").trim();
  if (!raw) {
    return DEFAULT_CODEBUFF_BASE_URL;
  }
  const trimmed = trimTrailingSlash(raw);
  const stripped = stripKnownBaseSuffix(trimmed);
  return stripped || DEFAULT_CODEBUFF_BASE_URL;
}

export function getBearerToken(header: string | null): string | null {
  if (!header) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    return null;
  }
  const token = match[1]?.trim();
  return token ? token : null;
}

function hasUserApiKey(
  key: string | null,
  placeholder: string,
): key is string {
  return key !== null && key.trim() !== "" && key !== placeholder;
}

const CACHED_UPSTREAM_BASE_URL = normalizeCodebuffBaseUrl(process.env.CODEBUFF_PROXY_BASE_URL);

function resolveUpstream(requestApiKey: string | null): UpstreamConfig | null {
  const baseUrl = CACHED_UPSTREAM_BASE_URL;
  const placeholder =
    process.env.CODEBUFF_PROXY_PLACEHOLDER_API_KEY?.trim() ||
    DEFAULT_PLACEHOLDER_KEY;

  if (hasUserApiKey(requestApiKey, placeholder)) {
    return {
      baseUrl,
      apiKey: requestApiKey,
      apiKeySource: "request",
    };
  }

  const platformApiKey = process.env.CODEBUFF_PLATFORM_API_KEY?.trim();
  if (!platformApiKey) {
    return null;
  }

  return {
    baseUrl,
    apiKey: platformApiKey,
    apiKeySource: "platform",
  };
}

function copyForwardHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  const skip = new Set(["host", "content-length", "authorization", "x-api-key", "x-codebuff-api-key"]);
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (skip.has(lower)) {
      return;
    }
    headers[lower] = value;
  });
  return headers;
}

export function applyCodebuffAuthHeaders(
  headers: Record<string, string>,
  apiKey: string,
): Record<string, string> {
  const nextHeaders = { ...headers };
  delete nextHeaders.authorization;
  delete nextHeaders["x-api-key"];
  delete nextHeaders["x-codebuff-api-key"];

  nextHeaders.authorization = `Bearer ${apiKey}`;
  nextHeaders["x-codebuff-api-key"] = apiKey;
  return nextHeaders;
}

function resolveUserAgent(existingUserAgent: string | undefined): string {
  const forwardedUserAgent = readStringValue(existingUserAgent);
  if (forwardedUserAgent) {
    return forwardedUserAgent;
  }
  if (CACHED_CLIENT_USER_AGENT) {
    return CACHED_CLIENT_USER_AGENT;
  }
  return DEFAULT_USER_AGENT;
}

function readStringValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function resolveCostMode(params: {
  headerCostMode: string | null;
  bodyCostMode: unknown;
}): string {
  const header = readStringValue(params.headerCostMode);
  if (header) {
    return header;
  }

  const body = readStringValue(params.bodyCostMode);
  if (body) {
    return body;
  }

  const env = readStringValue(process.env.CODEBUFF_DEFAULT_COST_MODE);
  if (env) {
    return env;
  }

  return DEFAULT_COST_MODE;
}

function getCodebuffMetadata(body: JsonRecord): JsonRecord {
  if (isRecord(body.codebuff_metadata)) {
    return body.codebuff_metadata as JsonRecord;
  }
  return {};
}

function getCodebuffRunId(body: JsonRecord): string | null {
  const metadata = getCodebuffMetadata(body);
  return readStringValue(metadata.run_id);
}

function getCodebuffFreebuffInstanceId(body: JsonRecord): string | null {
  const metadata = getCodebuffMetadata(body);
  return readStringValue(metadata.freebuff_instance_id);
}

function isFreeCostMode(params: {
  headerCostMode: string | null;
  bodyCostMode: unknown;
}): boolean {
  const mode = resolveCostMode(params);
  return mode.toLowerCase() === DEFAULT_COST_MODE;
}

function resolveDefaultRunAgentId(req: Request, body: JsonRecord): string {
  const envAgentId = readStringValue(process.env.CODEBUFF_RUN_AGENT_ID);
  if (envAgentId) {
    return envAgentId;
  }

  const metadata = getCodebuffMetadata(body);
  const costMode = resolveCostMode({
    headerCostMode: req.headers.get("x-codebuff-cost-mode"),
    bodyCostMode: metadata.cost_mode,
  });
  if (costMode !== DEFAULT_COST_MODE) {
    return DEFAULT_PAID_RUN_AGENT_ID;
  }

  const modelId = readStringValue(body.model);
  if (modelId) {
    const mappedAgentId = FREE_MODE_MODEL_AGENT_IDS[modelId];
    if (mappedAgentId) {
      return mappedAgentId;
    }
  }

  return DEFAULT_RUN_AGENT_ID;
}

export function resolveRunAgentId(req: Request, body: JsonRecord): string {
  const headerAgentId = readStringValue(req.headers.get("x-codebuff-agent-id"));
  if (headerAgentId) {
    return headerAgentId;
  }

  const metadataAgentId = readStringValue(getCodebuffMetadata(body).agent_id);
  if (metadataAgentId) {
    return metadataAgentId;
  }

  return resolveDefaultRunAgentId(req, body);
}

export function shouldRetryFreshRunId(params: {
  status: number;
  autoCreatedRunId: boolean;
}): boolean {
  return params.autoCreatedRunId && (params.status === 400 || params.status === 404);
}

export function shouldRetryFreshFreebuffSession(params: {
  status: number;
  freeMode: boolean;
}): boolean {
  if (!params.freeMode) {
    return false;
  }
  return (
    params.status === 409 ||
    params.status === 410 ||
    params.status === 426 ||
    params.status === 428 ||
    params.status === 429
  );
}

const CACHED_EMULATE_CLI_METADATA = process.env.CODEBUFF_EMULATE_CLI_METADATA !== "0";
const CACHED_CLIENT_USER_AGENT = readStringValue(process.env.CODEBUFF_CLIENT_USER_AGENT);

function shouldAutoCreateRunId(): boolean {
  return process.env.CODEBUFF_AUTO_CREATE_RUN_ID !== "0";
}

function shouldUseAgentRunCache(): boolean {
  return process.env.CODEBUFF_AGENT_RUN_CACHE !== "0";
}

function shouldAutoManageFreebuffSession(): boolean {
  return process.env.CODEBUFF_AUTO_FREEBUFF_SESSION !== "0";
}

function shouldUseFreebuffSessionCache(): boolean {
  return process.env.CODEBUFF_FREEBUFF_SESSION_CACHE !== "0";
}

export function resolvePositiveIntEnv(
  envValue: string | null | undefined,
  defaultValue: number,
  allowZero: boolean = false,
): number {
  const parsed = Number.parseInt(envValue ?? "", 10);
  if (Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0)) {
    return parsed;
  }
  return defaultValue;
}

const CACHED_AGENT_RUN_CACHE_MAX_ENTRIES = resolvePositiveIntEnv(
  process.env.CODEBUFF_AGENT_RUN_CACHE_MAX_ENTRIES,
  DEFAULT_AGENT_RUN_CACHE_MAX_ENTRIES,
);
const CACHED_AGENT_RUN_CACHE_TTL_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_AGENT_RUN_CACHE_TTL_MS,
  DEFAULT_AGENT_RUN_CACHE_TTL_MS,
);
const CACHED_UPSTREAM_CONNECT_TIMEOUT_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_UPSTREAM_CONNECT_TIMEOUT_MS,
  DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS,
);
const CACHED_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_STREAM_CONNECT_TIMEOUT_MS,
  DEFAULT_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS,
);
const CACHED_UPSTREAM_IDLE_TIMEOUT_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_UPSTREAM_IDLE_TIMEOUT_MS,
  DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
);
const CACHED_RUN_CREATE_TIMEOUT_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_RUN_CREATE_TIMEOUT_MS,
  DEFAULT_RUN_CREATE_TIMEOUT_MS,
);
const CACHED_FREEBUFF_SESSION_CACHE_TTL_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_FREEBUFF_SESSION_TTL_MS,
  DEFAULT_FREEBUFF_SESSION_CACHE_TTL_MS,
);
const CACHED_FREEBUFF_SESSION_WAIT_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_FREEBUFF_SESSION_WAIT_MS,
  DEFAULT_FREEBUFF_SESSION_WAIT_MS,
  true, // allowZero
);
const CACHED_FREEBUFF_SESSION_POLL_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_FREEBUFF_SESSION_POLL_MS,
  DEFAULT_FREEBUFF_SESSION_POLL_MS,
  true, // allowZero
);

/**
 * Deterministic hash for cache key components that must not leak plaintext
 * secrets into persistent storage. Uses FNV-1a (sync, no crypto.subtle).
 */
export function hashForCacheKey(value: string, salt?: string): string {
  const input = `${salt ?? process.env.CODEBUFF_CACHE_KEY_SALT ?? DEFAULT_CACHE_KEY_SALT}:${value}`;
  // FNV-1a 32-bit
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function maskApiKeyForLog(value: string | null | undefined): string {
  const apiKey = readStringValue(value);
  if (!apiKey) {
    return "missing";
  }

  const fingerprint = hashForCacheKey(apiKey);
  if (apiKey.length <= 4) {
    return `***#${fingerprint}`;
  }
  if (apiKey.length <= 8) {
    return `${apiKey.slice(0, 1)}***${apiKey.slice(-1)}#${fingerprint}`;
  }
  return `${apiKey.slice(0, 4)}***${apiKey.slice(-4)}#${fingerprint}`;
}

export function resolveUpstreamChatConnectTimeoutMs(params: {
  streamExpected: boolean;
  connectTimeoutMs: number;
  streamConnectTimeoutMs: number;
}): number {
  if (params.streamExpected) {
    return params.streamConnectTimeoutMs;
  }
  return params.connectTimeoutMs * 2;
}

async function readCachedValue(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  requestId: string;
  logPrefix: string;
}): Promise<string | null> {
  try {
    const cached = await params.actionCtx.runQuery(RUN_CACHE_GET_QUERY, {
      cacheKey: params.cacheKey,
    });
    if (!isRecord(cached)) {
      return null;
    }
    const expiresAt =
      typeof cached.expiresAt === "number" ? cached.expiresAt : null;
    if (expiresAt !== null && Date.now() > expiresAt) {
      proxyLog("debug", `${params.logPrefix}.cache_expired`, {
        req: params.requestId,
        expiresAt,
      });
      return null;
    }
    return readStringValue(cached.runId);
  } catch (error) {
    proxyLog("warn", `${params.logPrefix}.cache_read_failed`, {
      req: params.requestId,
      error: logErrorMessage(error),
    });
    return null;
  }
}

async function writeCachedValue(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  value: string;
  requestId: string;
  logPrefix: string;
  ttlMs: number;
}): Promise<void> {
  try {
    await params.actionCtx.runMutation(RUN_CACHE_UPSERT_MUTATION, {
      cacheKey: params.cacheKey,
      runId: params.value,
      maxEntries: CACHED_AGENT_RUN_CACHE_MAX_ENTRIES,
      ttlMs: params.ttlMs,
    });
  } catch (error) {
    proxyLog("warn", `${params.logPrefix}.cache_write_failed`, {
      req: params.requestId,
      error: logErrorMessage(error),
    });
  }
}

async function clearCachedValue(params: {
  actionCtx: ActionRunContext;
  cacheKey: string | null;
  requestId: string;
  logPrefix: string;
}): Promise<void> {
  if (!params.cacheKey) {
    return;
  }
  try {
    await params.actionCtx.runMutation(RUN_CACHE_DELETE_MUTATION, {
      cacheKey: params.cacheKey,
    });
  } catch (error) {
    proxyLog("warn", `${params.logPrefix}.cache_delete_failed`, {
      req: params.requestId,
      error: logErrorMessage(error),
    });
  }
}

export function resolveRunCacheClientIdentity(params: {
  req: Request;
  body: JsonRecord;
  placeholderApiKey?: string | null;
}): string | null {
  // Trust x-codebuff-client-id header — caller explicitly sent it.
  const headerClientId = readStringValue(params.req.headers.get("x-codebuff-client-id"));
  if (headerClientId) {
    return `client_id:${headerClientId}`;
  }

  // Trust codebuff_metadata.client_id only if it was caller-provided
  // (not env-injected via CODEBUFF_DEFAULT_CLIENT_ID).
  const metadataClientId = readStringValue(getCodebuffMetadata(params.body).client_id);
  const envDefaultClientId = readStringValue(process.env.CODEBUFF_DEFAULT_CLIENT_ID);
  if (metadataClientId && metadataClientId !== envDefaultClientId) {
    return `client_id:${metadataClientId}`;
  }

  // Fallback: hash the request API key for a fingerprint identity.
  const placeholder = readStringValue(params.placeholderApiKey) || DEFAULT_PLACEHOLDER_KEY;
  const requestApiKey = getRequestApiKey(params.req);
  if (hasUserApiKey(requestApiKey, placeholder)) {
    return `api_key:${hashForCacheKey(requestApiKey)}`;
  }

  return null;
}

export function resolveAutoRunCacheKey(params: {
  req: Request;
  body: JsonRecord;
  upstreamApiKey: string;
  agentId: string;
  placeholderApiKey?: string | null;
}): string | null {
  if (!shouldUseAgentRunCache()) {
    return null;
  }
  const clientIdentity = resolveRunCacheClientIdentity({
    req: params.req,
    body: params.body,
    placeholderApiKey: params.placeholderApiKey,
  });
  if (!clientIdentity) {
    return null;
  }
  const hashedUpstreamKey = hashForCacheKey(params.upstreamApiKey);
  return `${hashedUpstreamKey}\u0000${params.agentId}\u0000${clientIdentity}`;
}

async function readCachedAutoRunId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  requestId: string;
}): Promise<string | null> {
  return readCachedValue({ ...params, logPrefix: "run" });
}

async function writeCachedAutoRunId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  runId: string;
  requestId: string;
}): Promise<void> {
  return writeCachedValue({
    actionCtx: params.actionCtx,
    cacheKey: params.cacheKey,
    value: params.runId,
    requestId: params.requestId,
    logPrefix: "run",
    ttlMs: CACHED_AGENT_RUN_CACHE_TTL_MS,
  });
}

async function clearCachedAutoRunId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string | null;
  requestId: string;
}): Promise<void> {
  return clearCachedValue({ ...params, logPrefix: "run" });
}

export function resolveFreebuffSessionCacheKey(upstreamApiKey: string): string | null {
  if (!shouldUseFreebuffSessionCache()) {
    return null;
  }
  const hashedUpstreamKey = hashForCacheKey(upstreamApiKey);
  return `${FREEBUFF_SESSION_CACHE_PREFIX}\u0000${hashedUpstreamKey}`;
}

async function readCachedFreebuffInstanceId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  requestId: string;
}): Promise<string | null> {
  return readCachedValue({ ...params, logPrefix: "freebuff" });
}

async function writeCachedFreebuffInstanceId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string;
  freebuffInstanceId: string;
  requestId: string;
}): Promise<void> {
  return writeCachedValue({
    actionCtx: params.actionCtx,
    cacheKey: params.cacheKey,
    value: params.freebuffInstanceId,
    requestId: params.requestId,
    logPrefix: "freebuff",
    ttlMs: CACHED_FREEBUFF_SESSION_CACHE_TTL_MS,
  });
}

async function clearCachedFreebuffInstanceId(params: {
  actionCtx: ActionRunContext;
  cacheKey: string | null;
  requestId: string;
}): Promise<void> {
  return clearCachedValue({ ...params, logPrefix: "freebuff" });
}

function ensureCodebuffMetadata(body: JsonRecord, req: Request): void {
  if (!CACHED_EMULATE_CLI_METADATA) {
    return;
  }

  const metadata = getCodebuffMetadata(body);

  if (typeof metadata.client_id !== "string") {
    const headerClientId = req.headers.get("x-codebuff-client-id");
    const envClientId = process.env.CODEBUFF_DEFAULT_CLIENT_ID;
    if (headerClientId?.trim()) {
      metadata.client_id = headerClientId.trim();
    } else if (envClientId?.trim()) {
      metadata.client_id = envClientId.trim();
    }
  }

  if (typeof metadata.run_id !== "string") {
    const headerRunId = req.headers.get("x-codebuff-run-id");
    const envRunId = process.env.CODEBUFF_DEFAULT_RUN_ID;
    if (headerRunId?.trim()) {
      metadata.run_id = headerRunId.trim();
    } else if (envRunId?.trim()) {
      metadata.run_id = envRunId.trim();
    }
  }

  if (typeof metadata.freebuff_instance_id !== "string") {
    const headerInstanceId = req.headers.get("x-freebuff-instance-id");
    if (headerInstanceId?.trim()) {
      metadata.freebuff_instance_id = headerInstanceId.trim();
    }
  }

  metadata.cost_mode = resolveCostMode({
    headerCostMode: req.headers.get("x-codebuff-cost-mode"),
    bodyCostMode: metadata.cost_mode,
  });

  if (Object.keys(metadata).length > 0) {
    body.codebuff_metadata = metadata;
  }
}

export function resolveDefaultModel(envValue?: string | null): string {
  return envValue?.trim() || DEFAULT_REQUEST_MODEL;
}

export function resolveOpenAiCompatUaVersion(envValue?: string | null): string {
  return readStringValue(envValue) || DEFAULT_OPENAI_COMPAT_UA_VERSION;
}

export function buildCodebuffUserAgent(openAiCompatVersion: string): string {
  return `ai-sdk/openai-compatible/${openAiCompatVersion}/codebuff`;
}

export function resolveChatModel(params: {
  bodyModel: unknown;
  envDefaultModel?: string | null;
}): string {
  const requestedModel = readStringValue(params.bodyModel);
  if (requestedModel) {
    return requestedModel;
  }
  return resolveDefaultModel(params.envDefaultModel);
}

function asMessageTextBlock(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (!isRecord(value)) {
    return null;
  }

  const text = value.text;
  if (typeof text !== "string") {
    return null;
  }

  const type = readStringValue(value.type);
  if (type === null || type === "text") {
    return text;
  }
  return null;
}

function collapseTextOnlyMessageContent(content: unknown): string | null {
  if (!Array.isArray(content) || content.length === 0) {
    return null;
  }

  const textParts: string[] = [];
  for (const block of content) {
    const text = asMessageTextBlock(block);
    if (text === null) {
      return null;
    }
    textParts.push(text);
  }
  return textParts.join("\n\n");
}

export function normalizeMessagesForOpenAiCompatibility(body: JsonRecord): void {
  if (!Array.isArray(body.messages)) {
    return;
  }

  for (const message of body.messages) {
    if (!isRecord(message)) {
      continue;
    }
    const collapsed = collapseTextOnlyMessageContent(message.content);
    if (collapsed !== null) {
      message.content = collapsed;
    }
  }
}

function normalizeChatRequestBody(body: JsonRecord, req: Request): void {
  body.model = resolveChatModel({
    bodyModel: body.model,
    envDefaultModel: process.env.CODEBUFF_DEFAULT_REQUEST_MODEL,
  });
  normalizeMessagesForOpenAiCompatibility(body);
  ensureCodebuffMetadata(body, req);
}

function normalizeAdsBody(body: JsonRecord, req: Request): void {
  if (typeof body.sessionId !== "string") {
    body.sessionId =
      req.headers.get("x-codebuff-session-id") ||
      process.env.CODEBUFF_DEFAULT_SESSION_ID ||
      "";
  }

  const device = isRecord(body.device) ? (body.device as JsonRecord) : {};

  if (typeof device.os !== "string") {
    const deviceOs =
      req.headers.get("x-codebuff-device-os") ||
      process.env.CODEBUFF_DEVICE_OS;
    if (deviceOs) {
      device.os = deviceOs;
    }
  }

  if (typeof device.timezone !== "string") {
    device.timezone =
      req.headers.get("x-codebuff-device-timezone") ||
      process.env.CODEBUFF_DEVICE_TIMEZONE ||
      "America/New_York";
  }

  if (typeof device.locale !== "string") {
    device.locale =
      req.headers.get("x-codebuff-device-locale") ||
      process.env.CODEBUFF_DEVICE_LOCALE ||
      "en-US";
  }

  body.device = device;
}

async function readJsonBody(req: Request): Promise<JsonRecord | Response> {
  try {
    const body = (await req.json()) as unknown;
    if (!isRecord(body)) {
      return Response.json(
        { error: "Request body must be a JSON object" },
        { status: 400 },
      );
    }
    return body;
  } catch (error) {
    proxyLog("warn", "request.invalid_json", {
      path: new URL(req.url).pathname,
      error: logErrorMessage(error),
    });
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
}

function sanitizeResponseHeaders(headers: Headers): Headers {
  const clean = new Headers();
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "content-length" || lower === "content-encoding") {
      return;
    }
    clean.set(key, value);
  });
  return clean;
}

export function isSseContentType(value: string | null): boolean {
  return typeof value === "string" && value.toLowerCase().includes("text/event-stream");
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  if (typeof error === "string" && error.trim() === "AbortError") {
    return true;
  }
  return false;
}

const CACHED_SSE_HEARTBEAT_INTERVAL_MS = resolvePositiveIntEnv(
  process.env.CODEBUFF_SSE_HEARTBEAT_INTERVAL_MS ??
    process.env.PROXY_SSE_HEARTBEAT_INTERVAL_MS,
  DEFAULT_SSE_HEARTBEAT_INTERVAL_MS,
  true, // allowZero — 0 disables keepalive
);

function withSseHeartbeats(
  stream: ReadableStream<Uint8Array>,
  intervalMs: number,
  idleTimeoutMs: number,
  requestId?: string,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  function clearTimers(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      reader = stream.getReader();

      const enqueueHeartbeat = () => {
        if (closed) {
          return;
        }
        controller.enqueue(SSE_HEARTBEAT_PAYLOAD);
      };

      if (intervalMs > 0) {
        enqueueHeartbeat();
        heartbeatTimer = setInterval(enqueueHeartbeat, intervalMs);
      }

      try {
        while (true) {
          // Per-read idle timeout: if upstream stalls for idleTimeoutMs
          // with no data, abort the stream relay.
          const readPromise = reader.read();
          const timeoutPromise = new Promise<never>((_, reject) => {
            const id = setTimeout(() => {
              reject(
                new Error(
                  `SSE idle timeout: no data from upstream for ${idleTimeoutMs}ms`,
                ),
              );
            }, idleTimeoutMs);
            // Clear timeout when read resolves (data arrived or stream ended).
            readPromise.finally(() => clearTimeout(id));
          });

          const { done, value } = await Promise.race([
            readPromise,
            timeoutPromise,
          ]);

          if (done) {
            break;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
          }
        }
        closed = true;
        clearTimers();
        controller.close();
      } catch (error) {
        closed = true;
        clearTimers();
        proxyLog("warn", "chat.stream_idle_timeout", {
          req: requestId,
          idleTimeoutMs,
          error: logErrorMessage(error),
        });
        controller.error(error);
      } finally {
        if (reader) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors after stream closure.
          }
          reader = null;
        }
      }
    },
    async cancel() {
      closed = true;
      clearTimers();
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors after stream closure.
        }
        reader = null;
      }
    },
  });
}

async function handleJsonResponse(response: Response): Promise<Response> {
  const cleanHeaders = sanitizeResponseHeaders(response.headers);
  const text = await response.text();
  try {
    const data = JSON.parse(text) as unknown;
    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: cleanHeaders,
    });
  } catch (error) {
    proxyLog("warn", "upstream.invalid_json_response", {
      status: response.status,
      error: logErrorMessage(error),
      textPreview: text.slice(0, 300),
    });
    return new Response(text, {
      status: response.status || 502,
      headers: cleanHeaders,
    });
  }
}

export function parseRunIdFromStartResponse(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }

  const runId = readStringValue(payload.runId);
  if (runId) {
    return runId;
  }

  if (isRecord(payload.run)) {
    return readStringValue(payload.run.id);
  }

  return null;
}

async function createRunId(params: {
  req: Request;
  upstream: UpstreamConfig;
  agentId: string;
  requestId: string;
}): Promise<string | null> {
  const headers = applyCodebuffAuthHeaders(copyForwardHeaders(params.req), params.upstream.apiKey);
  headers["content-type"] = "application/json";
  headers["accept-encoding"] = "identity";
  headers["user-agent"] = resolveUserAgent(headers["user-agent"]);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CACHED_RUN_CREATE_TIMEOUT_MS);

  const logRunCreateTimeout = () => {
    proxyLog("warn", "run.create_timeout", {
      req: params.requestId,
      timeoutMs: CACHED_RUN_CREATE_TIMEOUT_MS,
    });
  };

  try {
    const response = await fetch(`${params.upstream.baseUrl}/api/v1/agent-runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "START",
        agentId: params.agentId,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let bodyPreview = "";
      try {
        bodyPreview = await response.text();
      } catch (error) {
        if (isAbortError(error)) {
          logRunCreateTimeout();
        } else {
          proxyLog("error", "run.create_response_read_failed", {
            req: params.requestId,
            status: response.status,
            error: logErrorMessage(error),
          });
        }
        return null;
      }
      proxyLog("error", "run.create_rejected", {
        req: params.requestId,
        status: response.status,
        bodyPreview: bodyPreview.slice(0, 300),
        apiKeyMask: maskApiKeyForLog(params.upstream.apiKey),
        apiKeySource: params.upstream.apiKeySource,
      });
      return null;
    }

    let payload: unknown;
    try {
      payload = (await response.json()) as unknown;
    } catch (error) {
      if (isAbortError(error)) {
        logRunCreateTimeout();
      } else {
        proxyLog("warn", "run.create_parse_failed", {
          req: params.requestId,
          error: logErrorMessage(error),
        });
      }
      return null;
    }

    const runId = parseRunIdFromStartResponse(payload);
    if (!runId) {
      proxyLog("warn", "run.create_missing_run_id", {
        req: params.requestId,
      });
    } else {
      proxyLog("info", "run.created", {
        req: params.requestId,
        run: runId,
        agent: params.agentId,
      });
    }
    return runId;
  } catch (error) {
    if (isAbortError(error)) {
      logRunCreateTimeout();
    } else {
      proxyLog("error", "run.create_request_failed", {
        req: params.requestId,
        error: logErrorMessage(error),
      });
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

type AutoRunIdResolution = {
  runId: string | null;
  autoCreatedRunId: boolean;
  autoRunAgentId: string | null;
  autoRunCacheKey: string | null;
};

function setCodebuffRunId(body: JsonRecord, runId: string): void {
  const metadata = getCodebuffMetadata(body);
  metadata.run_id = runId;
  body.codebuff_metadata = metadata;
}

function setCodebuffFreebuffInstanceId(body: JsonRecord, instanceId: string): void {
  const metadata = getCodebuffMetadata(body);
  metadata.freebuff_instance_id = instanceId;
  body.codebuff_metadata = metadata;
}

async function ensureAutoRunId(params: {
  actionCtx: ActionRunContext;
  body: JsonRecord;
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
}): Promise<AutoRunIdResolution | Response> {
  const existingRunId = getCodebuffRunId(params.body);
  if (existingRunId) {
    return {
      runId: existingRunId,
      autoCreatedRunId: false,
      autoRunAgentId: null,
      autoRunCacheKey: null,
    };
  }

  if (!shouldAutoCreateRunId()) {
    return {
      runId: null,
      autoCreatedRunId: false,
      autoRunAgentId: null,
      autoRunCacheKey: null,
    };
  }

  const autoRunAgentId = resolveRunAgentId(params.req, params.body);
  const autoRunCacheKey = resolveAutoRunCacheKey({
    req: params.req,
    body: params.body,
    upstreamApiKey: params.upstream.apiKey,
    agentId: autoRunAgentId,
    placeholderApiKey: process.env.CODEBUFF_PROXY_PLACEHOLDER_API_KEY,
  });
  if (autoRunCacheKey) {
    const cachedRunId = await readCachedAutoRunId({
      actionCtx: params.actionCtx,
      cacheKey: autoRunCacheKey,
      requestId: params.requestId,
    });
    if (cachedRunId) {
      setCodebuffRunId(params.body, cachedRunId);
      proxyLog("debug", "run.cache_hit", {
        req: params.requestId,
        agent: autoRunAgentId,
      });
      return {
        runId: cachedRunId,
        autoCreatedRunId: true,
        autoRunAgentId,
        autoRunCacheKey,
      };
    }
  }

  const runId = await createRunId({
    req: params.req,
    upstream: params.upstream,
    agentId: autoRunAgentId,
    requestId: params.requestId,
  });

  if (!runId) {
    return Response.json(
      {
        error:
          "Unable to auto-create codebuff run_id. Provide x-codebuff-run-id or set CODEBUFF_DEFAULT_RUN_ID.",
      },
      { status: 502 },
    );
  }

  setCodebuffRunId(params.body, runId);
  if (autoRunCacheKey) {
    await writeCachedAutoRunId({
      actionCtx: params.actionCtx,
      cacheKey: autoRunCacheKey,
      runId,
      requestId: params.requestId,
    });
    proxyLog("debug", "run.cache_set", {
      req: params.requestId,
      agent: autoRunAgentId,
    });
  }
  return {
    runId,
    autoCreatedRunId: true,
    autoRunAgentId,
    autoRunCacheKey,
  };
}

async function fetchUpstream(
  url: string,
  req: Request,
  apiKey: string,
  body: JsonRecord,
  streamExpected: boolean,
  timeoutMs?: number,
): Promise<Response> {
  const forwardedHeaders = copyForwardHeaders(req);
  const headers = applyCodebuffAuthHeaders(forwardedHeaders, apiKey);

  if (!headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  headers["accept-encoding"] = "identity";
  headers["user-agent"] = resolveUserAgent(headers["user-agent"]);
  if (streamExpected && !headers.accept) {
    headers.accept = "text/event-stream";
  }

  const effectiveTimeout = timeoutMs ?? CACHED_UPSTREAM_CONNECT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (streamExpected) {
      return response;
    }

    // Keep the timeout active while reading the full body for non-streaming requests.
    const bufferedBody = await response.arrayBuffer();
    return new Response(bufferedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchUpstreamRaw(params: {
  url: string;
  req: Request;
  apiKey: string;
  method: "GET" | "POST" | "DELETE";
  bodyText?: string;
  timeoutMs: number;
  extraHeaders?: Record<string, string>;
}): Promise<Response> {
  const forwardedHeaders = copyForwardHeaders(params.req);
  const headers = applyCodebuffAuthHeaders(forwardedHeaders, params.apiKey);

  headers["accept-encoding"] = "identity";
  headers["user-agent"] = resolveUserAgent(headers["user-agent"]);

  const hasBody =
    params.method !== "GET" && typeof params.bodyText === "string" &&
    params.bodyText !== "";
  if (!hasBody) {
    delete headers["content-type"];
  }
  if (params.extraHeaders) {
    for (const [key, value] of Object.entries(params.extraHeaders)) {
      const trimmed = value.trim();
      if (trimmed !== "") {
        headers[key.toLowerCase()] = trimmed;
      }
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await fetch(params.url, {
      method: params.method,
      headers,
      body: hasBody ? params.bodyText : undefined,
      signal: controller.signal,
    });
    const bufferedBody = await response.arrayBuffer();
    return new Response(bufferedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function getRequestApiKey(req: Request): string | null {
  const headerKey =
    req.headers.get("x-api-key") ?? req.headers.get("x-codebuff-api-key");
  if (headerKey) {
    return headerKey;
  }
  return getBearerToken(req.headers.get("authorization"));
}

function upstreamUnavailableResponse(): Response {
  return Response.json(
    {
      error:
        "No API key available. Provide request key via Authorization/x-api-key or set CODEBUFF_PLATFORM_API_KEY.",
    },
    { status: 503 },
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const CACHED_CODEBUFF_MODELS = (() => {
  const configured = (process.env.CODEBUFF_MODELS ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model !== "");
  const modelIds = configured.length > 0 ? configured : [...DEFAULT_CODEBUFF_MODELS];
  const defaultModel = process.env.CODEBUFF_DEFAULT_REQUEST_MODEL?.trim();
  if (defaultModel && !modelIds.includes(defaultModel)) {
    modelIds.push(defaultModel);
  }
  return modelIds;
})();

export function resolveCodebuffModels(): string[] {
  return CACHED_CODEBUFF_MODELS;
}

export function buildOpenAIModelsResponse(params: {
  modelIds: string[];
  nowMs?: number;
}): {
  object: "list";
  data: Array<{
    id: string;
    object: "model";
    created: number;
    owned_by: string;
  }>;
} {
  const created = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ids = [...new Set(params.modelIds.map((value) => value.trim()).filter((value) => value !== ""))];

  return {
    object: "list",
    data: ids.map((id) => ({
      id,
      object: "model",
      created,
      owned_by: "codebuff-proxy",
    })),
  };
}

const httpAction = httpActionGeneric;

type FreebuffSessionSnapshot = {
  status: string | null;
  instanceId: string | null;
  rawStatus: number;
  bodyPreview: string | null;
};

type RetryWithFreshFreebuffSessionParams = {
  actionCtx: ActionRunContext;
  body: JsonRecord;
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
  streamExpected: boolean;
  freebuffSessionCacheKey: string | null;
};

type RetryWithFreshFreebuffSessionSuccess = {
  freebuffInstanceId: string;
  upstreamResponse: Response;
  upstreamHeaderWaitMs: number;
};

type RetryWithFreshFreebuffSessionResult =
  | {
      kind: "success";
      data: RetryWithFreshFreebuffSessionSuccess;
    }
  | {
      kind: "failure";
      response: Response;
    }
  | {
      kind: "skipped";
    };

function parseFreebuffSessionStatus(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  const status =
    readStringValue(payload.status) ??
    readStringValue(payload.sessionStatus);
  return status ? status.toLowerCase() : null;
}

function parseFreebuffSessionInstanceId(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  return (
    readStringValue(payload.instanceId) ??
    readStringValue(payload.instance_id) ??
    readStringValue(payload.activeInstanceId) ??
    readStringValue(payload.active_instance_id)
  );
}

async function requestFreebuffSessionSnapshot(params: {
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
  method: "GET" | "POST" | "DELETE";
  freebuffInstanceId?: string | null;
}): Promise<FreebuffSessionSnapshot> {
  const response = await fetchUpstreamRaw({
    url: `${params.upstream.baseUrl}/api/v1/freebuff/session`,
    req: params.req,
    apiKey: params.upstream.apiKey,
    method: params.method,
    bodyText: params.method === "POST" ? JSON.stringify({}) : undefined,
    timeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
    extraHeaders: params.freebuffInstanceId
      ? {
          "x-freebuff-instance-id": params.freebuffInstanceId,
        }
      : undefined,
  });
  const responseText = await response.text();

  let payload: unknown = null;
  if (responseText.trim() !== "") {
    try {
      payload = JSON.parse(responseText) as unknown;
    } catch {
      payload = null;
    }
  }
  const status = parseFreebuffSessionStatus(payload);
  const instanceId = parseFreebuffSessionInstanceId(payload);
  if (!response.ok) {
    proxyLog("warn", "freebuff.session_endpoint_rejected", {
      req: params.requestId,
      method: params.method,
      status: response.status,
      bodyPreview: responseText.slice(0, 300),
    });
  } else {
    proxyLog("debug", "freebuff.session_endpoint_ok", {
      req: params.requestId,
      method: params.method,
      status: response.status,
      session: status ?? undefined,
      instance: instanceId ?? undefined,
    });
  }
  return {
    status,
    instanceId,
    rawStatus: response.status,
    bodyPreview: responseText.trim() === "" ? null : responseText.slice(0, 300),
  };
}

async function acquireFreebuffSessionInstanceId(params: {
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
}): Promise<FreebuffSessionSnapshot | null> {
  const postSnapshot = await requestFreebuffSessionSnapshot({
    req: params.req,
    upstream: params.upstream,
    requestId: params.requestId,
    method: "POST",
  });
  if (postSnapshot.rawStatus >= 400) {
    if (postSnapshot.instanceId) {
      return postSnapshot;
    }

    // Some upstream incidents reject POST while a prior session row still
    // exists. Probe GET once so we can reuse any existing instance id.
    const fallbackGetSnapshot = await requestFreebuffSessionSnapshot({
      req: params.req,
      upstream: params.upstream,
      requestId: params.requestId,
      method: "GET",
    });
    if (fallbackGetSnapshot.instanceId) {
      proxyLog("warn", "freebuff.session_post_failed_reused_get", {
        req: params.requestId,
        postStatus: postSnapshot.rawStatus,
        getStatus: fallbackGetSnapshot.rawStatus,
        session: fallbackGetSnapshot.status ?? undefined,
        instance: fallbackGetSnapshot.instanceId,
      });
      return fallbackGetSnapshot;
    }
    return null;
  }

  let latest = postSnapshot;
  let instanceId = latest.instanceId;
  if (latest.status === "active" && instanceId) {
    return latest;
  }

  if (
    CACHED_FREEBUFF_SESSION_WAIT_MS <= 0 ||
    CACHED_FREEBUFF_SESSION_POLL_MS <= 0
  ) {
    return instanceId ? latest : null;
  }

  const deadlineMs = Date.now() + CACHED_FREEBUFF_SESSION_WAIT_MS;
  while (Date.now() < deadlineMs) {
    await sleep(CACHED_FREEBUFF_SESSION_POLL_MS);
    latest = await requestFreebuffSessionSnapshot({
      req: params.req,
      upstream: params.upstream,
      requestId: params.requestId,
      method: "GET",
      freebuffInstanceId: instanceId,
    });
    if (latest.instanceId) {
      instanceId = latest.instanceId;
    }
    if (latest.status === "active" && instanceId) {
      return {
        ...latest,
        instanceId,
      };
    }
    if (latest.rawStatus >= 400 && latest.rawStatus !== 428 && latest.rawStatus !== 429) {
      break;
    }
  }

  return instanceId
    ? {
        ...latest,
        instanceId,
      }
    : null;
}

type RetryWithFreshRunIdParams = {
  actionCtx: ActionRunContext;
  body: JsonRecord;
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
  streamExpected: boolean;
  autoRunAgentId: string | null;
  autoRunCacheKey: string | null;
};

type RetryWithFreshRunIdSuccess = {
  runId: string;
  autoRunAgentId: string;
  autoRunCacheKey: string | null;
  upstreamResponse: Response;
  upstreamHeaderWaitMs: number;
};

type RetryWithFreshRunIdResult =
  | {
      kind: "success";
      data: RetryWithFreshRunIdSuccess;
    }
  | {
      kind: "failure";
      response: Response;
    };

async function retryWithFreshRunId(params: RetryWithFreshRunIdParams): Promise<RetryWithFreshRunIdResult> {
  const retryAgentId = params.autoRunAgentId ?? resolveRunAgentId(params.req, params.body);
  const retryRunCacheKey = resolveAutoRunCacheKey({
    req: params.req,
    body: params.body,
    upstreamApiKey: params.upstream.apiKey,
    agentId: retryAgentId,
    placeholderApiKey: process.env.CODEBUFF_PROXY_PLACEHOLDER_API_KEY,
  });
  await clearCachedAutoRunId({
    actionCtx: params.actionCtx,
    cacheKey: params.autoRunCacheKey ?? retryRunCacheKey,
    requestId: params.requestId,
  });

  const retryRunId = await createRunId({
    req: params.req,
    upstream: params.upstream,
    agentId: retryAgentId,
    requestId: params.requestId,
  });
  if (!retryRunId) {
    proxyLog("warn", "chat.retry_run_id_creation_failed", {
      req: params.requestId,
    });
    return {
      kind: "failure",
      response: Response.json(
        { error: "Unable to recover stale codebuff run_id. Retry the request." },
        { status: 502 },
      ),
    };
  }

  setCodebuffRunId(params.body, retryRunId);
  if (retryRunCacheKey) {
    await writeCachedAutoRunId({
      actionCtx: params.actionCtx,
      cacheKey: retryRunCacheKey,
      runId: retryRunId,
      requestId: params.requestId,
    });
  }

  let retryResponse: Response;
  const retryTimeoutMs = resolveUpstreamChatConnectTimeoutMs({
    streamExpected: params.streamExpected,
    connectTimeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
    streamConnectTimeoutMs: CACHED_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS,
  });
  try {
    const retryStartedAt = Date.now();
    retryResponse = await fetchUpstream(
      `${params.upstream.baseUrl}/api/v1/chat/completions`,
      params.req,
      params.upstream.apiKey,
      params.body,
      params.streamExpected,
      retryTimeoutMs,
    );
    return {
      kind: "success",
      data: {
        runId: retryRunId,
        autoRunAgentId: retryAgentId,
        autoRunCacheKey: retryRunCacheKey,
        upstreamResponse: retryResponse,
        upstreamHeaderWaitMs: Date.now() - retryStartedAt,
      },
    };
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "chat.retry_upstream_timeout", {
        req: params.requestId,
        run: retryRunId,
        timeoutMs: retryTimeoutMs,
      });
      return {
        kind: "failure",
        response: Response.json(
          { error: "Upstream response timeout during stale run retry" },
          { status: 504 },
        ),
      };
    }
    proxyLog("error", "chat.retry_upstream_request_failed", {
      req: params.requestId,
      run: retryRunId,
      error: logErrorMessage(error),
    });
    return {
      kind: "failure",
      response: Response.json(
        { error: "Upstream request failed during stale run retry" },
        { status: 502 },
      ),
    };
  }
}

async function retryWithFreshFreebuffSession(
  params: RetryWithFreshFreebuffSessionParams,
): Promise<RetryWithFreshFreebuffSessionResult> {
  const previousInstanceId = getCodebuffFreebuffInstanceId(params.body);
  await clearCachedFreebuffInstanceId({
    actionCtx: params.actionCtx,
    cacheKey: params.freebuffSessionCacheKey,
    requestId: params.requestId,
  });

  let sessionSnapshot: FreebuffSessionSnapshot | null = null;
  try {
    sessionSnapshot = await acquireFreebuffSessionInstanceId({
      req: params.req,
      upstream: params.upstream,
      requestId: params.requestId,
    });
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "chat.retry_freebuff_session_timeout", {
        req: params.requestId,
        timeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
      });
      return {
        kind: "failure",
        response: Response.json(
          { error: "Upstream response timeout during freebuff session recovery" },
          { status: 504 },
        ),
      };
    }
    proxyLog("error", "chat.retry_freebuff_session_failed", {
      req: params.requestId,
      error: logErrorMessage(error),
    });
    return {
      kind: "failure",
      response: Response.json(
        { error: "Upstream request failed during freebuff session recovery" },
        { status: 502 },
      ),
    };
  }

  const retryInstanceId = sessionSnapshot?.instanceId ?? null;
  if (!retryInstanceId) {
    proxyLog("warn", "chat.retry_freebuff_session_unavailable", {
      req: params.requestId,
      previous: previousInstanceId ?? undefined,
    });
    return { kind: "skipped" };
  }

  setCodebuffFreebuffInstanceId(params.body, retryInstanceId);
  if (params.freebuffSessionCacheKey) {
    await writeCachedFreebuffInstanceId({
      actionCtx: params.actionCtx,
      cacheKey: params.freebuffSessionCacheKey,
      freebuffInstanceId: retryInstanceId,
      requestId: params.requestId,
    });
  }
  proxyLog("info", "chat.retry_freebuff_session_ready", {
    req: params.requestId,
    instance: retryInstanceId,
    session: sessionSnapshot?.status ?? undefined,
  });

  const retryTimeoutMs = resolveUpstreamChatConnectTimeoutMs({
    streamExpected: params.streamExpected,
    connectTimeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
    streamConnectTimeoutMs: CACHED_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS,
  });
  try {
    const retryStartedAt = Date.now();
    const retryResponse = await fetchUpstream(
      `${params.upstream.baseUrl}/api/v1/chat/completions`,
      params.req,
      params.upstream.apiKey,
      params.body,
      params.streamExpected,
      retryTimeoutMs,
    );
    return {
      kind: "success",
      data: {
        freebuffInstanceId: retryInstanceId,
        upstreamResponse: retryResponse,
        upstreamHeaderWaitMs: Date.now() - retryStartedAt,
      },
    };
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "chat.retry_freebuff_upstream_timeout", {
        req: params.requestId,
        timeoutMs: retryTimeoutMs,
        instance: retryInstanceId,
      });
      return {
        kind: "failure",
        response: Response.json(
          { error: "Upstream response timeout during freebuff retry" },
          { status: 504 },
        ),
      };
    }
    proxyLog("error", "chat.retry_freebuff_upstream_failed", {
      req: params.requestId,
      instance: retryInstanceId,
      error: logErrorMessage(error),
    });
    return {
      kind: "failure",
      response: Response.json(
        { error: "Upstream request failed during freebuff retry" },
        { status: 502 },
      ),
    };
  }
}

async function ensureFreebuffInstanceIdBeforeFirstChatAttempt(params: {
  actionCtx: ActionRunContext;
  body: JsonRecord;
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
  freebuffSessionCacheKey: string | null;
}): Promise<void> {
  if (
    getCodebuffFreebuffInstanceId(params.body) ||
    readStringValue(params.req.headers.get("x-freebuff-instance-id"))
  ) {
    return;
  }

  if (params.freebuffSessionCacheKey) {
    const cachedFreebuffInstanceId = await readCachedFreebuffInstanceId({
      actionCtx: params.actionCtx,
      cacheKey: params.freebuffSessionCacheKey,
      requestId: params.requestId,
    });
    if (cachedFreebuffInstanceId) {
      setCodebuffFreebuffInstanceId(params.body, cachedFreebuffInstanceId);
      proxyLog("debug", "freebuff.cache_hit", {
        req: params.requestId,
        instance: cachedFreebuffInstanceId,
      });
      return;
    }
  }

  let sessionSnapshot: FreebuffSessionSnapshot | null = null;
  try {
    sessionSnapshot = await acquireFreebuffSessionInstanceId({
      req: params.req,
      upstream: params.upstream,
      requestId: params.requestId,
    });
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "chat.prewarm_freebuff_session_timeout", {
        req: params.requestId,
        timeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
      });
      return;
    }
    proxyLog("warn", "chat.prewarm_freebuff_session_failed", {
      req: params.requestId,
      error: logErrorMessage(error),
    });
    return;
  }

  const prewarmedInstanceId = sessionSnapshot?.instanceId ?? null;
  if (!prewarmedInstanceId) {
    proxyLog("debug", "chat.prewarm_freebuff_session_unavailable", {
      req: params.requestId,
    });
    return;
  }

  setCodebuffFreebuffInstanceId(params.body, prewarmedInstanceId);
  if (params.freebuffSessionCacheKey) {
    await writeCachedFreebuffInstanceId({
      actionCtx: params.actionCtx,
      cacheKey: params.freebuffSessionCacheKey,
      freebuffInstanceId: prewarmedInstanceId,
      requestId: params.requestId,
    });
  }

  proxyLog("info", "chat.prewarm_freebuff_session_ready", {
    req: params.requestId,
    instance: prewarmedInstanceId,
    session: sessionSnapshot?.status ?? undefined,
  });
}

export const codebuffChatCompletionsProxy = httpAction(async (ctx, req) => {
  const requestId = createRequestId();
  const startedAt = Date.now();
  const requestApiKey = getRequestApiKey(req);
  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    proxyLog("warn", "chat.rejected_missing_api_key", {
      req: requestId,
      path: new URL(req.url).pathname,
    });
    return upstreamUnavailableResponse();
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    proxyLog("warn", "chat.rejected_invalid_body", {
      req: requestId,
      status: bodyOrError.status,
    });
    return bodyOrError;
  }
  normalizeChatRequestBody(bodyOrError, req);
  const streamExpected = bodyOrError.stream === true;
  proxyLog("info", "chat.request_started", {
    req: requestId,
    stream: streamExpected,
    model: typeof bodyOrError.model === "string" ? bodyOrError.model : undefined,
    hasRun: Boolean(getCodebuffRunId(bodyOrError)),
  });

  const runOrError = await ensureAutoRunId({
    actionCtx: ctx,
    body: bodyOrError,
    req,
    upstream,
    requestId,
  });
  if (runOrError instanceof Response) {
    proxyLog("warn", "chat.rejected_run_id_unavailable", {
      req: requestId,
      status: runOrError.status,
    });
    return runOrError;
  }
  let runId = runOrError.runId;
  let autoCreatedRunId = runOrError.autoCreatedRunId;
  let autoRunAgentId = runOrError.autoRunAgentId;
  let autoRunCacheKey = runOrError.autoRunCacheKey;
  const freeMode = isFreeCostMode({
    headerCostMode: req.headers.get("x-codebuff-cost-mode"),
    bodyCostMode: getCodebuffMetadata(bodyOrError).cost_mode,
  });
  const autoFreebuffSessionEnabled = shouldAutoManageFreebuffSession();
  const freebuffSessionCacheKey = resolveFreebuffSessionCacheKey(upstream.apiKey);
  if (freeMode && autoFreebuffSessionEnabled) {
    await ensureFreebuffInstanceIdBeforeFirstChatAttempt({
      actionCtx: ctx,
      body: bodyOrError,
      req,
      upstream,
      requestId,
      freebuffSessionCacheKey,
    });
  }
  let upstreamHeaderWaitMs = 0;
  // For streaming, connect timeout only covers headers.
  // For non-streaming, this covers headers + full body read.
  const connectTimeoutMs = resolveUpstreamChatConnectTimeoutMs({
    streamExpected,
    connectTimeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
    streamConnectTimeoutMs: CACHED_UPSTREAM_STREAM_CONNECT_TIMEOUT_MS,
  });

  let upstreamResponse: Response;
  try {
    const upstreamStartedAt = Date.now();
    upstreamResponse = await fetchUpstream(
      `${upstream.baseUrl}/api/v1/chat/completions`,
      req,
      upstream.apiKey,
      bodyOrError,
      streamExpected,
      connectTimeoutMs,
    );
    upstreamHeaderWaitMs = Date.now() - upstreamStartedAt;
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "chat.upstream_connect_timeout", {
        req: requestId,
        timeoutMs: connectTimeoutMs,
      });
      return Response.json(
        { error: "Upstream response timeout" },
        { status: 504 },
      );
    }
    proxyLog("error", "chat.upstream_request_failed", {
      req: requestId,
      error: logErrorMessage(error),
    });
    return Response.json(
      { error: "Upstream request failed", detail: String(error) },
      { status: 502 },
    );
  }

  if (shouldRetryFreshRunId({ status: upstreamResponse.status, autoCreatedRunId })) {
    proxyLog("warn", "chat.retry_stale_run_id", {
      req: requestId,
      status: upstreamResponse.status,
      run: runId,
      agent: autoRunAgentId ?? undefined,
    });
    const retryResult = await retryWithFreshRunId({
      actionCtx: ctx,
      body: bodyOrError,
      req,
      upstream,
      requestId,
      streamExpected,
      autoRunAgentId,
      autoRunCacheKey,
    });
    if (retryResult.kind === "success") {
      runId = retryResult.data.runId;
      autoCreatedRunId = false;
      autoRunAgentId = retryResult.data.autoRunAgentId;
      autoRunCacheKey = retryResult.data.autoRunCacheKey;
      upstreamResponse = retryResult.data.upstreamResponse;
      upstreamHeaderWaitMs = retryResult.data.upstreamHeaderWaitMs;
    } else {
      return retryResult.response;
    }
  }

  if (
    autoFreebuffSessionEnabled &&
    shouldRetryFreshFreebuffSession({
      status: upstreamResponse.status,
      freeMode,
    })
  ) {
    proxyLog("warn", "chat.retry_freebuff_session", {
      req: requestId,
      status: upstreamResponse.status,
      instance: getCodebuffFreebuffInstanceId(bodyOrError) ?? undefined,
    });
    const retryResult = await retryWithFreshFreebuffSession({
      actionCtx: ctx,
      body: bodyOrError,
      req,
      upstream,
      requestId,
      streamExpected,
      freebuffSessionCacheKey,
    });
    if (retryResult.kind === "success") {
      upstreamResponse = retryResult.data.upstreamResponse;
      upstreamHeaderWaitMs = retryResult.data.upstreamHeaderWaitMs;
    } else if (retryResult.kind === "failure") {
      return retryResult.response;
    }
  }

  const resolvedFreebuffInstanceId = getCodebuffFreebuffInstanceId(bodyOrError);
  if (
    freeMode &&
    autoFreebuffSessionEnabled &&
    freebuffSessionCacheKey &&
    resolvedFreebuffInstanceId &&
    upstreamResponse.status < 400
  ) {
    await writeCachedFreebuffInstanceId({
      actionCtx: ctx,
      cacheKey: freebuffSessionCacheKey,
      freebuffInstanceId: resolvedFreebuffInstanceId,
      requestId,
    });
  }

  const contentType = upstreamResponse.headers.get("content-type") || "";
  const heartbeatIntervalMs = CACHED_SSE_HEARTBEAT_INTERVAL_MS;
  if (streamExpected && isSseContentType(contentType) && upstreamResponse.body) {
    const headers = sanitizeResponseHeaders(upstreamResponse.headers);
    headers.set("Content-Type", "text/event-stream");
    headers.set("Cache-Control", "no-cache");
    headers.set("Connection", "keep-alive");
    if (runId) {
      headers.set("x-codebuff-run-id", runId);
    }
    if (resolvedFreebuffInstanceId) {
      headers.set("x-freebuff-instance-id", resolvedFreebuffInstanceId);
    }
    proxyLog("info", "chat.request_completed", {
      req: requestId,
      status: upstreamResponse.status,
      stream: true,
      dur: Date.now() - startedAt,
      wait: upstreamHeaderWaitMs,
      run: runId,
    });
    return new Response(
      withSseHeartbeats(
        upstreamResponse.body,
        heartbeatIntervalMs,
        CACHED_UPSTREAM_IDLE_TIMEOUT_MS,
        requestId,
      ),
      {
      status: upstreamResponse.status,
      headers,
    });
  }
  if (streamExpected) {
    proxyLog("warn", "chat.stream_requested_non_sse_upstream", {
      req: requestId,
      status: upstreamResponse.status,
      contentType,
      wait: upstreamHeaderWaitMs,
      run: runId,
    });
  }
  const jsonResponse = await handleJsonResponse(upstreamResponse);
  const headers = new Headers(jsonResponse.headers);
  if (runId) {
    headers.set("x-codebuff-run-id", runId);
  }
  if (resolvedFreebuffInstanceId) {
    headers.set("x-freebuff-instance-id", resolvedFreebuffInstanceId);
  }
  proxyLog("info", "chat.request_completed", {
    req: requestId,
    status: jsonResponse.status,
    stream: false,
    dur: Date.now() - startedAt,
    wait: upstreamHeaderWaitMs,
    ...(runId ? { run: runId } : {}),
  });
  return new Response(jsonResponse.body, {
    status: jsonResponse.status,
    headers,
  });
});

export const codebuffAdsProxy = httpAction(async (_ctx, req) => {
  const requestId = createRequestId();
  const startedAt = Date.now();
  const requestApiKey = getRequestApiKey(req);
  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    proxyLog("warn", "ads.rejected_missing_api_key", { req: requestId });
    return upstreamUnavailableResponse();
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    proxyLog("warn", "ads.rejected_invalid_body", {
      req: requestId,
      status: bodyOrError.status,
    });
    return bodyOrError;
  }
  normalizeAdsBody(bodyOrError, req);
  proxyLog("info", "ads.request_started", { req: requestId });

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchUpstream(
      `${upstream.baseUrl}/api/v1/ads`,
      req,
      upstream.apiKey,
      bodyOrError,
      false,
      CACHED_UPSTREAM_CONNECT_TIMEOUT_MS * 2,
    );
  } catch (error) {
    if (isAbortError(error)) {
      return Response.json({ error: "Upstream response timeout" }, { status: 504 });
    }
    proxyLog("error", "ads.upstream_request_failed", {
      req: requestId,
      error: logErrorMessage(error),
    });
    return Response.json(
      { error: "Upstream request failed", detail: String(error) },
      { status: 502 },
    );
  }

  const cleanHeaders = sanitizeResponseHeaders(upstreamResponse.headers);
  const responseBody = await upstreamResponse.text();
  proxyLog("info", "ads.request_completed", {
    req: requestId,
    status: upstreamResponse.status,
    dur: Date.now() - startedAt,
  });
  return new Response(responseBody, {
    status: upstreamResponse.status,
    headers: cleanHeaders,
  });
});

export const codebuffWebSearchProxy = httpAction(async (_ctx, req) => {
  const requestId = createRequestId();
  const startedAt = Date.now();
  const requestApiKey = getRequestApiKey(req);
  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    proxyLog("warn", "web_search.rejected_missing_api_key", { req: requestId });
    return upstreamUnavailableResponse();
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    proxyLog("warn", "web_search.rejected_invalid_body", {
      req: requestId,
      status: bodyOrError.status,
    });
    return bodyOrError;
  }
  proxyLog("info", "web_search.request_started", { req: requestId });

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchUpstream(
      `${upstream.baseUrl}/api/v1/web-search`,
      req,
      upstream.apiKey,
      bodyOrError,
      false,
      CACHED_UPSTREAM_CONNECT_TIMEOUT_MS * 2,
    );
  } catch (error) {
    if (isAbortError(error)) {
      return Response.json({ error: "Upstream response timeout" }, { status: 504 });
    }
    proxyLog("error", "web_search.upstream_request_failed", {
      req: requestId,
      error: logErrorMessage(error),
    });
    return Response.json(
      { error: "Upstream request failed", detail: String(error) },
      { status: 502 },
    );
  }

  const response = await handleJsonResponse(upstreamResponse);
  proxyLog("info", "web_search.request_completed", {
    req: requestId,
    status: response.status,
    dur: Date.now() - startedAt,
  });
  return response;
});

export const codebuffFreebuffSessionProxy = httpAction(async (_ctx, req) => {
  const requestId = createRequestId();
  const startedAt = Date.now();
  const requestApiKey = getRequestApiKey(req);
  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    proxyLog("warn", "freebuff_session.rejected_missing_api_key", { req: requestId });
    return upstreamUnavailableResponse();
  }

  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    return Response.json(
      { error: `Unsupported method for freebuff session proxy: ${method}` },
      { status: 405 },
    );
  }

  let bodyText: string | undefined;
  if (method !== "GET") {
    try {
      const raw = await req.text();
      bodyText = raw.trim() === "" ? undefined : raw;
    } catch (error) {
      proxyLog("warn", "freebuff_session.rejected_invalid_body", {
        req: requestId,
        error: logErrorMessage(error),
      });
      return Response.json({ error: "Invalid request body" }, { status: 400 });
    }
  }

  proxyLog("info", "freebuff_session.request_started", {
    req: requestId,
    method,
  });

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchUpstreamRaw({
      url: `${upstream.baseUrl}/api/v1/freebuff/session`,
      req,
      apiKey: upstream.apiKey,
      method,
      bodyText,
      timeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
    });
  } catch (error) {
    if (isAbortError(error)) {
      proxyLog("warn", "freebuff_session.upstream_timeout", {
        req: requestId,
        method,
        timeoutMs: CACHED_UPSTREAM_CONNECT_TIMEOUT_MS,
      });
      return Response.json({ error: "Upstream response timeout" }, { status: 504 });
    }
    proxyLog("error", "freebuff_session.upstream_request_failed", {
      req: requestId,
      method,
      error: logErrorMessage(error),
    });
    return Response.json(
      { error: "Upstream request failed", detail: String(error) },
      { status: 502 },
    );
  }

  const response = await handleJsonResponse(upstreamResponse);
  proxyLog("info", "freebuff_session.request_completed", {
    req: requestId,
    method,
    status: response.status,
    dur: Date.now() - startedAt,
  });
  return response;
});

export const codebuffModels = httpAction(async () => {
  const requestId = createRequestId();
  const body = buildOpenAIModelsResponse({
    modelIds: resolveCodebuffModels(),
  });
  proxyLog("info", "models.request_completed", {
    req: requestId,
    modelCount: body.data.length,
  });
  return Response.json(body);
});
