import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInstanceMessages } from "@/hooks/use-instance-messages";
import { selectHasUnread, useMarkChatRead, useUnreadStore } from "./unread-store";

const chat = (timestamp: number, text = "Done") => ({
  id: "chat",
  lastActivityAt: 9999,
  lastMessage: { from: "assistant" as const, text, timestamp },
});
const unread = (at: number) => selectHasUnread(useUnreadStore.getState(), chat(at));

describe("chat read state", () => {
  beforeEach(() => {
    localStorage.clear();
    useUnreadStore.setState({ lastReadAt: {} });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("requires a newer assistant message even when activity is newer", () => {
    expect(unread(100)).toBe(false);
    useUnreadStore.getState().markRead("chat", 100);
    const state = useUnreadStore.getState();
    expect(unread(99)).toBe(false);
    expect(unread(100)).toBe(false);
    expect(unread(101)).toBe(true);
    expect(selectHasUnread(state, { id: "chat" })).toBe(false);
    expect(selectHasUnread(state, chat(101, "  \n"))).toBe(false);
    expect(
      selectHasUnread(state, {
        id: "chat",
        lastMessage: { from: "user", timestamp: 101, text: "Thanks" },
      }),
    ).toBe(false);
  });

  it("marks visible replies as soon as history loads and before a quick switch", () => {
    useUnreadStore.getState().markRead("chat", 0);
    const { rerender, unmount } = renderHook(
      ({ at, synced }) => useMarkChatRead("chat", at, synced),
      { initialProps: { at: 100, synced: false } },
    );
    expect(unread(100)).toBe(true);
    rerender({ at: 100, synced: true });
    expect(unread(100)).toBe(false);
    rerender({ at: 101, synced: true });
    unmount();
    expect(unread(101)).toBe(false);
    expect(unread(102)).toBe(true);
  });

  it("remembers rendered text when switching before the turn-end preview arrives", () => {
    const { result, unmount } = renderHook(() => {
      const messages = useInstanceMessages();
      useMarkChatRead("chat", 50, messages.hasSyncedHistory, messages.lastReplyAt);
      return messages;
    });
    act(() => {
      result.current.setInstanceId("chat");
      result.current.handleMessage("chat", {
        type: "instance_history",
        instanceId: "chat",
        history: [],
        replayMode: "full",
      });
    });
    act(() => {
      result.current.handleMessage("chat", {
        type: "output",
        instanceId: "chat",
        text: "Seen",
        isWaiting: false,
        replyTimestamp: 100,
      });
    });
    expect(useUnreadStore.getState().lastReadAt.chat).toBe(50);
    unmount();
    expect(unread(100)).toBe(false);
    expect(unread(101)).toBe(true);
  });

  it("keeps background replies unread until visible", () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    useUnreadStore.getState().markRead("chat", 50);
    const { unmount } = renderHook(() => useMarkChatRead("chat", 100, true));
    expect(unread(100)).toBe(true);
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(unread(100)).toBe(false);
    unmount();
  });

  it("merges reads across windows without moving backwards on stale snapshots", () => {
    const store = useUnreadStore.getState();
    store.markRead("chat", 100);
    localStorage.setItem("relay-unread", JSON.stringify({ chat: 110, other: 90 }));
    window.dispatchEvent(new StorageEvent("storage", { key: "relay-unread" }));
    expect(unread(110)).toBe(false);
    store.markRead("chat", 80);
    localStorage.setItem("relay-unread", JSON.stringify({ chat: 100, another: 99 }));
    store.markRead("new", 0);
    expect(JSON.parse(localStorage.getItem("relay-unread")!)).toEqual({
      chat: 110,
      other: 90,
      another: 99,
      new: 0,
    });
  });
});
