import { describe, expect, it } from "vitest";
import {
  applyCodebuffAuthHeaders,
  buildOpenAIModelsResponse,
  getBearerToken,
  normalizeCodebuffBaseUrl,
  parseRunIdFromStartResponse,
  resolveCostMode,
} from "./codebuff_openai_proxy_http";

describe("normalizeCodebuffBaseUrl", () => {
  it("returns codebuff default when input is empty", () => {
    expect(normalizeCodebuffBaseUrl("   ")).toBe("https://www.codebuff.com");
  });

  it("strips api path suffixes", () => {
    expect(
      normalizeCodebuffBaseUrl("https://www.codebuff.com/api/v1/chat/completions/"),
    ).toBe("https://www.codebuff.com");
  });

  it("keeps custom proxy path prefix", () => {
    expect(normalizeCodebuffBaseUrl("https://proxy.example.com/codebuff/api/v1")).toBe(
      "https://proxy.example.com/codebuff",
    );
  });
});

describe("getBearerToken", () => {
  it("extracts token from bearer header", () => {
    expect(getBearerToken("Bearer cb_token")).toBe("cb_token");
  });

  it("returns null for invalid auth header", () => {
    expect(getBearerToken("Basic abc")).toBeNull();
  });
});

describe("applyCodebuffAuthHeaders", () => {
  it("sets authorization bearer and removes x-api-key", () => {
    const headers = applyCodebuffAuthHeaders(
      {
        "content-type": "application/json",
        authorization: "Bearer old",
        "x-api-key": "key",
      },
      "cb_new",
    );

    expect(headers.authorization).toBe("Bearer cb_new");
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["content-type"]).toBe("application/json");
  });
});

describe("buildOpenAIModelsResponse", () => {
  it("keeps configured model ids as-is", () => {
    const body = buildOpenAIModelsResponse({
      modelIds: ["z-ai/glm-5.1", "openai/gpt-5"],
      nowMs: 1_777_000_000_000,
    });

    expect(body.object).toBe("list");
    expect(body.data.map((model) => model.id)).toEqual([
      "z-ai/glm-5.1",
      "openai/gpt-5",
    ]);
  });

  it("deduplicates and ignores empty model ids", () => {
    const body = buildOpenAIModelsResponse({
      modelIds: ["", "z-ai/glm-5.1", "z-ai/glm-5.1", "  "],
      nowMs: 1_777_000_000_000,
    });

    expect(body.data.map((model) => model.id)).toEqual(["z-ai/glm-5.1"]);
  });
});

describe("parseRunIdFromStartResponse", () => {
  it("parses modern runId shape", () => {
    expect(parseRunIdFromStartResponse({ runId: "run-123" })).toBe("run-123");
  });

  it("parses legacy nested run.id shape", () => {
    expect(parseRunIdFromStartResponse({ run: { id: "run-456" } })).toBe("run-456");
  });

  it("returns null for invalid shapes", () => {
    expect(parseRunIdFromStartResponse({})).toBeNull();
    expect(parseRunIdFromStartResponse({ runId: "" })).toBeNull();
  });
});

describe("resolveCostMode", () => {
  it("uses header value as highest priority override", () => {
    expect(
      resolveCostMode({
        headerCostMode: "paid",
        bodyCostMode: "free",
        envCostMode: "free",
      }),
    ).toBe("paid");
  });

  it("falls back to body metadata when header is missing", () => {
    expect(
      resolveCostMode({
        headerCostMode: null,
        bodyCostMode: "metered",
        envCostMode: "free",
      }),
    ).toBe("metered");
  });

  it("uses env value when header/body are absent", () => {
    expect(
      resolveCostMode({
        headerCostMode: null,
        bodyCostMode: undefined,
        envCostMode: "team-free",
      }),
    ).toBe("team-free");
  });

  it("defaults to free when nothing is provided", () => {
    expect(
      resolveCostMode({
        headerCostMode: null,
        bodyCostMode: undefined,
        envCostMode: undefined,
      }),
    ).toBe("free");
  });
});
