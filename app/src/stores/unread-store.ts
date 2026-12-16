import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { InstanceInfo } from "@shared/types";

const STORAGE_KEY = "relay-unread";

interface UnreadState {
  /** Highest server message timestamp seen in each chat. Missing means untracked. */
  lastReadAt: Record<string, number>;
  markRead: (instanceId: string, timestamp: number) => void;
}

function load(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) ?? {};
  } catch {}
  return {};
}

// Other tabs and desktop pop-outs share this browser's read state. A stale
// window must never undo a newer read when it saves a different chat.
function mergeReads(current: Record<string, number>, incoming: Record<string, number>) {
  let merged = current;
  for (const [id, time] of Object.entries(incoming)) {
    if (!Number.isFinite(time) || (current[id] ?? -1) >= time) continue;
    if (merged === current) merged = { ...current };
    merged[id] = time;
  }
  return merged;
}

function saveReads(lastReadAt: Record<string, number>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lastReadAt));
  } catch {
    // Keep the in-memory read marker when storage is unavailable.
  }
  return { lastReadAt };
}

export const useUnreadStore = create<UnreadState>()((set) => ({
  lastReadAt: load(),
  markRead: (id, timestamp) =>
    set((state) => {
      if (!Number.isFinite(timestamp) || (state.lastReadAt[id] ?? -1) >= timestamp) return state;
      return saveReads(mergeReads({ ...state.lastReadAt, [id]: timestamp }, load()));
    }),
}));

export function applyChatReads(incoming: Record<string, number>, persist = true) {
  useUnreadStore.setState((state) => {
    const lastReadAt = mergeReads(state.lastReadAt, incoming);
    if (lastReadAt === state.lastReadAt) return state;
    return persist ? saveReads(mergeReads(lastReadAt, load())) : { lastReadAt };
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) applyChatReads(load(), false);
  });
}

export function selectHasUnread(
  state: UnreadState,
  instance: Pick<InstanceInfo, "id" | "lastMessage">,
) {
  const readAt = state.lastReadAt[instance.id];
  const last = instance.lastMessage;
  return (
    readAt !== undefined &&
    last?.from === "assistant" &&
    last.timestamp > readAt &&
    !!last.text.trim()
  );
}

/** Only acknowledge the chat whose history has actually reached the view. */
export function useMarkChatRead(
  id: string | undefined,
  messageAt: number,
  synced: boolean,
  streamedAt = 0,
) {
  // The sidebar preview may only arrive at turn end. Remember rendered text
  // locally until then or until we leave, avoiding a storage write per token.
  const streamed = useRef(0);
  useEffect(() => {
    streamed.current = streamedAt;
  }, [streamedAt]);

  useEffect(() => {
    if (!id || !synced) return;
    const mark = () =>
      useUnreadStore.getState().markRead(id, Math.max(messageAt, streamed.current));
    if (document.visibilityState === "visible") mark();
    // On hide, flush the last visible delta. On return, acknowledge the
    // content now on screen, including any output received in the background.
    document.addEventListener("visibilitychange", mark);
    return () => {
      document.removeEventListener("visibilitychange", mark);
      if (document.visibilityState === "visible") mark();
    };
  }, [id, messageAt, synced]);
}
