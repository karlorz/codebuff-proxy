import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";

const AGENT_RUN_CACHE_TABLE = "agent_run_cache";

function readUpdatedAt(doc: {
  _creationTime: number;
  updatedAt?: unknown;
}): number {
  return typeof doc.updatedAt === "number" ? doc.updatedAt : doc._creationTime;
}

export const getByCacheKey = internalQuery({
  args: {
    cacheKey: v.string(),
  },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query(AGENT_RUN_CACHE_TABLE)
      .withIndex("by_cacheKey", (q) => q.eq("cacheKey", args.cacheKey))
      .first();
    if (!doc || typeof doc.runId !== "string") {
      return null;
    }
    return {
      runId: doc.runId,
      expiresAt: typeof doc.expiresAt === "number" ? doc.expiresAt : null,
    };
  },
});

export const upsertByCacheKey = internalMutation({
  args: {
    cacheKey: v.string(),
    runId: v.string(),
    maxEntries: v.number(),
    ttlMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const expiresAt =
      typeof args.ttlMs === "number" && args.ttlMs > 0
        ? now + args.ttlMs
        : undefined;

    const existing = await ctx.db
      .query(AGENT_RUN_CACHE_TABLE)
      .withIndex("by_cacheKey", (q) => q.eq("cacheKey", args.cacheKey))
      .collect();

    if (existing.length > 0) {
      const sorted = [...existing].sort(
        (a, b) => readUpdatedAt(b) - readUpdatedAt(a),
      );
      const canonical = sorted[0];
      const unchanged =
        canonical.runId === args.runId &&
        (expiresAt === undefined
          ? typeof canonical.expiresAt !== "number"
          : typeof canonical.expiresAt === "number" && Math.abs(canonical.expiresAt - expiresAt) < 1000);
      if (!unchanged) {
        await ctx.db.patch(canonical._id, {
          runId: args.runId,
          updatedAt: now,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
      }
      for (let i = 1; i < sorted.length; i += 1) {
        await ctx.db.delete(sorted[i]._id);
      }
      if (unchanged && sorted.length <= 1) {
        return;
      }
    } else {
      await ctx.db.insert(AGENT_RUN_CACHE_TABLE, {
        cacheKey: args.cacheKey,
        runId: args.runId,
        updatedAt: now,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }

    // Evict oldest entries if over capacity.
    const maxEntries = Math.max(1, Math.floor(args.maxEntries));
    const oldestAll = await ctx.db
      .query(AGENT_RUN_CACHE_TABLE)
      .withIndex("by_updatedAt")
      .order("asc")
      .collect();

    if (oldestAll.length <= maxEntries) {
      return;
    }

    const deleteCount = oldestAll.length - maxEntries;
    for (let i = 0; i < deleteCount; i += 1) {
      await ctx.db.delete(oldestAll[i]._id);
    }
  },
});

export const deleteByCacheKey = internalMutation({
  args: {
    cacheKey: v.string(),
  },
  handler: async (ctx, args) => {
    const matches = await ctx.db
      .query(AGENT_RUN_CACHE_TABLE)
      .withIndex("by_cacheKey", (q) => q.eq("cacheKey", args.cacheKey))
      .collect();
    for (const match of matches) {
      await ctx.db.delete(match._id);
    }
  },
});
