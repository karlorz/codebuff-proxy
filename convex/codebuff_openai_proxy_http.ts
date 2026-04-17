import { httpActionGeneric } from "convex/server";

type JsonRecord = Record<string, unknown>;

type UpstreamConfig = {
  baseUrl: string;
  apiKey: string;
};

const DEFAULT_CODEBUFF_BASE_URL = "https://www.codebuff.com";
const DEFAULT_PLACEHOLDER_KEY = "cmux-use-platform-key";
const DEFAULT_USER_AGENT = "ai-sdk/openai-compatible/1.0.0/codebuff-proxy";
const DEFAULT_CODEBUFF_MODELS = ["z-ai/glm-5.1"] as const;
const DEFAULT_RUN_AGENT_ID = "base2";
const DEFAULT_COST_MODE = "free";
const DEFAULT_LOG_LEVEL = "info";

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
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return DEFAULT_LOG_LEVEL;
}

function resolveLogLevel(): ProxyLogLevel {
  return normalizeLogLevel(
    process.env.CODEBUFF_PROXY_LOG_LEVEL ?? process.env.LOG_LEVEL,
  );
}

function shouldLog(level: ProxyLogLevel): boolean {
  const configured = resolveLogLevel();
  return LOG_LEVEL_WEIGHTS[level] >= LOG_LEVEL_WEIGHTS[configured];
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
  const payload = {
    ts: new Date().toISOString(),
    level,
    message,
    ...(metadata ?? {}),
  };
  if (level === "debug") {
    console.debug("[codebuff-proxy]", payload);
    return;
  }
  if (level === "info") {
    console.info("[codebuff-proxy]", payload);
    return;
  }
  if (level === "warn") {
    console.warn("[codebuff-proxy]", payload);
    return;
  }
  console.error("[codebuff-proxy]", payload);
}

function createRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${Date.now().toString(36)}-${rand}`;
}

const BASE_PATH_SUFFIXES = [
  "/api/v1/chat/completions",
  "/api/v1/ads",
  "/api/v1",
  "/v1/chat/completions",
  "/v1/models",
  "/v1/ads",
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

function resolveUpstream(requestApiKey: string | null): UpstreamConfig | null {
  const baseUrl = normalizeCodebuffBaseUrl(process.env.CODEBUFF_PROXY_BASE_URL);
  const placeholder =
    process.env.CODEBUFF_PROXY_PLACEHOLDER_API_KEY?.trim() ||
    DEFAULT_PLACEHOLDER_KEY;

  if (hasUserApiKey(requestApiKey, placeholder)) {
    return {
      baseUrl,
      apiKey: requestApiKey,
    };
  }

  const platformApiKey = process.env.CODEBUFF_PLATFORM_API_KEY?.trim();
  if (!platformApiKey) {
    return null;
  }

  return {
    baseUrl,
    apiKey: platformApiKey,
  };
}

function copyForwardHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "content-length") {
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
  if (existingUserAgent?.trim()) {
    return existingUserAgent;
  }
  return process.env.CODEBUFF_CLIENT_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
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
  envCostMode?: string | null;
}): string {
  const header = readStringValue(params.headerCostMode);
  if (header) {
    return header;
  }

  const body = readStringValue(params.bodyCostMode);
  if (body) {
    return body;
  }

  const env = readStringValue(params.envCostMode);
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

function resolveRunAgentId(req: Request, body: JsonRecord): string {
  const headerAgentId = readStringValue(req.headers.get("x-codebuff-agent-id"));
  if (headerAgentId) {
    return headerAgentId;
  }

  const metadataAgentId = readStringValue(getCodebuffMetadata(body).agent_id);
  if (metadataAgentId) {
    return metadataAgentId;
  }

  const envAgentId = readStringValue(process.env.CODEBUFF_RUN_AGENT_ID);
  return envAgentId || DEFAULT_RUN_AGENT_ID;
}

function shouldAutoCreateRunId(): boolean {
  return process.env.CODEBUFF_AUTO_CREATE_RUN_ID !== "0";
}

function ensureCodebuffMetadata(body: JsonRecord, req: Request): void {
  const emulate = process.env.CODEBUFF_EMULATE_CLI_METADATA !== "0";
  if (!emulate) {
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

  metadata.cost_mode = resolveCostMode({
    headerCostMode: req.headers.get("x-codebuff-cost-mode"),
    bodyCostMode: metadata.cost_mode,
    envCostMode: process.env.CODEBUFF_DEFAULT_COST_MODE,
  });

  if (Object.keys(metadata).length > 0) {
    body.codebuff_metadata = metadata;
  }
}

function normalizeChatRequestBody(body: JsonRecord, req: Request): void {
  if (typeof body.model !== "string" && process.env.CODEBUFF_DEFAULT_REQUEST_MODEL?.trim()) {
    body.model = process.env.CODEBUFF_DEFAULT_REQUEST_MODEL.trim();
  }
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
      "Asia/Shanghai";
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

async function handleJsonResponse(response: Response): Promise<Response> {
  const cloned = response.clone();
  const cleanHeaders = sanitizeResponseHeaders(response.headers);
  try {
    const data = (await response.json()) as unknown;
    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: cleanHeaders,
    });
  } catch (error) {
    const text = await cloned.text();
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

  let response: Response;
  try {
    response = await fetch(`${params.upstream.baseUrl}/api/v1/agent-runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "START",
        agentId: params.agentId,
      }),
    });
  } catch (error) {
    proxyLog("error", "run.create_request_failed", {
      requestId: params.requestId,
      error: logErrorMessage(error),
    });
    return null;
  }

  if (!response.ok) {
    const bodyPreview = await response.text();
    proxyLog("warn", "run.create_rejected", {
      requestId: params.requestId,
      status: response.status,
      bodyPreview: bodyPreview.slice(0, 300),
    });
    return null;
  }

  try {
    const payload = (await response.json()) as unknown;
    const runId = parseRunIdFromStartResponse(payload);
    if (!runId) {
      proxyLog("warn", "run.create_missing_run_id", {
        requestId: params.requestId,
      });
    } else {
      proxyLog("info", "run.created", {
        requestId: params.requestId,
        runId,
        agentId: params.agentId,
      });
    }
    return runId;
  } catch (error) {
    proxyLog("warn", "run.create_parse_failed", {
      requestId: params.requestId,
      error: logErrorMessage(error),
    });
    return null;
  }
}

async function ensureAutoRunId(params: {
  body: JsonRecord;
  req: Request;
  upstream: UpstreamConfig;
  requestId: string;
}): Promise<string | null | Response> {
  const existingRunId = getCodebuffRunId(params.body);
  if (existingRunId) {
    return existingRunId;
  }

  if (!shouldAutoCreateRunId()) {
    return null;
  }

  const runId = await createRunId({
    req: params.req,
    upstream: params.upstream,
    agentId: resolveRunAgentId(params.req, params.body),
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

  const metadata = getCodebuffMetadata(params.body);
  metadata.run_id = runId;
  params.body.codebuff_metadata = metadata;
  return runId;
}

async function fetchUpstream(
  url: string,
  req: Request,
  apiKey: string,
  body: JsonRecord,
  streamExpected: boolean,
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

  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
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

function resolveCodebuffModels(): string[] {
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
  const ids = params.modelIds
    .map((value) => value.trim())
    .filter((value, index, all) => value !== "" && all.indexOf(value) === index);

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

export const codebuffChatCompletionsProxy = httpAction(async (_ctx, req) => {
  const requestId = createRequestId();
  const startedAt = Date.now();
  const requestApiKey = getRequestApiKey(req);
  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    proxyLog("warn", "chat.rejected_missing_api_key", {
      requestId,
      path: new URL(req.url).pathname,
    });
    return upstreamUnavailableResponse();
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    proxyLog("warn", "chat.rejected_invalid_body", {
      requestId,
      status: bodyOrError.status,
    });
    return bodyOrError;
  }
  normalizeChatRequestBody(bodyOrError, req);
  const streamExpected = bodyOrError.stream === true;
  proxyLog("info", "chat.request_started", {
    requestId,
    stream: streamExpected,
    model: typeof bodyOrError.model === "string" ? bodyOrError.model : undefined,
    hasRunId: Boolean(getCodebuffRunId(bodyOrError)),
  });

  const runIdOrError = await ensureAutoRunId({
    body: bodyOrError,
    req,
    upstream,
    requestId,
  });
  if (runIdOrError instanceof Response) {
    proxyLog("warn", "chat.rejected_run_id_unavailable", {
      requestId,
      status: runIdOrError.status,
    });
    return runIdOrError;
  }
  const runId = runIdOrError;

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchUpstream(
      `${upstream.baseUrl}/api/v1/chat/completions`,
      req,
      upstream.apiKey,
      bodyOrError,
      streamExpected,
    );
  } catch (error) {
    proxyLog("error", "chat.upstream_request_failed", {
      requestId,
      error: logErrorMessage(error),
    });
    return Response.json(
      { error: "Upstream request failed", detail: String(error) },
      { status: 502 },
    );
  }

  const contentType = upstreamResponse.headers.get("content-type") || "";
  if (streamExpected && contentType.includes("text/event-stream") && upstreamResponse.body) {
    const headers = sanitizeResponseHeaders(upstreamResponse.headers);
    headers.set("Content-Type", "text/event-stream");
    headers.set("Cache-Control", "no-cache");
    headers.set("Connection", "keep-alive");
    if (runId) {
      headers.set("x-codebuff-run-id", runId);
    }
    proxyLog("info", "chat.request_completed", {
      requestId,
      status: upstreamResponse.status,
      stream: true,
      durationMs: Date.now() - startedAt,
      runId,
    });
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers,
    });
  }
  const jsonResponse = await handleJsonResponse(upstreamResponse);
  if (!runId) {
    proxyLog("info", "chat.request_completed", {
      requestId,
      status: jsonResponse.status,
      stream: false,
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse;
  }
  const headers = new Headers(jsonResponse.headers);
  headers.set("x-codebuff-run-id", runId);
  proxyLog("info", "chat.request_completed", {
    requestId,
    status: jsonResponse.status,
    stream: false,
    durationMs: Date.now() - startedAt,
    runId,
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
    proxyLog("warn", "ads.rejected_missing_api_key", { requestId });
    return upstreamUnavailableResponse();
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    proxyLog("warn", "ads.rejected_invalid_body", {
      requestId,
      status: bodyOrError.status,
    });
    return bodyOrError;
  }
  normalizeAdsBody(bodyOrError, req);
  proxyLog("info", "ads.request_started", { requestId });

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchUpstream(
      `${upstream.baseUrl}/api/v1/ads`,
      req,
      upstream.apiKey,
      bodyOrError,
      false,
    );
  } catch (error) {
    proxyLog("error", "ads.upstream_request_failed", {
      requestId,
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
    requestId,
    status: upstreamResponse.status,
    durationMs: Date.now() - startedAt,
  });
  return new Response(responseBody, {
    status: upstreamResponse.status,
    headers: cleanHeaders,
  });
});

export const codebuffModels = httpAction(async () => {
  const requestId = createRequestId();
  const body = buildOpenAIModelsResponse({
    modelIds: resolveCodebuffModels(),
  });
  proxyLog("info", "models.request_completed", {
    requestId,
    modelCount: body.data.length,
  });
  return Response.json(body);
});
