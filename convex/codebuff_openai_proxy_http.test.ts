import { describe, expect, it, vi } from "vitest";
import {
  applyCodebuffAuthHeaders,
  buildCodebuffUserAgent,
  buildOpenAIModelsResponse,
  codebuffChatCompletionsProxy,
  codebuffFreebuffSessionProxy,
  getBearerToken,
  hashForCacheKey,
  isSseContentType,
  maskApiKeyForLog,
  normalizeMessagesForOpenAiCompatibility,
  normalizeCodebuffBaseUrl,
  parseRunIdFromStartResponse,
  resolveAutoRunCacheKey,
  resolveChatModel,
  resolveCodebuffModels,
  resolveCostMode,
  resolveDefaultModel,
  resolveFreebuffSessionCacheKey,
  resolveOpenAiCompatUaVersion,
  resolvePositiveIntEnv,
  resolveRunCacheClientIdentity,
  resolveRunAgentId,
  resolveUpstreamChatConnectTimeoutMs,
  shouldRetryFreshFreebuffSession,
  shouldRetryFreshRunId,
} from "./codebuff_openai_proxy_http";

function restoreEnvVar(name: string, originalValue: string | undefined): void {
  if (originalValue === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = originalValue;
  }
}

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

describe("codebuffModels", () => {
  it("uses free-model defaults when CODEBUFF_MODELS is not configured", () => {
    const originalModels = process.env.CODEBUFF_MODELS;
    const originalDefaultRequestModel = process.env.CODEBUFF_DEFAULT_REQUEST_MODEL;
    delete process.env.CODEBUFF_MODELS;
    delete process.env.CODEBUFF_DEFAULT_REQUEST_MODEL;

    try {
      expect(resolveCodebuffModels()).toEqual([
        "minimax/minimax-m2.7",
        "z-ai/glm-5.1",
        "google/gemini-2.5-flash-lite",
        "google/gemini-3.1-flash-lite-preview",
      ]);
    } finally {
      if (originalModels === undefined) {
        delete process.env.CODEBUFF_MODELS;
      } else {
        process.env.CODEBUFF_MODELS = originalModels;
      }
      if (originalDefaultRequestModel === undefined) {
        delete process.env.CODEBUFF_DEFAULT_REQUEST_MODEL;
      } else {
        process.env.CODEBUFF_DEFAULT_REQUEST_MODEL = originalDefaultRequestModel;
      }
    }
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

describe("resolveDefaultModel", () => {
  it("returns z-ai/glm-5.1 when env is absent", () => {
    expect(resolveDefaultModel(undefined)).toBe("z-ai/glm-5.1");
  });

  it("returns z-ai/glm-5.1 when env is null", () => {
    expect(resolveDefaultModel(null)).toBe("z-ai/glm-5.1");
  });

  it("returns z-ai/glm-5.1 when env is blank whitespace", () => {
    expect(resolveDefaultModel("   ")).toBe("z-ai/glm-5.1");
  });

  it("returns env model when set", () => {
    expect(resolveDefaultModel("minimax/minimax-m2.7")).toBe("minimax/minimax-m2.7");
  });

  it("trims whitespace from env value", () => {
    expect(resolveDefaultModel("  minimax/minimax-m2.7  ")).toBe("minimax/minimax-m2.7");
  });
});

describe("resolveOpenAiCompatUaVersion", () => {
  it("defaults to 0.0.0-test when env is absent", () => {
    expect(resolveOpenAiCompatUaVersion(undefined)).toBe("0.0.0-test");
  });

  it("defaults to 0.0.0-test when env is null", () => {
    expect(resolveOpenAiCompatUaVersion(null)).toBe("0.0.0-test");
  });

  it("defaults to 0.0.0-test when env is blank", () => {
    expect(resolveOpenAiCompatUaVersion("   ")).toBe("0.0.0-test");
  });

  it("returns trimmed env version when set", () => {
    expect(resolveOpenAiCompatUaVersion("  2.0.41  ")).toBe("2.0.41");
  });
});

describe("buildCodebuffUserAgent", () => {
  it("builds ai-sdk/openai-compatible user-agent shape with /codebuff suffix", () => {
    expect(buildCodebuffUserAgent("2.0.41")).toBe("ai-sdk/openai-compatible/2.0.41/codebuff");
  });
});

describe("resolveChatModel", () => {
  it("uses caller-provided model when present", () => {
    expect(
      resolveChatModel({
        bodyModel: "minimax/minimax-m2.7",
        envDefaultModel: undefined,
      }),
    ).toBe("minimax/minimax-m2.7");
  });

  it("trims caller-provided model", () => {
    expect(
      resolveChatModel({
        bodyModel: "  minimax/minimax-m2.7  ",
        envDefaultModel: undefined,
      }),
    ).toBe("minimax/minimax-m2.7");
  });

  it("falls back to env default when caller model is blank", () => {
    expect(
      resolveChatModel({
        bodyModel: "   ",
        envDefaultModel: "z-ai/glm-5.1",
      }),
    ).toBe("z-ai/glm-5.1");
  });

  it("falls back to hardcoded default when caller/env models are missing", () => {
    expect(
      resolveChatModel({
        bodyModel: undefined,
        envDefaultModel: undefined,
      }),
    ).toBe("z-ai/glm-5.1");
  });
});

describe("resolveCostMode", () => {
  it("uses header value as highest priority override", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_COST_MODE;
    process.env.CODEBUFF_DEFAULT_COST_MODE = "free";
    try {
      expect(
        resolveCostMode({
          headerCostMode: "paid",
          bodyCostMode: "free",
        }),
      ).toBe("paid");
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_COST_MODE;
      } else {
        process.env.CODEBUFF_DEFAULT_COST_MODE = originalEnv;
      }
    }
  });

  it("falls back to body metadata when header is missing", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_COST_MODE;
    delete process.env.CODEBUFF_DEFAULT_COST_MODE;
    try {
      expect(
        resolveCostMode({
          headerCostMode: null,
          bodyCostMode: "metered",
        }),
      ).toBe("metered");
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_COST_MODE;
      } else {
        process.env.CODEBUFF_DEFAULT_COST_MODE = originalEnv;
      }
    }
  });

  it("uses env value when header/body are absent", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_COST_MODE;
    process.env.CODEBUFF_DEFAULT_COST_MODE = "team-free";
    try {
      expect(
        resolveCostMode({
          headerCostMode: null,
          bodyCostMode: undefined,
        }),
      ).toBe("team-free");
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_COST_MODE;
      } else {
        process.env.CODEBUFF_DEFAULT_COST_MODE = originalEnv;
      }
    }
  });

  it("defaults to free when nothing is provided", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_COST_MODE;
    delete process.env.CODEBUFF_DEFAULT_COST_MODE;
    try {
      expect(
        resolveCostMode({
          headerCostMode: null,
          bodyCostMode: undefined,
        }),
      ).toBe("free");
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_COST_MODE;
      } else {
        process.env.CODEBUFF_DEFAULT_COST_MODE = originalEnv;
      }
    }
  });
});

describe("resolveRunAgentId", () => {
  it("uses x-codebuff-agent-id header as highest-priority override", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: {
        "x-codebuff-agent-id": "codebuff/custom-agent@1.2.3",
      },
    });
    const body = {
      model: "z-ai/glm-5.1",
      codebuff_metadata: {
        cost_mode: "free",
        agent_id: "base2-free",
      },
    };

    expect(resolveRunAgentId(req, body)).toBe("codebuff/custom-agent@1.2.3");
  });

  it("uses metadata agent_id when header is missing", () => {
    const req = new Request("http://localhost/v1/chat/completions");
    const body = {
      model: "z-ai/glm-5.1",
      codebuff_metadata: {
        cost_mode: "free",
        agent_id: "codebuff/editor-lite@0.0.1",
      },
    };

    expect(resolveRunAgentId(req, body)).toBe("codebuff/editor-lite@0.0.1");
  });

  it("defaults to base2-free for free-mode z-ai/glm-5.1 requests", () => {
    const req = new Request("http://localhost/v1/chat/completions");
    const body = {
      model: "z-ai/glm-5.1",
      codebuff_metadata: {
        cost_mode: "free",
      },
    };

    expect(resolveRunAgentId(req, body)).toBe("base2-free");
  });

  it("defaults to base2 for paid-mode requests when no explicit agent is set", () => {
    const req = new Request("http://localhost/v1/chat/completions");
    const body = {
      model: "z-ai/glm-5.1",
      codebuff_metadata: {
        cost_mode: "paid",
      },
    };

    expect(resolveRunAgentId(req, body)).toBe("base2");
  });

  it("uses x-codebuff-cost-mode for default agent selection when metadata is absent", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: {
        "x-codebuff-cost-mode": "paid",
      },
    });
    const body = {
      model: "z-ai/glm-5.1",
    };

    expect(resolveRunAgentId(req, body)).toBe("base2");
  });

  it("falls back to env CODEBUFF_RUN_AGENT_ID before default heuristics", () => {
    const originalValue = process.env.CODEBUFF_RUN_AGENT_ID;
    process.env.CODEBUFF_RUN_AGENT_ID = "codebuff/forced-agent@1.0.0";
    try {
      const req = new Request("http://localhost/v1/chat/completions");
      const body = {
        model: "z-ai/glm-5.1",
        codebuff_metadata: {
          cost_mode: "paid",
        },
      };

      expect(resolveRunAgentId(req, body)).toBe("codebuff/forced-agent@1.0.0");
    } finally {
      if (originalValue === undefined) {
        delete process.env.CODEBUFF_RUN_AGENT_ID;
      } else {
        process.env.CODEBUFF_RUN_AGENT_ID = originalValue;
      }
    }
  });
});

describe("shouldRetryFreshRunId", () => {
  it("retries only for stale-run status codes when run_id was auto-created", () => {
    expect(shouldRetryFreshRunId({ status: 400, autoCreatedRunId: true })).toBe(true);
    expect(shouldRetryFreshRunId({ status: 404, autoCreatedRunId: true })).toBe(true);
  });

  it("does not retry for non-stale status codes", () => {
    expect(shouldRetryFreshRunId({ status: 200, autoCreatedRunId: true })).toBe(false);
    expect(shouldRetryFreshRunId({ status: 500, autoCreatedRunId: true })).toBe(false);
  });

  it("does not retry when run_id was caller-provided", () => {
    expect(shouldRetryFreshRunId({ status: 400, autoCreatedRunId: false })).toBe(false);
  });
});

describe("shouldRetryFreshFreebuffSession", () => {
  it("retries free-mode waiting-room/session statuses", () => {
    expect(
      shouldRetryFreshFreebuffSession({ status: 426, freeMode: true }),
    ).toBe(true);
    expect(
      shouldRetryFreshFreebuffSession({ status: 428, freeMode: true }),
    ).toBe(true);
    expect(
      shouldRetryFreshFreebuffSession({ status: 429, freeMode: true }),
    ).toBe(true);
    expect(
      shouldRetryFreshFreebuffSession({ status: 409, freeMode: true }),
    ).toBe(true);
    expect(
      shouldRetryFreshFreebuffSession({ status: 410, freeMode: true }),
    ).toBe(true);
  });

  it("does not retry non-free mode", () => {
    expect(
      shouldRetryFreshFreebuffSession({ status: 426, freeMode: false }),
    ).toBe(false);
  });

  it("does not retry unrelated statuses", () => {
    expect(
      shouldRetryFreshFreebuffSession({ status: 200, freeMode: true }),
    ).toBe(false);
    expect(
      shouldRetryFreshFreebuffSession({ status: 500, freeMode: true }),
    ).toBe(false);
  });
});

describe("resolveFreebuffSessionCacheKey", () => {
  it("builds a token-scoped cache key with hashed upstream api key", () => {
    const original = process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
    process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = "1";
    try {
      const key = resolveFreebuffSessionCacheKey("upstream-token-a");
      expect(key).toMatch(/^freebuff_session\u0000[a-z0-9]+$/);
      expect(key).not.toContain("upstream-token-a");
    } finally {
      if (original === undefined) {
        delete process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
      } else {
        process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = original;
      }
    }
  });

  it("returns null when freebuff session cache is disabled", () => {
    const original = process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
    process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = "0";
    try {
      expect(resolveFreebuffSessionCacheKey("upstream-token-a")).toBeNull();
    } finally {
      if (original === undefined) {
        delete process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
      } else {
        process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = original;
      }
    }
  });
});

describe("resolveRunCacheClientIdentity", () => {
  it("prefers x-codebuff-client-id header over metadata client_id", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: {
        "x-codebuff-client-id": "cli-header-456",
        "x-api-key": "cb_user_key",
      },
    });
    const body = {
      codebuff_metadata: {
        client_id: "cli-metadata-123",
      },
    };

    expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: null })).toBe(
      "client_id:cli-header-456",
    );
  });

  it("uses metadata client_id when header is missing and it differs from env default", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_CLIENT_ID;
    delete process.env.CODEBUFF_DEFAULT_CLIENT_ID;
    try {
      const req = new Request("http://localhost/v1/chat/completions");
      const body = {
        codebuff_metadata: {
          client_id: "cli-metadata-123",
        },
      };

      expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: null })).toBe(
        "client_id:cli-metadata-123",
      );
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_CLIENT_ID;
      } else {
        process.env.CODEBUFF_DEFAULT_CLIENT_ID = originalEnv;
      }
    }
  });

  it("skips metadata client_id when it equals CODEBUFF_DEFAULT_CLIENT_ID (env-injected)", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_CLIENT_ID;
    process.env.CODEBUFF_DEFAULT_CLIENT_ID = "default-client";
    try {
      const req = new Request("http://localhost/v1/chat/completions");
      const body = {
        codebuff_metadata: {
          client_id: "default-client",
        },
      };

      // Env-default client_id is not authoritative for cache identity.
      // Falls through to request API key.
      expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: "cmux-use-platform-key" })).toBeNull();
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_CLIENT_ID;
      } else {
        process.env.CODEBUFF_DEFAULT_CLIENT_ID = originalEnv;
      }
    }
  });

  it("trusts header client_id even when it matches CODEBUFF_DEFAULT_CLIENT_ID", () => {
    const originalEnv = process.env.CODEBUFF_DEFAULT_CLIENT_ID;
    process.env.CODEBUFF_DEFAULT_CLIENT_ID = "shared-client";
    try {
      const req = new Request("http://localhost/v1/chat/completions", {
        headers: {
          "x-codebuff-client-id": "shared-client",
        },
      });
      const body = {};

      expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: null })).toBe(
        "client_id:shared-client",
      );
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CODEBUFF_DEFAULT_CLIENT_ID;
      } else {
        process.env.CODEBUFF_DEFAULT_CLIENT_ID = originalEnv;
      }
    }
  });

  it("does not use OpenAI user field for cache identity", () => {
    const req = new Request("http://localhost/v1/chat/completions");
    const body = {
      user: "cli-user-999",
    };

    // The openai_user fallback has been removed for security.
    expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: "cmux-use-platform-key" })).toBeNull();
  });

  it("falls back to hashed request api key when client_id is missing", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: {
        authorization: "Bearer cb_user_key_789",
      },
    });
    const body = {};

    const result = resolveRunCacheClientIdentity({ req, body, placeholderApiKey: "cmux-use-platform-key" });
    expect(result).toMatch(/^api_key:[a-z0-9]+$/);
  });

  it("ignores placeholder api key", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      headers: {
        "x-api-key": "cmux-use-platform-key",
      },
    });
    const body = {};

    expect(resolveRunCacheClientIdentity({ req, body, placeholderApiKey: "cmux-use-platform-key" })).toBeNull();
  });
});

describe("resolveAutoRunCacheKey", () => {
  it("builds cache key with hashed upstream api key, agent id, and client identity", () => {
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalSalt = process.env.CODEBUFF_CACHE_KEY_SALT;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "1";
    delete process.env.CODEBUFF_CACHE_KEY_SALT;
    try {
      const req = new Request("http://localhost/v1/chat/completions", {
        headers: {
          "x-codebuff-client-id": "cli-001",
        },
      });
      const body = {};

      const result = resolveAutoRunCacheKey({
        req,
        body,
        upstreamApiKey: "upstream-a",
        agentId: "base2-free",
        placeholderApiKey: null,
      });

      // Upstream key is hashed, not plaintext.
      const hashedUpstream = hashForCacheKey("upstream-a");
      expect(result).toBe(`${hashedUpstream}\u0000base2-free\u0000client_id:cli-001`);
      // Verify the raw key is NOT present in the cache key.
      expect(result).not.toContain("upstream-a");
    } finally {
      if (originalCache === undefined) {
        delete process.env.CODEBUFF_AGENT_RUN_CACHE;
      } else {
        process.env.CODEBUFF_AGENT_RUN_CACHE = originalCache;
      }
      if (originalSalt === undefined) {
        delete process.env.CODEBUFF_CACHE_KEY_SALT;
      } else {
        process.env.CODEBUFF_CACHE_KEY_SALT = originalSalt;
      }
    }
  });

  it("uses hashed api key fingerprint when no client_id is available", () => {
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalSalt = process.env.CODEBUFF_CACHE_KEY_SALT;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "1";
    delete process.env.CODEBUFF_CACHE_KEY_SALT;
    try {
      const req = new Request("http://localhost/v1/chat/completions", {
        headers: {
          authorization: "Bearer my-secret-key",
        },
      });
      const body = {};

      const result = resolveAutoRunCacheKey({
        req,
        body,
        upstreamApiKey: "upstream-a",
        agentId: "base2-free",
        placeholderApiKey: "cmux-use-platform-key",
      });

      // Client identity should use hashed key fingerprint, not plaintext.
      expect(result).toMatch(/^[a-z0-9]+\u0000base2-free\u0000api_key:[a-z0-9]+$/);
      expect(result).not.toContain("my-secret-key");
      expect(result).not.toContain("upstream-a");
    } finally {
      if (originalCache === undefined) {
        delete process.env.CODEBUFF_AGENT_RUN_CACHE;
      } else {
        process.env.CODEBUFF_AGENT_RUN_CACHE = originalCache;
      }
      if (originalSalt === undefined) {
        delete process.env.CODEBUFF_CACHE_KEY_SALT;
      } else {
        process.env.CODEBUFF_CACHE_KEY_SALT = originalSalt;
      }
    }
  });

  it("returns null when client identity cannot be resolved", () => {
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "1";
    try {
      const req = new Request("http://localhost/v1/chat/completions");
      const body = {};

      expect(
        resolveAutoRunCacheKey({
          req,
          body,
          upstreamApiKey: "upstream-a",
          agentId: "base2-free",
          placeholderApiKey: "cmux-use-platform-key",
        }),
      ).toBeNull();
    } finally {
      if (originalCache === undefined) {
        delete process.env.CODEBUFF_AGENT_RUN_CACHE;
      } else {
        process.env.CODEBUFF_AGENT_RUN_CACHE = originalCache;
      }
    }
  });

  it("returns null when agent run cache is disabled", () => {
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    try {
      const req = new Request("http://localhost/v1/chat/completions", {
        headers: {
          "x-codebuff-client-id": "cli-001",
        },
      });
      const body = {};

      expect(
        resolveAutoRunCacheKey({
          req,
          body,
          upstreamApiKey: "upstream-a",
          agentId: "base2-free",
          placeholderApiKey: null,
        }),
      ).toBeNull();
    } finally {
      if (originalCache === undefined) {
        delete process.env.CODEBUFF_AGENT_RUN_CACHE;
      } else {
        process.env.CODEBUFF_AGENT_RUN_CACHE = originalCache;
      }
    }
  });
});

describe("hashForCacheKey", () => {
  it("produces deterministic output for same input", () => {
    expect(hashForCacheKey("test-key")).toBe(hashForCacheKey("test-key"));
  });

  it("produces different output for different inputs", () => {
    expect(hashForCacheKey("key-a")).not.toBe(hashForCacheKey("key-b"));
  });

  it("incorporates salt into the hash", () => {
    const withoutSalt = hashForCacheKey("test-key", "salt-a");
    const withDifferentSalt = hashForCacheKey("test-key", "salt-b");
    expect(withoutSalt).not.toBe(withDifferentSalt);
  });

  it("uses env CODEBUFF_CACHE_KEY_SALT when salt param is omitted", () => {
    const originalSalt = process.env.CODEBUFF_CACHE_KEY_SALT;
    process.env.CODEBUFF_CACHE_KEY_SALT = "env-salt";
    try {
      const result = hashForCacheKey("test-key");
      const expected = hashForCacheKey("test-key", "env-salt");
      expect(result).toBe(expected);
    } finally {
      if (originalSalt === undefined) {
        delete process.env.CODEBUFF_CACHE_KEY_SALT;
      } else {
        process.env.CODEBUFF_CACHE_KEY_SALT = originalSalt;
      }
    }
  });
});

describe("maskApiKeyForLog", () => {
  it("masks long keys with prefix/suffix and hashed fingerprint", () => {
    const masked = maskApiKeyForLog("cb_test_1234567890");
    expect(masked).toMatch(/^cb_t\*\*\*7890#[a-z0-9]+$/);
  });

  it("returns missing when key is blank", () => {
    expect(maskApiKeyForLog("   ")).toBe("missing");
  });
});

describe("normalizeMessagesForOpenAiCompatibility", () => {
  it("collapses array content with Claude-style {text} blocks into a string", () => {
    const body = {
      messages: [
        { role: "user", content: [{ text: "first" }, { text: "second" }] },
      ],
    };

    normalizeMessagesForOpenAiCompatibility(body);

    expect(body.messages[0].content).toBe("first\n\nsecond");
  });

  it("collapses array content with {type:'text', text} blocks into a string", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hello" },
            { type: "text", text: "world" },
          ],
        },
      ],
    };

    normalizeMessagesForOpenAiCompatibility(body);

    expect(body.messages[0].content).toBe("hello\n\nworld");
  });

  it("keeps mixed non-text blocks unchanged", () => {
    const originalContent = [
      { type: "text", text: "hello" },
      { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
    ];
    const body = {
      messages: [{ role: "user", content: originalContent }],
    };

    normalizeMessagesForOpenAiCompatibility(body);

    expect(body.messages[0].content).toEqual(originalContent);
  });

  it("does nothing for non-array message content", () => {
    const body = {
      messages: [{ role: "user", content: "plain text" }],
    };

    normalizeMessagesForOpenAiCompatibility(body);

    expect(body.messages[0].content).toBe("plain text");
  });

  it("does nothing for empty content arrays", () => {
    const body = {
      messages: [{ role: "user", content: [] }],
    };

    normalizeMessagesForOpenAiCompatibility(body);

    expect(body.messages[0].content).toEqual([]);
  });
});

describe("isSseContentType", () => {
  it("detects event-stream content type", () => {
    expect(isSseContentType("text/event-stream")).toBe(true);
    expect(isSseContentType("text/event-stream; charset=utf-8")).toBe(true);
  });

  it("returns false for non-stream content type", () => {
    expect(isSseContentType("application/json")).toBe(false);
    expect(isSseContentType(null)).toBe(false);
  });
});

describe("codebuffChatCompletionsProxy metadata bridging", () => {
  it("copies x-freebuff-instance-id into codebuff_metadata when missing", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";

    let capturedBody: Record<string, unknown> | null = null;
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          if (!String(url).endsWith("/api/v1/chat/completions")) {
            throw new Error(`Unexpected URL: ${String(url)}`);
          }
          const raw = typeof init?.body === "string" ? init.body : "{}";
          capturedBody = JSON.parse(raw) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "chatcmpl_test",
              object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content: "E2E_OK" } }],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }),
      );

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
          "x-freebuff-instance-id": "instance-abc",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          codebuff_metadata: {
            run_id: "caller-run",
          },
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {} as any,
        request,
      )) as Response;
      expect(response.status).toBe(200);
      const metadataValue =
        capturedBody && typeof capturedBody === "object"
          ? capturedBody["codebuff_metadata"]
          : null;
      const metadata =
        metadataValue && typeof metadataValue === "object"
          ? (metadataValue as Record<string, unknown>)
          : null;
      expect(metadata?.freebuff_instance_id).toBe("instance-abc");
    } finally {
      if (originalCache === undefined) {
        delete process.env.CODEBUFF_AGENT_RUN_CACHE;
      } else {
        process.env.CODEBUFF_AGENT_RUN_CACHE = originalCache;
      }
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});

describe("codebuffFreebuffSessionProxy", () => {
  it("proxies GET /freebuff/session to upstream", async () => {
    const originalFetch = globalThis.fetch;

    try {
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        expect(String(url).endsWith("/api/v1/freebuff/session")).toBe(true);
        expect(init?.method).toBe("GET");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer test-key");
        return new Response(
          JSON.stringify({
            status: "queued",
            position: 1,
            queueDepth: 1,
            estimatedWaitMs: 0,
            queuedAt: "2026-04-19T00:00:00.000Z",
            instanceId: "inst-1",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/freebuff/session", {
        method: "GET",
        headers: {
          authorization: "Bearer test-key",
        },
      });

      const response = (await (codebuffFreebuffSessionProxy as any)(
        {} as any,
        request,
      )) as Response;
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { status?: string };
      expect(payload.status).toBe("queued");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("forwards POST request body to upstream /freebuff/session", async () => {
    const originalFetch = globalThis.fetch;

    try {
      const sentBody = JSON.stringify({ action: "join" });
      let upstreamBody = "";
      const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        expect(init?.method).toBe("POST");
        upstreamBody = typeof init?.body === "string" ? init.body : "";
        return new Response(JSON.stringify({ status: "active" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/api/v1/freebuff/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: sentBody,
      });

      const response = (await (codebuffFreebuffSessionProxy as any)(
        {} as any,
        request,
      )) as Response;
      expect(response.status).toBe(200);
      expect(upstreamBody).toBe(sentBody);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});

describe("resolvePositiveIntEnv", () => {
  it("returns default when env value is undefined", () => {
    expect(resolvePositiveIntEnv(undefined, 42)).toBe(42);
  });

  it("returns default when env value is null", () => {
    expect(resolvePositiveIntEnv(null, 42)).toBe(42);
  });

  it("returns default when env value is empty string", () => {
    expect(resolvePositiveIntEnv("", 42)).toBe(42);
  });

  it("returns default when env value is non-numeric", () => {
    expect(resolvePositiveIntEnv("abc", 42)).toBe(42);
  });

  it("returns default when env value is zero and allowZero is false", () => {
    expect(resolvePositiveIntEnv("0", 42)).toBe(42);
  });

  it("returns zero when env value is zero and allowZero is true", () => {
    expect(resolvePositiveIntEnv("0", 42, true)).toBe(0);
  });

  it("returns parsed value when env value is a positive integer", () => {
    expect(resolvePositiveIntEnv("100", 42)).toBe(100);
  });

  it("trims whitespace from env value", () => {
    expect(resolvePositiveIntEnv("  200  ", 42)).toBe(200);
  });

  it("returns default for negative values", () => {
    expect(resolvePositiveIntEnv("-1", 42)).toBe(42);
  });

  it("truncates float values via parseInt", () => {
    expect(resolvePositiveIntEnv("1.5", 42)).toBe(1);
  });
});

describe("resolveUpstreamChatConnectTimeoutMs", () => {
  it("uses stream timeout when stream is expected", () => {
    expect(
      resolveUpstreamChatConnectTimeoutMs({
        streamExpected: true,
        connectTimeoutMs: 30_000,
        streamConnectTimeoutMs: 90_000,
      }),
    ).toBe(90_000);
  });

  it("uses 2x connect timeout for non-stream requests", () => {
    expect(
      resolveUpstreamChatConnectTimeoutMs({
        streamExpected: false,
        connectTimeoutMs: 30_000,
        streamConnectTimeoutMs: 90_000,
      }),
    ).toBe(60_000);
  });
});

describe("codebuffChatCompletionsProxy retry/timeout behavior", () => {
  it("reuses cached auto-created run_id without creating a new run", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "1";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "0";

    const runQuery = vi.fn(async (queryName: string, args: { cacheKey: string }) => {
      if (queryName !== "agent_run_cache:getByCacheKey") {
        throw new Error(`Unexpected query: ${queryName}`);
      }
      if (args.cacheKey.startsWith("freebuff_session\u0000")) {
        return null;
      }
      if (!args.cacheKey.includes("client_id:cache-client")) {
        throw new Error(`Unexpected cache key: ${args.cacheKey}`);
      }
      return {
        runId: "cached-run-123",
        expiresAt: Date.now() + 60_000,
      };
    });
    const runMutation = vi.fn(async () => undefined);

    try {
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/api/v1/agent-runs")) {
          throw new Error("Should not create run_id when cache hit exists");
        }
        if (!target.endsWith("/api/v1/chat/completions")) {
          throw new Error(`Unexpected URL: ${target}`);
        }
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const parsed = JSON.parse(rawBody) as {
          codebuff_metadata?: { run_id?: string };
        };
        expect(parsed.codebuff_metadata?.run_id).toBe("cached-run-123");
        return new Response(
          JSON.stringify({
            id: "chatcmpl_test",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "E2E_OK" } }],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
          "x-codebuff-client-id": "cache-client",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {
          runQuery,
          runMutation,
        } as any,
        request,
      )) as Response;

      expect(response.status).toBe(200);
      expect(response.headers.get("x-codebuff-run-id")).toBe("cached-run-123");
      expect(runQuery).toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("logs run.create_rejected at error level with masked api key details", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const requestApiKey = "cb_test_1234567890";
      const fetchMock = vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.endsWith("/api/v1/agent-runs")) {
          return new Response(
            JSON.stringify({ error: "Invalid API key or user not found" }),
            {
              status: 404,
              headers: { "content-type": "application/json" },
            },
          );
        }
        throw new Error(`Unexpected URL: ${target}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${requestApiKey}`,
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {} as any,
        request,
      )) as Response;
      expect(response.status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const errorLines = errorSpy.mock.calls.map((args) =>
        args.map((value) => String(value)).join(" "),
      );
      const rejectedLog = errorLines.find((line) => line.includes("run.create_rejected"));
      expect(rejectedLog).toBeDefined();
      expect(rejectedLog).toContain("status=404");
      expect(rejectedLog).toContain(
        'bodyPreview={"error":"Invalid API key or user not found"}',
      );
      expect(rejectedLog).toContain(`apiKeyMask=${maskApiKeyForLog(requestApiKey)}`);
      expect(rejectedLog).toContain("apiKeySource=request");

      const warnLines = warnSpy.mock.calls.map((args) =>
        args.map((value) => String(value)).join(" "),
      );
      expect(warnLines.some((line) => line.includes("run.create_rejected"))).toBe(false);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("times out while reading run-create response body", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    vi.useFakeTimers();
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          if (!String(url).endsWith("/api/v1/agent-runs")) {
            throw new Error(`Unexpected URL: ${String(url)}`);
          }
          const signal = init?.signal as AbortSignal | undefined;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: () =>
              new Promise((_, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              }),
            text: async () => "",
          } as unknown as Response;
        }),
      );

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        }),
      });

      const state: { response?: Response } = {};
      void (codebuffChatCompletionsProxy as any)({} as any, request).then((response: Response) => {
        state.response = response;
      });

      await vi.advanceTimersByTimeAsync(31_000);
      await Promise.resolve();

      expect(state.response).toBeDefined();
      if (!state.response) {
        throw new Error("Expected run-create timeout response");
      }
      expect(state.response.status).toBe(502);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      vi.useRealTimers();
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("times out non-stream chat when upstream stalls after headers", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    vi.useFakeTimers();
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "0";

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal | undefined;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              signal?.addEventListener(
                "abort",
                () => controller.error(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      );

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          codebuff_metadata: {
            run_id: "caller-run",
          },
        }),
      });

      const state: { response?: Response } = {};
      void (codebuffChatCompletionsProxy as any)({} as any, request).then((response: Response) => {
        state.response = response;
      });

      await vi.advanceTimersByTimeAsync(61_000);
      await Promise.resolve();

      expect(state.response).toBeDefined();
      if (!state.response) {
        throw new Error("Expected non-stream timeout response");
      }
      expect(state.response.status).toBe(504);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.useRealTimers();
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("treats string AbortError rejections as upstream timeout", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    vi.useFakeTimers();
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "0";

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal | undefined;
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject("AbortError"), {
              once: true,
            });
          });
        }),
      );

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
          codebuff_metadata: {
            run_id: "caller-run",
          },
        }),
      });

      const state: { response?: Response } = {};
      void (codebuffChatCompletionsProxy as any)({} as any, request).then((response: Response) => {
        state.response = response;
      });

      await vi.advanceTimersByTimeAsync(31_000);
      await Promise.resolve();

      expect(state.response).toBeDefined();
      if (!state.response) {
        throw new Error("Expected stream timeout response");
      }
      expect(state.response.status).toBe(504);
      const payload = (await state.response.json()) as { error?: string };
      expect(payload.error).toBe("Upstream response timeout");
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.useRealTimers();
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("returns retry failure when stale-run recovery cannot create a fresh run", async () => {
    const originalFetch = globalThis.fetch;
    const originalCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "0";

    try {
      let runCreateCalls = 0;
      const fetchMock = vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.endsWith("/api/v1/agent-runs")) {
          runCreateCalls += 1;
          if (runCreateCalls === 1) {
            return new Response(JSON.stringify({ runId: "first-run" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new Error("transient upstream failure");
        }
        if (target.endsWith("/api/v1/chat/completions")) {
          return new Response(JSON.stringify({ error: "run not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected URL: ${target}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {} as any,
        request,
      )) as Response;
      const payload = (await response.json()) as { error?: string };

      expect(response.status).toBe(502);
      expect(payload.error).toContain("stale codebuff run_id");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("prewarms a freebuff session and recovers a free-mode 426 response by retrying chat once", async () => {
    const originalFetch = globalThis.fetch;
    const originalAgentRunCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalFreebuffSessionCache = process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = "0";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "1";

    let firstChatBody: Record<string, unknown> | null = null;
    let retryChatBody: Record<string, unknown> | null = null;

    try {
      let chatCalls = 0;
      let sessionCalls = 0;
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/api/v1/chat/completions")) {
          chatCalls += 1;
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
          if (chatCalls === 1) {
            firstChatBody = parsedBody;
            return new Response(
              JSON.stringify({
                error: {
                  message: "freebuff_update_required",
                },
              }),
              {
                status: 426,
                headers: { "content-type": "application/json" },
              },
            );
          }

          retryChatBody = parsedBody;
          return new Response(
            JSON.stringify({
              id: "chatcmpl_test",
              object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content: "E2E_OK" } }],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        if (target.endsWith("/api/v1/freebuff/session")) {
          sessionCalls += 1;
          expect(init?.method).toBe("POST");
          return new Response(
            JSON.stringify({
              status: "active",
              instanceId: sessionCalls === 1 ? "inst-prewarm-1" : "inst-recovered-1",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        throw new Error(`Unexpected URL: ${target}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          codebuff_metadata: {
            run_id: "caller-run",
            cost_mode: "free",
          },
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {
          runQuery: vi.fn(),
          runMutation: vi.fn(),
        } as any,
        request,
      )) as Response;

      expect(response.status).toBe(200);
      const firstMetadata = firstChatBody?.["codebuff_metadata"] as
        | Record<string, unknown>
        | undefined;
      const retryMetadata = retryChatBody?.["codebuff_metadata"] as
        | Record<string, unknown>
        | undefined;
      expect(firstMetadata?.freebuff_instance_id).toBe("inst-prewarm-1");
      expect(retryMetadata?.freebuff_instance_id).toBe("inst-recovered-1");
      expect(response.headers.get("x-freebuff-instance-id")).toBe("inst-recovered-1");
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalAgentRunCache);
      restoreEnvVar("CODEBUFF_FREEBUFF_SESSION_CACHE", originalFreebuffSessionCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("reuses GET /freebuff/session instance id when session POST fails during 426 recovery", async () => {
    const originalFetch = globalThis.fetch;
    const originalAgentRunCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalFreebuffSessionCache = process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = "0";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "1";

    let firstChatBody: Record<string, unknown> | null = null;
    let retryChatBody: Record<string, unknown> | null = null;

    try {
      let chatCalls = 0;
      let sessionPostCalls = 0;
      let sessionGetCalls = 0;
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/api/v1/chat/completions")) {
          chatCalls += 1;
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
          if (chatCalls === 1) {
            firstChatBody = parsedBody;
            return new Response(
              JSON.stringify({
                error: {
                  message: "freebuff_update_required",
                },
              }),
              {
                status: 426,
                headers: { "content-type": "application/json" },
              },
            );
          }

          retryChatBody = parsedBody;
          return new Response(
            JSON.stringify({
              id: "chatcmpl_test",
              object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content: "E2E_OK" } }],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        if (target.endsWith("/api/v1/freebuff/session")) {
          if ((init?.method ?? "GET") === "POST") {
            sessionPostCalls += 1;
            return new Response(
              JSON.stringify({
                error: "internal_error",
                message: "insert failed",
              }),
              {
                status: 500,
                headers: { "content-type": "application/json" },
              },
            );
          }

          sessionGetCalls += 1;
          return new Response(
            JSON.stringify({
              status: "active",
              instanceId: "inst-fallback-1",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        throw new Error(`Unexpected URL: ${target}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          codebuff_metadata: {
            run_id: "caller-run",
            cost_mode: "free",
          },
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {
          runQuery: vi.fn(),
          runMutation: vi.fn(),
        } as any,
        request,
      )) as Response;

      expect(response.status).toBe(200);
      const firstMetadata = firstChatBody?.["codebuff_metadata"] as
        | Record<string, unknown>
        | undefined;
      const retryMetadata = retryChatBody?.["codebuff_metadata"] as
        | Record<string, unknown>
        | undefined;
      expect(firstMetadata?.freebuff_instance_id).toBe("inst-fallback-1");
      expect(retryMetadata?.freebuff_instance_id).toBe("inst-fallback-1");
      expect(response.headers.get("x-freebuff-instance-id")).toBe("inst-fallback-1");
      expect(sessionPostCalls).toBe(2);
      expect(sessionGetCalls).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalAgentRunCache);
      restoreEnvVar("CODEBUFF_FREEBUFF_SESSION_CACHE", originalFreebuffSessionCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("injects cached freebuff instance id before first chat attempt", async () => {
    const originalFetch = globalThis.fetch;
    const originalAgentRunCache = process.env.CODEBUFF_AGENT_RUN_CACHE;
    const originalFreebuffSessionCache = process.env.CODEBUFF_FREEBUFF_SESSION_CACHE;
    const originalAutoFreebuff = process.env.CODEBUFF_AUTO_FREEBUFF_SESSION;
    process.env.CODEBUFF_AGENT_RUN_CACHE = "0";
    process.env.CODEBUFF_FREEBUFF_SESSION_CACHE = "1";
    process.env.CODEBUFF_AUTO_FREEBUFF_SESSION = "1";

    let capturedChatBody: Record<string, unknown> | null = null;
    const runQuery = vi.fn(async () => ({
      runId: "inst-cached-1",
      expiresAt: Date.now() + 60_000,
    }));
    const runMutation = vi.fn(async () => undefined);

    try {
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (!target.endsWith("/api/v1/chat/completions")) {
          throw new Error(`Unexpected URL: ${target}`);
        }
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        capturedChatBody = JSON.parse(rawBody) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "chatcmpl_test",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "E2E_OK" } }],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
        },
        body: JSON.stringify({
          model: "z-ai/glm-5.1",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          codebuff_metadata: {
            run_id: "caller-run",
            cost_mode: "free",
          },
        }),
      });

      const response = (await (codebuffChatCompletionsProxy as any)(
        {
          runQuery,
          runMutation,
        } as any,
        request,
      )) as Response;

      expect(response.status).toBe(200);
      const metadataValue =
        capturedChatBody && typeof capturedChatBody === "object"
          ? capturedChatBody["codebuff_metadata"]
          : null;
      const metadata =
        metadataValue && typeof metadataValue === "object"
          ? (metadataValue as Record<string, unknown>)
          : null;
      expect(metadata?.freebuff_instance_id).toBe("inst-cached-1");
      expect(response.headers.get("x-freebuff-instance-id")).toBe("inst-cached-1");
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(runMutation).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restoreEnvVar("CODEBUFF_AGENT_RUN_CACHE", originalAgentRunCache);
      restoreEnvVar("CODEBUFF_FREEBUFF_SESSION_CACHE", originalFreebuffSessionCache);
      restoreEnvVar("CODEBUFF_AUTO_FREEBUFF_SESSION", originalAutoFreebuff);
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});
