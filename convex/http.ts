import { httpRouter, httpActionGeneric } from "convex/server";
import { anthropicCountTokens, anthropicProxy } from "./anthropic_proxy_http";
import {
  codebuffAdsProxy,
  codebuffChatCompletionsProxy,
  codebuffFreebuffSessionProxy,
  codebuffModels,
  codebuffWebSearchProxy,
} from "./codebuff_openai_proxy_http";

type HttpHandler = ReturnType<typeof httpActionGeneric>;

const http = httpRouter();

const routes: Array<{
  path: string;
  method: "GET" | "POST" | "DELETE";
  handler: HttpHandler;
}> = [
  { path: "/api/anthropic/v1/messages", method: "POST", handler: anthropicProxy },
  { path: "/api/anthropic/v1/messages/count_tokens", method: "POST", handler: anthropicCountTokens },
  { path: "/v1/chat/completions", method: "POST", handler: codebuffChatCompletionsProxy },
  { path: "/api/v1/chat/completions", method: "POST", handler: codebuffChatCompletionsProxy },
  { path: "/v1/models", method: "GET", handler: codebuffModels },
  { path: "/api/v1/models", method: "GET", handler: codebuffModels },
  { path: "/v1/ads", method: "POST", handler: codebuffAdsProxy },
  { path: "/api/v1/ads", method: "POST", handler: codebuffAdsProxy },
  { path: "/v1/web-search", method: "POST", handler: codebuffWebSearchProxy },
  { path: "/api/v1/web-search", method: "POST", handler: codebuffWebSearchProxy },
  ...(["GET", "POST", "DELETE"] as const).flatMap((method) => [
    { path: "/v1/freebuff/session", method, handler: codebuffFreebuffSessionProxy },
    { path: "/api/v1/freebuff/session", method, handler: codebuffFreebuffSessionProxy },
  ]),
];

for (const { path, method, handler } of routes) {
  http.route({ path, method, handler });
}

export default http;
