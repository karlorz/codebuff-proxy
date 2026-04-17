import { httpActionGeneric } from "convex/server";

type JsonRecord = Record<string, unknown>;

type UpstreamConfig = {
  baseUrl: string;
  apiKey: string;
};

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

function isSignedThinkingBlock(node: JsonRecord): boolean {
  const blockType = typeof node.type === "string" ? node.type : "unknown";
  return (
    blockType === "thinking" ||
    blockType === "redacted_thinking" ||
    typeof node.signature === "string"
  );
}

export function sanitizeCacheControl(body: JsonRecord): void {
  function walk(node: unknown): void {
    if (!isRecord(node)) {
      return;
    }

    if (isSignedThinkingBlock(node)) {
      return;
    }

    if (isRecord(node.cache_control)) {
      delete (node.cache_control as JsonRecord).scope;
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          walk(child);
        }
      } else if (isRecord(value)) {
        walk(value);
      }
    }
  }

  walk(body);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function normalizeAnthropicBaseUrl(input?: string): string {
  const raw = (input ?? "").trim();
  if (!raw) {
    return DEFAULT_BASE_URL;
  }

  const trimmed = trimTrailingSlash(raw);
  if (trimmed.endsWith("/v1")) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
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

function shouldUseBearerAuth(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return !hostname.endsWith("anthropic.com");
  } catch {
    return true;
  }
}

function resolveUpstream(requestApiKey: string | null): UpstreamConfig | null {
  const baseUrl = normalizeAnthropicBaseUrl(process.env.ANTHROPIC_PROXY_BASE_URL);
  const placeholder =
    process.env.ANTHROPIC_PROXY_PLACEHOLDER_API_KEY?.trim() ||
    "cmux-use-platform-key";

  if (hasUserApiKey(requestApiKey, placeholder)) {
    return {
      baseUrl,
      apiKey: requestApiKey,
    };
  }

  const platformApiKey = process.env.ANTHROPIC_PLATFORM_API_KEY?.trim();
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

export function applyUpstreamAuthHeaders(
  headers: Record<string, string>,
  baseUrl: string,
  apiKey: string,
): Record<string, string> {
  const nextHeaders = { ...headers };
  delete nextHeaders.authorization;
  delete nextHeaders["x-api-key"];

  if (shouldUseBearerAuth(baseUrl)) {
    nextHeaders.authorization = `Bearer ${apiKey}`;
  } else {
    nextHeaders["x-api-key"] = apiKey;
  }

  return nextHeaders;
}

async function handleResponse(response: Response, isStreaming: boolean): Promise<Response> {
  if (isStreaming && response.ok && response.body) {
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  const cloned = response.clone();
  try {
    const data = (await response.json()) as unknown;
    return Response.json(data, { status: response.status });
  } catch (error) {
    const text = await cloned.text();
    console.error("[anthropic-proxy] Failed to decode JSON", {
      status: response.status,
      error: error instanceof Error ? error.message : String(error),
      textPreview: text.slice(0, 300),
    });
    return Response.json(
      {
        error: "Invalid response from upstream service",
        status: response.status,
      },
      { status: response.status || 500 },
    );
  }
}

async function readJsonBody(req: Request): Promise<JsonRecord | Response> {
  try {
    const body = (await req.json()) as unknown;
    if (!isRecord(body)) {
      return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
    }
    sanitizeCacheControl(body);
    return body;
  } catch (error) {
    console.error("[anthropic-proxy] Invalid JSON body", error);
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
}

const httpAction = httpActionGeneric;

export const anthropicProxy = httpAction(async (_ctx, req) => {
  const xApiKey = req.headers.get("x-api-key");
  const bearerToken = getBearerToken(req.headers.get("authorization"));
  const requestApiKey = xApiKey ?? bearerToken;

  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    return Response.json(
      {
        error:
          "No API key available. Provide request key via x-api-key/Authorization or set ANTHROPIC_PLATFORM_API_KEY.",
      },
      { status: 503 },
    );
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    return bodyOrError;
  }

  const isStreaming = bodyOrError.stream === true;
  const upstreamHeaders = applyUpstreamAuthHeaders(
    copyForwardHeaders(req),
    upstream.baseUrl,
    upstream.apiKey,
  );

  if (!upstreamHeaders["content-type"]) {
    upstreamHeaders["content-type"] = "application/json";
  }
  upstreamHeaders["anthropic-version"] =
    req.headers.get("anthropic-version") ||
    process.env.ANTHROPIC_VERSION ||
    DEFAULT_ANTHROPIC_VERSION;
  upstreamHeaders["accept-encoding"] = "identity";

  const response = await fetch(`${upstream.baseUrl}/v1/messages`, {
    method: "POST",
    headers: upstreamHeaders,
    body: JSON.stringify(bodyOrError),
  });

  return handleResponse(response, isStreaming);
});

export const anthropicCountTokens = httpAction(async (_ctx, req) => {
  const xApiKey = req.headers.get("x-api-key");
  const bearerToken = getBearerToken(req.headers.get("authorization"));
  const requestApiKey = xApiKey ?? bearerToken;

  const upstream = resolveUpstream(requestApiKey);
  if (!upstream) {
    return Response.json(
      {
        error:
          "No API key available. Provide request key via x-api-key/Authorization or set ANTHROPIC_PLATFORM_API_KEY.",
      },
      { status: 503 },
    );
  }

  const bodyOrError = await readJsonBody(req);
  if (bodyOrError instanceof Response) {
    return bodyOrError;
  }

  const upstreamHeaders = applyUpstreamAuthHeaders(
    copyForwardHeaders(req),
    upstream.baseUrl,
    upstream.apiKey,
  );
  upstreamHeaders["content-type"] = "application/json";
  upstreamHeaders["anthropic-version"] =
    req.headers.get("anthropic-version") ||
    process.env.ANTHROPIC_VERSION ||
    DEFAULT_ANTHROPIC_VERSION;
  upstreamHeaders["accept-encoding"] = "identity";

  const response = await fetch(`${upstream.baseUrl}/v1/messages/count_tokens`, {
    method: "POST",
    headers: upstreamHeaders,
    body: JSON.stringify(bodyOrError),
  });

  return handleResponse(response, false);
});
