import { httpRouter } from "convex/server";
import { anthropicCountTokens, anthropicProxy } from "./anthropic_proxy_http";
import {
  codebuffAdsProxy,
  codebuffChatCompletionsProxy,
  codebuffModels,
} from "./codebuff_openai_proxy_http";

const http = httpRouter();

http.route({
  path: "/api/anthropic/v1/messages",
  method: "POST",
  handler: anthropicProxy,
});

http.route({
  path: "/api/anthropic/v1/messages/count_tokens",
  method: "POST",
  handler: anthropicCountTokens,
});

http.route({
  path: "/v1/chat/completions",
  method: "POST",
  handler: codebuffChatCompletionsProxy,
});

http.route({
  path: "/api/v1/chat/completions",
  method: "POST",
  handler: codebuffChatCompletionsProxy,
});

http.route({
  path: "/v1/models",
  method: "GET",
  handler: codebuffModels,
});

http.route({
  path: "/api/v1/models",
  method: "GET",
  handler: codebuffModels,
});

http.route({
  path: "/v1/ads",
  method: "POST",
  handler: codebuffAdsProxy,
});

http.route({
  path: "/api/v1/ads",
  method: "POST",
  handler: codebuffAdsProxy,
});

export default http;
