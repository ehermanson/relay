// Isolate worktrees/git env even when this file is run directly with `node --test`.
import "./test-env.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAttachedReviewIds } from "../dist/server/core/review-sessions.js";

function makeChat(overrides = {}) {
  return {
    id: "chat-1",
    provider: "claude",
    name: "Chat",
    workingDirectory: "/tmp/project",
    status: "stopped",
    createdAt: 1000,
    lastActivityAt: 1000,
    ...overrides,
  };
}

describe("legacy review chats", () => {
  it("match their source by instance id, or by session within the same directory", () => {
    const source = makeChat({ id: "source-1", sessionId: "source-session" });
    const byInstance = makeChat({
      id: "review-1",
      review: { sourceInstanceId: "source-1", sourceName: "Source", scope: "branch" },
    });
    const bySession = makeChat({
      id: "review-2",
      review: { sourceSessionId: "source-session", sourceName: "Source", scope: "branch" },
    });
    const otherDirectory = makeChat({
      id: "review-3",
      workingDirectory: "/other",
      review: { sourceSessionId: "source-session", sourceName: "Source", scope: "branch" },
    });
    const unrelated = makeChat({ id: "chat-2" });
    assert.deepEqual(
      getAttachedReviewIds(source, [source, byInstance, bySession, otherDirectory, unrelated]),
      ["review-1", "review-2"],
    );
  });
});
