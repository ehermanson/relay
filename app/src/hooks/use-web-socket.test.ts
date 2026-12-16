import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUnreadStore, selectHasUnread } from "@/stores/unread-store";
import { useWebSocket } from "./use-web-socket";

const HANDSHAKE_TIMEOUT = 10_000;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; wasClean: boolean }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send() {}

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
}

describe("useWebSocket reconnect behavior", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        protocol: "http:",
        host: "relay.test",
        href: "http://relay.test/",
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.stubGlobal("WebSocket", originalWebSocket);
  });

  it("reconciles browser reads, live updates and disconnected reads without echoing", () => {
    useUnreadStore.setState({ lastReadAt: { chat: 50, local: 0 } });
    const { result, unmount } = renderHook(() => useWebSocket());
    const ws = MockWebSocket.instances[0]!;
    const send = vi.spyOn(ws, "send");
    const emit = (socket: MockWebSocket, message: unknown) =>
      act(() => socket.onmessage?.({ data: JSON.stringify(message) }));
    act(() => ws.emitOpen());
    emit(ws, { type: "instance_list", instances: [], reads: { chat: 100 } });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: "chat_reads", reads: { local: 0 } }),
    );
    emit(ws, { type: "chat_reads", reads: { chat: 110 } });
    const unread = (timestamp: number) =>
      selectHasUnread(useUnreadStore.getState(), {
        id: "chat",
        lastMessage: { from: "assistant", text: "Done", timestamp },
      });
    expect(unread(110)).toBe(false);
    expect(unread(111)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    useUnreadStore.getState().markRead("chat", 111);
    expect(send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "chat_reads", reads: { chat: 111 } }),
    );
    act(() => result.current.reconnectNow());
    useUnreadStore.getState().markRead("chat", 120);
    const next = MockWebSocket.instances[1]!;
    const resend = vi.spyOn(next, "send");
    act(() => next.emitOpen());
    emit(next, { type: "instance_list", instances: [], reads: { chat: 111, local: 0 } });
    expect(resend).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: "chat_reads", reads: { chat: 120 } }),
    );
    expect(unread(120)).toBe(false);
    unmount();
    useUnreadStore.setState({ lastReadAt: {} });
    localStorage.removeItem("relay-unread");
  });

  it("delivers duplicate status events without invalidating the list", () => {
    const { result } = renderHook(() => useWebSocket());
    const handler = vi.fn();
    result.current.addMessageHandler(handler);
    const emit = (message: unknown) =>
      act(() => MockWebSocket.instances[0]!.onmessage?.({ data: JSON.stringify(message) }));
    const instance = { id: "a", status: "idle", stats: { inputTokens: 3 } };
    emit({ type: "instance_list", instances: [instance] });
    const before = result.current.instances;
    emit({ type: "instance_status", instanceId: "a", instance });
    expect(result.current.instances).toBe(before);
    expect(handler).toHaveBeenCalledTimes(2);
    emit({
      type: "instance_status",
      instanceId: "a",
      instance: { ...instance, status: "processing" },
    });
    expect(result.current.instances[0]?.status).toBe("processing");
  });

  it("replaces a stuck connecting socket after the handshake timeout", () => {
    renderHook(() => useWebSocket());

    expect(MockWebSocket.instances).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(HANDSHAKE_TIMEOUT + 1);
    });

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED);
  });

  it("manual retry replaces a socket even when it is already closing", () => {
    const { result } = renderHook(() => useWebSocket());
    const first = MockWebSocket.instances[0];

    expect(first).toBeDefined();
    if (!first) throw new Error("expected initial websocket instance");

    first.readyState = MockWebSocket.CLOSING;

    act(() => {
      result.current.reconnectNow();
    });

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
  });

  it("clears the handshake timeout once the socket opens", () => {
    renderHook(() => useWebSocket());
    const first = MockWebSocket.instances[0];

    expect(first).toBeDefined();
    if (!first) throw new Error("expected initial websocket instance");

    act(() => {
      first.emitOpen();
      vi.advanceTimersByTime(HANDSHAKE_TIMEOUT + 1);
    });

    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
