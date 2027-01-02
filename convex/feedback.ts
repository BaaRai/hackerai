import { internalMutation, mutation } from "./lib/serviceFunctions";
import { v, ConvexError, getDocumentSize } from "convex/values";
import { convexLogger } from "./lib/logger";

// Keep each purge mutation well below Convex's 16 MiB transaction read/write
// limits even when linked assistant messages approach the 1 MiB document cap.
const MAX_FEEDBACK_PURGE_BYTES = 4 * 1024 * 1024;
const MAX_FEEDBACK_PURGE_WRITES = 500;

export const createFeedback = mutation({
  args: {
    feedback_type: v.union(v.literal("positive"), v.literal("negative")),
    feedback_details: v.optional(v.string()),
    message_id: v.string(),
  },
  returns: v.union(v.id("feedback"), v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    // Find the message to update
    const message = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", args.message_id))
      .unique();

    if (!message) {
      convexLogger.warn("feedback_message_missing", {
        user_id: user.subject,
        message_id: args.message_id,
      });
      return null;
    } else if (message.user_id !== user.subject) {
      convexLogger.warn("feedback_message_access_denied", {
        user_id: user.subject,
        message_id: args.message_id,
      });
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message:
          "Unauthorized: User not allowed to give feedback for this message",
      });
    }

    // If message already has feedback, update it
    if (message.feedback_id) {
      await ctx.db.patch(message.feedback_id, {
        feedback_type: args.feedback_type,
        feedback_details: args.feedback_details,
      });
      return message.feedback_id;
    } else {
      // Create new feedback
      const feedbackId = await ctx.db.insert("feedback", {
        feedback_type: args.feedback_type,
        feedback_details: args.feedback_details,
      });

      // Update the message with the feedback_id
      await ctx.db.patch(message._id, {
        feedback_id: feedbackId,
      });

      return feedbackId;
    }
  },
});

/**
 * Delete feedback older than the provided cutoff and clear any message pointers
 * first so messages never retain dangling feedback_id references.
 */
export const purgeOldFeedback = internalMutation({
  args: {
    cutoffTimeMs: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.object({
    deletedCount: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const limit = args.limit ?? 100;
    if (limit <= 0) {
      return { deletedCount: 0, hasMore: false };
    }

    const candidates = ctx.db
      .query("feedback")
      .withIndex("by_creation_time", (q) =>
        q.lt("_creationTime", args.cutoffTimeMs),
      )
      .order("asc");

    let deletedCount = 0;
    let bytes = 0;
    let writes = 0;

    // Stream rows and bound cumulative document bytes so large linked messages
    // cannot push a single purge transaction over Convex's 16 MiB limit.
    for await (const feedback of candidates) {
      bytes += getDocumentSize(feedback);
      const linkedMessages = ctx.db
        .query("messages")
        .withIndex("by_feedback_id", (q) => q.eq("feedback_id", feedback._id));

      let clearedAllLinkedMessages = true;
      for await (const message of linkedMessages) {
        if (
          writes > 0 &&
          (bytes >= MAX_FEEDBACK_PURGE_BYTES ||
            writes >= MAX_FEEDBACK_PURGE_WRITES)
        ) {
          clearedAllLinkedMessages = false;
          break;
        }
        bytes += getDocumentSize(message);
        await ctx.db.patch(message._id, { feedback_id: undefined });
        writes++;
      }

      if (!clearedAllLinkedMessages) {
        return { deletedCount, hasMore: true };
      }

      await ctx.db.delete(feedback._id);
      deletedCount++;
      writes++;

      if (
        deletedCount >= limit ||
        bytes >= MAX_FEEDBACK_PURGE_BYTES ||
        writes >= MAX_FEEDBACK_PURGE_WRITES
      ) {
        return { deletedCount, hasMore: true };
      }
    }

    return { deletedCount, hasMore: false };
  },
});
