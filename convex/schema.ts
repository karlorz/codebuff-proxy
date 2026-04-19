import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  agent_run_cache: defineTable({
    cacheKey: v.string(),
    runId: v.string(),
    updatedAt: v.number(),
    expiresAt: v.optional(v.number()),
  })
    .index("by_cacheKey", ["cacheKey"])
    .index("by_updatedAt", ["updatedAt"]),
});
