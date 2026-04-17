import { describe, expect, it } from "vitest";
import {
  applyUpstreamAuthHeaders,
  getBearerToken,
  normalizeAnthropicBaseUrl,
  sanitizeCacheControl,
} from "./anthropic_proxy_http";

describe("normalizeAnthropicBaseUrl", () => {
  it("returns default url when input is empty", () => {
    expect(normalizeAnthropicBaseUrl("   ")).toBe("https://api.anthropic.com");
  });

  it("strips /v1 suffix and trailing slash", () => {
    expect(normalizeAnthropicBaseUrl("https://api.anthropic.com/v1/")).toBe(
      "https://api.anthropic.com",
    );
  });

  it("keeps custom gateway path", () => {
    expect(normalizeAnthropicBaseUrl("https://proxy.example.com/anthropic")).toBe(
      "https://proxy.example.com/anthropic",
    );
  });
});

describe("getBearerToken", () => {
  it("extracts token from authorization header", () => {
    expect(getBearerToken("Bearer abc123")).toBe("abc123");
  });

  it("returns null for non-bearer header", () => {
    expect(getBearerToken("Basic abc123")).toBeNull();
  });
});

describe("applyUpstreamAuthHeaders", () => {
  it("uses x-api-key for anthropic domain", () => {
    const headers = applyUpstreamAuthHeaders(
      { "content-type": "application/json" },
      "https://api.anthropic.com",
      "sk-ant-1",
    );

    expect(headers["x-api-key"]).toBe("sk-ant-1");
    expect(headers.authorization).toBeUndefined();
  });

  it("uses authorization bearer for non-anthropic domains", () => {
    const headers = applyUpstreamAuthHeaders(
      { "content-type": "application/json" },
      "https://glm-gateway.example.com",
      "glm-key",
    );

    expect(headers.authorization).toBe("Bearer glm-key");
    expect(headers["x-api-key"]).toBeUndefined();
  });
});

describe("sanitizeCacheControl", () => {
  it("removes cache_control.scope recursively", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "hello",
              cache_control: {
                type: "ephemeral",
                scope: "conversation",
              },
            },
          ],
        },
      ],
    };

    sanitizeCacheControl(body);

    const firstBlock = (body.messages as Array<{ content: Array<{ cache_control: Record<string, string> }> }>)[0]?.content[0];
    expect(firstBlock?.cache_control.scope).toBeUndefined();
    expect(firstBlock?.cache_control.type).toBe("ephemeral");
  });

  it("keeps thinking blocks unchanged", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              signature: "sig",
              cache_control: {
                type: "ephemeral",
                scope: "conversation",
              },
            },
          ],
        },
      ],
    };

    sanitizeCacheControl(body);

    const firstBlock = (body.messages as Array<{ content: Array<{ cache_control: Record<string, string> }> }>)[0]?.content[0];
    expect(firstBlock?.cache_control.scope).toBe("conversation");
  });
});
