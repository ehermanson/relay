import { useReducer, useRef, useEffect, useState, useCallback } from "react";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { ServerMessage, InstanceInfo, ClientMessage } from "@shared/types";
import { useProviderRuntimeStore } from "@/stores/provider-runtime-store";
import { applyChatReads, useUnreadStore } from "@/stores/unread-store";

// Instance list reducer
type InstanceAction =
  | { type: "set_list"; instances: InstanceInfo[] }
  | { type: "created"; instance: InstanceInfo }
  | { type: "removed"; instanceId: string }
  | { type: "status"; instanceId: string; instance: InstanceInfo };

function instanceReducer(state: InstanceInfo[], action: InstanceAction): InstanceInfo[] {
  switch (action.type) {
    case "set_list":
      return action.instances;
    case "created":
      // Deduplicate — ignore if an instance with the same ID already exists
      if (state.some((i) => i.id === action.instance.id)) return state;
      return [...state, action.instance];
    case "removed":
      return state.some((i) => i.id === action.instanceId)
        ? state.filter((i) => i.id !== action.instanceId)
        : state;
    case "status": {
      const index = state.findIndex((i) => i.id === action.instanceId);
      if (index === -1) return state;
      // Subscription acknowledgements often repeat an unchanged status.
      // Still forward the event to chat handlers, but skip the app-wide render.
      const next = replaceEqualDeep(state[index], action.instance);
      if (next === state[index]) return state;
      const updated = state.slice();
      updated[index] = next;
      return updated;
    }
  }
}

export type MessageHandler = (message: ServerMessage) => void;

// Reconnect backoff: 300ms, 600ms, 1.2s, 2.4s, capped at 5s
const RECONNECT_BASE = 300;
const RECONNECT_MAX = 5_000;
const HANDSHAKE_TIMEOUT = 10_000;

// Grace period before showing disconnected state in the UI.
// Hides brief dev-mode server restarts from the user.
const DISCONNECT_GRACE = 1_500;

// Stale connection detection: if no message received within this window,
// the connection is presumed dead and we force a reconnect. The server
// sends a heartbeat message every 30s, so allow several missed beats
// before forcing a reconnect on slower mobile/Tailscale links.
const STALE_TIMEOUT = 150_000;
const WS_LOG_PREFIX = "[Relay WS]";

export function useWebSocket() {
  const [isConnected, setIsConnected] = useState(false);
  const [isSyncing, setIsSyncing] = useState(true);
  // connectionId increments on each successful WS connection.
  // Used by consumers (e.g. instance-view) to trigger re-subscription
  // independently of the visual isConnected state (which has a grace period).
  const [connectionId, setConnectionId] = useState(0);
  const [instances, dispatch] = useReducer(instanceReducer, []);
  const serverReads = useRef<Record<string, number> | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasConnectedRef = useRef(false);
  const handlersRef = useRef<Set<MessageHandler>>(new Set());
  const backoffRef = useRef(RECONNECT_BASE);
  const graceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMessageRef = useRef(0);
  const staleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const connectAttemptRef = useRef(0);
  const setProviderGlobalStateList = useProviderRuntimeStore((s) => s.setProviderGlobalStateList);
  const updateProviderGlobalState = useProviderRuntimeStore((s) => s.updateProviderGlobalState);

  const clearHandshakeTimer = useCallback(() => {
    if (handshakeTimerRef.current) {
      clearTimeout(handshakeTimerRef.current);
      handshakeTimerRef.current = null;
    }
  }, []);

  const replaceSocket = useCallback(
    (reason: string) => {
      const ws = wsRef.current;
      if (reconnectRef.current) {
        clearTimeout(reconnectRef.current);
        reconnectRef.current = null;
      }
      backoffRef.current = RECONNECT_BASE;
      clearHandshakeTimer();

      if (!ws || ws.readyState === WebSocket.CLOSED) {
        console.info(`${WS_LOG_PREFIX} reconnecting (${reason}) with no active socket`);
        return false;
      }

      wsRef.current = null;
      console.info(`${WS_LOG_PREFIX} replacing socket (${reason}, readyState=${ws.readyState})`);
      ws.close();
      return true;
    },
    [clearHandshakeTimer],
  );

  const send = useCallback((message: ClientMessage): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(message));
      return true;
    }
    return false;
  }, []);

  const sendNewReads = useCallback(
    (previous: Record<string, number>) => {
      const known = serverReads.current;
      if (!known) return;
      const reads = Object.fromEntries(
        Object.entries(useUnreadStore.getState().lastReadAt).filter(
          ([id, at]) => at > (previous[id] ?? -1) && at > (known[id] ?? -1),
        ),
      );
      if (Object.keys(reads).length) send({ type: "chat_reads", reads });
    },
    [send],
  );

  useEffect(
    () => useUnreadStore.subscribe((_, previous) => sendNewReads(previous.lastReadAt)),
    [sendNewReads],
  );

  const subscribe = useCallback(
    (instanceId: string, lastSeenSequence?: number, replayEpoch?: number) => {
      send({ type: "subscribe", instanceId, lastSeenSequence, replayEpoch });
    },
    [send],
  );

  const unsubscribe = useCallback(
    (instanceId: string) => {
      send({ type: "unsubscribe", instanceId });
    },
    [send],
  );

  const addMessageHandler = useCallback((handler: MessageHandler) => {
    handlersRef.current.add(handler);
    return () => {
      handlersRef.current.delete(handler);
    };
  }, []);

  const connect = useCallback(() => {
    const attempt = ++connectAttemptRef.current;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}`;
    console.info(`${WS_LOG_PREFIX} connect attempt ${attempt} -> ${url}`);
    const ws = new WebSocket(url);
    wsRef.current = ws;
    serverReads.current = null;
    clearHandshakeTimer();
    handshakeTimerRef.current = setTimeout(() => {
      if (wsRef.current !== ws || ws.readyState !== WebSocket.CONNECTING) return;
      console.warn(
        `${WS_LOG_PREFIX} connect attempt ${attempt} timed out after ${HANDSHAKE_TIMEOUT}ms`,
      );
      replaceSocket(`handshake timeout on attempt ${attempt}`);
      connect();
    }, HANDSHAKE_TIMEOUT);

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      clearHandshakeTimer();
      lastMessageRef.current = Date.now();
      hasConnectedRef.current = true;
      console.info(`${WS_LOG_PREFIX} connected on attempt ${attempt}`);
      // Start stale-connection checker
      if (staleTimerRef.current) clearInterval(staleTimerRef.current);
      staleTimerRef.current = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          return;
        }
        if (
          Date.now() - lastMessageRef.current > STALE_TIMEOUT &&
          ws.readyState === WebSocket.OPEN
        ) {
          console.warn("WebSocket stale (no messages), forcing reconnect");
          ws.close();
        }
      }, 10_000);
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      lastMessageRef.current = Date.now();

      try {
        const message = JSON.parse(event.data) as ServerMessage;

        // Handle instance-level messages in the reducer
        switch (message.type) {
          case "connected":
            // Cancel grace timer — we reconnected before it fired
            if (graceRef.current) {
              clearTimeout(graceRef.current);
              graceRef.current = null;
            }
            backoffRef.current = RECONNECT_BASE;
            setIsConnected(true);
            setIsSyncing(true); // Reset on reconnect — wait for scan_complete
            setConnectionId((n) => n + 1);
            break;
          case "scan_complete":
            setIsSyncing(false);
            break;
          case "chat_reads":
            if (serverReads.current) Object.assign(serverReads.current, message.reads);
            applyChatReads(message.reads);
            break;
          case "instance_list":
            if (message.reads) {
              // Reconcile pre-sync browser history and reads made while disconnected.
              serverReads.current = message.reads;
              sendNewReads({});
              applyChatReads(message.reads);
            }
            dispatch({ type: "set_list", instances: message.instances });
            break;
          case "provider_global_state_list":
            setProviderGlobalStateList(message.states);
            break;
          case "provider_global_state":
            updateProviderGlobalState(message.provider, message.state);
            break;
          case "instance_created":
            dispatch({ type: "created", instance: message.instance });
            break;
          case "instance_removed":
            dispatch({ type: "removed", instanceId: message.instanceId });
            break;
          case "instance_status":
            dispatch({
              type: "status",
              instanceId: message.instanceId,
              instance: message.instance,
            });
            break;
        }

        // Forward all messages to registered handlers
        for (const handler of handlersRef.current) {
          handler(message);
        }
      } catch (e) {
        console.error("Failed to parse WS message:", e);
      }
    };

    ws.onclose = (event) => {
      if (wsRef.current !== ws) return;
      clearHandshakeTimer();
      if (staleTimerRef.current) clearInterval(staleTimerRef.current);
      console.info(
        `${WS_LOG_PREFIX} closed (attempt ${attempt}, code=${event.code}, clean=${event.wasClean})`,
      );

      // Server rejected us as unauthorized — redirect to login
      if (event.code === 4001) {
        window.location.href = "/login";
        return;
      }

      // Delay the visual disconnected state so brief restarts don't flash
      if (!graceRef.current) {
        graceRef.current = setTimeout(() => {
          graceRef.current = null;
          setIsConnected(false);
        }, DISCONNECT_GRACE);
      }

      // Reconnect with exponential backoff
      const delay = backoffRef.current;
      backoffRef.current = Math.min(backoffRef.current * 2, RECONNECT_MAX);
      reconnectRef.current = setTimeout(connect, delay);
    };

    ws.onerror = (err) => {
      if (wsRef.current !== ws) return;
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return;
      if (hasConnectedRef.current) {
        console.error(`${WS_LOG_PREFIX} socket error after connect:`, err);
      } else {
        console.warn(
          `${WS_LOG_PREFIX} connect attempt ${attempt} errored before open; waiting for close/timeout`,
        );
      }
    };
  }, [
    clearHandshakeTimer,
    replaceSocket,
    sendNewReads,
    setProviderGlobalStateList,
    updateProviderGlobalState,
  ]);

  // Force an immediate reconnect regardless of current socket state.
  // Covers all four readyState cases so a manual retry or visibility-restore
  // is never a silent no-op (e.g. socket stuck in CONNECTING on a wedged
  // Tailscale handshake).
  const reconnectNow = useCallback(() => {
    replaceSocket("manual retry");
    connect();
  }, [connect, replaceSocket]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        reconnectNow();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [reconnectNow]);

  useEffect(() => {
    connect();
    return () => {
      if (reconnectRef.current) clearTimeout(reconnectRef.current);
      if (staleTimerRef.current) clearInterval(staleTimerRef.current);
      if (graceRef.current) clearTimeout(graceRef.current);
      clearHandshakeTimer();
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, [clearHandshakeTimer, connect]);

  return {
    isConnected,
    isSyncing,
    connectionId,
    instances,
    send,
    subscribe,
    unsubscribe,
    addMessageHandler,
    reconnectNow,
  };
}
