import { useSyncExternalStore } from "react";
import type { InstanceInfo } from "@shared/types";
import { getDesktop, getPopoutPath } from "@/lib/desktop";
import { getInstanceProjectRouteId } from "@/lib/project-route";

/**
 * Chats popped out into their own desktop windows. The desktop shell owns the
 * list and pushes it to every window, so each window shows a popped-out chat
 * in one place only: its pop-out.
 */
const EMPTY: ReadonlySet<string> = new Set();
// Null until the shell has answered: a window must not show a chat as
// editable before it knows the chat isn't open in a pop-out.
let poppedOut: ReadonlySet<string> | null = null;
let broadcastSeen = false;
const listeners = new Set<() => void>();
let started = false;

function publish(chatIds: string[]) {
  poppedOut = new Set(chatIds);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!started) {
    started = true;
    const desktop = getDesktop();
    desktop?.onPopouts?.((chatIds) => {
      broadcastSeen = true;
      publish(chatIds);
    });
    void desktop
      ?.getPopouts?.()
      .then((chatIds) => {
        // A broadcast that arrived meanwhile is newer than this answer.
        if (!broadcastSeen) publish(chatIds);
      })
      .catch(() => {
        if (!broadcastSeen) publish([]);
      });
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): ReadonlySet<string> | null {
  return canPopOutChats() ? poppedOut : EMPTY;
}

/** Chats open in pop-out windows, or null until the desktop shell has said. */
export function usePopoutState(): ReadonlySet<string> | null {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/** Chats open in pop-out windows; empty until known (for menus and labels). */
export function usePoppedOutChats(): ReadonlySet<string> {
  return usePopoutState() ?? EMPTY;
}

/** True in a desktop app shell that can pop chats out. */
export function canPopOutChats(): boolean {
  const desktop = getDesktop();
  return !!desktop?.capabilities?.popouts && !!desktop.popOut;
}

/** True when this window is the pop-out holding `chatId`. */
export function isPopoutFor(chatId: string | undefined): boolean {
  const path = getPopoutPath();
  return !!path && !!chatId && popoutChatId(path) === chatId;
}

export function popoutChatId(path: string): string | null {
  const match = /^\/projects\/[^/]+\/chats\/([^/?#]+)/.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

type ChatRef = Pick<
  InstanceInfo,
  "id" | "projectId" | "projectSlug" | "workingDirectory" | "originalDirectory"
>;

export function chatPathFor(instance: ChatRef): string {
  return `/projects/${encodeURIComponent(getInstanceProjectRouteId(instance))}/chats/${encodeURIComponent(instance.id)}`;
}

/** Opens the chat in its own window, or raises the one it is already in. */
export function popOutChat(instance: ChatRef) {
  popOutChatPath(chatPathFor(instance));
}

export function popOutChatPath(path: string) {
  void getDesktop()
    ?.popOut?.(path)
    .catch(() => {});
}

/** Closes the chat's pop-out and shows the chat in a full window. */
export function returnChatToMainWindow(instance: ChatRef) {
  void getDesktop()
    ?.returnPopout?.(instance.id, chatPathFor(instance))
    .catch(() => {});
}

/** Closes the chat's pop-out without moving any window. */
export function closeChatPopout(chatId: string) {
  void getDesktop()
    ?.returnPopout?.(chatId)
    .catch(() => {});
}
