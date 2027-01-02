import { describe, it, expect, jest, beforeEach } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  internalAction: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () =>
  jest.requireActual<typeof import("convex/values")>("convex/values"),
);

jest.mock("../_generated/api", () => {
  const references = new Proxy(
    {},
    {
      get: (_, module) =>
        new Proxy(
          {},
          { get: (__, name) => `${String(module)}.${String(name)}` },
        ),
    },
  );
  return { internal: references, api: references, components: references };
});

jest.mock("convex/server", () => ({
  ...(jest.requireActual("convex/server") as Record<string, unknown>),
  cronJobs: () => ({ interval: jest.fn(), cron: jest.fn() }),
}));

jest.mock("../lib/logger", () => ({
  convexLogger: {
    warn: jest.fn(),
  },
}));

function buildQuery<T>(rows: T[]) {
  const lt = jest.fn<any>().mockReturnValue("lt");
  const eq = jest.fn<any>().mockReturnValue("eq");
  const query: any = {
    withIndex: jest.fn<any>((_name: string, builder: any) => {
      builder({ lt, eq });
      return query;
    }),
    order: jest.fn<any>().mockReturnThis(),
    take: jest
      .fn<any>()
      .mockImplementation((count: number) =>
        Promise.resolve(rows.slice(0, count)),
      ),
    collect: jest.fn<any>().mockResolvedValue(rows),
    async *[Symbol.asyncIterator]() {
      for (const row of rows) {
        yield row;
      }
    },
    lt,
    eq,
  };
  return query;
}

describe("feedback cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("deletes old feedback and clears linked message pointers first", async () => {
    const cutoffTimeMs = Date.now() - 180 * 24 * 60 * 60 * 1000;
    const feedbackRows = [
      { _id: "feedback-1", _creationTime: cutoffTimeMs - 1_000 },
      { _id: "feedback-2", _creationTime: cutoffTimeMs - 500 },
    ];
    const messageRows = [{ _id: "message-1", feedback_id: "feedback-1" }];
    const feedbackQuery = buildQuery(feedbackRows);
    const firstMessagesQuery = buildQuery(messageRows);
    const secondMessagesQuery = buildQuery([]);

    const mockCtx: any = {
      db: {
        query: jest.fn<any>((table: string) => {
          if (table === "feedback") return feedbackQuery;
          if (table === "messages") {
            return mockCtx.db.query.mock.calls.filter(
              ([name]: [string]) => name === "messages",
            ).length === 1
              ? firstMessagesQuery
              : secondMessagesQuery;
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        patch: jest.fn<any>(),
        delete: jest.fn<any>(),
      },
    };

    const { purgeOldFeedback } = (await import("../feedback")) as any;
    const result = await purgeOldFeedback.handler(mockCtx, {
      cutoffTimeMs,
      limit: 2,
    });

    expect(result).toEqual({ deletedCount: 2, hasMore: true });
    expect(feedbackQuery.withIndex).toHaveBeenCalledWith(
      "by_creation_time",
      expect.any(Function),
    );
    expect(feedbackQuery.lt).toHaveBeenCalledWith(
      "_creationTime",
      cutoffTimeMs,
    );
    expect(firstMessagesQuery.withIndex).toHaveBeenCalledWith(
      "by_feedback_id",
      expect.any(Function),
    );
    expect(firstMessagesQuery.eq).toHaveBeenCalledWith(
      "feedback_id",
      "feedback-1",
    );
    expect(mockCtx.db.patch).toHaveBeenCalledWith("message-1", {
      feedback_id: undefined,
    });
    expect(mockCtx.db.delete).toHaveBeenNthCalledWith(1, "feedback-1");
    expect(mockCtx.db.delete).toHaveBeenNthCalledWith(2, "feedback-2");
  });

  it("returns zero and does not delete when there are no expired rows", async () => {
    const feedbackQuery = buildQuery([]);
    const mockCtx: any = {
      db: {
        query: jest.fn<any>().mockReturnValue(feedbackQuery),
        patch: jest.fn<any>(),
        delete: jest.fn<any>(),
      },
    };

    const { purgeOldFeedback } = (await import("../feedback")) as any;
    const result = await purgeOldFeedback.handler(mockCtx, {
      cutoffTimeMs: Date.now(),
    });

    expect(result).toEqual({ deletedCount: 0, hasMore: false });
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(mockCtx.db.delete).not.toHaveBeenCalled();
  });

  it("stops a batch once linked message bytes reach the budget and reports hasMore", async () => {
    const cutoffTimeMs = Date.now() - 180 * 24 * 60 * 60 * 1000;
    const largeContent = "a".repeat(900 * 1024);
    const feedbackRows = Array.from({ length: 10 }, (_, idx) => ({
      _id: `feedback-${idx + 1}`,
      _creationTime: cutoffTimeMs - (10 - idx) * 1_000,
    }));
    let messageQueryIndex = 0;
    const mockCtx: any = {
      db: {
        query: jest.fn<any>((table: string) => {
          if (table === "feedback") return buildQuery(feedbackRows);
          if (table === "messages") {
            const idx = ++messageQueryIndex;
            return buildQuery([
              {
                _id: `message-${idx}`,
                feedback_id: `feedback-${idx}`,
                content: largeContent,
              },
            ]);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        patch: jest.fn<any>(),
        delete: jest.fn<any>(),
      },
    };

    const { purgeOldFeedback } = (await import("../feedback")) as any;
    const result = await purgeOldFeedback.handler(mockCtx, {
      cutoffTimeMs,
      limit: 100,
    });

    expect(result.hasMore).toBe(true);
    expect(result.deletedCount).toBeGreaterThanOrEqual(1);
    expect(result.deletedCount).toBeLessThan(10);
    expect(mockCtx.db.patch).toHaveBeenCalledTimes(result.deletedCount);
    expect(mockCtx.db.delete).toHaveBeenCalledTimes(result.deletedCount);
  });

  it("keeps feedback until all linked large messages are cleared across batches", async () => {
    const cutoffTimeMs = Date.now() - 180 * 24 * 60 * 60 * 1000;
    const largeContent = "b".repeat(900 * 1024);
    const feedbackRows = [
      { _id: "feedback-heavy", _creationTime: cutoffTimeMs - 1_000 },
    ];
    let linkedMessages = Array.from({ length: 7 }, (_, idx) => ({
      _id: `heavy-msg-${idx + 1}`,
      feedback_id: "feedback-heavy",
      content: largeContent,
    }));
    const deletedFeedbackIds: string[] = [];

    const mockCtx: any = {
      db: {
        query: jest.fn<any>((table: string) => {
          if (table === "feedback") {
            return buildQuery(
              feedbackRows.filter((f) => !deletedFeedbackIds.includes(f._id)),
            );
          }
          if (table === "messages") {
            return buildQuery([...linkedMessages]);
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        patch: jest.fn<any>(async (id: string, patch: any) => {
          if (patch.feedback_id === undefined) {
            linkedMessages = linkedMessages.filter((m) => m._id !== id);
          }
        }),
        delete: jest.fn<any>(async (id: string) => {
          deletedFeedbackIds.push(id);
        }),
      },
    };

    const { purgeOldFeedback } = (await import("../feedback")) as any;
    const first = await purgeOldFeedback.handler(mockCtx, {
      cutoffTimeMs,
      limit: 100,
    });
    expect(first).toEqual({ deletedCount: 0, hasMore: true });
    expect(deletedFeedbackIds).toEqual([]);
    expect(linkedMessages.length).toBeGreaterThan(0);
    expect(linkedMessages.length).toBeLessThan(7);

    const second = await purgeOldFeedback.handler(mockCtx, {
      cutoffTimeMs,
      limit: 100,
    });
    expect(second).toEqual({ deletedCount: 1, hasMore: false });
    expect(linkedMessages).toEqual([]);
    expect(deletedFeedbackIds).toEqual(["feedback-heavy"]);
  });

  it("continues draining and reschedules runOldFeedbackPurge when batches stop early with hasMore", async () => {
    const runMutation = jest
      .fn<any>()
      .mockResolvedValue({ deletedCount: 4, hasMore: true });
    const runAfter = jest.fn<any>().mockResolvedValue(undefined);
    const mockCtx: any = {
      runMutation,
      scheduler: { runAfter },
    };

    const { runOldFeedbackPurge } = (await import("../crons")) as any;
    await runOldFeedbackPurge.handler(mockCtx, {});

    expect(runMutation).toHaveBeenCalledTimes(10);
    expect(runAfter).toHaveBeenCalledWith(0, "crons.runOldFeedbackPurge", {});
  });

  it("stops runOldFeedbackPurge once a batch reports hasMore false", async () => {
    const runMutation = jest
      .fn<any>()
      .mockResolvedValueOnce({ deletedCount: 4, hasMore: true })
      .mockResolvedValueOnce({ deletedCount: 2, hasMore: false });
    const runAfter = jest.fn<any>().mockResolvedValue(undefined);
    const mockCtx: any = {
      runMutation,
      scheduler: { runAfter },
    };

    const { runOldFeedbackPurge } = (await import("../crons")) as any;
    await runOldFeedbackPurge.handler(mockCtx, {});

    expect(runMutation).toHaveBeenCalledTimes(2);
    expect(runAfter).not.toHaveBeenCalled();
  });
});
