import { describeCodexCommand } from "#core/providers/codex-command-label.js";
/**
 * Codex App-Server Session Provider
 *
 * Wraps `codex app-server --listen stdio://` via a persistent JSON-RPC 2.0
 * connection. Replaces the process-per-message CLI approach with a long-lived
 * session using thread/start, thread/resume, and turn/start RPC methods.
 *
 * Key differences from CLI provider:
 * - Single long-lived process (no process churn per message)
 * - Streaming text via item/agentMessage/delta notifications
 * - Permission approval flow via requestApproval server requests
 * - Bidirectional RPC: thread/start, turn/start, turn/interrupt
 * - Token usage via thread/tokenUsage/updated notifications
 */

import { EventEmitter } from "events";
import { spawn, type ChildProcess } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import type { Readable } from "stream";
import type {
  OutputMessage,
  ExitMessage,
  ActivityMessage,
  AgentInfo,
  AgentUpdateMessage,
  EditToolInput,
  FileChange,
  ProviderAccountStatus,
  ProviderDiffStatus,
  ProviderMcpServerStatus,
  ProviderNotice,
  ProviderRateLimitStatus,
  ProviderSkill,
  ProviderSessionBootstrap,
  SessionStats,
  SystemEventMessage,
  ProviderModelOptions,
  ProviderRequest,
  ProviderRequestResponse,
  ProviderRuntimeBinding,
  ProviderRuntimeMode,
  RelayMcpEndpoint,
  UserInputQuestion,
} from "#core/types.js";
import type { CoreConfig } from "#core/config.js";
import {
  RELAY_MCP_SERVER_NAME,
  RELAY_MCP_TOKEN_ENV,
  RELAY_MCP_TOOL_TIMEOUT_MS,
  RELAY_ORCHESTRATION_INSTRUCTIONS,
  withoutRelayMcpServer,
} from "#core/orchestration/instructions.js";
import type { ProviderSession } from "#core/provider.js";
import { buildSessionInitEvent } from "#core/session-init.js";
import { buildTaskListActivityFromPlan } from "#core/tools.js";
import { ProposedPlanStreamParser } from "#core/proposed-plan.js";
import {
  CodexDirectiveStreamFilter,
  splitCodexBrowserComplete,
} from "#core/providers/codex-directives.js";
import { isPathWithinWorkspace } from "#core/workspace-paths.js";
import {
  findCodexBinary,
  buildCodexSpawnEnv,
  normalizeCodexHomeDir,
  RELAY_CODEX_ORIGINATOR,
} from "#core/providers/codex-cli.js";
import { resolveProviderDefaultModelOption } from "#core/provider-catalog.js";
import { getCachedCodexModels } from "#core/providers/codex-models.js";
import { extFromPath } from "#core/paths.js";
import { mcpServerId, normalizeMcpAuthentication, normalizeMcpConnectionState } from "#core/mcp.js";

import {
  buildCodexGenericToolUse,
  extractCodexToolOutput,
} from "#core/providers/codex-tool-activity.js";
import {
  buildCodexCollabAgentUpdates,
  buildCodexCollabToolResult,
  buildCodexCollabToolUseFromCall,
  buildCodexSubAgentUpdate,
  codexAgentNameFromPath,
  codexAgentUpdateProvenance,
  normalizeCodexCollabToolCall,
  normalizeCodexSubAgentActivity,
  parseCodexAgentReport,
  sanitizeCodexCollabRaw,
} from "#core/providers/codex-agent-activity.js";
import { mergeAgentInfo } from "#core/agent-info.js";
import {
  compareCatalogPlugins,
  compareCatalogSkills,
  normalizeCatalogScope,
  type CatalogPlugin,
  type CatalogSkill,
  type ProviderSkillCatalog,
} from "#core/skill-catalog.js";

/** Lifecycles a child cannot leave by merely finishing a turn. */
const TERMINAL_AGENT_LIFECYCLES = new Set<AgentInfo["status"]>(["completed", "failed", "stopped"]);

type SpawnFn = typeof spawn;

/**
 * Notifications a known child thread may deliver on the parent connection.
 * Everything else scoped to a non-root thread (token usage, diffs, compaction,
 * plan deltas, …) would clobber root state and is dropped.
 */
const CHILD_THREAD_NOTIFICATIONS = new Set([
  "turn/started",
  "turn/completed",
  "item/agentMessage/delta",
  "item/started",
  "item/completed",
]);

// =============================================================================
// JSON-RPC Types
// =============================================================================

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcNotification {
  jsonrpc?: "2.0";
  method: string;
  params: unknown;
}

interface JsonRpcServerRequest {
  jsonrpc?: "2.0";
  id: number | string;
  method: string;
  params: unknown;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcServerRequest;

// =============================================================================
// App-Server Protocol Types (subset we care about)
// =============================================================================

interface ThreadInfo {
  id: string;
  cwd: string;
  name?: string | null;
  path?: string | null;
}

interface TurnInfo {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
}

interface FileUpdateChange {
  path: string;
  kind: { type: "add" } | { type: "delete" } | { type: "update"; move_path?: string | null };
  diff: string;
}

interface ThreadItemBase {
  type: string;
  id: string;
}

interface CommandExecutionItem extends ThreadItemBase {
  type: "commandExecution";
  command: string;
  cwd: string;
  status: "inProgress" | "completed" | "failed" | "declined";
  commandActions?: unknown[];
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
}

interface FileChangeItem extends ThreadItemBase {
  type: "fileChange";
  changes: FileUpdateChange[];
  status: "inProgress" | "completed" | "failed" | "declined";
}

interface AgentMessageItem extends ThreadItemBase {
  type: "agentMessage";
  text: string;
}

interface ReasoningItem extends ThreadItemBase {
  type: "reasoning";
  summary: string[];
  content: string[];
}

interface McpToolCallItem extends ThreadItemBase {
  type: "mcpToolCall";
  server: string;
  tool: string;
  status: string;
  durationMs?: number | null;
}

interface DynamicToolCallItem extends ThreadItemBase {
  type: "dynamicToolCall";
  tool: string;
  status: string;
  durationMs?: number | null;
  arguments?: unknown;
  success?: boolean | null;
  contentItems?: Array<{ text?: string; [key: string]: unknown }> | null;
}

interface ImageGenerationItem extends ThreadItemBase {
  type: "imageGeneration";
  saved_path?: string | null;
  savedPath?: string | null;
  revised_prompt?: string | null;
}

interface ContextCompactionItem {
  type: "compaction";
  encrypted_content: string;
}

interface RequestUserInputParams {
  itemId: string;
  questions: UserInputQuestion[];
  threadId: string;
  turnId: string;
}

interface TerminalInteractionParams {
  itemId?: string;
  command?: string;
  cwd?: string;
  prompt?: string;
  text?: string;
  isSecret?: boolean;
  [key: string]: unknown;
}

type ThreadItem =
  | CommandExecutionItem
  | FileChangeItem
  | AgentMessageItem
  | ReasoningItem
  | McpToolCallItem
  | DynamicToolCallItem
  | ImageGenerationItem
  | (ThreadItemBase & Record<string, unknown>);

// =============================================================================
// Session Options
// =============================================================================

export interface CodexAppServerSessionOptions {
  cwd: string;
  model?: string;
  /** Initial runtime mode (defaults to "approval-required") */
  runtimeMode?: ProviderRuntimeMode;
  resumeSessionId?: string;
  /**
   * Fork this thread into a new one on first send (aside chats) via
   * `thread/fork`; `cursor` is the last completed turn id (`lastTurnId`).
   */
  forkFrom?: { sessionId: string; cursor?: string };
  /** Read-only side thread: read-only sandbox, never asks for approval. */
  readOnly?: boolean;
  logger: CoreConfig["logger"];
  processTimeout?: number;
  spawnProcess?: SpawnFn;
  codexPath?: string;
  modelOptions?: ProviderModelOptions;
  bootstrapContext?: ProviderSessionBootstrap;
  /**
   * Codex home (`CODEX_HOME`) this chat is bound to — the login it runs and
   * resumes under, and where its rollout is written. Absent = inherit the
   * server env unchanged.
   */
  codexHome?: string;
  /** Relay's MCP endpoint and this chat's token (see `ProviderSessionOptions.relayMcp`). */
  relayMcp?: RelayMcpEndpoint;
  /** Directories outside `cwd` the sandbox may write to (the chat's Workstream folder). */
  additionalDirectories?: string[];
}

/**
 * `codex app-server` argv for one session. Relay's MCP server is attached with
 * `-c` config overrides (layered over the user's own `config.toml`); the token
 * stays out of argv — Codex reads it from `RELAY_MCP_TOKEN` in the env.
 */
export function buildCodexAppServerArgs(
  relayMcp?: RelayMcpEndpoint,
  additionalDirectories?: string[],
): string[] {
  const args = ["app-server", "--listen", "stdio://"];
  // Extra writable roots for the workspace-write sandbox (the chat's Workstream
  // folder). Set as a config override, not a per-turn `sandboxPolicy`: a full
  // policy would also replace the user's own network and tmp settings. It does
  // replace a `writable_roots` list from the user's config for this session.
  if (additionalDirectories?.length) {
    args.push(
      "-c",
      `sandbox_workspace_write.writable_roots=${JSON.stringify(additionalDirectories)}`,
    );
  }
  if (relayMcp) {
    const key = `mcp_servers.${RELAY_MCP_SERVER_NAME}`;
    args.push(
      "-c",
      `${key}.url=${JSON.stringify(relayMcp.url)}`,
      "-c",
      `${key}.bearer_token_env_var=${JSON.stringify(RELAY_MCP_TOKEN_ENV)}`,
      // Codex's 60s default would cut off `delegate_task` in wait mode.
      "-c",
      `${key}.tool_timeout_sec=${RELAY_MCP_TOOL_TIMEOUT_MS / 1000}`,
    );
  }
  return args;
}

/** Append Relay's orchestration guidance to the session's developer instructions. */
export function withRelayOrchestrationInstructions(
  developerInstructions: string | undefined,
  relayMcp: RelayMcpEndpoint | undefined,
): string | undefined {
  if (!relayMcp) return developerInstructions;
  return [developerInstructions, RELAY_ORCHESTRATION_INSTRUCTIONS]
    .filter((value): value is string => !!value?.trim())
    .join("\n\n");
}

export interface CodexProviderGlobalStateSnapshotOptions {
  cwd: string;
  logger: CoreConfig["logger"];
  processTimeout?: number;
  spawnProcess?: SpawnFn;
  codexPath?: string;
  /** Codex home (`CODEX_HOME`) to read the state of. Absent = inherit the server env. */
  codexHome?: string;
  /** Only read rate limits (the poller's cheap path); skip MCP, apps and account. */
  rateLimitsOnly?: boolean;
}

// =============================================================================
// Helpers
// =============================================================================

function trackFileChange(
  files: Map<string, FileChange>,
  root: string,
  path: string,
  type: "added" | "edited",
): void {
  if (!isPathWithinWorkspace(root, path)) return;
  const existing = files.get(path);
  if (existing) {
    existing.editCount++;
    if (existing.type !== "added") existing.type = type;
    return;
  }
  files.set(path, { path, editCount: 1, type });
}

function getString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function getNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return strings.length > 0 ? strings : undefined;
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  const lines = diff.split("\n");
  const looksLikePatch = lines.some(
    (line) =>
      line.startsWith("@@") ||
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("+") ||
      line.startsWith("-"),
  );
  if (!looksLikePatch) {
    const additions = diff.length === 0 ? 0 : lines.filter((line) => line.length > 0).length;
    return { additions, deletions: 0 };
  }
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Pull a file path out of `view_image` tool arguments, which may be an object or a JSON string. */
function extractViewImagePath(args: unknown): string | undefined {
  if (!args) return undefined;
  let parsed: unknown = args;
  if (typeof args === "string") {
    try {
      parsed = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (parsed && typeof parsed === "object") {
    const path = (parsed as Record<string, unknown>).path;
    if (typeof path === "string" && path.trim()) return path;
    const filePath = (parsed as Record<string, unknown>).file_path;
    if (typeof filePath === "string" && filePath.trim()) return filePath;
  }
  return undefined;
}

/**
 * Pull the on-disk path of a generated image out of an `imageGeneration` item.
 * Codex writes the PNG to `~/.codex/generated_images/...` and reports its path;
 * field naming varies, so check the known variants defensively.
 */
function extractGeneratedImagePath(item: ThreadItem): string | undefined {
  const rec = item as Record<string, unknown>;
  for (const value of [rec.saved_path, rec.savedPath, rec.path]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function extractAddedFileContent(diff: string): string {
  const lines = diff.split("\n");
  const hasPatchMarkers = lines.some(
    (line) => line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@"),
  );
  if (!hasPatchMarkers && lines.every((line) => !line.startsWith("+") && !line.startsWith("-"))) {
    return diff;
  }
  return diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
}

function buildRequestDescription(params: Record<string, unknown>): string | undefined {
  return (
    getString(params.reason) ??
    getString(params.prompt) ??
    getString(params.command) ??
    getString(params.description)
  );
}

function buildProviderNotice(
  level: ProviderNotice["level"],
  scope: ProviderNotice["scope"],
  source: string,
  params: Record<string, unknown>,
): ProviderNotice | null {
  const message =
    getString(params.message) ??
    getString((params.warning as Record<string, unknown> | undefined)?.message) ??
    getString((params.notice as Record<string, unknown> | undefined)?.message);
  if (!message) return null;
  return {
    level,
    scope,
    source,
    code:
      getString(params.code) ??
      getString((params.warning as Record<string, unknown> | undefined)?.code) ??
      getString((params.notice as Record<string, unknown> | undefined)?.code),
    message,
    detail:
      getString(params.detail) ??
      getString((params.warning as Record<string, unknown> | undefined)?.detail) ??
      getString((params.notice as Record<string, unknown> | undefined)?.detail),
  };
}

function buildMcpServerStatusList(value: unknown): ProviderMcpServerStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const servers: ProviderMcpServerStatus[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const name = getString(row.name) ?? getString(row.server);
    if (!name) continue;
    const tools = Array.isArray(row.tools) ? row.tools.length : undefined;
    const status = getString(row.status);
    const authStatus = getString(row.authStatus) ?? getString(row.auth_status);
    const connected =
      typeof row.connected === "boolean"
        ? row.connected
        : asRecord(row.serverInfo ?? row.server_info)
          ? true
          : undefined;
    let connectionState = normalizeMcpConnectionState(status, authStatus, connected);
    if (
      connectionState === "unknown" &&
      connected !== true &&
      authStatus
        ?.toLowerCase()
        .replace(/[^a-z]/g, "")
        .includes("oauth")
    ) {
      connectionState = "needs_auth";
    }
    servers.push({
      id: mcpServerId("codex", name),
      name,
      provider: "codex",
      scope: "global",
      source: "provider",
      configured: true,
      connectionState,
      authentication: normalizeMcpAuthentication(authStatus, connectionState),
      tools: Array.isArray(row.tools)
        ? row.tools.flatMap((tool) => {
            if (typeof tool === "string" && tool.trim()) return [{ name: tool.trim() }];
            const record = asRecord(tool);
            const toolName = getString(record?.name);
            return toolName
              ? [{ name: toolName, description: getString(record?.description) }]
              : [];
          })
        : undefined,
      status,
      authStatus,
      connected,
      toolCount: tools,
      detail: getString(row.detail) ?? getString(row.message),
    });
  }
  return servers;
}

function normalizeMcpServerStatusSnapshot(value: unknown): ProviderMcpServerStatus[] | undefined {
  const payload = asRecord(value);
  return buildMcpServerStatusList(payload?.data ?? payload?.servers ?? payload?.items ?? value);
}

function buildAccountStatus(params: Record<string, unknown>): ProviderAccountStatus | undefined {
  const account = getRecord(params.account) ?? params;
  const rateLimits =
    buildAccountRateLimits(account) ??
    normalizeCodexRateLimitsSnapshot(params) ??
    normalizeCodexRateLimitsSnapshot(account);
  const result: ProviderAccountStatus = {
    plan: getString(account.plan) ?? getString(account.planType),
    label: getString(account.label) ?? getString(account.name),
    email: getString(account.email),
    status: getString(account.status),
    rateLimits,
  };
  return result.plan || result.label || result.email || result.status || result.rateLimits
    ? result
    : undefined;
}

function buildDiffStatus(params: Record<string, unknown>): ProviderDiffStatus | undefined {
  const changedFiles =
    typeof params.changedFiles === "number"
      ? params.changedFiles
      : typeof params.changed_files === "number"
        ? params.changed_files
        : undefined;
  const result: ProviderDiffStatus = {
    status: getString(params.status),
    changedFiles,
    summary:
      getString(params.summary) ??
      (typeof changedFiles === "number"
        ? `${changedFiles} file${changedFiles === 1 ? "" : "s"} changed`
        : undefined),
  };
  return result.status || result.summary || typeof result.changedFiles === "number"
    ? result
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function normalizeCodexAccountSnapshot(result: unknown): ProviderAccountStatus | undefined {
  const payload = asRecord(result);
  const account = asRecord(payload?.account);
  const accountType = getString(account?.type);
  const planType = getString(account?.planType);
  const email = getString(account?.email);
  const requiresOpenaiAuth =
    typeof payload?.requiresOpenaiAuth === "boolean" ? payload.requiresOpenaiAuth : false;

  const status =
    getString(payload?.status) ??
    (requiresOpenaiAuth ? "auth_required" : accountType === "apiKey" ? "api_key" : undefined);

  const label =
    getString(payload?.label) ??
    (accountType === "chatgpt"
      ? "ChatGPT account"
      : accountType === "apiKey"
        ? "API key"
        : undefined);

  const normalized: ProviderAccountStatus = {
    plan: planType,
    label,
    email,
    status,
  };

  return normalized.plan || normalized.label || normalized.email || normalized.status
    ? normalized
    : undefined;
}

function normalizeCodexRateLimitsSnapshot(
  result: unknown,
): ProviderAccountStatus["rateLimits"] | undefined {
  const payload = asRecord(result);
  const primary = payload?.rateLimits ?? payload?.rate_limits;
  const byLimitId =
    asRecord(payload?.rateLimitsByLimitId) ?? asRecord(payload?.rate_limits_by_limit_id);
  const snapshots: unknown[] = [];
  if (primary) snapshots.push(primary);
  if (byLimitId) {
    for (const value of Object.values(byLimitId)) {
      if (value) snapshots.push(value);
    }
  }

  const seen = new Set<string>();
  const limits: NonNullable<ProviderAccountStatus["rateLimits"]> = [];
  for (const snapshotValue of snapshots) {
    const snapshot = asRecord(snapshotValue);
    if (!snapshot) continue;
    const primaryWindow = asRecord(snapshot.primary);
    const secondaryWindow = asRecord(snapshot.secondary);
    const name =
      getString(snapshot.limitName) ??
      getString(snapshot.limit_name) ??
      getString(snapshot.limitId) ??
      getString(snapshot.limit_id);
    const scope = getString(snapshot.limitId) ?? getString(snapshot.limit_id);
    const dedupeKey = `${scope ?? ""}|${name ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const windows: NonNullable<ProviderRateLimitStatus["windows"]> = [];
    if (primaryWindow) {
      const usedPercent =
        getNumber(primaryWindow.usedPercent) ?? getNumber(primaryWindow.used_percent);
      windows.push({
        label: "Primary",
        usedPercent,
        remaining:
          typeof usedPercent === "number" ? Math.max(0, Math.round(100 - usedPercent)) : undefined,
        windowMinutes:
          getNumber(primaryWindow.windowMinutes) ??
          getNumber(primaryWindow.window_minutes) ??
          getNumber(primaryWindow.windowDurationMins) ??
          getNumber(primaryWindow.window_duration_mins),
        resetAt:
          typeof (getNumber(primaryWindow.resetsAt) ?? getNumber(primaryWindow.resets_at)) ===
          "number"
            ? new Date(
                (getNumber(primaryWindow.resetsAt) ?? getNumber(primaryWindow.resets_at) ?? 0) *
                  1000,
              ).toISOString()
            : undefined,
      });
    }
    if (secondaryWindow) {
      const usedPercent =
        getNumber(secondaryWindow.usedPercent) ?? getNumber(secondaryWindow.used_percent);
      windows.push({
        label: "Secondary",
        usedPercent,
        remaining:
          typeof usedPercent === "number" ? Math.max(0, Math.round(100 - usedPercent)) : undefined,
        windowMinutes:
          getNumber(secondaryWindow.windowMinutes) ??
          getNumber(secondaryWindow.window_minutes) ??
          getNumber(secondaryWindow.windowDurationMins) ??
          getNumber(secondaryWindow.window_duration_mins),
        resetAt:
          typeof (getNumber(secondaryWindow.resetsAt) ?? getNumber(secondaryWindow.resets_at)) ===
          "number"
            ? new Date(
                (getNumber(secondaryWindow.resetsAt) ?? getNumber(secondaryWindow.resets_at) ?? 0) *
                  1000,
              ).toISOString()
            : undefined,
      });
    }
    limits.push({
      name,
      scope,
      plan: getString(snapshot.planType) ?? getString(snapshot.plan_type),
      windows: windows.length ? windows : undefined,
    });
  }

  return limits.length ? limits : undefined;
}

function buildAccountRateLimits(
  account: Record<string, unknown>,
): ProviderAccountStatus["rateLimits"] | undefined {
  const rawRateLimits = account.rateLimits ?? account.rate_limits;
  if (!Array.isArray(rawRateLimits)) return undefined;

  const rateLimits: NonNullable<ProviderAccountStatus["rateLimits"]> = [];
  for (const entry of rawRateLimits) {
    const row = getRecord(entry);
    if (!row) continue;
    const explicitWindows = Array.isArray(row.windows)
      ? row.windows
          .map((window) => buildRateLimitWindow(getRecord(window)))
          .filter((window): window is NonNullable<ProviderRateLimitStatus["windows"]>[number] =>
            Boolean(window),
          )
      : undefined;
    const snapshotWindows = buildSnapshotWindows(row);
    const singleWindow = buildRateLimitWindow(row);
    const windows = explicitWindows?.length
      ? explicitWindows
      : snapshotWindows?.length
        ? snapshotWindows
        : singleWindow
          ? [singleWindow]
          : undefined;
    rateLimits.push({
      name: getString(row.name),
      scope: getString(row.scope),
      plan: getString(row.plan) ?? getString(row.planType) ?? getString(row.plan_type),
      windows,
    });
  }
  return rateLimits.length ? rateLimits : undefined;
}

function buildSnapshotWindows(
  snapshot: Record<string, unknown>,
): NonNullable<ProviderRateLimitStatus["windows"]> | undefined {
  const windows: NonNullable<ProviderRateLimitStatus["windows"]> = [];
  const primary = buildRateLimitWindow(getRecord(snapshot.primary), "Primary");
  if (primary) windows.push(primary);
  const secondary = buildRateLimitWindow(getRecord(snapshot.secondary), "Secondary");
  if (secondary) windows.push(secondary);
  return windows.length ? windows : undefined;
}

function buildRateLimitWindow(
  row: Record<string, unknown> | undefined,
  defaultLabel?: string,
): NonNullable<ProviderRateLimitStatus["windows"]>[number] | undefined {
  if (!row) return undefined;
  const usedPercent = getNumber(row.usedPercent) ?? getNumber(row.used_percent);
  const limit = getNumber(row.limit);
  const remaining = getNumber(row.remaining);
  const windowMinutes =
    getNumber(row.windowMinutes) ??
    getNumber(row.window_minutes) ??
    getNumber(row.windowDurationMins) ??
    getNumber(row.window_duration_mins);
  const resetAtEpoch = getNumber(row.resetsAt) ?? getNumber(row.resets_at);
  const resetAt = getString(row.resetAt) ?? getString(row.reset_at);
  const window = {
    label: getString(row.label) ?? defaultLabel,
    limit,
    remaining,
    usedPercent,
    windowMinutes,
    resetAt:
      resetAt ??
      (typeof resetAtEpoch === "number" ? new Date(resetAtEpoch * 1000).toISOString() : undefined),
  };
  return window.label ||
    window.limit !== undefined ||
    window.remaining !== undefined ||
    window.usedPercent !== undefined ||
    window.windowMinutes !== undefined ||
    window.resetAt !== undefined
    ? window
    : undefined;
}

/**
 * Raw skill entries from a `skills/list` result for `cwd`, shared by the live
 * snapshot and the catalog. Reads the bucket for `cwd` (or the only bucket,
 * since Codex may report the path in a normalized form), else a top-level
 * `skills` array. `[]` = a well-formed empty answer; `undefined` = a payload
 * Relay doesn't recognize (no knowledge, not "no skills").
 */
function extractCodexSkillEntries(result: unknown, cwd: string): unknown[] | undefined {
  const payload = asRecord(result);
  if (Array.isArray(payload?.data)) {
    const buckets = payload.data;
    const bucket = asRecord(
      buckets.find((value) => asRecord(value)?.cwd === cwd) ??
        (buckets.length === 1 ? buckets[0] : undefined),
    );
    if (Array.isArray(bucket?.skills)) return bucket.skills;
    if (Array.isArray(payload.skills)) return payload.skills;
    return [];
  }
  if (Array.isArray(payload?.skills)) return payload.skills;
  return undefined;
}

export function normalizeCodexSkillsSnapshot(
  result: unknown,
  cwd: string,
): ProviderSkill[] | undefined {
  const rawSkills = extractCodexSkillEntries(result, cwd);
  if (!rawSkills) return undefined;

  const skills = rawSkills.flatMap((value) => {
    const skill = asRecord(value);
    if (!skill) return [];
    const iface = asRecord(skill.interface);
    const name = getString(skill.name);
    if (!name) return [];

    return [
      {
        name,
        ...(getString(iface?.displayName) ? { displayName: getString(iface?.displayName) } : {}),
        ...(getString(skill.description) ? { description: getString(skill.description) } : {}),
        ...((getString(skill.shortDescription) ?? getString(iface?.shortDescription))
          ? {
              shortDescription:
                getString(skill.shortDescription) ?? getString(iface?.shortDescription),
            }
          : {}),
        enabled: typeof skill.enabled === "boolean" ? skill.enabled : true,
        ...(getString(skill.scope) ? { scope: getString(skill.scope) } : {}),
        ...(getString(skill.path) ? { path: getString(skill.path) } : {}),
        ...(getString(skill.pluginId) ? { pluginId: getString(skill.pluginId) } : {}),
        invocationPrefix: "$",
      } satisfies ProviderSkill,
    ];
  });

  // A well-formed answer with no skills is a real (empty) list that must
  // replace a stale one; only an unrecognized payload means "no knowledge".
  return skills;
}

// =============================================================================
// CodexAppServerSession
// =============================================================================

export class CodexAppServerSession extends EventEmitter implements ProviderSession {
  private process: ChildProcess | null = null;
  private readonly logger: CoreConfig["logger"];
  private readonly cwd: string;
  private readonly processTimeout: number;
  private readonly spawnProcess: SpawnFn;
  private readonly codexPath: string;

  private _isProcessing = false;
  private _pendingMessage: string | null = null;
  private _planDeltaBuffer = "";
  private _lastEmittedPlan = "";
  private _sessionId: string | undefined;
  private _transcriptPath: string | undefined;
  private _preferredModel: string | null;
  private _runtimeMode: ProviderRuntimeMode;
  private _modelOptions: ProviderModelOptions;
  readonly bootstrapContext?: ProviderSessionBootstrap;
  private readonly relayMcp?: RelayMcpEndpoint;
  private readonly additionalDirectories?: string[];
  private _stats: SessionStats = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };

  private readonly fileMap = new Map<string, FileChange>();
  private readonly pendingRpcResponses = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  /** Pending user-action requests from the server, keyed by stringified request id. */
  private readonly pendingRequests = new Map<
    string,
    {
      kind: "approval" | "user_input" | "terminal_input";
      method: string;
      params: Record<string, unknown> | RequestUserInputParams | TerminalInteractionParams;
      rpcId?: number | string;
    }
  >();

  private nextRpcId = 1;
  private lineBuffer = "";
  private stderrBuffer = "";
  private initialized = false;
  private _currentTurnId: string | null = null;
  /** Root turn id of the last completed turn — `getForkCursor()`. */
  private _lastCompletedTurnId: string | undefined;
  /** Pending `thread/fork` source; cleared once the fork has a thread id. */
  private _forkFrom: { sessionId: string; cursor?: string } | undefined;
  /** Aside session: read-only sandbox, no approvals. */
  private readOnly = false;
  private _lastCompactionTurnId: string | null = null;
  private timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  private readonly proposedPlanParser = new ProposedPlanStreamParser();
  private readonly directiveFilter = new CodexDirectiveStreamFilter();

  // ---------------------------------------------------------------------------
  // Multi-agent (collaboration) state. `_sessionId` is the root thread; every
  // other thread id must be a known child before its notifications are used.
  // ---------------------------------------------------------------------------
  /** Child thread id → last known agent state (sparse; only what Codex told us). */
  private readonly knownAgents = new Map<string, AgentInfo>();
  /** Agent path (`/root/<name>`) → child thread id, for resolving report authors. */
  private readonly agentPaths = new Map<string, string>();
  /** Per-thread streamed text (`<threadId>:<itemId>`), flushed on the child's item/turn completion. */
  private readonly childTextBuffers = new Map<string, string>();
  /** Collaboration call ids whose tool_use was already emitted (item/started vs item/completed). */
  private readonly collabToolUseIds = new Set<string>();
  /** Child agent whose items are currently being converted (stamped onto emitted activities). */
  private _activityAgentId: string | undefined;
  /**
   * True while a `thread/start` / `thread/resume` RPC is in flight. During that
   * window a `thread/started` announcing a different id than the seeded
   * `_sessionId` is the (re-keyed) root, not a child.
   */
  private _rootThreadRpcPending = false;

  // Track whether we initiated close, to suppress spurious exit events
  private _closingIntentionally = false;

  /** Codex home every spawn of this session is pinned to (undefined = inherited env). */
  private readonly codexHome: string | undefined;

  constructor(options: CodexAppServerSessionOptions) {
    super();
    this.logger = options.logger;
    this.cwd = options.cwd;
    this.processTimeout = options.processTimeout ?? 0;
    this.spawnProcess = options.spawnProcess ?? spawn;

    const resolved = options.codexPath ?? findCodexBinary();
    if (!resolved) {
      throw new Error(
        "Codex CLI not found. Install it with: npm install -g @openai/codex" +
          "\nSee https://github.com/openai/codex for details.",
      );
    }
    this.codexPath = resolved;
    this.codexHome = options.codexHome;

    this._sessionId = options.resumeSessionId;
    this._forkFrom = options.resumeSessionId ? undefined : options.forkFrom;
    this.readOnly = !!options.readOnly;
    this._preferredModel = options.model ?? null;
    this._runtimeMode = options.runtimeMode ?? "approval-required";
    this._modelOptions = options.modelOptions ?? {};
    this.bootstrapContext = options.bootstrapContext;
    this.relayMcp = options.relayMcp;
    // A read-only aside gets no extra writable directory.
    this.additionalDirectories = options.readOnly ? undefined : options.additionalDirectories;
    if (this._preferredModel) {
      this._stats.model = this._preferredModel;
    }
  }

  // ===========================================================================
  // ProviderSession interface
  // ===========================================================================

  get isProcessing(): boolean {
    return this._isProcessing;
  }

  get provider(): "codex" {
    return "codex";
  }

  get pid(): number | undefined {
    return this.process?.pid;
  }

  get stats(): SessionStats {
    return { ...this._stats };
  }

  getForkCursor(): string | undefined {
    return this._lastCompletedTurnId;
  }

  getRuntimeBinding(): ProviderRuntimeBinding {
    return {
      provider: "codex",
      providerSessionId: this._sessionId,
      resumeCursor: this._sessionId ? { sessionId: this._sessionId } : undefined,
      transcriptPath: this._transcriptPath,
      runtimePayload: {
        cwd: this.cwd,
        model: this._preferredModel ?? undefined,
        sessionContext: this.bootstrapContext ? { bootstrap: this.bootstrapContext } : undefined,
      },
      runtimeMode: this._runtimeMode,
    };
  }

  send(message: string): void {
    if (this._isProcessing) {
      this._pendingMessage = message;
      return;
    }

    this._isProcessing = true;
    this._planDeltaBuffer = "";
    this.resetTimeout();

    if (!this.process || !this.initialized) {
      this.spawnAndInit(message);
    } else {
      this.startTurn(message);
    }
  }

  interrupt(): void {
    if (!this._currentTurnId || !this._sessionId) return;
    this.logger.info("[CodexAppServer] Interrupting turn...");
    this.sendRpc("turn/interrupt", {
      threadId: this._sessionId,
      turnId: this._currentTurnId,
    }).catch((err) => {
      this.logger.warn(`[CodexAppServer] Interrupt failed: ${err}`);
    });
  }

  compactThread(): void {
    if (!this._sessionId) {
      this.emit("providerError", "Cannot compact before the Codex thread has started.");
      return;
    }
    if (this._isProcessing) {
      this.emit("providerError", "Cannot compact while another Codex turn is still running.");
      return;
    }

    this._isProcessing = true;
    this._planDeltaBuffer = "";
    this.resetTimeout();
    if (!this.hasWritableTransport() || !this.initialized) {
      this.spawnAndCompact();
      return;
    }

    this.startCompaction();
  }

  close(): Promise<void> {
    this.clearTimeout();
    this._closingIntentionally = true;
    const child = this.process;
    this._isProcessing = false;
    this._pendingMessage = null;
    this._planDeltaBuffer = "";
    this.initialized = false;
    // Reject any pending RPC calls
    for (const [, pending] of this.pendingRpcResponses) {
      pending.reject(new Error("Session closed"));
    }
    this.pendingRpcResponses.clear();
    this.pendingRequests.clear();
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener("exit", onExit);
        child.removeListener("error", onExit);
        if (this.process === child) {
          this.process = null;
        }
        resolve();
      };
      const onExit = () => finish();
      const timer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGKILL");
        }
        finish();
      }, 2000);
      timer.unref?.();
      child.once("exit", onExit);
      child.once("error", onExit);
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
      } else {
        finish();
      }
    });
  }

  addAllowedTool(_tool: string): void {
    // App-server uses requestApproval flow — individual tool allow-listing
    // is handled by responding to specific approval requests. We keep track
    // of approved tools via the pendingRequests map + respondToRequest.
  }

  setModel(model: string | null): void {
    this._preferredModel = model;
    this._stats.model = model ?? undefined;
    this.emit("stats", { ...this._stats });
  }

  setModelOptions(modelOptions: ProviderModelOptions): void {
    this._modelOptions = { ...this._modelOptions, ...modelOptions };
  }

  setRuntimeMode(mode: ProviderRuntimeMode): void {
    if (this.readOnly) return;
    if (
      mode !== "approval-required" &&
      mode !== "full-access" &&
      mode !== "plan" &&
      mode !== "writes-only"
    ) {
      this.logger.warn(`[CodexAppServer] Unknown runtime mode: ${mode}`);
      return;
    }
    this._runtimeMode = mode;
    // When switching to full-access, auto-accept any pending approval prompts
    // so the session doesn't stay blocked. Plan mode is handled at turn boundaries.
    if (mode === "full-access") {
      for (const [requestId, pending] of this.pendingRequests) {
        if (pending.kind !== "approval") continue;
        this.pendingRequests.delete(requestId);
        if (pending.rpcId !== undefined) {
          this.sendRpcResponse(pending.rpcId, { decision: "accept" });
        }
      }
    }
  }

  respondToRequest(
    requestId: string,
    decision: "accept" | "decline",
    response?: ProviderRequestResponse,
  ): boolean {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return false;

    this.pendingRequests.delete(requestId);

    if (pending.kind === "user_input") {
      const answers = decision === "accept" ? { ...(response?.answers ?? {}) } : {};
      const authored = decision === "accept" ? response?.text?.trim() : undefined;
      if (Object.keys(answers).length === 0 && authored) {
        const questions = Array.isArray((pending.params as RequestUserInputParams).questions)
          ? (pending.params as RequestUserInputParams).questions
          : [];
        const firstQuestionId = questions.find((question) => typeof question.id === "string")?.id;
        if (firstQuestionId) answers[firstQuestionId] = { answers: [authored] };
      }
      const hasAnswers = Object.keys(answers).length > 0;
      if (pending.rpcId !== undefined) {
        this.sendRpcResponse(pending.rpcId, { answers });
      }
      this.emit("activity", {
        type: "activity",
        activity: "tool_result",
        tool: "AskUserQuestion",
        description: "Tool completed",
        resolution: hasAnswers ? "approved" : "dismissed",
        input: {
          requestId,
        },
      } as ActivityMessage);
      return true;
    }

    if (pending.kind === "terminal_input") {
      const text = decision === "accept" ? (response?.text?.trim() ?? "") : "";
      if (pending.rpcId !== undefined) {
        this.sendRpcResponse(pending.rpcId, { text });
      } else if (decision === "accept" && text) {
        const itemId = getString((pending.params as TerminalInteractionParams).itemId);
        this.emit("activity", {
          type: "activity",
          activity: "tool_result",
          tool: "Bash",
          description: "Terminal input sent",
          detail: text,
          input: {
            requestId,
            itemId,
            text,
          },
        } as ActivityMessage);
      }
      return true;
    }

    const responseResult = { decision: decision === "accept" ? "accept" : "decline" };
    if (pending.rpcId !== undefined) {
      this.sendRpcResponse(pending.rpcId, responseResult);
    }
    return true;
  }

  // ===========================================================================
  // Process lifecycle
  // ===========================================================================

  /** Session spawn env: the account's Codex home plus Relay's MCP token when attached. */
  private sessionSpawnEnv(): NodeJS.ProcessEnv {
    const env = buildCodexSpawnEnv(this.codexHome);
    return this.relayMcp ? { ...env, [RELAY_MCP_TOKEN_ENV]: this.relayMcp.token } : env;
  }

  private spawnAndInit(firstMessage: string): void {
    this._closingIntentionally = false;
    this.process = this.spawnProcess(
      this.codexPath,
      buildCodexAppServerArgs(this.relayMcp, this.additionalDirectories),
      {
        cwd: this.cwd,
        env: this.sessionSpawnEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    this.wireStdout(this.process.stdout);
    this.wireStderr(this.process.stderr);
    this.wireLifecycle(this.process);

    // Initialize, then start/resume thread, then start first turn
    this.initializeAndStartThread(firstMessage).catch((err) => {
      this.logger.error(`[CodexAppServer] Init failed: ${err}`);
      this.finishTurn();
      this.emitExit(1, String(err));
    });
  }

  private spawnAndCompact(): void {
    this._closingIntentionally = false;
    this.process = this.spawnProcess(
      this.codexPath,
      buildCodexAppServerArgs(this.relayMcp, this.additionalDirectories),
      {
        cwd: this.cwd,
        env: this.sessionSpawnEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    this.wireStdout(this.process.stdout);
    this.wireStderr(this.process.stderr);
    this.wireLifecycle(this.process);

    this.initializeAndCompactThread().catch((err) => {
      this.logger.error(`[CodexAppServer] Compact init failed: ${err}`);
      this.clearTimeout();
      this._isProcessing = false;
      this.emit("providerError", `Failed to compact context: ${err}`);
      this.emitExit(1, String(err));
    });
  }

  private async initializeAndStartThread(message: string): Promise<void> {
    // Step 1: Initialize
    await this.sendRpc("initialize", {
      clientInfo: { name: RELAY_CODEX_ORIGINATOR, version: "0.0.0" },
      capabilities: { experimentalApi: true },
    });
    this.initialized = true;

    // Send "initialized" notification
    this.sendNotification("initialized");

    // Step 2: Start or resume thread
    if (this._sessionId) {
      this.logger.info(`[CodexAppServer] Resuming thread ${this._sessionId}`);
      const result = await this.sendRootThreadRpc("thread/resume", {
        threadId: this._sessionId,
        model: this._preferredModel ?? undefined,
        cwd: this.cwd,
        approvalPolicy: this.resolveApprovalPolicy(),
        sandbox: this.resolveSandboxMode(),
        persistExtendedHistory: true,
        ...this.resolveCodexModelParams(),
      });
      this.emitSessionInitEvent(result);
    } else if (this._forkFrom) {
      const forkFrom = this._forkFrom;
      this.logger.info(`[CodexAppServer] Forking thread ${forkFrom.sessionId}`);
      const result = await this.sendRootThreadRpc("thread/fork", {
        threadId: forkFrom.sessionId,
        lastTurnId: forkFrom.cursor ?? undefined,
        model: this._preferredModel ?? undefined,
        cwd: this.cwd,
        developerInstructions: this.bootstrapContext?.developerInstructions ?? undefined,
        approvalPolicy: this.resolveApprovalPolicy(),
        sandbox: this.resolveSandboxMode(),
        excludeTurns: true,
        ...this.resolveCodexModelParams(),
      });
      if (result?.thread?.id) this._forkFrom = undefined;
      this.emitSessionInitEvent(result);
    } else {
      const result = await this.sendRootThreadRpc("thread/start", {
        model: this._preferredModel ?? undefined,
        cwd: this.cwd,
        baseInstructions: this.bootstrapContext?.baseInstructions ?? undefined,
        // Resumes keep the instructions Codex persisted with the thread; only a
        // new thread carries the orchestration guidance (the MCP server's own
        // `initialize` instructions still reach resumed sessions).
        developerInstructions: withRelayOrchestrationInstructions(
          this.bootstrapContext?.developerInstructions ?? undefined,
          this.relayMcp,
        ),
        approvalPolicy: this.resolveApprovalPolicy(),
        sandbox: this.resolveSandboxMode(),
        experimentalRawEvents: false,
        persistExtendedHistory: true,
        ...this.resolveCodexModelParams(),
      });
      this.emitSessionInitEvent(result);
    }

    this.requestStartupSnapshots();

    // Step 3: Start first turn
    this.startTurn(message);
  }

  private async initializeAndCompactThread(): Promise<void> {
    await this.sendRpc("initialize", {
      clientInfo: { name: RELAY_CODEX_ORIGINATOR, version: "0.0.0" },
      capabilities: { experimentalApi: true },
    });
    this.initialized = true;

    this.sendNotification("initialized");

    if (this._sessionId) {
      this.logger.info(`[CodexAppServer] Resuming thread ${this._sessionId} for compaction`);
      await this.sendRootThreadRpc("thread/resume", {
        threadId: this._sessionId,
        model: this._preferredModel ?? undefined,
        cwd: this.cwd,
        approvalPolicy: this.resolveApprovalPolicy(),
        sandbox: this.resolveSandboxMode(),
        persistExtendedHistory: true,
        ...this.resolveCodexModelParams(),
      });
    }

    this.requestStartupSnapshots();

    this.startCompaction();
  }

  /**
   * `thread/start` / `thread/resume` with the in-flight flag set, so a
   * `thread/started` notification that lands before the response can re-key
   * the root (a resumed thread may come back under a new id). The response
   * remains authoritative for the final id/path.
   */
  private async sendRootThreadRpc(
    method: "thread/start" | "thread/resume" | "thread/fork",
    params: Record<string, unknown>,
  ): Promise<{ thread?: ThreadInfo }> {
    this._rootThreadRpcPending = true;
    try {
      const result = (await this.sendRpc(method, params)) as { thread?: ThreadInfo };
      if (result?.thread?.id) this._sessionId = result.thread.id;
      if (result?.thread?.path) this._transcriptPath = result.thread.path;
      return result;
    } finally {
      this._rootThreadRpcPending = false;
    }
  }

  private requestStartupSnapshots(): void {
    void this.sendRpc("mcpServerStatus/list", {})
      .then((result) => {
        const mcpServers = withoutRelayMcpServer(normalizeMcpServerStatusSnapshot(result));
        if (!mcpServers) return;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: { mcpServers },
        } as SystemEventMessage);
      })
      .catch((err) => {
        this.logger.debug(`[CodexAppServer] mcpServerStatus/list snapshot unavailable: ${err}`);
      });

    void this.sendRpc("app/list", {})
      .then((result) => {
        const payload = asRecord(result);
        const apps = getStringArray(payload?.apps ?? payload?.items ?? result);
        if (!apps?.length) return;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: { apps },
        } as SystemEventMessage);
      })
      .catch((err) => {
        this.logger.debug(`[CodexAppServer] app/list snapshot unavailable: ${err}`);
      });

    void this.sendRpc("skills/list", { cwds: [this.cwd] })
      .then((result) => {
        const skills = normalizeCodexSkillsSnapshot(result, this.cwd);
        if (!skills) return;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: { skills },
        } as SystemEventMessage);
      })
      .catch((err) => {
        this.logger.debug(`[CodexAppServer] skills/list snapshot unavailable: ${err}`);
      });

    void this.sendRpc("account/read", { refreshToken: false })
      .then((result) => {
        const account = normalizeCodexAccountSnapshot(result);
        if (account) {
          this.emit("systemEvent", {
            type: "system_event",
            event: "provider_status",
            payload: { account },
          } as SystemEventMessage);
        }
      })
      .catch((err) => {
        this.logger.debug(`[CodexAppServer] account/read snapshot unavailable: ${err}`);
      });

    void this.sendRpc("account/rateLimits/read", undefined)
      .then((result) => {
        const rateLimits = normalizeCodexRateLimitsSnapshot(result);
        if (!rateLimits?.length) return;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          // A full read: replaces the account's windows (see rateLimitsFetchedAt).
          payload: {
            account: {
              rateLimits,
              rateLimitsFetchedAt: Date.now(),
            },
          },
        } as SystemEventMessage);
      })
      .catch((err) => {
        this.logger.debug(`[CodexAppServer] account/rateLimits/read snapshot unavailable: ${err}`);
      });
  }

  private startTurn(message: string): void {
    if (!this._sessionId) {
      this.logger.error("[CodexAppServer] No thread ID, can't start turn");
      this.finishTurn();
      return;
    }

    this.sendRpc("turn/start", {
      threadId: this._sessionId,
      input: [{ type: "text", text: message, text_elements: [] }],
      model: this._preferredModel ?? undefined,
      approvalPolicy: this.resolveApprovalPolicy(),
      collaborationMode: {
        mode: this._runtimeMode === "plan" ? "plan" : "default",
        settings: {
          model: this.resolveCollaborationModel(),
        },
      },
      ...this.resolveCodexModelParams(),
    }).catch((err) => {
      this.logger.error(`[CodexAppServer] turn/start failed: ${err}`);
      this.finishTurn();
    });
  }

  private startCompaction(): void {
    if (!this._sessionId) {
      this.clearTimeout();
      this._isProcessing = false;
      this.emit("providerError", "Cannot compact before the Codex thread has started.");
      return;
    }

    this.sendRpc("thread/compact/start", {
      threadId: this._sessionId,
    }).catch((err) => {
      this.clearTimeout();
      this._isProcessing = false;
      this.logger.warn(`[CodexAppServer] thread/compact/start failed: ${err}`);
      this.emit("providerError", `Failed to compact context: ${err}`);
    });
  }

  private resolveCollaborationModel(): string {
    return (
      this._preferredModel ??
      resolveProviderDefaultModelOption("codex", getCachedCodexModels(this.codexHome) ?? undefined)
        ?.id ??
      "gpt-5.4"
    );
  }

  /** Map canonical ReasoningEffort to Codex-native effort string. */
  private resolveCodexEffort(): string | undefined {
    const effort = this._modelOptions.reasoningEffort;
    if (!effort) return undefined;
    // Canonical Relay values → Codex-native
    const mapping: Record<string, string> = {
      low: "low",
      medium: "medium",
      high: "high",
      max: "xhigh",
    };
    // Known canonical mapping first, then pass through as-is (handles restored
    // Codex-native values like "xhigh" that survived round-trip via persistence).
    return mapping[effort] ?? effort;
  }

  /** Build Codex-specific model option params for thread/start and turn/start RPC. */
  private resolveCodexModelParams(): Record<string, unknown> {
    const params: Record<string, unknown> = {};
    const effort = this.resolveCodexEffort();
    if (effort) params.reasoning_effort = effort;
    if (this._modelOptions.fastMode != null)
      params.service_tier = this._modelOptions.fastMode ? "flex" : "default";
    return params;
  }

  // ===========================================================================
  // JSON-RPC transport
  // ===========================================================================

  private sendRpc(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const stdin = this.process?.stdin;
      if (!stdin?.writable) {
        reject(new Error("Process stdin not writable"));
        return;
      }

      const id = this.nextRpcId++;
      this.pendingRpcResponses.set(id, { resolve, reject });

      const request: JsonRpcRequest = {
        jsonrpc: "2.0",
        id,
        method,
        params,
      };

      stdin.write(JSON.stringify(request) + "\n");
    });
  }

  private sendRpcResponse(id: number | string, result: unknown): void {
    const stdin = this.process?.stdin;
    if (!stdin?.writable) return;
    const response = { jsonrpc: "2.0", id, result };
    stdin.write(JSON.stringify(response) + "\n");
  }

  private sendNotification(method: string, params?: unknown): void {
    const stdin = this.process?.stdin;
    if (!stdin?.writable) return;
    const notification: { jsonrpc: "2.0"; method: string; params?: unknown } = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) notification.params = params;
    stdin.write(JSON.stringify(notification) + "\n");
  }

  // ===========================================================================
  // Stream parsing
  // ===========================================================================

  private wireStdout(stream: Readable | null): void {
    if (!stream) return;
    stream.on("data", (chunk: Buffer | string) => {
      this.noteProcessActivity();
      this.lineBuffer += chunk.toString();
      let idx = this.lineBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.lineBuffer.slice(0, idx).trim();
        this.lineBuffer = this.lineBuffer.slice(idx + 1);
        if (line) this.handleLine(line);
        idx = this.lineBuffer.indexOf("\n");
      }
    });
  }

  private wireStderr(stream: Readable | null): void {
    if (!stream) return;
    stream.on("data", (chunk: Buffer | string) => {
      this.noteProcessActivity();
      const text = chunk.toString();
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > 4000) {
        this.stderrBuffer = this.stderrBuffer.slice(-4000);
      }
      this.logger.debug(`[CodexAppServer] stderr: ${text.trim()}`);
    });
  }

  private wireLifecycle(child: ChildProcess): void {
    child.on("close", (code, signal) => {
      this.clearTimeout();
      const wasProcessing = this._isProcessing;
      this.process = null;
      this.initialized = false;

      if (wasProcessing) {
        this.finishTurn();
      }

      // Reject pending RPCs
      for (const [, pending] of this.pendingRpcResponses) {
        pending.reject(new Error(`Process exited (${code ?? signal})`));
      }
      this.pendingRpcResponses.clear();
      this.pendingRequests.clear();

      if (!this._closingIntentionally) {
        this.emitExit(code ?? 1, signal ?? undefined);
      }
    });

    child.on("error", (err) => {
      this.clearTimeout();
      this.process = null;
      this._isProcessing = false;
      this.initialized = false;
      this.emitExit(1, String(err));
    });

    // Swallow stdin EPIPE: if the app-server dies mid-write the writable stream
    // emits 'error', which would otherwise crash the process as an
    // uncaughtException. The 'close' handler above drives the real lifecycle.
    child.stdin?.on("error", (err) => {
      this.logger.debug?.(`[CodexAppServer] stdin error (non-fatal): ${err}`);
    });
  }

  private handleLine(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.logger.debug(`[CodexAppServer] Non-JSON line: ${line}`);
      return;
    }

    // Response to our request
    if ("id" in msg && msg.id !== undefined && !("method" in msg)) {
      this.handleRpcResponse(msg as JsonRpcResponse);
      return;
    }

    // Server request (has both id and method — needs a response from us)
    if ("id" in msg && msg.id !== undefined && "method" in msg) {
      this.handleServerRequest(msg as JsonRpcServerRequest);
      return;
    }

    // Notification (no id, has method)
    if ("method" in msg) {
      this.handleNotification(msg as JsonRpcNotification);
    }
  }

  private handleRpcResponse(msg: JsonRpcResponse): void {
    const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
    const pending = this.pendingRpcResponses.get(id);
    if (!pending) return;
    this.pendingRpcResponses.delete(id);

    if (msg.error) {
      pending.reject(new Error(msg.error.message ?? `RPC error ${msg.error.code ?? "unknown"}`));
    } else {
      pending.resolve(msg.result);
    }
  }

  // ===========================================================================
  // Server requests (approval flow)
  // ===========================================================================

  private handleServerRequest(msg: JsonRpcServerRequest): void {
    const params = msg.params as Record<string, unknown>;

    switch (msg.method) {
      case "item/commandExecution/requestApproval": {
        const requestId = `codex-approval-${msg.id}`;
        this.pendingRequests.set(requestId, {
          kind: "approval",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        // If bypass mode, auto-approve
        if (this._runtimeMode === "full-access") {
          this.respondToRequest(requestId, "accept");
          return;
        }

        const command = (params.command as string) ?? "unknown command";
        const request: ProviderRequest = {
          requestId,
          kind: "approval",
          category: "command",
          source: "command",
          tool: "Bash",
          description: command,
          command,
          cwd: getString(params.cwd),
          raw: params,
        };
        this.emit("permissionRequest", request);

        // Also emit as activity so the UI knows an approval is needed
        this.emit("activity", {
          type: "activity",
          activity: "tool_use",
          tool: "Bash",
          description: `Requesting approval: ${command}`,
          detail: command,
          input: { command },
          inputDescription: describeCodexCommand(command, params.commandActions),
        } as ActivityMessage);
        break;
      }

      case "item/fileChange/requestApproval": {
        const requestId = `codex-approval-${msg.id}`;
        this.pendingRequests.set(requestId, {
          kind: "approval",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        if (this._runtimeMode === "full-access") {
          this.respondToRequest(requestId, "accept");
          return;
        }

        const reason = (params.reason as string) ?? "File change";
        const request: ProviderRequest = {
          requestId,
          kind: "approval",
          category: "file_change",
          source: "agent",
          tool: "Edit",
          description: reason,
          reason,
          files: getStringArray(params.files),
          raw: params,
        };
        this.emit("permissionRequest", request);
        break;
      }

      case "item/permissions/requestApproval": {
        const requestId = `codex-approval-${msg.id}`;
        this.pendingRequests.set(requestId, {
          kind: "approval",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        if (this._runtimeMode === "full-access") {
          this.respondToRequest(requestId, "accept");
          return;
        }

        this.emit("permissionRequest", {
          requestId,
          kind: "approval",
          category: "generic",
          source: "provider",
          tool: getString(params.tool) ?? getString(params.permission) ?? "Permissions",
          description: buildRequestDescription(params) ?? "Permission request",
          command: getString(params.command),
          cwd: getString(params.cwd),
          reason: getString(params.reason),
          files: getStringArray(params.files),
          raw: params,
        } satisfies ProviderRequest);
        break;
      }

      // Legacy approval methods
      case "applyPatchApproval": {
        const requestId = `codex-approval-${msg.id}`;
        this.pendingRequests.set(requestId, {
          kind: "approval",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        if (this._runtimeMode === "full-access") {
          this.respondToRequest(requestId, "accept");
          return;
        }

        const request: ProviderRequest = {
          requestId,
          kind: "approval",
          category: "file_change",
          source: "provider",
          tool: "Edit",
          description: "Apply patch",
          raw: params,
        };
        this.emit("permissionRequest", request);
        break;
      }

      case "execCommandApproval": {
        const requestId = `codex-approval-${msg.id}`;
        this.pendingRequests.set(requestId, {
          kind: "approval",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        if (this._runtimeMode === "full-access") {
          this.respondToRequest(requestId, "accept");
          return;
        }

        const cmd = (params.command as string) ?? "unknown";
        const request: ProviderRequest = {
          requestId,
          kind: "approval",
          category: "command",
          source: "command",
          tool: "Bash",
          description: cmd,
          command: cmd,
          cwd: getString(params.cwd),
          raw: params,
        };
        this.emit("permissionRequest", request);
        break;
      }

      case "item/tool/requestUserInput": {
        const requestParams = msg.params as unknown as RequestUserInputParams;
        const questions = Array.isArray(requestParams.questions) ? requestParams.questions : [];
        const requestId = `codex-input-${requestParams.itemId || msg.id}`;

        this.pendingRequests.set(requestId, {
          kind: "user_input",
          method: msg.method,
          params: requestParams,
          rpcId: msg.id,
        });

        this.emit("permissionRequest", {
          requestId,
          kind: "user_input",
          source: "agent",
          tool: "AskUserQuestion",
          description: questions[0]?.question,
          questions,
          raw: requestParams as unknown as Record<string, unknown>,
        } as ProviderRequest);
        this.emit("activity", {
          type: "activity",
          activity: "tool_use",
          tool: "AskUserQuestion",
          description: "Question",
          input: {
            requestId,
            questions,
          },
          inputDescription: questions[0]?.question,
        } as ActivityMessage);
        break;
      }

      case "mcpServer/elicitation/request": {
        const requestId = `codex-input-${msg.id}`;
        const prompt = getString(params.prompt) ?? buildRequestDescription(params);
        const providedQuestions = Array.isArray(params.questions)
          ? (params.questions as UserInputQuestion[])
          : undefined;
        const questions =
          providedQuestions && providedQuestions.length > 0
            ? providedQuestions
            : prompt
              ? ([
                  {
                    id: "response",
                    header: "Input",
                    question: prompt,
                    isOther: true,
                    isSecret: Boolean(params.secret ?? params.isSecret),
                  },
                ] satisfies UserInputQuestion[])
              : undefined;

        this.pendingRequests.set(requestId, {
          kind: "user_input",
          method: msg.method,
          params,
          rpcId: msg.id,
        });

        this.emit("permissionRequest", {
          requestId,
          kind: "user_input",
          category: "generic",
          source: "mcp",
          tool: "MCP",
          server: getString(params.server),
          description: prompt ?? "MCP server needs input",
          prompt,
          questions,
          raw: params,
        } satisfies ProviderRequest);
        break;
      }

      default:
        // Unknown server request — respond with error
        this.logger.warn(`[CodexAppServer] Unknown server request: ${msg.method}`);
        this.sendRpcResponse(msg.id, null);
        break;
    }
  }

  // ===========================================================================
  // Notifications
  // ===========================================================================

  private handleNotification(msg: JsonRpcNotification): void {
    const params = msg.params as Record<string, unknown>;

    // Thread scoping: anything tagged with a thread id other than the root is
    // a child agent's traffic. Known children get attributed handling for a
    // small set of notifications; unknown thread ids are never merged into the
    // root stream.
    const scopedThreadId = getString(params.threadId);
    if (scopedThreadId && !this.isRootThread(scopedThreadId)) {
      if (!this.knownAgents.has(scopedThreadId)) {
        this.logger.debug?.(
          `[CodexAppServer] Dropping ${msg.method} for unknown thread ${scopedThreadId}`,
        );
        return;
      }
      if (!CHILD_THREAD_NOTIFICATIONS.has(msg.method)) {
        this.logger.debug?.(
          `[CodexAppServer] Ignoring ${msg.method} for child thread ${scopedThreadId}`,
        );
        return;
      }
      this.handleChildThreadNotification(scopedThreadId, msg.method, params);
      return;
    }

    switch (msg.method) {
      // -----------------------------------------------------------------------
      // Thread lifecycle
      // -----------------------------------------------------------------------
      case "thread/started": {
        const thread = params.thread as ThreadInfo | undefined;
        if (thread?.id) {
          if (!this._sessionId || this._rootThreadRpcPending) {
            // No root yet, or the root RPC is still in flight: this announces
            // the root itself (a resume can come back re-keyed under a new id).
            if (thread.id !== this._sessionId) {
              this.logger.info(
                `[CodexAppServer] Root thread ${this._sessionId ?? "(new)"} announced as ${thread.id}`,
              );
            }
            this._sessionId = thread.id;
          } else if (thread.id !== this._sessionId) {
            // A second thread on an established connection is a spawned child,
            // not a new root. Its identity is only trusted once a collaboration
            // item (subAgentActivity / collabAgentToolCall) names it.
            this.noteChildThreadStarted(thread);
            break;
          }
        }
        if (thread?.path) {
          this._transcriptPath = thread.path;
        }
        break;
      }

      case "thread/closed":
        if (this._isProcessing) this.finishTurn();
        this.emitExit(0);
        break;

      case "thread/status/changed":
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            threadStatus: getString(params.status),
            threadId: this._sessionId,
          },
          raw: msg,
        } as SystemEventMessage);
        break;

      case "thread/name/updated": {
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (name) {
          this.emit("titleUpdate", name);
        }
        break;
      }

      // -----------------------------------------------------------------------
      // Turn lifecycle
      // -----------------------------------------------------------------------
      case "turn/started": {
        const turn = params.turn as TurnInfo | undefined;
        if (turn?.id) {
          this._currentTurnId = turn.id;
        }
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            turnStatus: turn?.status ?? "inProgress",
            turnId: turn?.id,
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "turn/completed": {
        const turn = params.turn as TurnInfo | undefined;
        this._currentTurnId = null;
        if (turn?.id && turn.status !== "inProgress") this._lastCompletedTurnId = turn.id;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            turnStatus: turn?.status ?? "completed",
            turnId: turn?.id,
          },
          raw: msg,
        } as SystemEventMessage);
        this.finishTurn(params);
        break;
      }

      case "turn/plan/updated": {
        const activity = buildTaskListActivityFromPlan({
          explanation: typeof params.explanation === "string" ? params.explanation : undefined,
          plan: Array.isArray(params.plan) ? params.plan : [],
        });
        if (activity) {
          this.emit("activity", activity);
        }
        break;
      }

      // -----------------------------------------------------------------------
      // Streaming text
      // -----------------------------------------------------------------------
      case "item/agentMessage/delta": {
        // Root-thread text only — child deltas are routed by the thread gate
        // above and never touch the plan parser.
        const delta = params.delta as string;
        if (delta) {
          const itemId = getString(params.itemId) ?? "message";
          const { activities, rest } = this.directiveFilter.push(itemId, delta);
          for (const activity of activities) this.emit("activity", activity);
          this.pushRootText(rest, params);
        }
        break;
      }

      case "item/plan/delta": {
        // Codex plan-mode streams plan content here instead of agentMessage/delta.
        // Accumulate silently — finishTurn wraps the buffer in <proposed_plan> tags
        // which triggers the plan-review UI via ExitPlanMode activity.
        const delta = (params.delta ?? params.text ?? "") as string;
        if (delta) {
          this._planDeltaBuffer += delta;
        }
        break;
      }

      // -----------------------------------------------------------------------
      // Item lifecycle (tool use / results)
      // -----------------------------------------------------------------------
      case "item/started": {
        const item = params.item as ThreadItem;
        this.handleItemStarted(item);
        break;
      }

      case "item/completed": {
        const item = params.item as ThreadItem;
        this.handleItemCompleted(item);
        break;
      }

      // -----------------------------------------------------------------------
      // Streaming tool output
      // -----------------------------------------------------------------------
      case "item/commandExecution/outputDelta": {
        // We could emit incremental Bash output here if we wanted to show
        // live command output. For now we rely on item/completed for the
        // aggregated output.
        break;
      }

      case "item/commandExecution/terminalInteraction": {
        const terminal = params as TerminalInteractionParams;
        const itemId = getString(terminal.itemId) ?? `${this._currentTurnId ?? "turn"}-terminal`;
        const prompt = getString(terminal.prompt) ?? getString(terminal.text);
        if (!prompt) break;
        const requestId = `codex-terminal-${itemId}`;
        this.pendingRequests.set(requestId, {
          kind: "terminal_input",
          method: msg.method,
          params: terminal,
        });
        this.emit("permissionRequest", {
          requestId,
          kind: "terminal_input",
          category: "command",
          source: "command",
          tool: "Bash",
          description: prompt,
          prompt,
          command: getString(terminal.command),
          cwd: getString(terminal.cwd),
          raw: terminal,
        } satisfies ProviderRequest);
        this.emit("activity", {
          type: "activity",
          activity: "tool_use",
          tool: "Bash",
          description: "Terminal interaction required",
          detail: prompt,
          input: {
            requestId,
            prompt,
            command: getString(terminal.command),
            cwd: getString(terminal.cwd),
          },
          raw: terminal,
        } as ActivityMessage);
        break;
      }

      case "item/fileChange/outputDelta": {
        // Similarly, patch output deltas — we track completed file changes
        break;
      }

      case "item/mcpToolCall/progress": {
        const server = getString(params.server) ?? getString(params.mcpServer) ?? "MCP";
        const tool = getString(params.tool) ?? "tool";
        const progress =
          getString(params.message) ?? getString(params.status) ?? getString(params.detail);
        this.emit("activity", {
          type: "activity",
          activity: "tool_use",
          tool,
          description: `${server}/${tool}${progress ? `: ${progress}` : ""}`,
          detail: progress,
          raw: msg,
        } as ActivityMessage);
        break;
      }

      // -----------------------------------------------------------------------
      // Reasoning
      // -----------------------------------------------------------------------
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/summaryPartAdded":
        // Extended thinking — we could emit these as activity if desired
        break;

      case "rawResponseItem/completed": {
        const turnId =
          (typeof params.turnId === "string" ? params.turnId : undefined) ?? this._currentTurnId;
        const item = params.item as ContextCompactionItem | undefined;
        if (turnId && item?.type === "compaction") {
          this.emitCompactionEvent(turnId, params);
        }
        break;
      }

      case "thread/compacted": {
        const turnId =
          (typeof params.turnId === "string" ? params.turnId : undefined) ?? this._currentTurnId;
        if (turnId) {
          this.emitCompactionEvent(turnId, params);
        }
        break;
      }

      // -----------------------------------------------------------------------
      // Token usage
      // -----------------------------------------------------------------------
      case "thread/tokenUsage/updated": {
        const usage = getRecord(params.tokenUsage) ?? getRecord(params.token_usage);
        const total = getRecord(usage?.total) ?? getRecord(usage?.total_token_usage);
        const last = getRecord(usage?.last) ?? getRecord(usage?.last_token_usage);
        let updated = false;

        if (total) {
          const inputTokens = getNumber(total.inputTokens) ?? getNumber(total.input_tokens);
          const cachedInputTokens =
            getNumber(total.cachedInputTokens) ?? getNumber(total.cached_input_tokens);
          const outputTokens = getNumber(total.outputTokens) ?? getNumber(total.output_tokens);
          const reasoningTokens =
            getNumber(total.reasoningOutputTokens) ?? getNumber(total.reasoning_output_tokens);

          if (inputTokens !== undefined) {
            this._stats.inputTokens = inputTokens;
            updated = true;
          }
          if (cachedInputTokens !== undefined) {
            this._stats.cacheReadTokens = cachedInputTokens;
            updated = true;
          }
          if (outputTokens !== undefined) {
            this._stats.outputTokens = outputTokens;
            updated = true;
          }
          if (reasoningTokens !== undefined) {
            this._stats.reasoningTokens = reasoningTokens;
            updated = true;
          }
        }

        if (last) {
          const totalTokens = getNumber(last.totalTokens) ?? getNumber(last.total_tokens);
          const inputTokens = getNumber(last.inputTokens) ?? getNumber(last.input_tokens);
          const cachedInputTokens =
            getNumber(last.cachedInputTokens) ?? getNumber(last.cached_input_tokens);
          const contextTokens =
            totalTokens ??
            (inputTokens !== undefined ? inputTokens + (cachedInputTokens ?? 0) : undefined);
          if (contextTokens !== undefined) {
            this._stats.contextTokens = contextTokens;
            updated = true;
          }
        }

        const contextWindow =
          getNumber(usage?.modelContextWindow) ?? getNumber(usage?.model_context_window);
        if (contextWindow !== undefined) {
          this._stats.contextWindow = contextWindow;
          updated = true;
        }

        if (updated) {
          this.emit("stats", { ...this._stats });
        }
        break;
      }

      case "turn/diff/updated": {
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            diff: buildDiffStatus(params),
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "item/autoApprovalReview/started":
      case "item/autoApprovalReview/completed": {
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            source: msg.method,
            ...params,
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "mcpServerStatus/list": {
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            mcpServers: withoutRelayMcpServer(normalizeMcpServerStatusSnapshot(params)),
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "mcpServer/oauthLogin/completed": {
        const notice = buildProviderNotice("info", "global", msg.method, params) ?? {
          level: "info",
          scope: "global",
          source: msg.method,
          message: `MCP login completed for ${getString(params.server) ?? "server"}`,
        };
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_notice",
          payload: notice as unknown as Record<string, unknown>,
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "account/updated":
      case "account/rateLimits/updated": {
        const account = buildAccountStatus(params);
        if (!account) break;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            account,
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "app/list/updated": {
        const apps = getStringArray(params.apps ?? params.items);
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: {
            apps,
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      // -----------------------------------------------------------------------
      // Errors
      // -----------------------------------------------------------------------
      case "error": {
        const error = params.error as { message?: string } | undefined;
        const willRetry = params.willRetry as boolean | undefined;
        const errorMessage = error?.message ?? "unknown";
        if (!willRetry) {
          this.logger.error(`[CodexAppServer] Error: ${errorMessage}`);
          this.emit("providerError", errorMessage);
        }
        break;
      }

      // -----------------------------------------------------------------------
      // Approval resolved (server tells us an approval was auto-resolved)
      // -----------------------------------------------------------------------
      case "serverRequest/resolved": {
        const resolvedId = params.requestId as string | number | undefined;
        if (resolvedId !== undefined) {
          this.pendingRequests.delete(`codex-approval-${resolvedId}`);
          this.pendingRequests.delete(`codex-input-${resolvedId}`);
          this.pendingRequests.delete(`codex-terminal-${resolvedId}`);
        }
        break;
      }

      case "model/rerouted": {
        this.emit("systemEvent", {
          type: "system_event",
          event: "model_rerouted",
          payload: {
            requestedModel: getString(params.requestedModel) ?? this._preferredModel ?? undefined,
            effectiveModel: getString(params.effectiveModel) ?? getString(params.model),
            reroutedFromModel:
              getString(params.reroutedFromModel) ?? getString(params.requestedModel),
            message: getString(params.message),
          },
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      case "configWarning":
      case "deprecationNotice": {
        const notice = buildProviderNotice("warning", "global", msg.method, params);
        if (!notice) break;
        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_notice",
          payload: notice as unknown as Record<string, unknown>,
          raw: msg,
        } as SystemEventMessage);
        break;
      }

      default:
        this.logger.debug(`[CodexAppServer] Notification: ${msg.method}`);
        break;
    }
  }

  // ===========================================================================
  // Item handling
  // ===========================================================================

  // ===========================================================================
  // Multi-agent: thread scoping + collaboration items
  // ===========================================================================

  private isRootThread(threadId: string | undefined): boolean {
    return !threadId || !this._sessionId || threadId === this._sessionId;
  }

  private noteChildThreadStarted(thread: ThreadInfo): void {
    const known = this.knownAgents.get(thread.id);
    const raw = thread as ThreadInfo & Record<string, unknown>;
    const nickname = getString(raw.agentNickname) ?? getString(raw.agent_nickname);
    const role = getString(raw.agentRole) ?? getString(raw.agent_role);
    if (!known) {
      // Only `thread_spawn` metadata makes an unannounced thread a trusted child.
      const spawn =
        getRecord(getRecord(getRecord(raw.source)?.subagent)?.thread_spawn) ??
        getRecord(getRecord(getRecord(raw.source)?.subagent)?.threadSpawn);
      const parentThreadId = spawn
        ? (getString(spawn.parent_thread_id) ?? getString(spawn.parentThreadId))
        : (getString(raw.parentThreadId) ?? getString(raw.parent_thread_id));
      if (!parentThreadId) {
        this.logger.debug?.(
          `[CodexAppServer] thread/started for unknown non-root thread ${thread.id}; ignoring`,
        );
        return;
      }
      const agentPath = spawn
        ? (getString(spawn.agent_path) ?? getString(spawn.agentPath))
        : undefined;
      const info: AgentInfo = {
        agentId: thread.id,
        providerAgentId: thread.id,
        relation: "child",
      };
      const name = codexAgentNameFromPath(agentPath) ?? nickname;
      if (name) info.name = name;
      if (role) info.role = role;
      if (parentThreadId !== this._sessionId) info.parentAgentId = parentThreadId;
      if (agentPath) this.agentPaths.set(agentPath, thread.id);
      this.emitAgentUpdate(info, { type: "thread/started", id: thread.id });
      return;
    }
    const patch: AgentInfo = { agentId: thread.id };
    if (role && !known.role) patch.role = role;
    if (nickname && !known.name) patch.name = nickname;
    if (Object.keys(patch).length > 1) {
      this.emitAgentUpdate(patch, { type: "thread/started", id: thread.id });
    }
  }

  /**
   * Merge a sparse update into the known-agent map (field-level, via the
   * shared `mergeAgentInfo`) and emit it. `raw` is a provenance stub only —
   * never the provider item, which would duplicate `result`/`assignment` text.
   */
  private emitAgentUpdate(agent: AgentInfo, raw?: Record<string, unknown>): void {
    const previous = this.knownAgents.get(agent.agentId);
    this.knownAgents.set(agent.agentId, mergeAgentInfo(previous, agent));
    this.emit("agentUpdate", {
      type: "agent_update",
      agent,
      ...(raw !== undefined ? { raw } : {}),
    } as AgentUpdateMessage);
  }

  /** Emit an activity, attributing it to the child agent currently being converted. */
  /** Root assistant text, through the `<proposed_plan>` parser. */
  private pushRootText(text: string, raw?: unknown): void {
    if (!text) return;
    for (const message of this.proposedPlanParser.push(text, raw)) {
      if (message.type === "output") {
        this.emit("output", message as OutputMessage);
      } else {
        this.emit("activity", message as ActivityMessage);
      }
    }
  }

  private emitActivity(activity: ActivityMessage): void {
    const agentId = this._activityAgentId;
    // A child's file_list still carries the whole workspace set; the agentId
    // only marks who made the change, so it can't drive the root turn state.
    if (agentId) {
      this.emit("activity", { ...activity, agentId });
    } else {
      this.emit("activity", activity);
    }
  }

  private handleChildThreadNotification(
    threadId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    switch (method) {
      case "turn/started": {
        const turn = params.turn as TurnInfo | undefined;
        this.emitAgentUpdate(
          { agentId: threadId, status: "running" },
          { type: "turn/started", id: turn?.id ?? "" },
        );
        break;
      }
      case "turn/completed": {
        this.flushChildText(threadId);
        const turn = params.turn as TurnInfo | undefined;
        const patch: AgentInfo = { agentId: threadId };
        const known = this.knownAgents.get(threadId);
        if (turn?.status === "failed") {
          patch.status = "failed";
          patch.endedAt = Date.now();
        } else if (turn?.status === "interrupted") {
          patch.status = "stopped";
          patch.statusDetail = "interrupted";
          patch.endedAt = Date.now();
        } else if (known?.status && TERMINAL_AGENT_LIFECYCLES.has(known.status)) {
          // A terminal state was already reported (SubAgentActivity(completed),
          // FINAL_ANSWER, close_agent); a trailing turn end doesn't revive it.
          patch.lastActivity = "Turn finished";
        } else {
          // A child's turn ending is not completion of its assignment — the
          // parent's SubAgentActivity(completed) / FINAL_ANSWER says that. The
          // child is parked, waiting for its next input.
          patch.status = "waiting";
          patch.lastActivity = "Turn finished";
        }
        this.emitAgentUpdate(patch, {
          type: "turn/completed",
          id: turn?.id ?? "",
          ...(turn?.status ? { status: turn.status } : {}),
        });
        break;
      }
      case "item/agentMessage/delta": {
        const delta = getString(params.delta);
        if (!delta) break;
        const key = `${threadId}:${getString(params.itemId) ?? "message"}`;
        this.childTextBuffers.set(key, (this.childTextBuffers.get(key) ?? "") + delta);
        break;
      }
      case "item/started": {
        const item = params.item as ThreadItem;
        this.withActivityAgent(threadId, () => this.handleItemStarted(item));
        break;
      }
      case "item/completed": {
        const item = params.item as ThreadItem;
        if (item?.type === "agentMessage") {
          const key = `${threadId}:${item.id}`;
          const buffered = this.childTextBuffers.get(key);
          this.childTextBuffers.delete(key);
          const fullText = getString((item as AgentMessageItem).text) ?? buffered;
          const directive = fullText ? splitCodexBrowserComplete(fullText, item.id) : null;
          for (const activity of directive?.activities ?? []) {
            this.emit("activity", { ...activity, agentId: threadId });
          }
          const text = directive ? directive.rest : fullText;
          if (text) {
            this.emit("output", {
              type: "output",
              text,
              agentId: threadId,
              raw: item,
            } as OutputMessage);
          }
          break;
        }
        this.withActivityAgent(threadId, () => this.handleItemCompleted(item));
        break;
      }
      default:
        break;
    }
  }

  private withActivityAgent(agentId: string, fn: () => void): void {
    const previous = this._activityAgentId;
    this._activityAgentId = agentId;
    try {
      fn();
    } finally {
      this._activityAgentId = previous;
    }
  }

  /** Emit any streamed-but-unterminated text for a child thread as attributed output. */
  private flushChildText(threadId: string): void {
    const prefix = `${threadId}:`;
    for (const [key, text] of this.childTextBuffers) {
      if (!key.startsWith(prefix)) continue;
      this.childTextBuffers.delete(key);
      if (text) this.emit("output", { type: "output", text, agentId: threadId } as OutputMessage);
    }
  }

  /**
   * Root-thread collaboration items. Returns true when handled. Emits the
   * delegation tool_use (once per call id), a tool_result on completion, and
   * the implied agent_updates.
   */
  private handleCollabItem(item: ThreadItem, phase: "started" | "completed"): boolean {
    const call = normalizeCodexCollabToolCall(item);
    if (call) {
      // `prompt` may be ciphertext — the raw attached for debugging is sanitized.
      const raw = sanitizeCodexCollabRaw(item);
      if (!this.collabToolUseIds.has(call.id)) {
        this.collabToolUseIds.add(call.id);
        this.emitActivity(buildCodexCollabToolUseFromCall(call, raw));
      }
      for (const state of Object.values(call.agentsStates)) {
        const threadId = state.agentThreadId;
        if (state.agentPath && threadId) this.agentPaths.set(state.agentPath, threadId);
      }
      if (phase === "completed") {
        const provenance = codexAgentUpdateProvenance(item);
        for (const update of buildCodexCollabAgentUpdates(call, Date.now())) {
          this.emitAgentUpdate(update, provenance);
        }
        this.emitActivity(buildCodexCollabToolResult(call, raw));
      }
      return true;
    }

    const activity = normalizeCodexSubAgentActivity(item);
    if (activity) {
      if (phase !== "completed") return true;
      if (activity.agentPath) this.agentPaths.set(activity.agentPath, activity.agentThreadId);
      this.emitAgentUpdate(
        buildCodexSubAgentUpdate(activity, Date.now()),
        codexAgentUpdateProvenance(item),
      );
      return true;
    }

    // Child → parent report surfaced as an authored agent message on the root.
    // Unverified on the live wire (0.154 rollouts record it as a response_item);
    // handled defensively so a plaintext FINAL_ANSWER becomes the agent's result.
    if (
      item.type === "agentMessage" &&
      typeof (item as Record<string, unknown>).author === "string"
    ) {
      const report = parseCodexAgentReport({
        type: "agent_message",
        author: (item as Record<string, unknown>).author,
        recipient: (item as Record<string, unknown>).recipient,
        content: (item as Record<string, unknown>).content ?? (item as AgentMessageItem).text,
      });
      if (!report) return false;
      const agentId = this.agentPaths.get(report.author);
      if (!agentId) return true; // Reports from unknown agents are never shown as root text.
      if (phase !== "completed") return true;
      const provenance = codexAgentUpdateProvenance(item);
      if (report.messageType === "FINAL_ANSWER") {
        const patch: AgentInfo = { agentId, status: "completed", endedAt: Date.now() };
        if (report.payload) patch.result = report.payload;
        this.emitAgentUpdate(patch, provenance);
      } else {
        this.emitAgentUpdate({ agentId, lastActivity: "Sent a message" }, provenance);
      }
      return true;
    }
    return false;
  }

  private handleItemStarted(item: ThreadItem): void {
    if (!item) return;
    if (!this._activityAgentId && this.handleCollabItem(item, "started")) return;

    switch (item.type) {
      case "commandExecution": {
        const execution = item as CommandExecutionItem;
        const cmd = execution.command;
        const label = describeCodexCommand(cmd, execution.commandActions);
        this.emitActivity({
          type: "activity",
          activity: "tool_use",
          toolUseId: item.id,
          tool: "Bash",
          description: label,
          detail: cmd,
          input: { command: cmd },
          inputDescription: label,
          raw: item,
        } as ActivityMessage);
        break;
      }

      case "fileChange": {
        // Emit one activity per file so the shape matches Claude's Edit tool:
        // flat input with file_path, additions, deletions, extension, etc.
        const changes = (item as FileChangeItem).changes;
        for (const change of changes) {
          const fileName = change.path.split("/").pop() || change.path;
          const tool = change.kind.type === "add" ? "Write" : "Edit";
          const commonInput = {
            file_path: change.path,
            extension: extFromPath(change.path),
            kind: change.kind.type,
            movePath:
              change.kind.type === "update" && change.kind.move_path
                ? change.kind.move_path
                : undefined,
            ...countDiffLines(change.diff),
          };
          const activityInput =
            tool === "Write"
              ? {
                  ...commonInput,
                  content: extractAddedFileContent(change.diff),
                }
              : ({
                  ...commonInput,
                  diff: change.diff,
                } satisfies EditToolInput);
          this.emitActivity({
            type: "activity",
            activity: "tool_use",
            toolUseId: item.id,
            tool,
            description: tool === "Write" ? "Writing file" : "Editing file",
            detail: change.path,
            input: activityInput as Record<string, unknown>,
            inputDescription: fileName,
            raw: item,
          } as ActivityMessage);
        }
        break;
      }

      case "mcpToolCall": {
        const mcp = item as McpToolCallItem;
        this.emitActivity({
          type: "activity",
          activity: "tool_use",
          toolUseId: item.id,
          tool: mcp.tool,
          description: `Using ${mcp.server}/${mcp.tool}`,
          mcp: {
            serverId: mcpServerId("codex", mcp.server),
            serverName: mcp.server,
            toolName: mcp.tool,
            callId: mcp.id,
            durationMs: mcp.durationMs ?? undefined,
          },
          raw: item,
        } as ActivityMessage);
        break;
      }

      case "dynamicToolCall": {
        const dyn = item as DynamicToolCallItem;
        if (dyn.tool === "request_user_input") break;
        if (dyn.tool === "view_image") {
          const path = extractViewImagePath(dyn.arguments);
          const fileName = path ? path.split("/").pop() || path : undefined;
          this.emitActivity({
            type: "activity",
            activity: "tool_use",
            toolUseId: item.id,
            tool: "ViewImage",
            description: "Viewing image",
            detail: path,
            input: path ? { file_path: path } : undefined,
            inputDescription: fileName,
            raw: item,
          } as ActivityMessage);
          break;
        }
        this.emitActivity({
          ...buildCodexGenericToolUse(dyn.tool, dyn.arguments),
          toolUseId: item.id,
          raw: item,
        } as ActivityMessage);
        break;
      }

      default:
        break;
    }
  }

  private handleItemCompleted(item: ThreadItem): void {
    if (!item) return;
    if (!this._activityAgentId && this.handleCollabItem(item, "completed")) return;

    switch (item.type) {
      case "agentMessage": {
        // Full message on completion (delta already streamed it incrementally).
        // Only release text the directive filter was still holding back.
        this.pushRootText(this.directiveFilter.finish(item.id), item);
        break;
      }

      case "commandExecution": {
        const cmd = item as CommandExecutionItem;
        const outputText = cmd.aggregatedOutput?.trim();
        const status =
          cmd.exitCode === 0 || cmd.status === "completed" ? "Command completed" : "Command failed";

        this.emitActivity({
          type: "activity",
          activity: "tool_result",
          toolUseId: item.id,
          tool: "Bash",
          description: status,
          detail: outputText || cmd.command,
          input: { command: cmd.command, exitCode: cmd.exitCode ?? undefined },
          inputDescription: describeCodexCommand(cmd.command, cmd.commandActions),
          raw: item,
        } as ActivityMessage);
        break;
      }

      case "fileChange": {
        const fc = item as FileChangeItem;
        for (const change of fc.changes) {
          const changeType = change.kind.type === "add" ? "added" : "edited";
          trackFileChange(this.fileMap, this.cwd, change.path, changeType);
        }

        if (this.fileMap.size > 0) {
          this.emitActivity({
            type: "activity",
            activity: "file_list",
            description: "Files changed",
            files: Array.from(this.fileMap.values()).map((f) => ({ ...f })),
          } as ActivityMessage);
        }

        const detail = fc.status === "completed" ? "Patch applied" : `Patch ${fc.status}`;
        this.emitActivity({
          type: "activity",
          activity: "tool_result",
          toolUseId: item.id,
          tool: "Edit",
          description: "Tool completed",
          detail,
          raw: item,
        } as ActivityMessage);
        break;
      }

      case "imageGeneration": {
        // Codex saves the generated PNG under ~/.codex/generated_images and reports
        // its path. Surface it as a GenerateImage tool activity (rendered as its own
        // card with a thumbnail) — matches transcript replay.
        const path = extractGeneratedImagePath(item);
        if (path) {
          const fileName = path.split("/").pop() || path;
          this.emitActivity({
            type: "activity",
            activity: "tool_use",
            toolUseId: item.id,
            tool: "GenerateImage",
            description: "Generated image",
            detail: path,
            input: { file_path: path },
            inputDescription: fileName,
            raw: item,
          } as ActivityMessage);
        }
        break;
      }

      case "mcpToolCall": {
        const mcp = item as McpToolCallItem;
        this.emitActivity({
          type: "activity",
          activity: "tool_result",
          toolUseId: item.id,
          tool: mcp.tool,
          description: `${mcp.server}/${mcp.tool} completed`,
          mcp: {
            serverId: mcpServerId("codex", mcp.server),
            serverName: mcp.server,
            toolName: mcp.tool,
            callId: mcp.id,
            durationMs: mcp.durationMs ?? undefined,
          },
          raw: item,
        } as ActivityMessage);
        break;
      }

      case "dynamicToolCall": {
        const dyn = item as DynamicToolCallItem;
        if (dyn.tool === "request_user_input") break;
        if (dyn.tool === "view_image") {
          const path = extractViewImagePath(dyn.arguments);
          this.emitActivity({
            type: "activity",
            activity: "tool_result",
            toolUseId: item.id,
            tool: "ViewImage",
            description: "Image loaded",
            detail: path,
            input: path ? { file_path: path } : undefined,
            raw: item,
          } as ActivityMessage);
          break;
        }
        this.emitActivity({
          type: "activity",
          activity: "tool_result",
          toolUseId: item.id,
          tool: dyn.tool,
          description: dyn.success === false ? "Tool error" : `${dyn.tool} completed`,
          detail: extractCodexToolOutput(dyn.contentItems) || undefined,
          raw: item,
        } as ActivityMessage);
        break;
      }

      default:
        break;
    }
  }

  // ===========================================================================
  // Turn lifecycle
  // ===========================================================================

  private finishTurn(raw?: unknown): void {
    if (!this._isProcessing) return;
    this.clearTimeout();
    this._isProcessing = false;
    this._currentTurnId = null;

    // If plan deltas were accumulated, feed them as a <proposed_plan> block
    // so the parser emits an ExitPlanMode activity for the plan-review flow.
    this.pushRootText(this.directiveFilter.finishAll(), raw);
    const prePlanMessages: Array<OutputMessage | ActivityMessage> = [];
    if (this._planDeltaBuffer) {
      const planContent = this._planDeltaBuffer.trim();
      this._planDeltaBuffer = "";
      if (planContent && planContent !== this._lastEmittedPlan) {
        this.logger.info(
          `[CodexAppServer] finishTurn: wrapping ${planContent.length} chars of plan deltas as <proposed_plan>`,
        );
        this._lastEmittedPlan = planContent;
        prePlanMessages.push(
          ...this.proposedPlanParser.push(`<proposed_plan>${planContent}</proposed_plan>`, raw),
        );
      }
    }

    const planMessages = [...prePlanMessages, ...this.proposedPlanParser.finish(raw)];
    for (const message of planMessages) {
      if (message.type === "output") {
        this.emit("output", message as OutputMessage);
      } else {
        const act = message as ActivityMessage;
        if (act.tool === "ExitPlanMode") {
          this.logger.info("[CodexAppServer] finishTurn: emitting ExitPlanMode activity");
        }
        this.emit("activity", act);
      }
    }

    // Flush any message that was queued while processing
    if (this._pendingMessage) {
      const queued = this._pendingMessage;
      this._pendingMessage = null;
      this.send(queued);
    }
  }

  private emitCompactionEvent(turnId: string, raw?: unknown): void {
    if (this._lastCompactionTurnId === turnId) return;
    this._lastCompactionTurnId = turnId;
    this.emit("systemEvent", {
      type: "system_event",
      event: "compact_boundary",
      payload: {
        threadId: this._sessionId,
        turnId,
      },
      raw,
    } as SystemEventMessage);
  }

  private emitSessionInitEvent(raw?: unknown): void {
    this.emit(
      "systemEvent",
      buildSessionInitEvent(
        raw,
        {
          sessionId: this._sessionId,
          cwd: this.cwd,
          model: this._preferredModel ?? undefined,
        },
        "codex",
      ),
    );
  }

  private emitExit(code: number, stderrOrSignal?: string): void {
    const exit: ExitMessage = {
      type: "exit",
      code,
      signal: stderrOrSignal ?? undefined,
      stderr: this.stderrBuffer.trim() || undefined,
    };
    this.emit("exit", exit);
  }

  private hasWritableTransport(): boolean {
    return !!this.process?.stdin?.writable;
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private resolveApprovalPolicy(): string {
    // Read-only asides never stop to ask: anything outside the sandbox fails.
    if (this.readOnly) return "never";
    if (this._runtimeMode === "full-access") return "never";
    if (this._runtimeMode === "writes-only") return "writes";
    // Plan and approval-required both use the same approval policy: let the
    // model decide when to escalate for approval. ("untrusted" would ask for
    // everything; "never" is reserved for full-access.) Note: Codex dropped the
    // old "on-failure" variant; valid values are untrusted/on-request/granular/never/writes.
    return "on-request";
  }

  private resolveSandboxMode(): string {
    if (this.readOnly) return "read-only";
    if (this._runtimeMode === "full-access") return "danger-full-access";
    return "workspace-write";
  }

  private resetTimeout(): void {
    this.clearTimeout();
    if (this.processTimeout <= 0) return;
    this.timeoutHandle = setTimeout(() => {
      const child = this.process;
      if (!child) return;
      this.logger.warn(`[CodexAppServer] Timeout after ${this.processTimeout}ms`);
      // Seed stderr so the exit event carries a human-readable reason.
      // Do NOT flip _closingIntentionally — we want wireLifecycle to emit
      // the exit so the UI can move out of "working" into an error state.
      const reason = `Codex app-server went idle for ${Math.round(
        this.processTimeout / 1000,
      )}s and was terminated.`;
      this.stderrBuffer = (this.stderrBuffer ? this.stderrBuffer + "\n" : "") + reason;
      this.timeoutHandle = null;
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }, this.processTimeout);
  }

  private noteProcessActivity(): void {
    if (!this._isProcessing || this.processTimeout <= 0) return;
    this.resetTimeout();
  }

  private clearTimeout(): void {
    if (!this.timeoutHandle) return;
    clearTimeout(this.timeoutHandle);
    this.timeoutHandle = null;
  }
}

/** A short-lived `codex app-server` for one-off reads (no thread is started). */
interface CodexColdRpc {
  /** Send a request; rejects on RPC error, process exit, or the overall timeout. */
  request(method: string, params: unknown): Promise<unknown>;
}

/**
 * Spawn a cold `codex app-server`, initialize it, run `fn`, and always stop
 * the process. Every request races one overall timeout of `processTimeout`.
 */
async function withCodexColdRpc<T>(
  {
    cwd,
    logger,
    processTimeout = 10_000,
    spawnProcess = spawn,
    codexPath = findCodexBinary() ?? "codex",
    codexHome,
    timeoutMessage = "Timed out fetching Codex global state",
  }: Omit<CodexProviderGlobalStateSnapshotOptions, "rateLimitsOnly"> & { timeoutMessage?: string },
  fn: (rpc: CodexColdRpc) => Promise<T>,
): Promise<T> {
  const child = spawnProcess(codexPath, ["app-server", "--listen", "stdio://"], {
    cwd,
    env: buildCodexSpawnEnv(codexHome),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin?.writable || !stdout) {
    child.kill("SIGTERM");
    throw new Error("Codex app-server transport unavailable");
  }

  let nextRpcId = 1;
  let lineBuffer = "";
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const cleanup = () => {
    stdout.removeAllListeners("data");
    child.removeAllListeners();
  };

  const closeChild = () => {
    cleanup();
    if (!child.killed) child.kill("SIGTERM");
  };

  const rejectAll = (error: Error) => {
    for (const [, entry] of pending) {
      entry.reject(error);
    }
    pending.clear();
  };

  child.on("error", (err) => {
    rejectAll(err instanceof Error ? err : new Error(String(err)));
  });
  child.on("close", (code, signal) => {
    if (pending.size > 0) {
      rejectAll(new Error(`Codex app-server exited (${code ?? signal ?? "unknown"})`));
    }
  });
  // Guard against EPIPE when the app-server dies mid-write (e.g. a broken binary
  // that exits immediately). An unhandled stdin 'error' would crash the process.
  stdin.on("error", (err) => {
    rejectAll(err instanceof Error ? err : new Error(String(err)));
  });

  stdout.on("data", (chunk: Buffer | string) => {
    lineBuffer += chunk.toString();
    let idx = lineBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = lineBuffer.slice(0, idx).trim();
      lineBuffer = lineBuffer.slice(idx + 1);
      idx = lineBuffer.indexOf("\n");
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcMessage;
        if ("id" in msg && msg.id !== undefined && !("method" in msg)) {
          // RPC response
          const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
          const entry = pending.get(id);
          if (!entry) continue;
          pending.delete(id);
          if (msg.error) {
            entry.reject(
              new Error(msg.error.message ?? `RPC error ${msg.error.code ?? "unknown"}`),
            );
          } else {
            entry.resolve(msg.result);
          }
        } else if ("method" in msg && msg.method && !("id" in msg && msg.id !== undefined)) {
          // Push notification — ignored during cold snapshot (Codex no longer
          // pushes rate limits proactively; live sessions handle these separately)
          logger.debug(
            `[CodexAppServer] Snapshot received push notification: ${msg.method as string}`,
          );
        }
      } catch {
        logger.debug(`[CodexAppServer] Snapshot fetch ignoring non-JSON line: ${line}`);
      }
    }
  });

  const sendRpc = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextRpcId++;
      pending.set(id, { resolve, reject });
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const sendNotification = (method: string, params?: unknown): void => {
    const msg: { jsonrpc: "2.0"; method: string; params?: unknown } = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    stdin.write(JSON.stringify(msg) + "\n");
  };

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), processTimeout);
  });
  // Every consumer races against it; nothing may be left unhandled once we return.
  timeout.catch(() => {});

  try {
    await Promise.race([
      sendRpc("initialize", {
        clientInfo: { name: RELAY_CODEX_ORIGINATOR, version: "0.0.0" },
        capabilities: { experimentalApi: true },
      }),
      timeout,
    ]);
    sendNotification("initialized");
    return await fn({
      request: (method, params) => Promise.race([sendRpc(method, params), timeout]),
    });
  } finally {
    clearTimeout(timeoutHandle);
    closeChild();
  }
}

/**
 * Codex's Skills & Plugins catalog for one project and Codex home, read from
 * a cold app-server: `skills/list` (every skill Codex would offer in `cwd`,
 * with scope, enabled state and the plugin that ships it) and
 * `plugin/installed` (installed plugins grouped by marketplace). Throws when
 * the app-server can't answer; the caller falls back to the filesystem.
 */
export async function fetchCodexSkillCatalog(options: {
  cwd: string;
  logger: CoreConfig["logger"];
  codexHome?: string;
  processTimeout?: number;
  spawnProcess?: SpawnFn;
  codexPath?: string;
}): Promise<ProviderSkillCatalog> {
  return withCodexColdRpc(
    { ...options, timeoutMessage: "Timed out reading Codex skills" },
    async (rpc) => {
      const [skillsResult, pluginsResult] = await Promise.all([
        rpc.request("skills/list", { cwds: [options.cwd] }),
        // Older Codex versions lack plugins; skills still stand on their own.
        rpc.request("plugin/installed", { cwds: [options.cwd] }).catch((err: unknown) => {
          options.logger.debug(`[CodexAppServer] plugin/installed unavailable: ${err}`);
          return new PluginListError(err instanceof Error ? err.message : String(err));
        }),
      ]);
      if (pluginsResult instanceof PluginListError) {
        return {
          ...normalizeCodexSkillCatalog(skillsResult, null, options.cwd),
          warning: `Couldn't list plugins: ${pluginsResult.message}`,
        };
      }
      return normalizeCodexSkillCatalog(skillsResult, pluginsResult, options.cwd);
    },
  );
}

class PluginListError extends Error {}

/**
 * Pure mapping of `skills/list` + `plugin/installed` results (exported for
 * tests). Throws on an unrecognized `skills/list` payload so the caller falls
 * back to the filesystem rather than reporting "no skills".
 */
export function normalizeCodexSkillCatalog(
  skillsResult: unknown,
  pluginsResult: unknown,
  cwd: string,
): ProviderSkillCatalog {
  const rawSkills = extractCodexSkillEntries(skillsResult, cwd);
  if (!rawSkills) throw new Error("Unrecognized skills/list response");
  const skills: CatalogSkill[] = rawSkills.flatMap((value) => {
    const skill = asRecord(value);
    const name = getString(skill?.name);
    if (!skill || !name) return [];
    const iface = asRecord(skill.interface);
    const pluginId = getString(skill.pluginId);
    const description =
      getString(skill.description) ??
      getString(skill.shortDescription) ??
      getString(iface?.shortDescription);
    const displayName = getString(iface?.displayName);
    return [
      {
        provider: "codex" as const,
        kind: "skill" as const,
        name,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
        scope: pluginId ? "plugin" : normalizeCatalogScope(getString(skill.scope)),
        ...(pluginId ? { pluginId } : {}),
        ...(getString(skill.path) ? { path: getString(skill.path) } : {}),
        ...(typeof skill.enabled === "boolean" ? { enabled: skill.enabled } : {}),
        invocation: `$${name}`,
      },
    ];
  });

  const itemCounts = new Map<string, number>();
  for (const skill of skills) {
    if (skill.pluginId) itemCounts.set(skill.pluginId, (itemCounts.get(skill.pluginId) ?? 0) + 1);
  }
  const marketplaces = asRecord(pluginsResult)?.marketplaces;
  const plugins: CatalogPlugin[] = (Array.isArray(marketplaces) ? marketplaces : []).flatMap(
    (value) => {
      const marketplace = asRecord(value);
      const marketplaceName = getString(marketplace?.name);
      const entries = Array.isArray(marketplace?.plugins) ? marketplace.plugins : [];
      return entries.flatMap((entry) => {
        const plugin = asRecord(entry);
        const id = getString(plugin?.id);
        if (!plugin || !id || plugin.installed === false) return [];
        const iface = asRecord(plugin.interface);
        const version = getString(plugin.version) ?? getString(plugin.localVersion);
        const description = getString(iface?.shortDescription);
        const displayName = getString(iface?.displayName);
        const disabledReason = getString(plugin.disabledReason);
        return [
          {
            provider: "codex" as const,
            id,
            name: getString(plugin.name) ?? id.split("@")[0],
            ...(displayName ? { displayName } : {}),
            ...(description ? { description } : {}),
            ...(version ? { version } : {}),
            ...(marketplaceName ? { marketplace: marketplaceName } : {}),
            ...(typeof plugin.enabled === "boolean" ? { enabled: plugin.enabled } : {}),
            ...(disabledReason ? { disabledReason } : {}),
            // Codex ships these with the CLI/app rather than the user installing them.
            ...(marketplaceName === "openai-bundled" ? { builtin: true } : {}),
            itemCount: itemCounts.get(id) ?? 0,
          },
        ];
      });
    },
  );

  return {
    provider: "codex",
    source: "provider",
    skills: skills.sort(compareCatalogSkills),
    plugins: plugins.sort(compareCatalogPlugins),
  };
}

export async function fetchCodexProviderGlobalStateSnapshot({
  rateLimitsOnly = false,
  ...options
}: CodexProviderGlobalStateSnapshotOptions): Promise<import("#core/types.js").ProviderGlobalState> {
  return withCodexColdRpc(options, async (rpc) => {
    const skip = Promise.resolve(null);
    const [mcpResult, appResult, accountResult, rateLimitsResult] = await Promise.all([
      rateLimitsOnly ? skip : rpc.request("mcpServerStatus/list", {}).catch(() => null),
      rateLimitsOnly ? skip : rpc.request("app/list", {}).catch(() => null),
      rateLimitsOnly
        ? skip
        : rpc.request("account/read", { refreshToken: false }).catch(() => null),
      rpc.request("account/rateLimits/read", undefined).catch(() => null),
    ]);

    const appPayload = asRecord(appResult);
    const account = normalizeCodexAccountSnapshot(accountResult) ?? undefined;

    // A cold app-server answers account/rateLimits/read with the full
    // reading (verified against 0.16x), so this is a complete snapshot.
    const rateLimits = normalizeCodexRateLimitsSnapshot(rateLimitsResult);

    if (rateLimitsOnly) {
      return {
        provider: "codex",
        account: rateLimits?.length ? { rateLimits, rateLimitsFetchedAt: Date.now() } : undefined,
        updatedAt: Date.now(),
      };
    }
    return {
      provider: "codex",
      account:
        account || rateLimits?.length
          ? {
              ...(account ?? {}),
              rateLimits,
              ...(rateLimits?.length ? { rateLimitsFetchedAt: Date.now() } : {}),
            }
          : undefined,
      mcpServers: normalizeMcpServerStatusSnapshot(mcpResult),
      apps: getStringArray(appPayload?.apps ?? appPayload?.items ?? appResult),
      updatedAt: Date.now(),
    };
  });
}

// =============================================================================
// Account identity (one login per CODEX_HOME)
// =============================================================================

/** What Relay knows about the login held by one Codex home. */
export interface CodexAccountIdentitySnapshot {
  probeState: "unknown" | "probing" | "ok" | "error";
  identity?: ProviderAccountStatus;
  probeError?: string;
  probedAt?: number;
}

interface CodexAccountIdentityCacheEntry extends CodexAccountIdentitySnapshot {
  inflight: Promise<CodexAccountIdentitySnapshot> | null;
}

/** Re-probe an identity older than this (matches Claude's and the model-discovery TTL). */
export const CODEX_ACCOUNT_IDENTITY_TTL_MS = 30 * 60 * 1000;

const codexAccountIdentityCache = new Map<string, CodexAccountIdentityCacheEntry>();

function publicCodexIdentitySnapshot(
  entry: CodexAccountIdentityCacheEntry | undefined,
): CodexAccountIdentitySnapshot {
  if (!entry) return { probeState: "unknown" };
  const snapshot: CodexAccountIdentitySnapshot = { probeState: entry.probeState };
  if (entry.identity) snapshot.identity = entry.identity;
  if (entry.probeError) snapshot.probeError = entry.probeError;
  if (entry.probedAt) snapshot.probedAt = entry.probedAt;
  return snapshot;
}

/**
 * Map the global-state account (from `account/read`) onto an identity, or
 * undefined when the home holds no login. "Signed in" needs an actual account
 * signal — email, plan, or an account-type label (ChatGPT / API key). The
 * `auth_required` status is not one: a home with no `auth.json` reports only
 * that, and a signed-in ChatGPT home reports it alongside the account (it
 * describes the model provider, not the login), so it is dropped from the
 * identity. Rate limits are state, not identity.
 */
export function codexAccountIdentityFromStatus(
  account: ProviderAccountStatus | undefined,
): ProviderAccountStatus | undefined {
  if (!account) return undefined;
  if (!account.email && !account.plan && !account.label) return undefined;
  const identity: ProviderAccountStatus = {};
  if (account.email) identity.email = account.email;
  if (account.plan) identity.plan = account.plan;
  if (account.label) identity.label = account.label;
  if (account.status && account.status !== "auth_required") identity.status = account.status;
  return identity;
}

/** Synchronous read of the cached identity for a Codex home (never probes). */
export function getCodexAccountIdentitySnapshot(codexHome: string): CodexAccountIdentitySnapshot {
  return publicCodexIdentitySnapshot(
    codexAccountIdentityCache.get(normalizeCodexHomeDir(codexHome)),
  );
}

/** Test seam: forget every cached identity. */
export function clearCodexAccountIdentityCache(): void {
  codexAccountIdentityCache.clear();
}

/**
 * Probe which account a Codex home is logged in as, by spawning a short-lived
 * `codex app-server` pinned to that home (`CODEX_HOME`) and reading its
 * account — the same cold snapshot provider global state uses; no thread, no
 * tokens. Results are cached per home for CODEX_ACCOUNT_IDENTITY_TTL_MS;
 * concurrent callers share one in-flight probe; `force` bypasses the TTL
 * (never the in-flight dedupe). A home with no login is "Not signed in".
 */
export function probeCodexAccountIdentity(
  codexHome: string,
  logger: CoreConfig["logger"],
  options: {
    force?: boolean;
    spawnProcess?: SpawnFn;
    codexPath?: string;
    processTimeout?: number;
  } = {},
): Promise<CodexAccountIdentitySnapshot> {
  const key = normalizeCodexHomeDir(codexHome);
  const existing = codexAccountIdentityCache.get(key);
  if (existing?.inflight) return existing.inflight;
  if (
    !options.force &&
    existing?.probedAt &&
    existing.probeState !== "unknown" &&
    Date.now() - existing.probedAt < CODEX_ACCOUNT_IDENTITY_TTL_MS
  ) {
    return Promise.resolve(publicCodexIdentitySnapshot(existing));
  }

  const entry: CodexAccountIdentityCacheEntry = {
    ...existing,
    probeState: "probing",
    inflight: null,
  };
  codexAccountIdentityCache.set(key, entry);

  const finish = (patch: Partial<CodexAccountIdentitySnapshot>): CodexAccountIdentitySnapshot => {
    const current = codexAccountIdentityCache.get(key) ?? entry;
    Object.assign(current, patch, { inflight: null, probedAt: Date.now() });
    codexAccountIdentityCache.set(key, current);
    return publicCodexIdentitySnapshot(current);
  };

  entry.inflight = (async () => {
    const codexPath = options.codexPath ?? findCodexBinary();
    if (!codexPath) {
      return finish({
        probeState: "error",
        probeError: "Codex CLI not found",
        identity: undefined,
      });
    }
    try {
      const state = await fetchCodexProviderGlobalStateSnapshot({
        // The account read is home-scoped, not project-scoped; the home itself
        // is a cwd that always exists for a registered login.
        cwd: existsSync(key) ? key : homedir(),
        logger,
        codexHome: key,
        codexPath,
        ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
        ...(options.processTimeout ? { processTimeout: options.processTimeout } : {}),
      });
      const identity = codexAccountIdentityFromStatus(state.account);
      if (!identity) {
        return finish({ probeState: "error", probeError: "Not signed in", identity: undefined });
      }
      logger.info(
        `[CodexAppServer] account probe for ${key}: ${identity.email ?? identity.label ?? identity.plan}`,
      );
      return finish({ probeState: "ok", identity, probeError: undefined });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.debug(`[CodexAppServer] account probe for ${key} failed: ${message}`);
      return finish({ probeState: "error", probeError: message, identity: undefined });
    }
  })();
  return entry.inflight;
}
