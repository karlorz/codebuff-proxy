#!/usr/bin/env bun

export {};

type JsonRecord = Record<string, unknown>;
type TargetName = "local" | "gateway";
type ChatRequestMode = "json" | "sse" | "run-cache";
type ClientIdTransport = "metadata" | "header" | "both";
type FreebuffSessionMode = "off" | "attach" | "join";

type TargetConfig = {
  name: TargetName;
  baseUrl: string;
  chatPath: string;
  apiKey: string | null;
  timeoutMs: number;
  defaultClientId: string;
};

type CaseResult = {
  target: TargetName;
  model: string;
  mode: ChatRequestMode;
  ok: boolean;
  status: number | null;
  totalMs: number;
  headerWaitMs: number | null;
  firstChunkMs: number | null;
  firstDataMs: number | null;
  runId: string | null;
  completionPreview: string | null;
  message: string;
};

const CHAT_MODELS = ["z-ai/glm-5.1", "minimax/minimax-m2.7"] as const;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:3211";
const DEFAULT_CHAT_PATH = "/v1/chat/completions";
const DEFAULT_FREEBUFF_SESSION_PATH = "/v1/freebuff/session";
const DEFAULT_E2E_CLIENT_ID = "codebuff-proxy-e2e";
const DEFAULT_E2E_CLIENT_ID_TRANSPORT: ClientIdTransport = "metadata";
const DEFAULT_STRICT_RUN_CACHE_TARGETS: TargetName[] = ["local"];
const DEFAULT_FREEBUFF_SESSION_MODE: FreebuffSessionMode = "off";
const DEFAULT_FREEBUFF_SESSION_TARGETS: TargetName[] = ["local"];
const DEFAULT_FREEBUFF_SESSION_POLL_INTERVAL_MS = 5_000;
const DEFAULT_FREEBUFF_SESSION_WAIT_MS = 120_000;
const DEFAULT_TRANSIENT_RETRY_ATTEMPTS = 2;
const DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS = 1_500;
const DEFAULT_TRANSIENT_RETRY_HTTP_STATUSES = new Set([502, 524]);
const FREEBUFF_QUEUE_HTTP_STATUSES = new Set([409, 410, 426, 428, 429]);

type TransientRetryPolicy = {
  maxAttempts: number;
  baseDelayMs: number;
  retryHttpStatuses: Set<number>;
};

type RetryableChatMode = Extract<ChatRequestMode, "json" | "sse">;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

function readEnv(name: string): string | null {
  const value = process.env[name];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseTimeoutMs(envValue: string | null): number {
  if (!envValue) {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(envValue, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  throw new Error(`Invalid timeout value: ${envValue}`);
}

function parsePositiveInt(
  envValue: string | null,
  defaultValue: number,
): number {
  if (!envValue) {
    return defaultValue;
  }
  const parsed = Number.parseInt(envValue, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  throw new Error(`Invalid positive integer value: ${envValue}`);
}

function parseHttpStatusSet(
  envValue: string | null,
  fallback: Set<number>,
): Set<number> {
  if (!envValue) {
    return new Set(fallback);
  }
  const normalized = envValue.trim().toLowerCase();
  if (normalized === "none") {
    return new Set();
  }
  const parsed = envValue
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "")
    .map((value) => Number.parseInt(value, 10));
  if (parsed.length === 0 || parsed.some((status) => !Number.isFinite(status))) {
    throw new Error(
      `Invalid HTTP status list "${envValue}". Use comma-separated integers or "none".`,
    );
  }
  const invalid = parsed.find((status) => status < 100 || status > 599);
  if (invalid !== undefined) {
    throw new Error(
      `Invalid HTTP status "${invalid}" in list "${envValue}". Expected 100-599.`,
    );
  }
  return new Set(parsed);
}

function shouldAssertRunCache(): boolean {
  return readEnv("E2E_ASSERT_RUN_CACHE") !== "0";
}

function parseClientIdTransport(raw: string | null): ClientIdTransport {
  if (!raw) {
    return DEFAULT_E2E_CLIENT_ID_TRANSPORT;
  }
  const normalized = raw.toLowerCase();
  if (normalized === "metadata" || normalized === "header" || normalized === "both") {
    return normalized;
  }
  throw new Error(
    `Unsupported E2E_CLIENT_ID_TRANSPORT "${raw}". Use metadata|header|both.`,
  );
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizePath(value: string): string {
  if (!value.startsWith("/")) {
    return `/${value}`;
  }
  return value;
}

function parseTargetNames(raw: string | null): TargetName[] {
  const source = raw ?? "local,gateway";
  const names = source
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "");
  if (names.length === 0) {
    return ["local", "gateway"];
  }

  const deduped: TargetName[] = [];
  for (const name of names) {
    if (name !== "local" && name !== "gateway") {
      throw new Error(`Unsupported E2E target "${name}". Use local,gateway.`);
    }
    const cast = name as TargetName;
    if (!deduped.includes(cast)) {
      deduped.push(cast);
    }
  }
  return deduped;
}

function parseRunCacheStrictTargets(raw: string | null): Set<TargetName> {
  if (!raw) {
    return new Set(DEFAULT_STRICT_RUN_CACHE_TARGETS);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "all") {
    return new Set(["local", "gateway"]);
  }
  if (normalized === "none") {
    return new Set();
  }
  const parsed = parseTargetNames(raw);
  return new Set(parsed);
}

function parseFreebuffSessionMode(raw: string | null): FreebuffSessionMode {
  if (!raw) {
    return DEFAULT_FREEBUFF_SESSION_MODE;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === "join" || normalized === "auto" || normalized === "1") {
    return "join";
  }
  if (normalized === "attach") {
    return "attach";
  }
  if (normalized === "off" || normalized === "0") {
    return "off";
  }
  throw new Error(
    `Unsupported E2E freebuff session mode "${raw}". Use off|attach|join.`,
  );
}

function parseFreebuffSessionTargets(
  raw: string | null,
  availableTargets: TargetName[],
): Set<TargetName> {
  const available = new Set(availableTargets);
  if (!raw) {
    return new Set(
      DEFAULT_FREEBUFF_SESSION_TARGETS.filter((target) => available.has(target)),
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "all") {
    return new Set(availableTargets);
  }
  if (normalized === "none") {
    return new Set();
  }
  const parsed = parseTargetNames(raw);
  return new Set(parsed.filter((target) => available.has(target)));
}

function shouldCleanupFreebuffSession(): boolean {
  return readEnv("E2E_FREEBUFF_SESSION_CLEANUP") !== "0";
}

function parseTransientRetryPolicy(): TransientRetryPolicy {
  return {
    maxAttempts: parsePositiveInt(
      readEnv("E2E_TRANSIENT_RETRY_ATTEMPTS"),
      DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
    ),
    baseDelayMs: parsePositiveInt(
      readEnv("E2E_TRANSIENT_RETRY_BASE_DELAY_MS"),
      DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS,
    ),
    retryHttpStatuses: parseHttpStatusSet(
      readEnv("E2E_TRANSIENT_RETRY_STATUSES"),
      DEFAULT_TRANSIENT_RETRY_HTTP_STATUSES,
    ),
  };
}

function readTargetFreebuffInstanceId(targetName: TargetName): string | null {
  const targetSpecific =
    targetName === "local"
      ? readEnv("E2E_LOCAL_FREEBUFF_INSTANCE_ID")
      : readEnv("E2E_GATEWAY_FREEBUFF_INSTANCE_ID");
  return targetSpecific ?? readEnv("E2E_FREEBUFF_INSTANCE_ID");
}

function buildTargets(targetNames: TargetName[]): TargetConfig[] {
  const timeoutMs = parseTimeoutMs(readEnv("E2E_TIMEOUT_MS"));
  const configuredClientId = readEnv("E2E_CLIENT_ID") ?? DEFAULT_E2E_CLIENT_ID;
  const targets: TargetConfig[] = [];

  if (targetNames.includes("local")) {
    targets.push({
      name: "local",
      baseUrl: normalizeBaseUrl(readEnv("E2E_LOCAL_BASE_URL") ?? DEFAULT_LOCAL_BASE_URL),
      chatPath: normalizePath(readEnv("E2E_LOCAL_CHAT_PATH") ?? DEFAULT_CHAT_PATH),
      apiKey: readEnv("E2E_LOCAL_API_KEY"),
      timeoutMs,
      defaultClientId: `${configuredClientId}-local`,
    });
  }

  if (targetNames.includes("gateway")) {
    const gatewayBaseUrl = readEnv("E2E_GATEWAY_BASE_URL");
    if (!gatewayBaseUrl) {
      throw new Error("Missing E2E_GATEWAY_BASE_URL for gateway target.");
    }
    const gatewayApiKey = readEnv("E2E_GATEWAY_API_KEY");
    if (!gatewayApiKey) {
      throw new Error("Missing E2E_GATEWAY_API_KEY for gateway target.");
    }
    targets.push({
      name: "gateway",
      baseUrl: normalizeBaseUrl(gatewayBaseUrl),
      chatPath: normalizePath(readEnv("E2E_GATEWAY_CHAT_PATH") ?? DEFAULT_CHAT_PATH),
      apiKey: gatewayApiKey,
      timeoutMs,
      defaultClientId: `${configuredClientId}-gateway`,
    });
  }

  return targets;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(`Timeout after ${timeoutMs}ms`);
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function collapseMessageContent(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const parts: string[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== "string") {
      return null;
    }
    parts.push(item.text);
  }
  return parts.join("\n");
}

function extractCompletionText(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    return null;
  }
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
    return null;
  }
  return collapseMessageContent(firstChoice.message.content);
}

function buildChatBody(params: {
  model: string;
  stream: boolean;
  clientId: string;
  clientIdTransport: ClientIdTransport;
  freebuffInstanceId?: string | null;
}): JsonRecord {
  const body: JsonRecord = {
    model: params.model,
    stream: params.stream,
    temperature: 0,
    max_tokens: 64,
    // OpenAI-compatible standard user identifier; helps gateway chains preserve client identity.
    user: params.clientId,
    messages: [
      {
        role: "user",
        content: "Reply with exactly E2E_OK",
      },
    ],
  };
  const metadata: JsonRecord = {};
  if (
    params.clientIdTransport === "metadata" ||
    params.clientIdTransport === "both"
  ) {
    metadata.client_id = params.clientId;
  }
  if (params.freebuffInstanceId) {
    metadata.freebuff_instance_id = params.freebuffInstanceId;
  }
  if (Object.keys(metadata).length > 0) {
    body.codebuff_metadata = metadata;
  }
  return body;
}

function buildHeaders(params: {
  apiKey: string | null;
  clientId: string | null;
  clientIdTransport: ClientIdTransport;
  freebuffInstanceId?: string | null;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (
    params.clientId &&
    (params.clientIdTransport === "header" ||
      params.clientIdTransport === "both")
  ) {
    headers["x-codebuff-client-id"] = params.clientId;
  }
  if (params.apiKey) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  if (params.freebuffInstanceId) {
    headers["x-freebuff-instance-id"] = params.freebuffInstanceId;
  }
  return headers;
}

function extractRunIdFromHeaders(headers: Headers): string | null {
  const value = headers.get("x-codebuff-run-id");
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function safePreview(value: string | null): string | null {
  if (!value) {
    return null;
  }
  return value.replace(/\s+/g, " ").trim().slice(0, 120);
}

async function runJsonCase(
  target: TargetConfig,
  model: string,
  clientIdTransport: ClientIdTransport,
  freebuffInstanceId: string | null,
): Promise<CaseResult> {
  const url = `${target.baseUrl}${target.chatPath}`;
  const startedAt = Date.now();

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: buildHeaders({
          apiKey: target.apiKey,
          clientId: target.defaultClientId,
          clientIdTransport,
          freebuffInstanceId,
        }),
        body: JSON.stringify(
          buildChatBody({
            model,
            stream: false,
            clientId: target.defaultClientId,
            clientIdTransport,
            freebuffInstanceId,
          }),
        ),
      },
      target.timeoutMs,
    );
    const headerWaitMs = Date.now() - startedAt;
    const runId = extractRunIdFromHeaders(response.headers);

    const responseText = await response.text();
    const totalMs = Date.now() - startedAt;

    if (!response.ok) {
      return {
        target: target.name,
        model,
        mode: "json",
        ok: false,
        status: response.status,
        totalMs,
        headerWaitMs,
        firstChunkMs: null,
        firstDataMs: null,
        runId,
        completionPreview: safePreview(responseText),
        message: `HTTP ${response.status}`,
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(responseText) as unknown;
    } catch {
      return {
        target: target.name,
        model,
        mode: "json",
        ok: false,
        status: response.status,
        totalMs,
        headerWaitMs,
        firstChunkMs: null,
        firstDataMs: null,
        runId,
        completionPreview: safePreview(responseText),
        message: "Invalid JSON response",
      };
    }

    const completion = extractCompletionText(payload);
    if (!completion) {
      return {
        target: target.name,
        model,
        mode: "json",
        ok: false,
        status: response.status,
        totalMs,
        headerWaitMs,
        firstChunkMs: null,
        firstDataMs: null,
        runId,
        completionPreview: safePreview(responseText),
        message: "Missing choices[0].message.content",
      };
    }

    return {
      target: target.name,
      model,
      mode: "json",
      ok: true,
      status: response.status,
      totalMs,
      headerWaitMs,
      firstChunkMs: null,
      firstDataMs: null,
      runId,
      completionPreview: safePreview(completion),
      message: "ok",
    };
  } catch (error) {
    return {
      target: target.name,
      model,
      mode: "json",
      ok: false,
      status: null,
      totalMs: Date.now() - startedAt,
      headerWaitMs: null,
      firstChunkMs: null,
      firstDataMs: null,
      runId: null,
      completionPreview: null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

type SseReadState = {
  firstDataMs: number | null;
  dataEvents: number;
};

function parseSseEvents(buffer: string, nowMs: number, state: SseReadState): string {
  let rest = buffer;
  while (true) {
    const boundaryIndex = rest.indexOf("\n\n");
    if (boundaryIndex < 0) {
      break;
    }
    const rawEvent = rest.slice(0, boundaryIndex);
    rest = rest.slice(boundaryIndex + 2);

    const lines = rawEvent.split("\n");
    for (const line of lines) {
      const trimmedLine = line.trimEnd();
      if (!trimmedLine.startsWith("data:")) {
        continue;
      }
      const data = trimmedLine.slice(5).trim();
      if (data === "" || data === "[DONE]") {
        continue;
      }
      state.dataEvents += 1;
      if (state.firstDataMs === null) {
        state.firstDataMs = nowMs;
      }
    }
  }
  return rest;
}

async function runSseCase(
  target: TargetConfig,
  model: string,
  clientIdTransport: ClientIdTransport,
  freebuffInstanceId: string | null,
): Promise<CaseResult> {
  const url = `${target.baseUrl}${target.chatPath}`;
  const startedAt = Date.now();

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          ...buildHeaders({
            apiKey: target.apiKey,
            clientId: target.defaultClientId,
            clientIdTransport,
            freebuffInstanceId,
          }),
          accept: "text/event-stream",
        },
        body: JSON.stringify(
          buildChatBody({
            model,
            stream: true,
            clientId: target.defaultClientId,
            clientIdTransport,
            freebuffInstanceId,
          }),
        ),
      },
      target.timeoutMs,
    );
    const headerWaitMs = Date.now() - startedAt;
    const runId = extractRunIdFromHeaders(response.headers);

    if (!response.ok) {
      const text = await response.text();
      return {
        target: target.name,
        model,
        mode: "sse",
        ok: false,
        status: response.status,
        totalMs: Date.now() - startedAt,
        headerWaitMs,
        firstChunkMs: null,
        firstDataMs: null,
        runId,
        completionPreview: safePreview(text),
        message: `HTTP ${response.status}`,
      };
    }

    if (!response.body) {
      return {
        target: target.name,
        model,
        mode: "sse",
        ok: false,
        status: response.status,
        totalMs: Date.now() - startedAt,
        headerWaitMs,
        firstChunkMs: null,
        firstDataMs: null,
        runId,
        completionPreview: null,
        message: "Missing response body for stream",
      };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let firstChunkMs: number | null = null;
    const state: SseReadState = { firstDataMs: null, dataEvents: 0 };
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      const nowMs = Date.now() - startedAt;
      if (firstChunkMs === null) {
        firstChunkMs = nowMs;
      }
      buffer += decoder.decode(value, { stream: true });
      buffer = parseSseEvents(buffer, nowMs, state);
    }

    if (state.dataEvents === 0) {
      return {
        target: target.name,
        model,
        mode: "sse",
        ok: false,
        status: response.status,
        totalMs: Date.now() - startedAt,
        headerWaitMs,
        firstChunkMs,
        firstDataMs: state.firstDataMs,
        runId,
        completionPreview: safePreview(buffer),
        message: "No stream data events received",
      };
    }

    return {
      target: target.name,
      model,
      mode: "sse",
      ok: true,
      status: response.status,
      totalMs: Date.now() - startedAt,
      headerWaitMs,
      firstChunkMs,
      firstDataMs: state.firstDataMs,
      runId,
      completionPreview: `${state.dataEvents} data events`,
      message: "ok",
    };
  } catch (error) {
    return {
      target: target.name,
      model,
      mode: "sse",
      ok: false,
      status: null,
      totalMs: Date.now() - startedAt,
      headerWaitMs: null,
      firstChunkMs: null,
      firstDataMs: null,
      runId: null,
      completionPreview: null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function normalizeIdPart(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

async function postJsonOnce(params: {
  target: TargetConfig;
  model: string;
  clientId: string;
  clientIdTransport: ClientIdTransport;
  freebuffInstanceId: string | null;
}): Promise<{
  status: number;
  ok: boolean;
  runId: string | null;
  bodyText: string;
}> {
  const url = `${params.target.baseUrl}${params.target.chatPath}`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: buildHeaders({
        apiKey: params.target.apiKey,
        clientId: params.clientId,
        clientIdTransport: params.clientIdTransport,
        freebuffInstanceId: params.freebuffInstanceId,
      }),
      body: JSON.stringify(
        buildChatBody({
          model: params.model,
          stream: false,
          clientId: params.clientId,
          clientIdTransport: params.clientIdTransport,
          freebuffInstanceId: params.freebuffInstanceId,
        }),
      ),
    },
    params.target.timeoutMs,
  );
  const bodyText = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    runId: extractRunIdFromHeaders(response.headers),
    bodyText,
  };
}

async function runRunCacheCase(
  target: TargetConfig,
  model: string,
  clientIdTransport: ClientIdTransport,
  freebuffInstanceId: string | null,
): Promise<CaseResult> {
  const startedAt = Date.now();
  const modelKey = normalizeIdPart(model);
  const stableClientId = `${target.defaultClientId}-cache-${modelKey}`;
  const differentClientId = `${stableClientId}-other`;
  const failure = (params: {
    status: number | null;
    runId: string | null;
    message: string;
    completionPreview?: string | null;
  }): CaseResult => ({
    target: target.name,
    model,
    mode: "run-cache",
    ok: false,
    status: params.status,
    totalMs: Date.now() - startedAt,
    headerWaitMs: null,
    firstChunkMs: null,
    firstDataMs: null,
    runId: params.runId,
    completionPreview: params.completionPreview ?? null,
    message: params.message,
  });

  try {
    const first = await postJsonOnce({
      target,
      model,
      clientId: stableClientId,
      clientIdTransport,
      freebuffInstanceId,
    });
    if (!first.ok) {
      return failure({
        status: first.status,
        runId: first.runId,
        completionPreview: safePreview(first.bodyText),
        message: "first request failed",
      });
    }

    const second = await postJsonOnce({
      target,
      model,
      clientId: stableClientId,
      clientIdTransport,
      freebuffInstanceId,
    });
    if (!second.ok) {
      return failure({
        status: second.status,
        runId: second.runId,
        completionPreview: safePreview(second.bodyText),
        message: "second request failed",
      });
    }

    if (!first.runId || !second.runId) {
      return failure({
        status: second.status,
        runId: second.runId ?? first.runId,
        message: "missing x-codebuff-run-id header",
      });
    }

    if (first.runId !== second.runId) {
      return failure({
        status: second.status,
        runId: second.runId,
        completionPreview: `${first.runId} != ${second.runId}`,
        message: "same client did not reuse run_id",
      });
    }

    const third = await postJsonOnce({
      target,
      model,
      clientId: differentClientId,
      clientIdTransport,
      freebuffInstanceId,
    });
    if (!third.ok) {
      return failure({
        status: third.status,
        runId: third.runId,
        completionPreview: safePreview(third.bodyText),
        message: "third request failed",
      });
    }

    if (!third.runId) {
      return failure({
        status: third.status,
        runId: null,
        message: "missing x-codebuff-run-id header on different client check",
      });
    }

    if (third.runId === first.runId) {
      return failure({
        status: third.status,
        runId: third.runId,
        completionPreview: `${first.runId} == ${third.runId}`,
        message: "different client unexpectedly reused run_id",
      });
    }

    return {
      target: target.name,
      model,
      mode: "run-cache",
      ok: true,
      status: third.status,
      totalMs: Date.now() - startedAt,
      headerWaitMs: null,
      firstChunkMs: null,
      firstDataMs: null,
      runId: first.runId,
      completionPreview: `same_client=${first.runId} different_client=${third.runId}`,
      message: "ok",
    };
  } catch (error) {
    return failure({
      status: null,
      runId: null,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseJsonIfPossible(text: string): unknown | null {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function collectResponseObjects(payload: unknown): JsonRecord[] {
  if (!isRecord(payload)) {
    return [];
  }
  const records: JsonRecord[] = [payload];
  const nestedKeys = ["data", "session", "result", "payload"] as const;
  for (const key of nestedKeys) {
    const nested = payload[key];
    if (isRecord(nested)) {
      records.push(nested);
    }
  }
  return records;
}

function extractStringValue(
  payload: unknown,
  keys: readonly string[],
): string | null {
  for (const record of collectResponseObjects(payload)) {
    for (const key of keys) {
      const raw = record[key];
      if (typeof raw === "string" && raw.trim() !== "") {
        return raw.trim();
      }
    }
  }
  return null;
}

function extractNumberValue(
  payload: unknown,
  keys: readonly string[],
): number | null {
  for (const record of collectResponseObjects(payload)) {
    for (const key of keys) {
      const raw = record[key];
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return raw;
      }
      if (typeof raw === "string") {
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
    }
  }
  return null;
}

function extractFreebuffSessionStatus(payload: unknown): string | null {
  return extractStringValue(payload, ["status", "sessionStatus"]);
}

function extractFreebuffInstanceId(payload: unknown): string | null {
  return extractStringValue(payload, [
    "instanceId",
    "instance_id",
    "activeInstanceId",
    "active_instance_id",
  ]);
}

function extractFreebuffQueuePosition(payload: unknown): number | null {
  return extractNumberValue(payload, [
    "position",
    "queuePosition",
    "queue_position",
    "queueIndex",
    "queue_index",
  ]);
}

function extractFreebuffEstimatedWaitSeconds(payload: unknown): number | null {
  return extractNumberValue(payload, [
    "etaSeconds",
    "eta_seconds",
    "estimatedWaitSeconds",
    "estimated_wait_seconds",
    "waitSeconds",
    "wait_seconds",
  ]);
}

function formatFreebuffQueueSnapshot(params: {
  status: string | null;
  instanceId: string | null;
  queuePosition: number | null;
  etaSeconds: number | null;
  httpStatus: number;
  elapsedMs: number;
  phase: "post" | "poll";
  pollCount: number;
  timedOut?: boolean;
}): string {
  const fields = [
    `freebuff`,
    `phase=${params.phase}`,
    `poll=${params.pollCount}`,
    `status=${params.status ?? "unknown"}`,
    `http=${params.httpStatus}`,
    `elapsedMs=${params.elapsedMs}`,
  ];
  if (params.queuePosition !== null) {
    fields.push(`position=${params.queuePosition}`);
  }
  if (params.etaSeconds !== null) {
    fields.push(`etaSeconds=${params.etaSeconds}`);
  }
  if (params.instanceId) {
    fields.push(`instanceId=${params.instanceId}`);
  }
  if (params.timedOut) {
    fields.push("timedOut=yes");
  }
  return fields.join(" ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function ensureFreebuffSession(params: {
  target: TargetConfig;
  clientIdTransport: ClientIdTransport;
  sessionPath: string;
  pollIntervalMs: number;
  waitTimeoutMs: number;
}): Promise<{
  instanceId: string | null;
  status: string | null;
  timedOut: boolean;
}> {
  if (!params.target.apiKey) {
    return { instanceId: null, status: null, timedOut: false };
  }

  const url = `${params.target.baseUrl}${params.sessionPath}`;
  const headers = buildHeaders({
    apiKey: params.target.apiKey,
    clientId: params.target.defaultClientId,
    clientIdTransport: params.clientIdTransport,
  });
  const startedAt = Date.now();
  const deadlineMs = Date.now() + params.waitTimeoutMs;
  let pollCount = 0;

  const joinResponse = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    },
    params.target.timeoutMs,
  );
  const joinBodyText = await joinResponse.text();
  const joinPayload = parseJsonIfPossible(joinBodyText);
  if (
    !joinResponse.ok &&
    !FREEBUFF_QUEUE_HTTP_STATUSES.has(joinResponse.status)
  ) {
    throw new Error(
      `freebuff session POST failed: HTTP ${joinResponse.status} ${safePreview(joinBodyText) ?? ""}`.trim(),
    );
  }

  const joinedStatus = extractFreebuffSessionStatus(joinPayload);
  const joinedInstanceId = extractFreebuffInstanceId(joinPayload);
  const joinedPosition = extractFreebuffQueuePosition(joinPayload);
  const joinedEtaSeconds = extractFreebuffEstimatedWaitSeconds(joinPayload);
  console.log(
    `[INFO] target=${params.target.name} ${formatFreebuffQueueSnapshot({
      status: joinedStatus,
      instanceId: joinedInstanceId,
      queuePosition: joinedPosition,
      etaSeconds: joinedEtaSeconds,
      httpStatus: joinResponse.status,
      elapsedMs: Date.now() - startedAt,
      phase: "post",
      pollCount,
    })}`,
  );
  if (joinedStatus === "active" && joinedInstanceId) {
    return { instanceId: joinedInstanceId, status: joinedStatus, timedOut: false };
  }

  let lastStatus = joinedStatus;
  let lastInstanceId = joinedInstanceId;
  while (Date.now() < deadlineMs) {
    await sleep(params.pollIntervalMs);
    pollCount += 1;
    const pollResponse = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers,
      },
      params.target.timeoutMs,
    );
    const pollBodyText = await pollResponse.text();
    const pollPayload = parseJsonIfPossible(pollBodyText);
    if (
      !pollResponse.ok &&
      !FREEBUFF_QUEUE_HTTP_STATUSES.has(pollResponse.status)
    ) {
      throw new Error(
        `freebuff session GET failed: HTTP ${pollResponse.status} ${safePreview(pollBodyText) ?? ""}`.trim(),
      );
    }

    const status = extractFreebuffSessionStatus(pollPayload);
    const instanceId = extractFreebuffInstanceId(pollPayload);
    const queuePosition = extractFreebuffQueuePosition(pollPayload);
    const etaSeconds = extractFreebuffEstimatedWaitSeconds(pollPayload);
    lastStatus = status;
    lastInstanceId = instanceId;
    console.log(
      `[INFO] target=${params.target.name} ${formatFreebuffQueueSnapshot({
        status,
        instanceId,
        queuePosition,
        etaSeconds,
        httpStatus: pollResponse.status,
        elapsedMs: Date.now() - startedAt,
        phase: "poll",
        pollCount,
      })}`,
    );
    if (status === "active" && instanceId) {
      return { instanceId, status, timedOut: false };
    }
  }

  if (lastInstanceId) {
    console.log(
      `[INFO] target=${params.target.name} ${formatFreebuffQueueSnapshot({
        status: lastStatus,
        instanceId: lastInstanceId,
        queuePosition: null,
        etaSeconds: null,
        httpStatus: 408,
        elapsedMs: Date.now() - startedAt,
        phase: "poll",
        pollCount,
        timedOut: true,
      })}`,
    );
    return {
      instanceId: lastInstanceId,
      status: lastStatus,
      timedOut: true,
    };
  }

  throw new Error(
    `freebuff session did not become active within ${params.waitTimeoutMs}ms and no instance id was returned`,
  );
}

async function cleanupFreebuffSession(params: {
  target: TargetConfig;
  clientIdTransport: ClientIdTransport;
  sessionPath: string;
  freebuffInstanceId: string | null;
}): Promise<void> {
  if (!params.target.apiKey) {
    return;
  }

  const url = `${params.target.baseUrl}${params.sessionPath}`;
  const headers = buildHeaders({
    apiKey: params.target.apiKey,
    clientId: params.target.defaultClientId,
    clientIdTransport: params.clientIdTransport,
    freebuffInstanceId: params.freebuffInstanceId,
  });
  await fetchWithTimeout(
    url,
    {
      method: "DELETE",
      headers,
    },
    params.target.timeoutMs,
  );
}

function printTargetConfig(
  targets: TargetConfig[],
  assertRunCache: boolean,
  clientIdTransport: ClientIdTransport,
  strictRunCacheTargets: Set<TargetName>,
): void {
  console.log("E2E targets:");
  for (const target of targets) {
    const keyMode = target.apiKey ? "api key set" : "no request api key";
    console.log(
      `- ${target.name}: ${target.baseUrl}${target.chatPath} (${keyMode}, timeout=${target.timeoutMs}ms, client_id=${target.defaultClientId})`,
    );
  }
  console.log(`Models: ${CHAT_MODELS.join(", ")}`);
  console.log(`Client id transport: ${clientIdTransport}`);
  console.log(`Run cache assertion: ${assertRunCache ? "enabled" : "disabled"}`);
  if (assertRunCache) {
    const strictTargets = [...strictRunCacheTargets];
    console.log(
      `Run cache strict targets: ${
        strictTargets.length > 0 ? strictTargets.join(",") : "none"
      }`,
    );
  }
}

function printResult(result: CaseResult, options?: { nonBlockingFailure?: boolean }): void {
  const nonBlockingFailure = options?.nonBlockingFailure === true;
  const icon = result.ok ? "PASS" : nonBlockingFailure ? "WARN" : "FAIL";
  const parts = [
    `[${icon}]`,
    `target=${result.target}`,
    `model=${result.model}`,
    `mode=${result.mode}`,
    `status=${result.status ?? "n/a"}`,
    `totalMs=${result.totalMs}`,
  ];
  if (result.headerWaitMs !== null) {
    parts.push(`headerWaitMs=${result.headerWaitMs}`);
  }
  if (result.firstChunkMs !== null) {
    parts.push(`firstChunkMs=${result.firstChunkMs}`);
  }
  if (result.firstDataMs !== null) {
    parts.push(`firstDataMs=${result.firstDataMs}`);
  }
  if (result.runId) {
    parts.push(`runId=${result.runId}`);
  }
  parts.push(`message=${result.message}`);
  if (result.completionPreview) {
    parts.push(`preview=${JSON.stringify(result.completionPreview)}`);
  }
  console.log(parts.join(" "));
}

function isBlockingFailure(
  result: CaseResult,
  strictRunCacheTargets: Set<TargetName>,
): boolean {
  if (result.ok) {
    return false;
  }
  if (result.mode !== "run-cache") {
    return true;
  }
  return strictRunCacheTargets.has(result.target);
}

function printSummary(results: CaseResult[], strictRunCacheTargets: Set<TargetName>): void {
  const passCount = results.filter((result) => result.ok).length;
  const blockingFailCount = results.filter((result) =>
    isBlockingFailure(result, strictRunCacheTargets),
  ).length;
  const nonBlockingFailCount = results.length - passCount - blockingFailCount;
  console.log("");
  console.log(
    `Summary: ${passCount}/${results.length} passed, ${blockingFailCount} blocking failed, ${nonBlockingFailCount} non-blocking failed.`,
  );
}

function formatStatusSet(statuses: Set<number>): string {
  return [...statuses].join(",") || "none";
}

function shouldRetryTransientFailure(
  result: CaseResult,
  retryHttpStatuses: Set<number>,
): boolean {
  return !result.ok && result.status !== null && retryHttpStatuses.has(result.status);
}

function computeRetryDelayMs(attempt: number, baseDelayMs: number): number {
  return baseDelayMs * Math.max(1, 2 ** (attempt - 1));
}

async function runCaseWithTransientRetry(params: {
  target: TargetConfig;
  model: string;
  mode: RetryableChatMode;
  policy: TransientRetryPolicy;
  execute: () => Promise<CaseResult>;
}): Promise<CaseResult> {
  const logContext = `target=${params.target.name} model=${params.model} mode=${params.mode}`;
  let attempt = 1;
  let result = await params.execute();
  let retryable = shouldRetryTransientFailure(result, params.policy.retryHttpStatuses);

  while (attempt < params.policy.maxAttempts && retryable) {
    const retryInMs = computeRetryDelayMs(attempt, params.policy.baseDelayMs);
    console.log(
      `[WARN] ${logContext} transient_retry status=${result.status} attempt=${attempt}/${params.policy.maxAttempts} retryInMs=${retryInMs}`,
    );
    await sleep(retryInMs);
    attempt += 1;
    result = await params.execute();
    retryable = shouldRetryTransientFailure(result, params.policy.retryHttpStatuses);
  }

  if (attempt > 1 && retryable) {
    console.log(
      `[WARN] ${logContext} transient_retry exhausted attempts=${attempt} finalStatus=${result.status}`,
    );
  } else if (attempt > 1 && result.ok) {
    console.log(
      `[INFO] ${logContext} transient_retry recovered attempts=${attempt}`,
    );
  }

  return result;
}

async function run(): Promise<void> {
  const targetNames = parseTargetNames(readEnv("E2E_TARGETS"));
  const targets = buildTargets(targetNames);
  const assertRunCache = shouldAssertRunCache();
  const freebuffSessionMode = parseFreebuffSessionMode(
    readEnv("E2E_FREEBUFF_SESSION_MODE") ?? readEnv("E2E_FREEBUFF_SESSION"),
  );
  const freebuffSessionTargets = parseFreebuffSessionTargets(
    readEnv("E2E_FREEBUFF_SESSION_TARGETS"),
    targetNames,
  );
  const cleanupFreebuffSessionEnabled = shouldCleanupFreebuffSession();
  const freebuffSessionPath = normalizePath(
    readEnv("E2E_FREEBUFF_SESSION_PATH") ?? DEFAULT_FREEBUFF_SESSION_PATH,
  );
  const freebuffSessionPollIntervalMs = parsePositiveInt(
    readEnv("E2E_FREEBUFF_SESSION_POLL_INTERVAL_MS"),
    DEFAULT_FREEBUFF_SESSION_POLL_INTERVAL_MS,
  );
  const freebuffSessionWaitMs = parsePositiveInt(
    readEnv("E2E_FREEBUFF_SESSION_WAIT_MS"),
    DEFAULT_FREEBUFF_SESSION_WAIT_MS,
  );
  const clientIdTransport = parseClientIdTransport(
    readEnv("E2E_CLIENT_ID_TRANSPORT"),
  );
  const strictRunCacheTargets = assertRunCache
    ? parseRunCacheStrictTargets(readEnv("E2E_STRICT_RUN_CACHE_TARGETS"))
    : new Set<TargetName>();
  const transientRetryPolicy = parseTransientRetryPolicy();
  printTargetConfig(
    targets,
    assertRunCache,
    clientIdTransport,
    strictRunCacheTargets,
  );
  console.log(
    `Freebuff session mode: ${freebuffSessionMode} (targets=${[...freebuffSessionTargets].join(",") || "none"}, path=${freebuffSessionPath}, poll=${freebuffSessionPollIntervalMs}ms, wait=${freebuffSessionWaitMs}ms, cleanup=${cleanupFreebuffSessionEnabled ? "on" : "off"})`,
  );
  console.log(
    `Transient retry: attempts=${transientRetryPolicy.maxAttempts}, statuses=${formatStatusSet(transientRetryPolicy.retryHttpStatuses)}, baseDelay=${transientRetryPolicy.baseDelayMs}ms`,
  );

  const results: CaseResult[] = [];
  for (const target of targets) {
    let freebuffInstanceId = readTargetFreebuffInstanceId(target.name);
    let joinedSessionByRunner = false;
    let cleanupSession = false;
    if (freebuffInstanceId) {
      console.log(
        `[INFO] target=${target.name} using provided freebuff instanceId=${freebuffInstanceId}`,
      );
    }

    if (freebuffSessionMode === "join" && !freebuffInstanceId) {
      if (!freebuffSessionTargets.has(target.name)) {
        console.log(
          `[INFO] target=${target.name} freebuff session join skipped by E2E_FREEBUFF_SESSION_TARGETS (current=${[...freebuffSessionTargets].join(",") || "none"}).`,
        );
      } else {
        try {
          const session = await ensureFreebuffSession({
            target,
            clientIdTransport,
            sessionPath: freebuffSessionPath,
            pollIntervalMs: freebuffSessionPollIntervalMs,
            waitTimeoutMs: freebuffSessionWaitMs,
          });
          freebuffInstanceId = session.instanceId;
          joinedSessionByRunner = freebuffInstanceId !== null;
          cleanupSession = cleanupFreebuffSessionEnabled && joinedSessionByRunner;
          if (freebuffInstanceId) {
            if (session.status === "active") {
              console.log(
                `[INFO] target=${target.name} freebuff session active instanceId=${freebuffInstanceId}`,
              );
            } else {
              console.log(
                `[WARN] target=${target.name} freebuff session not active yet (status=${session.status ?? "unknown"}, instanceId=${freebuffInstanceId}, timedOut=${session.timedOut ? "yes" : "no"})`,
              );
            }
          } else {
            console.log(
              `[WARN] target=${target.name} freebuff session skipped (no API key for session endpoint)`,
            );
          }
        } catch (error) {
          console.log(
            `[WARN] target=${target.name} freebuff session setup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } else if (freebuffSessionMode === "attach" && !freebuffInstanceId) {
      console.log(
        `[WARN] target=${target.name} freebuff session mode=attach but no instance id was provided. Set E2E_FREEBUFF_INSTANCE_ID or target-specific override.`,
      );
    } else if (freebuffSessionMode === "off" && !freebuffInstanceId) {
      console.log(
        `[INFO] target=${target.name} freebuff session join is disabled (safe default).`,
      );
    }

    for (const model of CHAT_MODELS) {
      const jsonResult = await runCaseWithTransientRetry({
        target,
        model,
        mode: "json",
        policy: transientRetryPolicy,
        execute: () =>
          runJsonCase(target, model, clientIdTransport, freebuffInstanceId),
      });
      results.push(jsonResult);
      printResult(jsonResult);

      const sseResult = await runCaseWithTransientRetry({
        target,
        model,
        mode: "sse",
        policy: transientRetryPolicy,
        execute: () =>
          runSseCase(target, model, clientIdTransport, freebuffInstanceId),
      });
      results.push(sseResult);
      printResult(sseResult);

      if (assertRunCache) {
        const runCacheResult = await runRunCacheCase(
          target,
          model,
          clientIdTransport,
          freebuffInstanceId,
        );
        results.push(runCacheResult);
        const nonBlockingFailure =
          !runCacheResult.ok && !strictRunCacheTargets.has(runCacheResult.target);
        printResult(runCacheResult, { nonBlockingFailure });
      }
    }

    if (cleanupSession && joinedSessionByRunner) {
      try {
        await cleanupFreebuffSession({
          target,
          clientIdTransport,
          sessionPath: freebuffSessionPath,
          freebuffInstanceId,
        });
        console.log(`[INFO] target=${target.name} freebuff session cleaned up`);
      } catch (error) {
        console.log(
          `[WARN] target=${target.name} freebuff session cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  printSummary(results, strictRunCacheTargets);
  if (results.some((result) => isBlockingFailure(result, strictRunCacheTargets))) {
    process.exitCode = 1;
  }
}

await run();
