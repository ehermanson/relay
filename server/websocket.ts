/**
 * WebSocket Server for Relay
 *
 * Handles WebSocket connections from remote clients,
 * authenticates them using session cookies, and relays messages
 * between clients and the InstanceManager.
 *
 * Each client tracks which instances it is subscribed to.
 * Output/activity/exit events go only to subscribed clients.
 * Status/create/remove events broadcast to all connected clients.
 */

import { estimateRetainedBytes } from "#core/retained-size.js";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { AuthManager } from "#server/auth.js";
import type { InstanceManager } from "#core/instance-manager.js";
import {
  ChatReadOnlyError,
  MaxProcessesError,
  ProviderUnavailableInAccountError,
} from "#core/instance-manager.js";
import type { TerminalManager } from "#core/terminal-manager.js";
import type { InstanceInfo } from "#core/types.js";
import { getRepoStatusService } from "#core/repo-status-service.js";
import {
  isRepoStatusTarget,
  repoStatusTargetKey,
  resolveRepoStatusDir,
} from "#server/repo-status-targets.js";
import type { RelayConfig } from "#server/config.js";
import type {
  ClientMessage,
  ServerMessage,
  OutputMessage,
  ExitMessage,
  ActivityMessage,
  SystemEventMessage,
  AgentUpdateMessage,
  UserMessage,
  QueuedRemovedMessage,
  QueuedReorderedMessage,
  FileStatsMessage,
  RepoStatusTarget,
  TerminalScope,
  ProviderGlobalState,
  ProviderKind,
} from "#core/types.js";

function truncateSessionId(sessionId: string): string {
  return sessionId.substring(0, 8) + "...";
}

// A slow receiver can have a chat list and multiple full histories in flight
// during split-view reconnect. Credit each until its own callback, with a
// frame limit so a stream of large writes cannot bypass backpressure.
const MAX_BACKLOG = 16 * 1024 * 1024;
const MAX_LARGE_WRITES = 4;
const largeWrites = new WeakMap<WebSocket, { bytes: number; count: number }>();

function sendMessage(ws: WebSocket, message: ServerMessage, encoded?: string): string | undefined {
  if (ws.readyState !== WebSocket.OPEN) return encoded;
  const pending = largeWrites.get(ws);
  if (ws.bufferedAmount - (pending?.bytes ?? 0) > MAX_BACKLOG) {
    ws.terminate();
    return encoded;
  }
  const data = encoded ?? JSON.stringify(message);
  // UTF-8 takes at most three bytes per UTF-16 code unit.
  const bytes = data.length > MAX_BACKLOG / 12 ? Buffer.byteLength(data) : 0;
  if ((pending?.count ?? 0) < MAX_LARGE_WRITES && bytes > MAX_BACKLOG / 4) {
    const writes = pending ?? { bytes: 0, count: 0 };
    writes.bytes += bytes;
    writes.count++;
    largeWrites.set(ws, writes);
    ws.send(data, () => {
      writes.bytes -= bytes;
      if (--writes.count === 0) largeWrites.delete(ws);
    });
  } else {
    ws.send(data);
  }
  return data;
}

function fanOut(clients: Map<WebSocket, Set<string>>, message: ServerMessage, id?: string): void {
  let encoded: string | undefined;
  for (const [ws, subs] of clients) {
    if (id === undefined || subs.has(id)) encoded = sendMessage(ws, message, encoded);
  }
}

/** Result returned by createWebSocketServer */
export interface WebSocketServerHandle {
  wss: WebSocketServer;
  /** Returns the number of currently authenticated WebSocket connections */
  getConnectionCount(): number;
}

/**
 * Create and configure the WebSocket server.
 */
export function createWebSocketServer(
  server: http.Server,
  instanceManager: InstanceManager,
  auth: AuthManager,
  config: RelayConfig,
  getTerminalManager?: () => TerminalManager | undefined,
): WebSocketServerHandle {
  const wss = new WebSocketServer({ server });
  const log = config.logger;
  const replayEpoch = Date.now();

  // Per-client subscription sets (instance subscriptions)
  const subscriptions = new Map<WebSocket, Set<string>>();

  // Per-client terminal subscriptions (terminalId sets)
  const terminalSubscriptions = new Map<WebSocket, Set<string>>();

  // ── Repo status subscriptions (push-based git status) ──
  // Per client: target key → the watched directory and its unsubscribe.
  type RepoStatusSubscription = { target: RepoStatusTarget; dir: string; unsubscribe: () => void };
  const repoStatusSubscriptions = new Map<WebSocket, Map<string, RepoStatusSubscription>>();
  const repoStatusService = getRepoStatusService();

  function subscribeRepoStatus(ws: WebSocket, target: RepoStatusTarget): void {
    const key = repoStatusTargetKey(target);
    let subs = repoStatusSubscriptions.get(ws);
    if (!subs) {
      subs = new Map();
      repoStatusSubscriptions.set(ws, subs);
    }
    if (subs.has(key)) {
      // Re-subscribe (e.g. a second view mounted): resend the snapshot.
      subs.get(key)?.unsubscribe();
      subs.delete(key);
    }
    const dir = resolveRepoStatusDir(instanceManager, target);
    if (!dir) {
      sendMessage(ws, { type: "repo_status", target, status: null, error: "Target not found" });
      return;
    }
    const unsubscribe = repoStatusService.subscribe(dir, (status) => {
      sendMessage(ws, { type: "repo_status", target, status });
    });
    subs.set(key, { target, dir, unsubscribe });
  }

  /**
   * A chat's git directory can change under an open subscription (its agent
   * entered or left a worktree), so re-point any subscription for it.
   */
  function refreshInstanceRepoStatus(instanceId: string): void {
    const key = repoStatusTargetKey({ kind: "instance", instanceId });
    for (const [ws, subs] of repoStatusSubscriptions) {
      const sub = subs.get(key);
      if (!sub) continue;
      const dir = resolveRepoStatusDir(instanceManager, sub.target);
      if (dir && dir !== sub.dir) subscribeRepoStatus(ws, sub.target);
    }
  }

  function unsubscribeRepoStatus(ws: WebSocket, target: RepoStatusTarget): void {
    const subs = repoStatusSubscriptions.get(ws);
    const key = repoStatusTargetKey(target);
    subs?.get(key)?.unsubscribe();
    subs?.delete(key);
  }

  function clearRepoStatusSubscriptions(ws: WebSocket): void {
    const subs = repoStatusSubscriptions.get(ws);
    if (!subs) return;
    for (const sub of subs.values()) sub.unsubscribe();
    repoStatusSubscriptions.delete(ws);
  }
  const MAX_REPLAY_EVENTS = 500;
  type ReplayableServerMessage =
    | OutputMessage
    | ActivityMessage
    | SystemEventMessage
    | ExitMessage
    | AgentUpdateMessage
    | UserMessage
    | QueuedRemovedMessage
    | QueuedReorderedMessage
    | FileStatsMessage;
  const MAX_REPLAY_BYTES = 16 * 1024 * 1024;
  type ReplayEntry = {
    sequence: number;
    message: ReplayableServerMessage;
    bytes: number;
    buffer: ReplayBuffer;
  };
  type ReplayBuffer = { nextSequence: number; events: ReplayEntry[] };
  const replayBuffers = new Map<string, ReplayBuffer>();
  // Both queues are chronological. Eviction only discards prefixes so
  // getReplayDelta can never mistake a gap for a contiguous suffix.
  const replayOrder = new Set<ReplayEntry>();
  let replayBytes = 0;

  function dropOldest(buffer: ReplayBuffer): void {
    const entry = buffer.events.shift()!;
    replayOrder.delete(entry);
    replayBytes -= entry.bytes;
  }

  function clearReplay(buffer: ReplayBuffer): void {
    while (buffer.events.length) dropOldest(buffer);
  }

  const replayReasonCounts = new Map<
    "no_cursor" | "epoch_mismatch" | "empty_buffer" | "ahead_of_server" | "buffer_miss" | "delta",
    number
  >();

  function getReplayBuffer(instanceId: string): ReplayBuffer {
    let buffer = replayBuffers.get(instanceId);
    if (!buffer) {
      buffer = { nextSequence: 1, events: [] };
      replayBuffers.set(instanceId, buffer);
    }
    return buffer;
  }

  function getLatestSequence(instanceId: string): number {
    const buffer = replayBuffers.get(instanceId);
    return buffer ? buffer.nextSequence - 1 : 0;
  }

  function appendReplayEvent<T extends ReplayableServerMessage>(instanceId: string, message: T): T {
    const buffer = getReplayBuffer(instanceId);
    const annotated = {
      ...message,
      instanceId,
      eventSequence: buffer.nextSequence++,
    } as T;
    const bytes = 128 + estimateRetainedBytes(annotated, MAX_REPLAY_BYTES);
    if (bytes > MAX_REPLAY_BYTES) {
      // Still deliver live and advance the cursor. Only this chat has a gap.
      clearReplay(buffer);
      return annotated;
    }
    if (buffer.events.length >= MAX_REPLAY_EVENTS) dropOldest(buffer);
    while (replayBytes + bytes > MAX_REPLAY_BYTES) {
      dropOldest(replayOrder.values().next().value!.buffer);
    }
    const entry = { sequence: buffer.nextSequence - 1, message: annotated, bytes, buffer };
    buffer.events.push(entry);
    replayOrder.add(entry);
    replayBytes += bytes;
    return annotated;
  }

  function getReplayDelta(
    instanceId: string,
    lastSeenSequence: number | undefined,
    clientReplayEpoch: number | undefined,
  ): {
    replayMode: "full" | "delta";
    latestSequence: number;
    events: ReplayableServerMessage[];
    reason:
      | "no_cursor"
      | "epoch_mismatch"
      | "empty_buffer"
      | "ahead_of_server"
      | "buffer_miss"
      | "delta";
  } {
    const latestSequence = getLatestSequence(instanceId);
    if (lastSeenSequence === undefined) {
      return { replayMode: "full", latestSequence, events: [], reason: "no_cursor" };
    }

    if (clientReplayEpoch !== replayEpoch) {
      return { replayMode: "full", latestSequence, events: [], reason: "epoch_mismatch" };
    }

    const buffer = replayBuffers.get(instanceId);
    // Eviction drops the payload, never the cursor. A missing buffer has
    // no such guarantee (e.g. a removed chat or a first subscription).
    if (buffer && lastSeenSequence === latestSequence) {
      return { replayMode: "delta", latestSequence, events: [], reason: "delta" };
    }
    if (!buffer || buffer.events.length === 0) {
      return { replayMode: "full", latestSequence, events: [], reason: "empty_buffer" };
    }

    if (lastSeenSequence > latestSequence) {
      return { replayMode: "full", latestSequence, events: [], reason: "ahead_of_server" };
    }

    const earliestSequence = buffer.events[0].sequence;
    if (lastSeenSequence < earliestSequence - 1) {
      return { replayMode: "full", latestSequence, events: [], reason: "buffer_miss" };
    }

    return {
      replayMode: "delta",
      latestSequence,
      events: buffer.events
        .filter((entry) => entry.sequence > lastSeenSequence)
        .map((entry) => entry.message),
      reason: "delta",
    };
  }

  function noteReplayReason(
    reason:
      | "no_cursor"
      | "epoch_mismatch"
      | "empty_buffer"
      | "ahead_of_server"
      | "buffer_miss"
      | "delta",
  ): number {
    const nextCount = (replayReasonCounts.get(reason) ?? 0) + 1;
    replayReasonCounts.set(reason, nextCount);
    return nextCount;
  }

  function sendToTerminalSubscribers(terminalId: string, message: ServerMessage): void {
    fanOut(terminalSubscriptions, message, terminalId);
  }

  function canAccessTerminalScope(ws: WebSocket, scope: TerminalScope): boolean {
    return scope?.type === "instance" && !!subscriptions.get(ws)?.has(scope.instanceId);
  }

  function getAuthorizedTerminal(ws: WebSocket, tm: TerminalManager, terminalId: string) {
    const terminal = tm.getTerminal(terminalId);
    if (!terminal) {
      sendMessage(ws, { type: "error", message: `Terminal ${terminalId} not found` });
      return undefined;
    }
    if (!canAccessTerminalScope(ws, terminal.scope)) {
      sendMessage(ws, { type: "error", message: "Unauthorized terminal access" });
      return undefined;
    }
    return terminal;
  }

  // Ping/pong heartbeat to detect dead connections (e.g. network drops)
  // Also sends an application-level heartbeat message so browser clients
  // (which can't see pong frames) know the connection is alive.
  const PING_INTERVAL = 30_000;
  const MAX_MISSED_PONGS = 4;
  const missedPongs = new Map<WebSocket, number>();
  const pingTimer = setInterval(() => {
    for (const [ws] of subscriptions) {
      const misses = missedPongs.get(ws) ?? 0;
      if (misses >= MAX_MISSED_PONGS) {
        // Allow several missed ping cycles before declaring the connection
        // dead. Mobile/Tailscale links can briefly stall without the socket
        // being permanently gone.
        log.info("WebSocket connection dead (missed heartbeat), terminating");
        missedPongs.delete(ws);
        ws.terminate();
        continue;
      }
      missedPongs.set(ws, misses + 1);
      ws.ping();
      sendMessage(ws, { type: "heartbeat" });
    }
  }, PING_INTERVAL);
  wss.on("close", () => {
    clearInterval(pingTimer);
    for (const ws of Array.from(repoStatusSubscriptions.keys())) clearRepoStatusSubscriptions(ws);
  });

  // Broadcast to all authenticated clients
  function broadcast(message: ServerMessage): void {
    fanOut(subscriptions, message);
  }

  // Send to clients subscribed to a specific instance
  function sendToSubscribers(instanceId: string, message: ServerMessage): void {
    fanOut(subscriptions, message, instanceId);
  }

  // Wire up InstanceManager events
  instanceManager.on("instance:output", (instanceId: string, message: OutputMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instance:activity", (instanceId: string, message: ActivityMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instance:system_event", (instanceId: string, message: SystemEventMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instance:exit", (instanceId: string, message: ExitMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instance:error", (instanceId: string, message: string) => {
    sendToSubscribers(instanceId, { type: "error", message, instanceId });
  });

  instanceManager.on("instance:status", (instanceId: string, info: InstanceInfo) => {
    refreshInstanceRepoStatus(instanceId);
    broadcast({ type: "instance_status", instanceId, instance: info });
  });

  instanceManager.on(
    "provider_global_state:updated",
    (provider: ProviderKind, state: ProviderGlobalState) => {
      broadcast({ type: "provider_global_state", provider, state });
    },
  );

  // External session discovery events
  instanceManager.on("instance:created", (instanceId: string, info: InstanceInfo) => {
    broadcast({ type: "instance_created", instanceId, instance: info });
  });

  instanceManager.on("instance:removed", (instanceId: string) => {
    // Remove from all clients' subscriptions
    for (const [, subs] of subscriptions) {
      subs.delete(instanceId);
    }
    // Clean up any terminals scoped to this instance
    const tm = getTerminalManager?.();
    if (tm) {
      tm.closeAllForScope({ type: "instance", instanceId });
    }
    const buffer = replayBuffers.get(instanceId);
    if (buffer) clearReplay(buffer);
    replayBuffers.delete(instanceId);
    broadcast({ type: "instance_removed", instanceId });
  });

  instanceManager.on("instance:user", (instanceId: string, message) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on(
    "instance:queued_removed",
    (instanceId: string, message: QueuedRemovedMessage) => {
      sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
    },
  );

  instanceManager.on(
    "instance:queued_reordered",
    (instanceId: string, message: QueuedReorderedMessage) => {
      sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
    },
  );

  instanceManager.on("instance:agent_update", (instanceId: string, message: AgentUpdateMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instance:file_stats", (instanceId: string, message: FileStatsMessage) => {
    sendToSubscribers(instanceId, appendReplayEvent(instanceId, message));
  });

  instanceManager.on("instances:changed", () => {
    if (!subscriptions.size) return;
    broadcast({
      type: "instance_list",
      instances: instanceManager.listInstances(),
    });
  });

  instanceManager.on("scan:complete", () => {
    broadcast({ type: "scan_complete" });
  });

  instanceManager.on("projects:changed", () => {
    if (!subscriptions.size) return;
    broadcast({
      type: "instance_list",
      instances: instanceManager.listInstances(),
    });
    broadcast({
      type: "projects_changed",
      projects: instanceManager.projectManager.listProjects(),
    });
  });

  instanceManager.on("artifacts:changed", (artifactId: string) => {
    broadcast({ type: "artifacts_changed", artifactId });
  });

  instanceManager.on("automations:changed", (automationId?: string, runId?: string) => {
    broadcast({ type: "automations_changed", automationId, runId });
  });

  instanceManager.on("tasks:changed", (projectId: string) => {
    broadcast({ type: "tasks_changed", projectId });
  });

  // Wire up TerminalManager events — deferred since the manager may not be
  // available until after start() completes.
  let terminalManagerBound = false;

  function broadcastTerminalScopes(tm: TerminalManager): void {
    broadcast({ type: "terminal_scopes", scopes: tm.listActiveScopes() });
  }

  function bindTerminalManager(): TerminalManager | undefined {
    const tm = getTerminalManager?.();
    if (tm && !terminalManagerBound) {
      terminalManagerBound = true;
      tm.on("terminal:output", (terminalId, data) => {
        sendToTerminalSubscribers(terminalId, { type: "terminal_output", terminalId, data });
      });
      tm.on("terminal:exit", (terminalId, code, signal) => {
        sendToTerminalSubscribers(terminalId, { type: "terminal_exit", terminalId, code, signal });
        // An exited shell no longer counts as a live terminal — refresh the
        // global scope snapshot so sidebar indicators clear.
        broadcastTerminalScopes(tm);
      });
      tm.on("terminal:created", (terminal) => {
        for (const [ws] of subscriptions) {
          if (canAccessTerminalScope(ws, terminal.scope)) {
            sendMessage(ws, { type: "terminal_created", terminal });
          }
        }
        broadcastTerminalScopes(tm);
      });
      tm.on("terminal:removed", (terminalId) => {
        for (const [, subs] of terminalSubscriptions) {
          subs.delete(terminalId);
        }
        broadcast({ type: "terminal_removed", terminalId });
        broadcastTerminalScopes(tm);
      });
    }
    return tm;
  }

  wss.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
    let connectionLabel = "open-mode";

    if (auth.authRequired) {
      const cookieHeader = req.headers.cookie;
      const session = auth.getSessionFromCookies(cookieHeader);

      if (!session) {
        log.info("WebSocket connection rejected: Unauthorized");
        ws.close(4001, "Unauthorized");
        return;
      }

      connectionLabel = `session ${truncateSessionId(session.id)}`;
      log.debug(`WebSocket connected: ${connectionLabel}`);
    } else {
      log.debug("WebSocket connected (open mode)");
    }

    // Initialize subscription tracking and heartbeat
    subscriptions.set(ws, new Set());
    terminalSubscriptions.set(ws, new Set());
    missedPongs.set(ws, 0);
    ws.on("pong", () => {
      missedPongs.set(ws, 0);
    });

    // Send connected + current state
    sendMessage(ws, { type: "connected" });
    sendMessage(ws, {
      type: "instance_list",
      instances: instanceManager.listInstances(),
      reads: instanceManager.sessionDb.listChatReads(),
    });
    sendMessage(ws, {
      type: "provider_global_state_list",
      states: instanceManager.listProviderGlobalState(),
    });
    void instanceManager.ensureProviderGlobalState("codex");
    void instanceManager.ensureProviderGlobalState("claude");
    // Every other account login, for every provider, gets its own entry
    // (identity/rate limits keyed by config dir); cheap when fresh — entries
    // younger than 5 min are left alone and hydration is deduped in flight.
    for (const provider of ["claude", "codex"] as const) {
      for (const configDir of instanceManager.listAccountConfigDirs(provider)) {
        void instanceManager.ensureProviderGlobalState(provider, false, configDir);
      }
    }
    // Plan limits are polled per login while any client is connected.
    const releaseRateLimitPolling = instanceManager.retainRateLimitPolling();
    sendMessage(ws, {
      type: "projects_changed",
      projects: instanceManager.projectManager.listProjects(),
    });
    if (instanceManager.scanComplete) {
      sendMessage(ws, { type: "scan_complete" });
    }
    // Seed the global live-terminal snapshot so sidebar indicators render
    // immediately, before this client opens any terminal scope.
    const tmForSnapshot = bindTerminalManager();
    if (tmForSnapshot) {
      sendMessage(ws, { type: "terminal_scopes", scopes: tmForSnapshot.listActiveScopes() });
    }

    ws.on("message", async (data: Buffer | string) => {
      try {
        const rawMessage = typeof data === "string" ? data : data.toString();
        const message = JSON.parse(rawMessage) as ClientMessage;

        switch (message.type) {
          case "chat_reads": {
            const { reads } = message;
            if (!reads || typeof reads !== "object" || Array.isArray(reads)) break;
            const now = Date.now();
            const valid = Object.entries(reads).filter(
              ([id, at]) =>
                Number.isSafeInteger(at) &&
                at >= 0 &&
                at <= now &&
                instanceManager.getChatSummary(id),
            );
            if (!valid.length) break;
            const changed = instanceManager.sessionDb.advanceChatReads(Object.fromEntries(valid));
            if (Object.keys(changed).length) broadcast({ type: "chat_reads", reads: changed });
            break;
          }
          case "list_instances":
            sendMessage(ws, {
              type: "instance_list",
              instances: instanceManager.listInstances(),
            });
            break;

          case "create_instance": {
            try {
              // createInstance() emits "instance:created" which the event
              // listener above broadcasts to all clients — no manual broadcast needed.
              instanceManager.createInstance({
                provider: message.provider,
                name: message.name,
                workingDirectory: message.workingDirectory,
                runtimeMode: message.runtimeMode,
                resumeSessionId: message.resumeSessionId,
                model: message.model,
                modelOptions: message.modelOptions,
                parentSessionId: message.parentSessionId,
                review: message.review,
                accountId: message.accountId,
                workstreamId: message.workstreamId,
              });
            } catch (err) {
              if (err instanceof ProviderUnavailableInAccountError) {
                // The account has no login for this provider — never a fallback.
                sendMessage(ws, { type: "error", message: err.message, code: err.code });
              } else if (err instanceof MaxProcessesError) {
                // Structured so the client can open the capacity dialog and
                // retry this exact create once the user frees a slot.
                sendMessage(ws, {
                  type: "error",
                  message: err.message,
                  code: "max_processes",
                  limit: err.limit,
                  createRequest: {
                    provider: message.provider,
                    name: message.name,
                    workingDirectory: message.workingDirectory,
                    runtimeMode: message.runtimeMode,
                    resumeSessionId: message.resumeSessionId,
                    model: message.model,
                    modelOptions: message.modelOptions,
                    parentSessionId: message.parentSessionId,
                    review: message.review,
                    accountId: message.accountId,
                    workstreamId: message.workstreamId,
                  },
                });
              } else {
                sendMessage(ws, {
                  type: "error",
                  message: err instanceof Error ? err.message : "Failed to create instance",
                });
              }
            }
            break;
          }

          case "remove_instance": {
            const removed = instanceManager.removeInstance(message.instanceId);
            if (removed) {
              // Remove from all clients' subscriptions
              for (const [, subs] of subscriptions) {
                subs.delete(message.instanceId);
              }
              broadcast({ type: "instance_removed", instanceId: message.instanceId });
            } else {
              sendMessage(ws, {
                type: "error",
                message: `Instance ${message.instanceId} not found`,
              });
            }
            break;
          }

          case "purge_instance": {
            const removed = instanceManager.removeInstance(message.instanceId, { purge: true });
            if (removed) {
              for (const [, subs] of subscriptions) {
                subs.delete(message.instanceId);
              }
              broadcast({ type: "instance_removed", instanceId: message.instanceId });
            } else {
              sendMessage(ws, {
                type: "error",
                message: `Instance ${message.instanceId} not found`,
              });
            }
            break;
          }

          case "stop_instance": {
            // Frees a process slot without removing the chat. Status change is
            // broadcast via the instance:status listener (setStatus → "stopped").
            const stopped = instanceManager.stopInstance(message.instanceId);
            if (!stopped) {
              sendMessage(ws, {
                type: "error",
                message: `Could not stop ${message.instanceId}`,
              });
            }
            break;
          }

          case "subscribe": {
            const subs = subscriptions.get(ws);
            if (subs) {
              subs.add(message.instanceId);
            }
            const subscribeStartedAt = Date.now();
            try {
              const replay = getReplayDelta(
                message.instanceId,
                message.lastSeenSequence,
                message.replayEpoch,
              );
              const replayReasonCount = noteReplayReason(replay.reason);
              if (replay.replayMode === "delta") {
                const historyMessage: ServerMessage = {
                  type: "instance_history",
                  instanceId: message.instanceId,
                  history: [],
                  replayMode: "delta",
                  latestSequence: replay.latestSequence,
                  replayEpoch,
                };
                sendMessage(ws, historyMessage);
                for (const event of replay.events) {
                  sendMessage(ws, event);
                }
                log.debug(
                  `[WebSocket] subscribe ${message.instanceId}: delta replay (${replay.events.length} events, latest seq ${replay.latestSequence}, reason count ${replayReasonCount}) in ${Date.now() - subscribeStartedAt}ms`,
                );
              } else {
                const history = instanceManager.getHistory(message.instanceId);
                const historyMessage: ServerMessage = {
                  type: "instance_history",
                  instanceId: message.instanceId,
                  history,
                  replayMode: "full",
                  latestSequence: replay.latestSequence,
                  replayEpoch,
                };
                sendMessage(ws, historyMessage);
                const baseMessage = `[WebSocket] subscribe ${message.instanceId}: full replay (${history.length} entries, reason ${replay.reason}, reason count ${replayReasonCount}) in ${Date.now() - subscribeStartedAt}ms`;
                if (replay.reason === "buffer_miss") {
                  log.warn(
                    `${baseMessage}. Frequent buffer_miss events suggest reconnect deltas are outgrowing MAX_REPLAY_EVENTS=${MAX_REPLAY_EVENTS}; consider revisiting that limit.`,
                  );
                } else {
                  log.debug(baseMessage);
                }
              }
              // After a full replay, re-emit any queued messages so the client can
              // display them even after a reconnect. For delta replays, the queued
              // messages are already in the replay buffer events, so skip to avoid dupes.
              if (replay.replayMode === "full") {
                const queuedMessages = instanceManager.getPendingQueuedMessages(message.instanceId);
                for (const qm of queuedMessages) {
                  sendMessage(ws, qm);
                }
              }
              // Always send the current authoritative status on (re)subscribe.
              // On reconnect the client's per-chat processing flag is otherwise
              // only cleared by a turn-end event in the replay — which can be
              // missed on flaky mobile links, wedging the chat in "Working...".
              // This lets the client reconcile against the real status.
              const subscribedInstance = instanceManager.getInstance(message.instanceId);
              if (subscribedInstance) {
                sendMessage(ws, {
                  type: "instance_status",
                  instanceId: message.instanceId,
                  instance: subscribedInstance,
                });
              }
            } catch {
              sendMessage(ws, {
                type: "error",
                message: `Instance ${message.instanceId} not found`,
              });
            }
            break;
          }

          case "unsubscribe": {
            const unsubs = subscriptions.get(ws);
            if (unsubs) {
              unsubs.delete(message.instanceId);
            }
            break;
          }

          case "instance_message": {
            const hasText = typeof message.text === "string" && message.text.trim();
            const hasImages = Array.isArray(message.images) && message.images.length > 0;
            const hasAttachments =
              Array.isArray(message.attachments) && message.attachments.length > 0;
            if (hasText || hasImages || hasAttachments) {
              try {
                // sendMessage emits instance:user which is forwarded to
                // subscribers — no separate echo needed (avoids duplicates
                // when the JSONL watcher also picks up the same message).
                const resumed = await instanceManager.sendMessage(
                  message.instanceId,
                  message.text || "",
                  hasImages ? message.images : undefined,
                  message.internal,
                  hasAttachments ? message.attachments : undefined,
                );
                // If sendMessage triggered a transparent resume, broadcast the transition
                if (resumed) {
                  broadcast({ type: "instance_status", instanceId: resumed.id, instance: resumed });
                }
              } catch (err) {
                sendMessage(ws, {
                  type: "error",
                  message: err instanceof Error ? err.message : "Failed to send message",
                  instanceId: message.instanceId,
                  ...(err instanceof ChatReadOnlyError ? { code: err.code } : {}),
                });
              }
            }
            break;
          }

          case "instance_takeover": {
            try {
              const resumed = await instanceManager.takeoverInstance(message.instanceId);
              if (resumed) {
                broadcast({ type: "instance_status", instanceId: resumed.id, instance: resumed });
              }
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to take over session",
                instanceId: message.instanceId,
                ...(err instanceof ChatReadOnlyError ? { code: err.code } : {}),
              });
            }
            break;
          }

          case "instance_cancel": {
            try {
              await instanceManager.cancelMessage(message.instanceId);
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to cancel",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "instance_stop_agent_task": {
            try {
              await instanceManager.stopAgentTask(message.instanceId, message.providerAgentId);
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to stop agent task",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "instance_interrupt_and_send": {
            try {
              await instanceManager.interruptAndSend(
                message.instanceId,
                typeof message.queuedId === "string" ? message.queuedId : undefined,
              );
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to interrupt and send",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "remove_queued_message": {
            try {
              await instanceManager.removeQueuedMessage(message.instanceId, message.queuedId);
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to remove queued message",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "reorder_queued_messages": {
            try {
              const queuedIds = Array.isArray(message.queuedIds)
                ? message.queuedIds.filter(
                    (queuedId): queuedId is string => typeof queuedId === "string",
                  )
                : [];
              await instanceManager.reorderQueuedMessages(message.instanceId, queuedIds);
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to reorder queued messages",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "respond_to_request": {
            try {
              await instanceManager.respondToRequest(
                message.instanceId,
                message.requestId,
                message.decision,
                {
                  answers: message.answers,
                  text: message.text,
                },
              );
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to resolve request",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          case "rename_instance": {
            await instanceManager.renameInstance(message.instanceId, message.name);
            break;
          }

          case "set_model": {
            await instanceManager.setModel(message.instanceId, message.model);
            break;
          }

          case "set_model_options": {
            await instanceManager.setModelOptions(message.instanceId, message.modelOptions);
            break;
          }

          case "set_runtime_mode": {
            await instanceManager.setRuntimeMode(message.instanceId, message.mode);
            break;
          }

          case "set_provider": {
            await instanceManager.setProvider(message.instanceId, message.provider);
            break;
          }

          case "merge_instance": {
            try {
              const { targetBranch } = await instanceManager.mergeInstance(message.instanceId);
              // Clean up subscriptions (instance is removed)
              for (const [, subs] of subscriptions) {
                subs.delete(message.instanceId);
              }
              broadcast({ type: "instance_removed", instanceId: message.instanceId });
              sendMessage(ws, {
                type: "notification",
                message: `Merged into ${targetBranch} successfully`,
                instanceId: message.instanceId,
              });
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to merge",
                instanceId: message.instanceId,
              });
            }
            break;
          }

          // ── Terminal messages ──────────────────────────────────────
          case "terminal_create": {
            const tm = bindTerminalManager();
            if (!tm) {
              sendMessage(ws, { type: "error", message: "Terminal support is not available" });
              break;
            }
            try {
              if (!canAccessTerminalScope(ws, message.scope)) {
                sendMessage(ws, { type: "error", message: "Unauthorized terminal access" });
                break;
              }
              let cwd = message.cwd;
              if (!cwd) {
                const { instanceId } = message.scope;
                cwd = instanceManager
                  .listInstances()
                  .find((i) => i.id === instanceId)?.workingDirectory;
                if (!cwd) {
                  sendMessage(ws, {
                    type: "error",
                    message: `Instance ${instanceId} not found or has no working directory`,
                  });
                  break;
                }
              }
              // If ifEmpty is set, skip creation when terminals already exist for this scope
              if (message.ifEmpty && tm.listTerminals(message.scope).length > 0) {
                break;
              }
              const terminal = tm.createTerminal({
                scope: message.scope,
                cwd,
                cols: message.cols,
                rows: message.rows,
              });
              // Auto-subscribe the creator
              const tsubs = terminalSubscriptions.get(ws);
              if (tsubs) tsubs.add(terminal.id);
            } catch (err) {
              sendMessage(ws, {
                type: "error",
                message: err instanceof Error ? err.message : "Failed to create terminal",
              });
            }
            break;
          }

          case "terminal_input": {
            const tm = bindTerminalManager();
            if (tm && getAuthorizedTerminal(ws, tm, message.terminalId)) {
              tm.writeTerminal(message.terminalId, message.data);
            }
            break;
          }

          case "terminal_resize": {
            const tm = bindTerminalManager();
            if (tm && getAuthorizedTerminal(ws, tm, message.terminalId)) {
              tm.resizeTerminal(message.terminalId, message.cols, message.rows);
            }
            break;
          }

          case "terminal_close": {
            const tm = bindTerminalManager();
            if (tm) {
              // Silently ignore if terminal is already gone — the client may
              // race with a server-side terminal_removed broadcast.
              const terminal = tm.getTerminal(message.terminalId);
              if (terminal && canAccessTerminalScope(ws, terminal.scope)) {
                tm.closeTerminal(message.terminalId);
              }
            }
            break;
          }

          case "terminal_subscribe": {
            const tm = bindTerminalManager();
            if (tm) {
              if (!getAuthorizedTerminal(ws, tm, message.terminalId)) {
                break;
              }
              const tsubs = terminalSubscriptions.get(ws);
              if (tsubs) {
                tsubs.add(message.terminalId);
              }
              // Send scrollback for reconnect
              const scrollback = tm.getScrollback(message.terminalId);
              if (scrollback) {
                sendMessage(ws, {
                  type: "terminal_scrollback",
                  terminalId: message.terminalId,
                  data: scrollback,
                });
              }
            }
            break;
          }

          case "terminal_unsubscribe": {
            const tunsubs = terminalSubscriptions.get(ws);
            if (tunsubs) {
              tunsubs.delete(message.terminalId);
            }
            break;
          }

          case "repo_status_subscribe": {
            if (isRepoStatusTarget(message.target)) subscribeRepoStatus(ws, message.target);
            break;
          }

          case "repo_status_unsubscribe": {
            if (isRepoStatusTarget(message.target)) unsubscribeRepoStatus(ws, message.target);
            break;
          }

          case "terminal_list": {
            const tm = bindTerminalManager();
            if (!canAccessTerminalScope(ws, message.scope)) {
              sendMessage(ws, { type: "error", message: "Unauthorized terminal access" });
              break;
            }
            if (tm) {
              sendMessage(ws, {
                type: "terminal_list_response",
                scope: message.scope,
                terminals: tm.listTerminals(message.scope),
              });
            } else {
              sendMessage(ws, {
                type: "terminal_list_response",
                scope: message.scope,
                terminals: [],
              });
            }
            break;
          }

          default:
            log.warn("Unknown message type:", (message as { type: string }).type);
        }
      } catch (error) {
        log.error("Failed to parse WebSocket message:", error);
      }
    });

    ws.on("error", (error) => {
      log.error(`WebSocket error for ${connectionLabel}:`, error);
    });

    ws.on("close", () => {
      log.debug(`WebSocket disconnected: ${connectionLabel}`);
      subscriptions.delete(ws);
      terminalSubscriptions.delete(ws);
      clearRepoStatusSubscriptions(ws);
      missedPongs.delete(ws);
      releaseRateLimitPolling();
    });
  });

  return {
    wss,
    getConnectionCount(): number {
      return subscriptions.size;
    },
  };
}
