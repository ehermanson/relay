import {
  buildChatView,
  InvalidChatCursorError,
  type ChatViewMode,
} from "#core/orchestration/chat-view.js";
import {
  relayChatLink,
  RELAY_MCP_SERVER_INSTRUCTIONS,
  RELAY_MCP_SERVER_NAME,
} from "#core/orchestration/instructions.js";
import {
  McpToolError,
  type McpServerDefinition,
  type McpToolDefinition,
} from "#core/orchestration/mcp-protocol.js";
import {
  lastAssistantText,
  parseRelayAgentMessage,
  type CreateChatRequest,
  type DelegateTaskRequest,
} from "#core/orchestration/delegation.js";
import {
  clampHtmlRenderHeight,
  findViewportHeightUnit,
  HTML_RENDER_DEFAULT_HEIGHT,
  HTML_RENDER_MAX_BYTES,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_TOOL_DESCRIPTION,
  type HtmlRenderReference,
} from "#core/html-render.js";
import {
  ARTIFACT_LIST_TOOL_DESCRIPTION,
  ARTIFACT_MAX_DESCRIPTION_LENGTH,
  ARTIFACT_MAX_NOTE_LENGTH,
  ARTIFACT_MAX_TITLE_LENGTH,
  ARTIFACT_READ_TOOL_DESCRIPTION,
  ARTIFACT_WRITE_TOOL_DESCRIPTION,
  isArtifactKind,
  parseArtifactReference,
  relayArtifactLink,
  type ArtifactRef,
  type ArtifactSummary,
} from "#core/artifacts.js";
import type {
  ArtifactListScope,
  ArtifactReadResult,
  ArtifactWriteInput,
  ArtifactWriteResult,
} from "#core/artifact-service.js";
import {
  isUiViewId,
  UI_RENDER_MAX_TITLE_LENGTH,
  UI_RENDER_TOOL_DESCRIPTION,
  UiSpecError,
  validateUiRoot,
  type UiNode,
} from "#core/ui-render.js";
import {
  formatAutomationSchedule,
  parseAutomationLink,
  previewNextRuns,
  relayAutomationLink,
} from "#core/automation-schedule.js";
import {
  AutomationError,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from "#core/automation-manager.js";
import {
  DEFAULT_ACCOUNT_ID,
  type Automation,
  type AutomationKind,
  type AutomationPushPolicy,
  type AutomationSummary,
  type DelegatedTaskInfo,
  type HistoryEntry,
  type InstanceInfo,
  type Project,
  type ProviderKind,
  type ProviderRuntimeMode,
} from "#core/types.js";

/**
 * Relay's cross-chat MCP tools: read other chats, and delegate tasks to
 * child chats on any provider the account can run.
 *
 * Handlers only see an `OrchestrationHost`, implemented by InstanceManager,
 * so the policy here (account scoping, bounds, shapes) is testable without a
 * live manager. Every call runs as one chat — the caller the bearer token was
 * issued to — and can only see chats in that chat's account.
 */

export interface OrchestrationProviderModel {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface OrchestrationProviderInfo {
  provider: ProviderKind;
  label: string;
  /** Can a chat in the caller's account run on this provider right now? */
  available: boolean;
  /** Why not, when `available` is false. */
  unavailableReason?: string;
  models: OrchestrationProviderModel[];
  runtimeModes?: ProviderRuntimeMode[];
}

export interface OrchestrationHost {
  /** The calling chat, or undefined when it no longer exists. */
  getChat(instanceId: string): InstanceInfo | undefined;
  /** Every chat in a project (live and persisted). */
  listProjectChats(projectId: string): InstanceInfo[];
  getProject(projectId: string): Project | undefined;
  /** Full history of a chat; throws when the chat is unknown. */
  getHistory(instanceId: string): HistoryEntry[];
  /** Owning account of a chat, normalized (unknown/absent → the default account). */
  accountIdOf(chat: Pick<InstanceInfo, "accountId">): string;
  /** Providers as seen from `accountId`, with a short model list each. */
  listProviders(accountId: string): Promise<OrchestrationProviderInfo[]>;
  /** Start a child chat for a task. Throws `McpToolError` for expected refusals. */
  delegateTask(parentId: string, request: DelegateTaskRequest): Promise<DelegatedTaskInfo>;
  getDelegatedTask(taskId: string): DelegatedTaskInfo | undefined;
  /**
   * Start a new top-level chat (not a delegate) and send its first message.
   * Throws `McpToolError` for refusals; a chat that was created but couldn't
   * start comes back with `started: false`.
   */
  createChat(
    callerId: string,
    request: CreateChatRequest,
  ): Promise<{ chat: InstanceInfo; started: boolean; error?: string }>;
  /**
   * Resolves when the task ends, or with its current state after `timeoutMs`
   * or on `signal` abort. A result returned to a live caller counts as delivered.
   */
  waitForDelegatedTask(
    taskId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DelegatedTaskInfo>;
  cancelDelegatedTask(taskId: string): DelegatedTaskInfo;
  /**
   * Deliver a message from `callerId` into another chat of its account as an
   * agent note. Throws `McpToolError` when the chat can't take it now.
   */
  sendChatMessage(callerId: string, chatId: string, text: string): Promise<void>;
  /**
   * Resolves when the chat's turn settles, or on `timeoutMs` / `signal` abort.
   * On the caller's own delegate it also waits for the task to end.
   */
  waitForChatTurn(
    callerId: string,
    chatId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ChatWaitOutcome>;
  /**
   * Inline the page's local images, store it, and show it in the caller's
   * chat. Inputs are already validated; throws `McpToolError` for images
   * that can't be inlined.
   */
  publishHtmlRender(
    callerId: string,
    page: { html: string; title: string; height: number },
  ): Promise<HtmlRenderReference>;
  /**
   * Show a view in the caller's chat, or replace the caller's view with the
   * same id in place. The root is already validated.
   */
  publishUiView(
    callerId: string,
    view: { id?: string; title: string; root: UiNode },
  ): { id: string; updated: boolean };
  /**
   * Create an artifact or add a version, and show the write in the caller's
   * chat. Throws `McpToolError` for refusals (scope, conflict, bad input).
   */
  writeArtifact(callerId: string, input: ArtifactWriteInput): Promise<ArtifactWriteResult>;
  /** Read an artifact in the caller's account. Throws `artifact_not_found` otherwise. */
  readArtifact(
    callerId: string,
    ref: ArtifactRef,
    options: { version?: number; cursor?: string },
  ): ArtifactReadResult;
  /** An artifact's description, when it exists in `accountId`. */
  describeArtifact?(artifactId: string, accountId: string): string | undefined;
  /** Artifacts the caller works with, newest first, plus its Workstream's name. */
  listArtifacts(
    callerId: string,
    scope: ArtifactListScope,
  ): { artifacts: ArtifactSummary[]; workstream?: { id: string; name: string } };
  /** Active automation-owned turn for `instanceId`, when one is currently running. */
  getActiveAutomationTurn?(
    instanceId: string,
  ): { runId: string; automationId: string; kind: AutomationKind } | null;
  listAutomations?(filter: {
    accountId: string;
    projectId?: string;
    kind?: AutomationKind;
  }): AutomationSummary[];
  createAutomation?(callerId: string, input: CreateAutomationInput): Promise<Automation>;
  updateAutomation?(
    callerId: string,
    id: string,
    patch: UpdateAutomationInput,
    options?: { selfPause?: boolean },
  ): Promise<Automation>;
  deleteAutomation?(callerId: string, id: string): Promise<boolean>;
  reportAutomationOutcome?(
    callerId: string,
    input: { outcome: "quiet" | "attention"; headline?: string; artifactId?: string },
  ): { runId: string; outcome: "quiet" | "attention"; headline?: string };
}

/**
 * How a `chat_wait` ended: `finished` (no turn running or queued), `error`
 * (likewise, but its last turn failed), `needs_input` (waiting on its user),
 * `timeout`, or `gone` (deleted).
 */
export type ChatWaitOutcome = "finished" | "error" | "needs_input" | "timeout" | "gone";

export interface OrchestrationCallContext {
  host: OrchestrationHost;
  callerId: string;
  /** Aborts when the caller's request goes away (it hung up or timed out). */
  signal?: AbortSignal;
}

const CHAT_LIST_DEFAULT_LIMIT = 30;
const CHAT_LIST_MAX_LIMIT = 100;
/** Models listed per provider; the rest are counted in `omittedModels`. */
const CAPABILITY_MODEL_LIMIT = 12;

type Tool = McpToolDefinition<OrchestrationCallContext>;

const relayCapabilities: Tool = {
  name: "relay_capabilities",
  description:
    "Describe the calling chat (provider, model, modes, project) and the providers and models Relay can run in this account. Call once before relying on provider or model availability.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Relay capabilities", readOnlyHint: true, openWorldHint: false },
  async handler(_args, ctx) {
    const caller = requireCaller(ctx);
    const accountId = ctx.host.accountIdOf(caller);
    const project = caller.projectId ? ctx.host.getProject(caller.projectId) : undefined;
    const providers = await ctx.host.listProviders(accountId);
    return {
      caller: {
        ...summarizeChat(caller, caller.id),
        runtimeMode: caller.runtimeMode ?? null,
        ...(caller.modelOptions?.reasoningEffort
          ? { reasoningEffort: caller.modelOptions.reasoningEffort }
          : {}),
        workingDirectory: caller.workingDirectory,
      },
      project: project ? { id: project.id, name: project.name } : null,
      providers: providers.map((info) => ({
        provider: info.provider,
        label: info.label,
        available: info.available,
        ...(info.unavailableReason ? { unavailableReason: info.unavailableReason } : {}),
        models: info.models.slice(0, CAPABILITY_MODEL_LIMIT),
        ...(info.models.length > CAPABILITY_MODEL_LIMIT
          ? { omittedModels: info.models.length - CAPABILITY_MODEL_LIMIT }
          : {}),
        ...(info.runtimeModes ? { runtimeModes: info.runtimeModes } : {}),
      })),
    };
  },
};

const CHAT_STATUSES: string[] = ["idle", "processing", "error", "stopped"];

const chatList: Tool = {
  name: "chat_list",
  description:
    "List chats in a Relay project, most recent first: your own project unless projectId is given. Done chats are excluded unless includeDone is true.",
  inputSchema: {
    type: "object",
    properties: {
      projectId: { type: "string", description: "Project to list. Defaults to the caller's." },
      query: { type: "string", description: "Case-insensitive title filter." },
      status: {
        type: "string",
        enum: CHAT_STATUSES,
        description: "Only chats in this run status.",
      },
      includeDone: { type: "boolean", description: "Include chats marked done." },
      limit: { type: "integer", minimum: 1, maximum: CHAT_LIST_MAX_LIMIT },
      offset: { type: "integer", minimum: 0 },
    },
    additionalProperties: false,
  },
  annotations: { title: "List chats", readOnlyHint: true, openWorldHint: false },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    const accountId = ctx.host.accountIdOf(caller);
    const projectId = optionalString(args, "projectId") ?? caller.projectId;
    if (!projectId) {
      throw new McpToolError("invalid_request", "The calling chat has no project; pass projectId.");
    }
    const project = ctx.host.getProject(projectId);
    if (!project || !projectInAccount(project, accountId)) {
      throw new McpToolError("project_not_found", `No project ${projectId} in this account.`);
    }
    const query = optionalString(args, "query")?.toLowerCase();
    const status = optionalString(args, "status");
    if (status !== undefined && !CHAT_STATUSES.includes(status)) {
      throw new McpToolError(
        "invalid_request",
        `status must be one of ${CHAT_STATUSES.join(", ")}.`,
      );
    }
    const includeDone = args.includeDone === true;
    const limit = clampInt(args.limit, 1, CHAT_LIST_MAX_LIMIT, CHAT_LIST_DEFAULT_LIMIT);
    const offset = clampInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);

    const chats = ctx.host
      .listProjectChats(projectId)
      .filter((chat) => ctx.host.accountIdOf(chat) === accountId)
      .filter((chat) => includeDone || !isDone(chat))
      .filter((chat) => !status || chat.status === status)
      .filter((chat) => !query || (chat.name ?? "").toLowerCase().includes(query))
      .sort((a, b) => recencyOf(b) - recencyOf(a));

    return {
      project: { id: project.id, name: project.name },
      total: chats.length,
      offset,
      chats: chats.slice(offset, offset + limit).map((chat) => summarizeChat(chat, caller.id)),
      hasMore: offset + limit < chats.length,
    };
  },
};

const chatRead: Tool = {
  name: "chat_read",
  description:
    "Read a chat's conversation. Without after, returns the most recent items; pass the returned nextCursor as after to read newer items incrementally. view 'activity' also includes tool calls. Long items are truncated.",
  inputSchema: {
    type: "object",
    properties: {
      chatId: { type: "string", description: "Chat id or relay://chat/<id> link." },
      view: { type: "string", enum: ["messages", "activity"] },
      after: { type: "string", description: "A nextCursor from a previous chat_read." },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
    required: ["chatId"],
    additionalProperties: false,
  },
  annotations: { title: "Read chat", readOnlyHint: true, openWorldHint: false },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    const accountId = ctx.host.accountIdOf(caller);
    const raw = optionalString(args, "chatId");
    if (!raw) throw new McpToolError("invalid_request", "chatId is required.");
    const chatId = parseChatReference(raw);
    const chat = ctx.host.getChat(chatId);
    // Another account's chat reads as missing: its existence is not ours to reveal.
    if (!chat || ctx.host.accountIdOf(chat) !== accountId) {
      throw new McpToolError("chat_not_found", `No chat ${chatId} in this account.`);
    }
    const viewArg = optionalString(args, "view");
    if (viewArg !== undefined && viewArg !== "messages" && viewArg !== "activity") {
      throw new McpToolError("invalid_request", "view must be 'messages' or 'activity'.");
    }
    let history: HistoryEntry[];
    try {
      history = ctx.host.getHistory(chatId);
    } catch {
      throw new McpToolError("chat_not_found", `Chat ${chatId} has no readable history.`);
    }
    const after = optionalString(args, "after");
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    try {
      return {
        chat: summarizeChat(chat, caller.id),
        ...buildChatView(history, {
          view: (viewArg as ChatViewMode | undefined) ?? "messages",
          after,
          limit,
          describeArtifact: (artifactId) => ctx.host.describeArtifact?.(artifactId, accountId),
        }),
      };
    } catch (error) {
      if (error instanceof InvalidChatCursorError) {
        throw new McpToolError("invalid_request", "after must be a nextCursor from chat_read.");
      }
      throw error;
    }
  },
};

const PROVIDERS: ProviderKind[] = ["claude", "codex", "antigravity"];
const RUNTIME_MODES: ProviderRuntimeMode[] = [
  "plan",
  "approval-required",
  "writes-only",
  "auto",
  "full-access",
];
/**
 * A delegated child in plan mode stops at a plan only a person can approve, and
 * nobody is watching it, so it stalls. Ask for read-only work in the brief.
 */
const DELEGATE_RUNTIME_MODES = RUNTIME_MODES.filter((mode) => mode !== "plan");
const DELEGATE_WAIT_DEFAULT_MS = 300_000;
/** Below Codex's Relay tool timeout (see `buildCodexAppServerArgs`). */
const DELEGATE_WAIT_MAX_MS = 840_000;
const ASYNC_NEXT =
  "Completion wakes this chat with the result, so end your turn now. Do not wait on it, poll it, or sleep.";

const delegateTask: Tool = {
  name: "delegate_task",
  description:
    "Start a delegated child chat that works on `task` and reports back. Use it to run a task on another provider or model, or as background work that outlives this turn. The child gets only `task` (no copy of this conversation), so include every detail it needs. It inherits this chat's checkout, account, and runtime mode (narrower on request, never broader). mode 'async' (default) returns at once; a completion message wakes this chat. mode 'wait' blocks until the child finishes or timeoutMs passes (the child keeps running either way).",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "Complete, self-contained brief for the child." },
      title: {
        type: "string",
        description: "Short chat title. Defaults to the task's first line.",
      },
      role: { type: "string", description: "Optional role label, e.g. 'reviewer'." },
      target: {
        type: "object",
        properties: {
          provider: { type: "string", enum: PROVIDERS },
          model: { type: "string", description: "A model id from relay_capabilities." },
        },
        additionalProperties: false,
      },
      runtimeMode: {
        type: "string",
        enum: DELEGATE_RUNTIME_MODES,
        description:
          "Narrow the child's runtime mode. No 'plan': a child can't get its plan approved. For read-only work, say so in the task.",
      },
      mode: { type: "string", enum: ["async", "wait"] },
      timeoutMs: { type: "integer", minimum: 1000, maximum: DELEGATE_WAIT_MAX_MS },
      clientRequestId: {
        type: "string",
        description: "Stable id for this request; a retry with the same id returns the same task.",
      },
    },
    required: ["task"],
    additionalProperties: false,
  },
  annotations: {
    title: "Delegate task",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    assertNotInAutomationTurn(ctx, "delegate_task");
    const task = optionalString(args, "task");
    if (!task) throw new McpToolError("invalid_request", "task is required.");
    // Removed with Spaces. Older Codex threads keep guidance that mentions it,
    // and tool arguments aren't schema-checked, so refuse rather than ignore.
    if ("isolation" in args) {
      throw new McpToolError(
        "invalid_request",
        "isolation is no longer supported; children share this chat's checkout.",
      );
    }
    // The child's first message must read as its task, not as a Relay agent note.
    if (parseRelayAgentMessage(task.trimStart())) {
      throw new McpToolError("invalid_request", "task can't start with a Relay message marker.");
    }
    const target = args.target === undefined || args.target === null ? {} : args.target;
    if (typeof target !== "object" || Array.isArray(target)) {
      throw new McpToolError("invalid_request", "target must be an object.");
    }
    const provider = optionalString(target as Record<string, unknown>, "provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as ProviderKind)) {
      throw new McpToolError("provider_unavailable", `Unknown provider ${provider}.`);
    }
    const runtimeMode = optionalString(args, "runtimeMode");
    if (runtimeMode === "plan") {
      throw new McpToolError(
        "invalid_request",
        "Delegated tasks can't run in plan mode: nobody approves a child's plan, so it stalls. Ask for read-only work in the task instead.",
      );
    }
    if (runtimeMode !== undefined && !RUNTIME_MODES.includes(runtimeMode as ProviderRuntimeMode)) {
      throw new McpToolError("invalid_request", `Unknown runtimeMode ${runtimeMode}.`);
    }
    const mode = optionalString(args, "mode") ?? "async";
    if (mode !== "async" && mode !== "wait") {
      throw new McpToolError("invalid_request", "mode must be 'async' or 'wait'.");
    }
    const started = await ctx.host.delegateTask(caller.id, {
      task,
      title: optionalString(args, "title"),
      role: optionalString(args, "role"),
      provider: provider as ProviderKind | undefined,
      model: optionalString(target as Record<string, unknown>, "model"),
      runtimeMode: runtimeMode as ProviderRuntimeMode | undefined,
      clientRequestId: optionalString(args, "clientRequestId"),
    });
    if (mode === "async" || started.status !== "running") {
      return {
        ...summarizeTask(started, ctx),
        ...(started.status === "running" ? { next: ASYNC_NEXT } : {}),
      };
    }
    const timeoutMs = clampInt(
      args.timeoutMs,
      1000,
      DELEGATE_WAIT_MAX_MS,
      DELEGATE_WAIT_DEFAULT_MS,
    );
    const settled = await ctx.host.waitForDelegatedTask(started.id, timeoutMs, ctx.signal);
    return {
      ...summarizeTask(settled, ctx),
      ...(settled.status === "running"
        ? {
            next: "Still running; the wait timed out but the child continues. Completion wakes this chat, so end your turn.",
          }
        : {}),
    };
  },
};

const taskStatus: Tool = {
  name: "task_status",
  description:
    "Read a delegated task's status and, once it ended, its full result. Don't poll it: completion wakes the delegating chat.",
  inputSchema: {
    type: "object",
    properties: { taskId: { type: "string" } },
    required: ["taskId"],
    additionalProperties: false,
  },
  annotations: { title: "Task status", readOnlyHint: true, openWorldHint: false },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    assertNotInAutomationTurn(ctx, "task_cancel");
    const task = requireTaskInAccount(args, ctx, caller);
    return summarizeTask(task, ctx, { fullResult: true });
  },
};

const taskCancel: Tool = {
  name: "task_cancel",
  description:
    "Stop a task this chat delegated, along with anything it delegated in turn. Its chat and any partial result stay readable.",
  inputSchema: {
    type: "object",
    properties: { taskId: { type: "string" } },
    required: ["taskId"],
    additionalProperties: false,
  },
  annotations: {
    title: "Cancel task",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    assertNotInAutomationTurn(ctx, "task_cancel");
    const task = requireTaskInAccount(args, ctx, caller);
    if (task.parentInstanceId !== caller.id) {
      throw new McpToolError(
        "not_task_owner",
        "Only the chat that delegated a task can cancel it.",
      );
    }
    return summarizeTask(ctx.host.cancelDelegatedTask(task.id), ctx);
  },
};

const chatCreate: Tool = {
  name: "chat_create",
  description:
    "Start a brand-new chat in Relay, like the user's \"Spin off to new chat\": a top-level chat with its own place in the sidebar, not a delegated child. Use it when the user asks you to start, open, or spin off a chat for separate work they will follow and steer themselves. It never reports back to this chat (use delegate_task for work you need a result from). The new chat gets only `message` (plus a header linking back to this chat), so make it a complete, self-contained brief. It runs in this chat's account, in the project's main checkout (another project's with projectId; this chat's own checkout or worktree only with useCallerCheckout), on this chat's provider and model unless target says otherwise, and at this chat's runtime mode or narrower.",
  inputSchema: {
    type: "object",
    properties: {
      message: {
        type: "string",
        description: "The new chat's first message: a complete, self-contained brief.",
      },
      title: {
        type: "string",
        description: "Short chat title. Defaults to the message's first line.",
      },
      projectId: {
        type: "string",
        description:
          "Start it in another project of this account. Defaults to this chat's project.",
      },
      useCallerCheckout: {
        type: "boolean",
        description:
          "Start in this chat's current checkout (its branch or worktree) instead of the project's main checkout. Only when the user wants the new chat to continue on this chat's branch.",
      },
      target: {
        type: "object",
        properties: {
          provider: { type: "string", enum: PROVIDERS },
          model: { type: "string", description: "A model id from relay_capabilities." },
        },
        additionalProperties: false,
      },
      runtimeMode: { type: "string", enum: RUNTIME_MODES },
    },
    required: ["message"],
    additionalProperties: false,
  },
  annotations: {
    title: "Start new chat",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    requireCaller(ctx);
    assertNotInAutomationTurn(ctx, "chat_create");
    const message = optionalString(args, "message");
    if (!message) throw new McpToolError("invalid_request", "message is required.");
    const target = args.target === undefined || args.target === null ? {} : args.target;
    if (typeof target !== "object" || Array.isArray(target)) {
      throw new McpToolError("invalid_request", "target must be an object.");
    }
    const provider = optionalString(target as Record<string, unknown>, "provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as ProviderKind)) {
      throw new McpToolError("provider_unavailable", `Unknown provider ${provider}.`);
    }
    const runtimeMode = optionalString(args, "runtimeMode");
    if (runtimeMode !== undefined && !RUNTIME_MODES.includes(runtimeMode as ProviderRuntimeMode)) {
      throw new McpToolError("invalid_request", `Unknown runtimeMode ${runtimeMode}.`);
    }
    const created = await ctx.host.createChat(ctx.callerId, {
      message,
      title: optionalString(args, "title"),
      projectId: optionalString(args, "projectId"),
      useCallerCheckout: args.useCallerCheckout === true,
      provider: provider as ProviderKind | undefined,
      model: optionalString(target as Record<string, unknown>, "model"),
      runtimeMode: runtimeMode as ProviderRuntimeMode | undefined,
    });
    return {
      chat: summarizeChat(created.chat, ctx.callerId),
      started: created.started,
      ...(created.error ? { error: created.error } : {}),
      next: created.started
        ? `Started. Give the user its link (${relayChatLink(created.chat.id)}). It won't report back; chat_read or chat_wait on it only if you need to know how it went.`
        : "The chat was created but its first message couldn't be sent. Tell the user; they can open it and send the brief themselves.",
    };
  },
};

/** A chat in the caller's account other than the caller itself, or a typed refusal. */
function requireOtherChat(
  args: Record<string, unknown>,
  ctx: OrchestrationCallContext,
  caller: InstanceInfo,
): InstanceInfo {
  const raw = optionalString(args, "chatId");
  if (!raw) throw new McpToolError("invalid_request", "chatId is required.");
  const chatId = parseChatReference(raw);
  const chat = ctx.host.getChat(chatId);
  if (!chat || ctx.host.accountIdOf(chat) !== ctx.host.accountIdOf(caller)) {
    throw new McpToolError("chat_not_found", `No chat ${chatId} in this account.`);
  }
  if (chat.id === caller.id) {
    throw new McpToolError("chat_not_sendable", "That is this chat.");
  }
  return chat;
}

const chatSend: Tool = {
  name: "chat_send",
  description:
    "Send a message to another chat in this account; it arrives as a note from this chat and starts a turn there. The chat must be idle and not waiting on its user, and can't run with more access than this chat. Call chat_wait afterwards for its reply.",
  inputSchema: {
    type: "object",
    properties: {
      chatId: { type: "string", description: "Chat id or relay://chat/<id> link." },
      message: { type: "string", description: "Self-contained message for that chat." },
    },
    required: ["chatId", "message"],
    additionalProperties: false,
  },
  annotations: {
    title: "Send to chat",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    assertNotInAutomationTurn(ctx, "chat_send");
    const message = optionalString(args, "message");
    if (!message) throw new McpToolError("invalid_request", "message is required.");
    const chat = requireOtherChat(args, ctx, caller);
    await ctx.host.sendChatMessage(caller.id, chat.id, message);
    const after = ctx.host.getChat(chat.id) ?? chat;
    return {
      chat: summarizeChat(after, caller.id),
      sent: true,
      next: "Call chat_wait on this chat for its reply, unless you don't need one.",
    };
  },
};

const CHAT_WAIT_DEFAULT_MS = DELEGATE_WAIT_DEFAULT_MS;

const chatWait: Tool = {
  name: "chat_wait",
  description:
    "Wait until another chat's turn ends (nothing running or queued), it needs its user's input, or timeoutMs passes, then return its status and latest reply. Returns at once when it is already settled.",
  inputSchema: {
    type: "object",
    properties: {
      chatId: { type: "string", description: "Chat id or relay://chat/<id> link." },
      timeoutMs: { type: "integer", minimum: 1000, maximum: DELEGATE_WAIT_MAX_MS },
    },
    required: ["chatId"],
    additionalProperties: false,
  },
  annotations: { title: "Wait for chat", readOnlyHint: true, openWorldHint: false },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    const chat = requireOtherChat(args, ctx, caller);
    const timeoutMs = clampInt(args.timeoutMs, 1000, DELEGATE_WAIT_MAX_MS, CHAT_WAIT_DEFAULT_MS);
    const outcome = await ctx.host.waitForChatTurn(caller.id, chat.id, timeoutMs, ctx.signal);
    const after = ctx.host.getChat(chat.id);
    if (outcome === "gone" || !after) {
      return {
        outcome: "gone",
        chat: { id: chat.id, link: relayChatLink(chat.id), deleted: true },
      };
    }
    let lastReply: string | undefined;
    if (outcome !== "timeout") {
      try {
        lastReply = lastAssistantText(ctx.host.getHistory(chat.id));
      } catch {
        // No readable history: the summary still says how it ended.
      }
    }
    const clipped = lastReply !== undefined && lastReply.length > TASK_RESULT_PREVIEW_CHARS;
    // On its own delegate the caller also learns how the task ended — a
    // cancelled or failed task otherwise reads as an ordinary finished turn.
    const task =
      after.delegation?.parentInstanceId === caller.id
        ? ctx.host.getDelegatedTask(after.delegation.taskId)
        : undefined;
    return {
      outcome,
      chat: summarizeChat(after, caller.id),
      ...(task
        ? {
            task: {
              taskId: task.id,
              status: task.status,
              ...(task.statusDetail ? { statusDetail: task.statusDetail } : {}),
            },
          }
        : {}),
      ...(lastReply !== undefined
        ? { lastReply: clipped ? `${lastReply.slice(0, TASK_RESULT_PREVIEW_CHARS)}…` : lastReply }
        : {}),
      ...(clipped ? { lastReplyTruncated: true, next: "chat_read has the rest." } : {}),
    };
  },
};

const htmlRender: Tool = {
  name: "html_render",
  description: HTML_RENDER_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      html: { type: "string", description: "The complete page." },
      title: {
        type: "string",
        maxLength: HTML_RENDER_MAX_TITLE_LENGTH,
        description: "Short title shown with the page.",
      },
      height: {
        type: "integer",
        minimum: HTML_RENDER_MIN_HEIGHT,
        maximum: HTML_RENDER_MAX_HEIGHT,
        description: `Expected page height in CSS pixels, used until the page reports its own. Default ${HTML_RENDER_DEFAULT_HEIGHT}.`,
      },
    },
    required: ["html", "title"],
    additionalProperties: false,
  },
  alwaysLoad: true,
  annotations: {
    title: "Show HTML page",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    const html = typeof args.html === "string" ? args.html : "";
    if (!html.trim()) throw new McpToolError("invalid_request", "html is required.");
    const bytes = Buffer.byteLength(html, "utf8");
    if (bytes > HTML_RENDER_MAX_BYTES) {
      throw new McpToolError(
        "invalid_request",
        `The page is ${Math.ceil(bytes / 1024)} KB; the limit is ${HTML_RENDER_MAX_BYTES / 1024} KB. Load large data or images from a URL instead.`,
      );
    }
    const title = optionalString(args, "title");
    if (!title) throw new McpToolError("invalid_request", "title is required.");
    const viewportUnit = findViewportHeightUnit(html);
    if (viewportUnit) {
      throw new McpToolError(
        "invalid_request",
        `The page uses a viewport height unit (${viewportUnit}). The frame grows to fit the page, so a height that follows the viewport grows it forever. Let content set the height, or use fixed pixel heights.`,
      );
    }
    const height =
      typeof args.height === "number" && Number.isFinite(args.height)
        ? clampHtmlRenderHeight(args.height)
        : HTML_RENDER_DEFAULT_HEIGHT;
    const render = await ctx.host.publishHtmlRender(caller.id, {
      html,
      title: title.slice(0, HTML_RENDER_MAX_TITLE_LENGTH),
      height,
    });
    return {
      shown: true,
      title: render.title,
      next: "Shown to the user above your reply. Don't describe or restate the page; reply only with what it doesn't already say.",
    };
  },
};

const uiRender: Tool = {
  name: "ui_render",
  description: UI_RENDER_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        pattern: "^[A-Za-z0-9_.:-]{1,64}$",
        description:
          "Optional. Reuse the id of a view you showed earlier to update it in place; a new id creates a view.",
      },
      title: {
        type: "string",
        maxLength: UI_RENDER_MAX_TITLE_LENGTH,
        description: "Short title shown with the view.",
      },
      root: {
        type: "object",
        description: "The root node, usually a stack. See the node catalogue in the description.",
      },
    },
    required: ["title", "root"],
    additionalProperties: false,
  },
  alwaysLoad: true,
  annotations: {
    title: "Show view",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    const title = optionalString(args, "title");
    if (!title) throw new McpToolError("invalid_request", "title is required.");
    const id = args.id;
    if (id !== undefined && !isUiViewId(id)) {
      throw new McpToolError("invalid_request", "id must be 1-64 letters, digits, _ . : or -.");
    }
    let root: UiNode;
    try {
      root = validateUiRoot(args.root);
    } catch (error) {
      if (error instanceof UiSpecError) throw new McpToolError("invalid_request", error.message);
      throw error;
    }
    const result = ctx.host.publishUiView(caller.id, {
      ...(id ? { id } : {}),
      title: title.slice(0, UI_RENDER_MAX_TITLE_LENGTH),
      root,
    });
    return {
      shown: true,
      id: result.id,
      updated: result.updated,
      next: result.updated
        ? "Updated in place. Don't restate the view."
        : `Shown to the user above your reply. Don't restate it. Pass id "${result.id}" to update it later.`,
    };
  },
};

const ARTIFACT_LIST_DEFAULT_LIMIT = 30;
const ARTIFACT_LIST_MAX_LIMIT = 100;
const ARTIFACT_LIST_SCOPES: ArtifactListScope[] = ["default", "chat", "workstream"];

function requireArtifactRef(args: Record<string, unknown>, key: string): ArtifactRef {
  const raw = optionalString(args, key);
  if (!raw) throw new McpToolError("invalid_request", `${key} is required.`);
  const ref = parseArtifactReference(raw);
  if (!ref) {
    throw new McpToolError("invalid_request", `${key} must be a relay://artifact/<id> link.`);
  }
  return ref;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new McpToolError("invalid_request", `${key} must be a positive integer.`);
  }
  return value;
}

/** An artifact as tools return it: links, not ids, and ISO times. */
function summarizeArtifact(artifact: ArtifactSummary) {
  return {
    link: relayArtifactLink(artifact.id),
    title: artifact.title,
    kind: artifact.kind,
    ...(artifact.description ? { description: artifact.description } : {}),
    version: artifact.latestVersion,
    scope: artifact.workstreamId ? "workstream" : "chat",
    updatedAt: new Date(artifact.updatedAt).toISOString(),
    ...(artifact.updatedBy ? { updatedBy: relayChatLink(artifact.updatedBy) } : {}),
  };
}

const artifactWrite: Tool = {
  name: "artifact_write",
  description: ARTIFACT_WRITE_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      artifact: {
        type: "string",
        description: "relay://artifact/<id> to add a version to. Omit to create an artifact.",
      },
      title: {
        type: "string",
        maxLength: ARTIFACT_MAX_TITLE_LENGTH,
        description: "Required when creating; omit to keep the current title.",
      },
      kind: {
        type: "string",
        enum: ["html", "markdown"],
        description: "Required when creating, unless path ends in .html or .md.",
      },
      description: {
        type: "string",
        maxLength: ARTIFACT_MAX_DESCRIPTION_LENGTH,
        description: "One line: what this is for. Shown in lists.",
      },
      path: {
        type: "string",
        description: "Absolute path of a file to publish (snapshot). Preferred over content.",
      },
      content: { type: "string", description: "The full source, inline." },
      note: {
        type: "string",
        maxLength: ARTIFACT_MAX_NOTE_LENGTH,
        description: "What changed in this version.",
      },
      baseVersion: {
        type: "integer",
        minimum: 1,
        description: "The version your change is based on; a newer one refuses the write.",
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: "Write artifact",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    requireCaller(ctx);
    const artifact = args.artifact === undefined ? undefined : requireArtifactRef(args, "artifact");
    if (artifact?.version !== undefined) {
      throw new McpToolError(
        "invalid_request",
        "Pass the artifact link without @version; use baseVersion to guard against newer writes.",
      );
    }
    const kind = args.kind;
    if (kind !== undefined && !isArtifactKind(kind)) {
      throw new McpToolError("invalid_request", "kind must be 'html' or 'markdown'.");
    }
    const content = args.content;
    if (content !== undefined && typeof content !== "string") {
      throw new McpToolError("invalid_request", "content must be a string.");
    }
    const description = args.description;
    if (description !== undefined && typeof description !== "string") {
      throw new McpToolError("invalid_request", "description must be a string.");
    }
    const input: ArtifactWriteInput = {
      ...(artifact ? { artifact } : {}),
      ...(optionalString(args, "title") ? { title: optionalString(args, "title") } : {}),
      ...(kind ? { kind } : {}),
      ...(typeof description === "string" ? { description: description.trim() } : {}),
      ...(typeof content === "string" ? { content } : {}),
      ...(optionalString(args, "path") ? { path: optionalString(args, "path") } : {}),
      ...(optionalString(args, "note") ? { note: optionalString(args, "note") } : {}),
      ...(optionalPositiveInt(args, "baseVersion") !== undefined
        ? { baseVersion: optionalPositiveInt(args, "baseVersion") }
        : {}),
    };
    const result = await ctx.host.writeArtifact(ctx.callerId, input);
    return {
      artifact: relayArtifactLink(result.artifact.id),
      version: result.version,
      link: relayArtifactLink(result.artifact.id, result.version),
      title: result.artifact.title,
      created: result.created,
      next: `Shown to the user as a card in this chat. Cite ${relayArtifactLink(result.artifact.id)} when you refer to it; don't restate its content.`,
    };
  },
};

const artifactRead: Tool = {
  name: "artifact_read",
  description: ARTIFACT_READ_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      artifact: { type: "string", description: "relay://artifact/<id> (or <id>@<n>)." },
      version: { type: "integer", minimum: 1, description: "A version; default the latest." },
      cursor: { type: "string", description: "A next from a previous artifact_read." },
    },
    required: ["artifact"],
    additionalProperties: false,
  },
  annotations: { title: "Read artifact", readOnlyHint: true, openWorldHint: false },
  handler(args, ctx) {
    requireCaller(ctx);
    const ref = requireArtifactRef(args, "artifact");
    const version = optionalPositiveInt(args, "version");
    const cursor = optionalString(args, "cursor");
    const result = ctx.host.readArtifact(ctx.callerId, ref, {
      ...(version !== undefined ? { version } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const { artifact } = result;
    return {
      link: relayArtifactLink(artifact.id),
      title: artifact.title,
      kind: artifact.kind,
      ...(artifact.description ? { description: artifact.description } : {}),
      scope: artifact.workstreamId ? "workstream" : "chat",
      version: result.version.n,
      latestVersion: artifact.latestVersion,
      versions: result.versions.slice(-30).map((entry) => ({
        n: entry.n,
        at: new Date(entry.createdAt).toISOString(),
        by: relayChatLink(entry.instanceId),
        ...(entry.provider ? { provider: entry.provider } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.note ? { note: entry.note } : {}),
      })),
      ...(result.versions.length > 30 ? { olderVersions: result.versions.length - 30 } : {}),
      content: result.content,
      ...(result.offset > 0 ? { offset: result.offset } : {}),
      totalChars: result.totalChars,
      ...(result.next ? { next: result.next } : {}),
    };
  },
};

const artifactList: Tool = {
  name: "artifact_list",
  description: ARTIFACT_LIST_TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ARTIFACT_LIST_SCOPES },
      query: { type: "string", description: "Case-insensitive title/description filter." },
      limit: { type: "integer", minimum: 1, maximum: ARTIFACT_LIST_MAX_LIMIT },
    },
    additionalProperties: false,
  },
  annotations: { title: "List artifacts", readOnlyHint: true, openWorldHint: false },
  handler(args, ctx) {
    requireCaller(ctx);
    const scope = (optionalString(args, "scope") ?? "default") as ArtifactListScope;
    if (!ARTIFACT_LIST_SCOPES.includes(scope)) {
      throw new McpToolError("invalid_request", "scope must be 'default', 'chat' or 'workstream'.");
    }
    const query = optionalString(args, "query")?.toLowerCase();
    const limit = clampInt(args.limit, 1, ARTIFACT_LIST_MAX_LIMIT, ARTIFACT_LIST_DEFAULT_LIMIT);
    const { artifacts, workstream } = ctx.host.listArtifacts(ctx.callerId, scope);
    const matching = query
      ? artifacts.filter((artifact) =>
          `${artifact.title}\n${artifact.description ?? ""}`.toLowerCase().includes(query),
        )
      : artifacts;
    return {
      scope,
      ...(workstream ? { workstream: workstream.name } : {}),
      total: matching.length,
      artifacts: matching.slice(0, limit).map(summarizeArtifact),
      ...(matching.length > limit ? { hasMore: true } : {}),
    };
  },
};

function summarizeAutomation(auto: Automation | AutomationSummary) {
  const latest = "latestRun" in auto ? auto.latestRun : null;
  const spec = {
    scheduleKind: auto.scheduleKind,
    cronExpr: auto.cronExpr,
    intervalMs: auto.intervalMs,
    runAt: auto.runAt,
    timezone: auto.timezone,
    preset: auto.schedulePreset,
  };
  return {
    id: auto.id,
    link: relayAutomationLink(auto.id),
    kind: auto.kind,
    name: auto.name,
    projectId: auto.projectId,
    ...(auto.workstreamId ? { workstreamId: auto.workstreamId } : {}),
    schedule: formatAutomationSchedule(spec),
    scheduleKind: auto.scheduleKind,
    ...(auto.cronExpr ? { cron: auto.cronExpr } : {}),
    ...(auto.intervalMs ? { intervalMinutes: Math.round(auto.intervalMs / 60_000) } : {}),
    ...(auto.runAt ? { runAt: new Date(auto.runAt).toISOString() } : {}),
    timezone: auto.timezone,
    nextRunAt: auto.nextRunAt ? new Date(auto.nextRunAt).toISOString() : null,
    enabled: auto.enabled,
    ...(auto.pausedReason ? { pausedReason: auto.pausedReason } : {}),
    runtimeMode: auto.runtimeMode,
    pushPolicy: auto.pushPolicy,
    ...(latest
      ? {
          latestRun: {
            id: latest.id,
            status: latest.status,
            ...(latest.outcome ? { outcome: latest.outcome } : {}),
            ...(latest.headline ? { headline: latest.headline } : {}),
            ...(latest.instanceId ? { chatLink: relayChatLink(latest.instanceId) } : {}),
          },
        }
      : {}),
  };
}

function parseRunAtInput(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new McpToolError("invalid_request", "runAt must be an ISO-8601 timestamp or epoch ms.");
}

function mapAutomationError(err: unknown): never {
  if (err instanceof McpToolError) throw err;
  if (err instanceof AutomationError) throw new McpToolError(err.code, err.message);
  throw err;
}

function assertNotInAutomationTurn(ctx: OrchestrationCallContext, toolName: string): void {
  if (ctx.host.getActiveAutomationTurn?.(ctx.callerId)) {
    throw new McpToolError(
      "forbidden_in_automation",
      `${toolName} cannot be called during an unattended automation turn.`,
    );
  }
}

function assertCanManageAutomations(caller: InstanceInfo, ctx: OrchestrationCallContext): void {
  if (caller.external) {
    throw new McpToolError("forbidden", "External sessions cannot manage automations.");
  }
  if (caller.delegation) {
    throw new McpToolError("forbidden", "Delegated child chats cannot create or edit automations.");
  }
  if (caller.aside || caller.review) {
    throw new McpToolError("forbidden", "Aside and review chats cannot manage automations.");
  }
  if (caller.automation) {
    throw new McpToolError(
      "forbidden_in_automation",
      "Automation run chats cannot create automations.",
    );
  }
  assertNotInAutomationTurn(ctx, "automation_create");
}

const automationList: Tool = {
  name: "automation_list",
  description:
    "List scheduled Automations and active follow-ups in this account (defaults to this project unless projectId is omitted with allProjects: true). Returns each automation's relay://automation/<id> link, schedule, next run, and latest status.",
  inputSchema: {
    type: "object",
    properties: {
      projectId: { type: "string", description: "Filter to a specific project ID." },
      allProjects: {
        type: "boolean",
        description: "List automations across all projects in this account.",
      },
      kind: { type: "string", enum: ["project", "followup"] },
    },
    additionalProperties: false,
  },
  annotations: {
    title: "List automations",
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler(args, ctx) {
    const caller = requireCaller(ctx);
    if (!ctx.host.listAutomations) {
      throw new McpToolError("unavailable", "Automations are not enabled on this server.");
    }
    const accountId = ctx.host.accountIdOf(caller);
    const projectId =
      args.allProjects === true
        ? undefined
        : (optionalString(args, "projectId") ?? caller.projectId);
    if (projectId) {
      const project = ctx.host.getProject(projectId);
      if (!project || !projectInAccount(project, accountId)) {
        throw new McpToolError("project_not_found", `No project ${projectId} in this account.`);
      }
    }
    const kindRaw = optionalString(args, "kind");
    if (kindRaw && kindRaw !== "project" && kindRaw !== "followup") {
      throw new McpToolError("invalid_request", "kind must be 'project' or 'followup'.");
    }
    const items = ctx.host.listAutomations({
      accountId,
      projectId,
      kind: kindRaw as AutomationKind | undefined,
    });
    return {
      total: items.length,
      automations: items.map(summarizeAutomation),
    };
  },
};

const automationCreate: Tool = {
  name: "automation_create",
  description:
    "Create a scheduled Automation (active immediately). Set kind: 'project' for a recurring or one-shot project workflow that runs in a fresh chat (min 15m recurring cadence; provide cron, intervalMinutes, or runAt), or kind: 'followup' for a one-shot reminder/check-in delivered back into this chat (min 1m delay; provide delayMinutes or runAt). Cite the returned relay://automation/<id> link in your reply.",
  inputSchema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["project", "followup"],
        description: "'project' (fresh chat workflow) or 'followup' (one-shot into this chat).",
      },
      name: { type: "string", description: "Short name (required for kind: 'project')." },
      prompt: { type: "string", description: "Self-contained instructions to execute when due." },
      projectId: {
        type: "string",
        description: "Project ID (kind: 'project' only; defaults to this chat's project).",
      },
      workstreamId: {
        type: "string",
        description: "Optional Workstream ID (kind: 'project' only).",
      },
      cron: {
        type: "string",
        description: "5-field POSIX cron expression (kind: 'project' only).",
      },
      intervalMinutes: {
        type: "integer",
        minimum: 15,
        description: "Fixed interval in minutes (kind: 'project' only, min 15).",
      },
      delayMinutes: {
        type: "number",
        minimum: 1,
        description: "Minutes from now for one-shot follow-up (kind: 'followup' only, min 1).",
      },
      runAt: {
        type: ["string", "number"],
        description: "One-shot ISO-8601 timestamp or epoch ms.",
      },
      timezone: { type: "string", description: "IANA timezone (defaults to server timezone)." },
      target: {
        type: "object",
        properties: {
          provider: { type: "string", enum: PROVIDERS },
          model: { type: "string" },
        },
        additionalProperties: false,
      },
      runtimeMode: { type: "string", enum: DELEGATE_RUNTIME_MODES },
      pushPolicy: { type: "string", enum: ["attention", "always", "off"] },
      timeoutMinutes: { type: "integer", minimum: 1, maximum: 240 },
    },
    required: ["kind", "prompt"],
    additionalProperties: false,
  },
  annotations: {
    title: "Create automation",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    assertCanManageAutomations(caller, ctx);
    if (!ctx.host.createAutomation) {
      throw new McpToolError("unavailable", "Automations are not enabled on this server.");
    }
    const kindRaw = optionalString(args, "kind");
    if (kindRaw !== "project" && kindRaw !== "followup") {
      throw new McpToolError("invalid_request", "kind must be 'project' or 'followup'.");
    }
    const prompt = optionalString(args, "prompt");
    if (!prompt) throw new McpToolError("invalid_request", "prompt is required.");

    if (kindRaw === "followup") {
      if (
        args.cron !== undefined ||
        args.intervalMinutes !== undefined ||
        args.workstreamId !== undefined ||
        args.projectId !== undefined ||
        args.target !== undefined ||
        args.runtimeMode !== undefined
      ) {
        throw new McpToolError(
          "invalid_request",
          "kind: 'followup' only accepts prompt, name, delayMinutes or runAt, timezone, and pushPolicy.",
        );
      }
      if (!caller.projectId) {
        throw new McpToolError(
          "invalid_request",
          "This chat is not attached to a registered project.",
        );
      }
      let runAt = parseRunAtInput(args.runAt);
      if (args.delayMinutes !== undefined) {
        if (runAt !== undefined) {
          throw new McpToolError("invalid_request", "Specify delayMinutes or runAt, not both.");
        }
        if (typeof args.delayMinutes !== "number" || !Number.isFinite(args.delayMinutes)) {
          throw new McpToolError("invalid_request", "delayMinutes must be a number.");
        }
        runAt = Date.now() + Math.round(args.delayMinutes * 60_000);
      }
      if (runAt === undefined) {
        throw new McpToolError("invalid_request", "Follow-ups require delayMinutes or runAt.");
      }
      const fallbackName = prompt.split("\n")[0]?.trim().slice(0, 60) || "Scheduled follow-up";
      try {
        const created = await ctx.host.createAutomation(ctx.callerId, {
          kind: "followup",
          projectId: caller.projectId,
          targetInstanceId: caller.id,
          name: optionalString(args, "name") ?? fallbackName,
          prompt,
          scheduleKind: "once",
          runAt,
          timezone: optionalString(args, "timezone"),
          pushPolicy: optionalString(args, "pushPolicy") as AutomationPushPolicy | undefined,
        });
        return {
          automation: summarizeAutomation(created),
        };
      } catch (err) {
        mapAutomationError(err);
      }
    }

    // kind === "project"
    if (args.delayMinutes !== undefined) {
      throw new McpToolError(
        "invalid_request",
        "delayMinutes is only for kind: 'followup'. Use cron, intervalMinutes, or runAt.",
      );
    }
    const name = optionalString(args, "name");
    if (!name) throw new McpToolError("invalid_request", "name is required for kind: 'project'.");
    const projectId = optionalString(args, "projectId") ?? caller.projectId;
    if (!projectId) {
      throw new McpToolError("invalid_request", "projectId is required.");
    }

    const cron = optionalString(args, "cron");
    const intervalMinutes =
      typeof args.intervalMinutes === "number" && Number.isFinite(args.intervalMinutes)
        ? Math.round(args.intervalMinutes)
        : undefined;
    const runAt = parseRunAtInput(args.runAt);
    const scheduleChoices = [
      cron !== undefined,
      intervalMinutes !== undefined,
      runAt !== undefined,
    ].filter(Boolean).length;
    if (scheduleChoices !== 1) {
      throw new McpToolError(
        "invalid_request",
        "Provide exactly one of cron, intervalMinutes, or runAt.",
      );
    }

    const target = args.target === undefined || args.target === null ? {} : args.target;
    if (typeof target !== "object" || Array.isArray(target)) {
      throw new McpToolError("invalid_request", "target must be an object.");
    }
    const provider =
      (optionalString(target as Record<string, unknown>, "provider") as ProviderKind | undefined) ??
      caller.provider;
    const explicitModel = optionalString(target as Record<string, unknown>, "model");
    const model =
      explicitModel ??
      (provider === caller.provider
        ? (caller.providerStatus?.effectiveModel ?? caller.stats?.model ?? caller.preferredModel)
        : undefined);
    const runtimeMode = optionalString(args, "runtimeMode") as ProviderRuntimeMode | undefined;
    const timeoutMinutes =
      typeof args.timeoutMinutes === "number" && Number.isFinite(args.timeoutMinutes)
        ? Math.round(args.timeoutMinutes)
        : undefined;

    try {
      const created = await ctx.host.createAutomation(ctx.callerId, {
        kind: "project",
        projectId,
        workstreamId: optionalString(args, "workstreamId") ?? null,
        name,
        prompt,
        scheduleKind: cron ? "cron" : intervalMinutes !== undefined ? "interval" : "once",
        cronExpr: cron ?? null,
        intervalMs: intervalMinutes !== undefined ? intervalMinutes * 60_000 : null,
        runAt: runAt ?? null,
        timezone: optionalString(args, "timezone"),
        provider,
        model: model ?? null,
        runtimeMode,
        pushPolicy: optionalString(args, "pushPolicy") as AutomationPushPolicy | undefined,
        timeoutMs: timeoutMinutes !== undefined ? timeoutMinutes * 60_000 : undefined,
      });
      const nextRuns = previewNextRuns(
        {
          scheduleKind: created.scheduleKind,
          cronExpr: created.cronExpr,
          intervalMs: created.intervalMs,
          runAt: created.runAt,
          timezone: created.timezone,
        },
        3,
      ).map((ms) => new Date(ms).toISOString());
      return {
        automation: summarizeAutomation(created),
        nextRuns,
      };
    } catch (err) {
      mapAutomationError(err);
    }
  },
};

const automationUpdate: Tool = {
  name: "automation_update",
  description:
    "Pause, resume, reschedule, edit, or delete an Automation in this account. Pass automation as a relay://automation/<id> link or ID. During an automation run, only pausing its own automation (enabled: false) is permitted.",
  inputSchema: {
    type: "object",
    properties: {
      automation: { type: "string", description: "relay://automation/<id> link or automation ID." },
      enabled: { type: "boolean", description: "Set false to pause, true to resume." },
      delete: { type: "boolean", description: "Set true to archive/delete this automation." },
      name: { type: "string" },
      prompt: { type: "string" },
      cron: { type: "string" },
      intervalMinutes: { type: "integer", minimum: 15 },
      runAt: { type: ["string", "number"] },
      timezone: { type: "string" },
      pushPolicy: { type: "string", enum: ["attention", "always", "off"] },
      runtimeMode: { type: "string", enum: DELEGATE_RUNTIME_MODES },
    },
    required: ["automation"],
    additionalProperties: false,
  },
  annotations: {
    title: "Update automation",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler(args, ctx) {
    const caller = requireCaller(ctx);
    if (caller.external || caller.delegation || caller.aside || caller.review) {
      throw new McpToolError("forbidden", "This chat cannot update automations.");
    }
    if (!ctx.host.updateAutomation || !ctx.host.deleteAutomation) {
      throw new McpToolError("unavailable", "Automations are not enabled on this server.");
    }
    const rawId = optionalString(args, "automation");
    const id = rawId ? parseAutomationLink(rawId, true) : null;
    if (!id) throw new McpToolError("invalid_request", "automation must be a valid link or ID.");

    // During an active automation turn, allow ONLY self-pause (monotonic narrowing).
    const activeTurn = ctx.host.getActiveAutomationTurn?.(ctx.callerId);
    if (activeTurn) {
      const otherFields = [
        "delete",
        "name",
        "prompt",
        "cron",
        "intervalMinutes",
        "runAt",
        "timezone",
        "pushPolicy",
        "runtimeMode",
      ].some((key) => args[key] !== undefined);
      if (id !== activeTurn.automationId || args.enabled !== false || otherFields) {
        throw new McpToolError(
          "forbidden_in_automation",
          "During an automation run, automation_update may only pause its own automation (enabled: false).",
        );
      }
    }

    try {
      if (args.delete === true) {
        const deleted = await ctx.host.deleteAutomation(ctx.callerId, id);
        if (!deleted) throw new McpToolError("not_found", `Automation ${id} not found.`);
        return { deleted: true, id, link: relayAutomationLink(id) };
      }

      const patch: UpdateAutomationInput = {};
      if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
      const name = optionalString(args, "name");
      if (name !== undefined) patch.name = name;
      const prompt = optionalString(args, "prompt");
      if (prompt !== undefined) patch.prompt = prompt;
      const cron = optionalString(args, "cron");
      if (cron !== undefined) {
        patch.scheduleKind = "cron";
        patch.cronExpr = cron;
      }
      if (typeof args.intervalMinutes === "number" && Number.isFinite(args.intervalMinutes)) {
        patch.scheduleKind = "interval";
        patch.intervalMs = Math.round(args.intervalMinutes) * 60_000;
      }
      if (args.runAt !== undefined) {
        patch.scheduleKind = "once";
        patch.runAt = parseRunAtInput(args.runAt) ?? null;
      }
      const timezone = optionalString(args, "timezone");
      if (timezone !== undefined) patch.timezone = timezone;
      const pushPolicy = optionalString(args, "pushPolicy") as AutomationPushPolicy | undefined;
      if (pushPolicy !== undefined) patch.pushPolicy = pushPolicy;
      const runtimeMode = optionalString(args, "runtimeMode") as ProviderRuntimeMode | undefined;
      if (runtimeMode !== undefined) patch.runtimeMode = runtimeMode;

      const updated = await ctx.host.updateAutomation(ctx.callerId, id, patch, {
        selfPause: Boolean(activeTurn),
      });
      return { automation: summarizeAutomation(updated) };
    } catch (err) {
      mapAutomationError(err);
    }
  },
};

const automationReport: Tool = {
  name: "automation_report",
  description:
    "Report the outcome of the current Automation run. Call with outcome: 'quiet' if nothing needs the user's attention, or outcome: 'attention' with a concise 1-line headline (and optional relay://artifact/<id> link) to surface this run into the user's Inbox.",
  inputSchema: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["quiet", "attention"] },
      headline: {
        type: "string",
        description: "Concise 1-line summary for run history & notification.",
      },
      artifact: {
        type: "string",
        description: "Optional relay://artifact/<id> link produced by this run.",
      },
    },
    required: ["outcome"],
    additionalProperties: false,
  },
  annotations: {
    title: "Report automation outcome",
    readOnlyHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler(args, ctx) {
    requireCaller(ctx);
    if (!ctx.host.reportAutomationOutcome) {
      throw new McpToolError("unavailable", "Automations are not enabled on this server.");
    }
    const outcome = optionalString(args, "outcome");
    if (outcome !== "quiet" && outcome !== "attention") {
      throw new McpToolError("invalid_request", "outcome must be 'quiet' or 'attention'.");
    }
    const headline = optionalString(args, "headline");
    const artifactRaw = optionalString(args, "artifact");
    let artifactId: string | undefined;
    if (artifactRaw) {
      const ref = parseArtifactReference(artifactRaw);
      if (!ref) {
        throw new McpToolError("invalid_request", "artifact must be a relay://artifact/<id> link.");
      }
      artifactId = ref.id;
    }
    try {
      return ctx.host.reportAutomationOutcome(ctx.callerId, {
        outcome,
        headline,
        artifactId,
      });
    } catch (err) {
      mapAutomationError(err);
    }
  },
};

export const RELAY_ORCHESTRATION_TOOLS: ReadonlyArray<Tool> = [
  relayCapabilities,
  delegateTask,
  taskStatus,
  taskCancel,
  chatCreate,
  chatList,
  chatRead,
  chatSend,
  chatWait,
  htmlRender,
  uiRender,
  artifactWrite,
  artifactRead,
  artifactList,
  automationList,
  automationCreate,
  automationUpdate,
  automationReport,
];

/** Inline result size for tool replies other than `task_status`. */
const TASK_RESULT_PREVIEW_CHARS = 16_000;

function requireTaskInAccount(
  args: Record<string, unknown>,
  ctx: OrchestrationCallContext,
  caller: InstanceInfo,
): DelegatedTaskInfo {
  const taskId = optionalString(args, "taskId");
  if (!taskId) throw new McpToolError("invalid_request", "taskId is required.");
  const task = ctx.host.getDelegatedTask(taskId);
  const parent = task ? ctx.host.getChat(task.parentInstanceId) : undefined;
  // Another account's task reads as missing, like its chats.
  if (!task || !parent || ctx.host.accountIdOf(parent) !== ctx.host.accountIdOf(caller)) {
    throw new McpToolError("task_not_found", `No task ${taskId} in this account.`);
  }
  return task;
}

function summarizeTask(
  task: DelegatedTaskInfo,
  ctx: OrchestrationCallContext,
  options: { fullResult?: boolean } = {},
) {
  const child = ctx.host.getChat(task.childInstanceId);
  const result = task.result;
  const clipped =
    result !== undefined && !options.fullResult && result.length > TASK_RESULT_PREVIEW_CHARS;
  return {
    taskId: task.id,
    status: task.status,
    title: task.title,
    chat: child
      ? summarizeChat(child, ctx.callerId)
      : { id: task.childInstanceId, link: relayChatLink(task.childInstanceId), deleted: true },
    ...(task.statusDetail ? { statusDetail: task.statusDetail } : {}),
    ...(result !== undefined
      ? { result: clipped ? `${result.slice(0, TASK_RESULT_PREVIEW_CHARS)}…` : result }
      : {}),
    ...(clipped ? { resultTruncated: true } : {}),
    ...(task.resultIsError ? { resultIsError: true } : {}),
    startedAt: new Date(task.createdAt).toISOString(),
    ...(task.endedAt !== undefined ? { endedAt: new Date(task.endedAt).toISOString() } : {}),
  };
}

export function createRelayMcpServer(
  version: string,
): McpServerDefinition<OrchestrationCallContext> {
  return {
    name: RELAY_MCP_SERVER_NAME,
    version,
    instructions: RELAY_MCP_SERVER_INSTRUCTIONS,
    tools: RELAY_ORCHESTRATION_TOOLS,
  };
}

/** Accepts a bare id or a `relay://chat/<id>` link. */
export function parseChatReference(value: string): string {
  const trimmed = value.trim().replace(/^<|>$/g, "");
  const match = /^relay:\/\/chat\/([^/?#\s]+)/.exec(trimmed);
  return match ? decodeURIComponent(match[1]!) : trimmed;
}

export function summarizeChat(chat: InstanceInfo, callerId: string) {
  const model =
    chat.providerStatus?.effectiveModel ?? chat.stats?.model ?? chat.preferredModel ?? null;
  const needsInput = !!(chat.pendingPermission || chat.pendingTool || chat.pendingPlan);
  return {
    id: chat.id,
    link: relayChatLink(chat.id),
    title: chat.name,
    provider: chat.provider,
    model,
    status: chat.status,
    needsInput,
    done: isDone(chat),
    external: chat.external === true,
    ...(chat.gitBranch ? { branch: chat.gitBranch } : {}),
    // 0 = unknown (a just-created chat), not 1970.
    ...(recencyOf(chat) > 0 ? { lastActivityAt: new Date(recencyOf(chat)).toISOString() } : {}),
    ...(chat.delegation ? { delegatedBy: relayChatLink(chat.delegation.parentInstanceId) } : {}),
    ...(chat.id === callerId ? { isCaller: true } : {}),
  };
}

function requireCaller(ctx: OrchestrationCallContext): InstanceInfo {
  const caller = ctx.host.getChat(ctx.callerId);
  if (!caller) throw new McpToolError("caller_not_found", "The calling chat no longer exists.");
  return caller;
}

function projectInAccount(project: Pick<Project, "accountIds">, accountId: string): boolean {
  const ids = project.accountIds?.length ? project.accountIds : [DEFAULT_ACCOUNT_ID];
  return ids.includes(accountId);
}

/** Matches the UI's `getChatRecencyTimestamp`: the later of last message and last activity. */
function recencyOf(chat: InstanceInfo): number {
  return Math.max(chat.lastMessage?.timestamp ?? 0, chat.lastActivityAt ?? 0);
}

/** Matches the UI's `isChatDone`: done while nothing happened after the marker. */
function isDone(chat: InstanceInfo): boolean {
  return chat.doneAt !== undefined && recencyOf(chat) <= chat.doneAt;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string")
    throw new McpToolError("invalid_request", `${key} must be a string.`);
  return value.trim() || undefined;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
