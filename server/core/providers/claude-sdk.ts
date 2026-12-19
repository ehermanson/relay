/**
 * Claude SDK Session Provider
 *
 * Wraps @anthropic-ai/claude-agent-sdk's query() function to implement
 * the ProviderSession interface. Replaces the process-per-message CLI approach
 * with a long-lived session using an async iterable prompt queue.
 *
 * Key differences from CLI provider:
 * - Single query() call per session (multi-turn via prompt queue)
 * - canUseTool callback for permissions (no SIGINT + retry dance)
 * - Typed SDKMessage stream (no JSONL line parsing)
 * - Immediate session ID (no captureSessionId scanning)
 * - Live model/permission switching (no process restart)
 */

import { EventEmitter } from "events";
import { resolve } from "node:path";
import {
  buildClaudeSpawnEnv,
  claudeConfigDirEnvMode,
  defaultClaudeConfigDir,
  findClaudeBinary,
  recordClaudeConfigDirEnvMode,
  resolveClaudeConfigDir,
  type ClaudeConfigDirEnvMode,
} from "#core/providers/claude-cli.js";
import type {
  OutputMessage,
  ExitMessage,
  ActivityMessage,
  EditToolInput,
  McpResourceLink,
  TaskItem,
  FileChange,
  SessionStats,
  ProviderRequest,
  ProviderRuntimeBinding,
  ProviderRuntimeMode,
  ProviderSessionBootstrap,
  RelayMcpEndpoint,
  UserInputQuestion,
  SystemEventMessage,
  ProviderRateLimitStatus,
  ProviderAccountStatus,
  AgentInfo,
  AgentUpdateMessage,
  UserMessage,
} from "#core/types.js";
import type { CoreConfig } from "#core/config.js";
import type { ProviderSession } from "#core/provider.js";
import {
  describeToolUse,
  describeToolDetail,
  extractInputDescription,
  capDetail,
  getContextWindow,
  TASK_TOOLS,
  FILE_WRITE_TOOLS,
  buildToolResultActivity,
  extractToolResultText,
  isAgentDelegationTool,
} from "#core/tools.js";
import {
  buildAgentResultInfo,
  buildAgentSpawnInfo,
  buildTaskNotificationInfo,
  classifyUserEnvelope,
  findAgentKeyByProviderId,
  mapTaskStatus,
  mergeAgentInfo,
  type UserMessageOrigin,
} from "#core/agent-messages.js";
import { buildSessionInitEvent } from "#core/session-init.js";
import { getInstalledVersion } from "#core/provider-versions.js";
import { compareSemver } from "#core/semver.js";
import {
  RELAY_MCP_CLAUDE_TOOL_PREFIX,
  RELAY_MCP_SERVER_NAME,
  RELAY_MCP_TOKEN_ENV,
  RELAY_MCP_TOOL_TIMEOUT_MS,
  RELAY_ORCHESTRATION_CLAUDE_NOTE,
  RELAY_ORCHESTRATION_INSTRUCTIONS,
} from "#core/orchestration/instructions.js";
import { isPathWithinWorkspace } from "#core/workspace-paths.js";
import { MessageUsageTracker } from "#core/message-usage.js";
import { extFromPath } from "#core/paths.js";
import { claudeStopReasonNotice } from "#core/providers/claude-stop-reason.js";
import { createPatch } from "diff";

function countPatchLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

// =============================================================================
// SDK Types — imported dynamically to avoid hard dep at module level
// =============================================================================

// Re-declare the subset of SDK types we need. The actual SDK is imported
// dynamically in create() so the module doesn't fail if the SDK isn't installed.
// These mirror @anthropic-ai/claude-agent-sdk's exports.

interface SDKUserMessage {
  type: "user";
  message: { role: "user"; content: Array<{ type: "text"; text: string }> };
  /** Spawning tool_use id when the frame belongs to a subagent; null for the root conversation. */
  parent_tool_use_id: string | null;
  session_id: string;
}

interface SDKMessageBase {
  type: string;
  uuid?: string;
  session_id?: string;
}

/** Minimal subset of the Query interface we use */
interface AccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
  /** Active API backend; OAuth identity fields only apply to "firstParty". */
  apiProvider?: string;
}

/**
 * Minimal subset of the SDK's experimental get_usage response (SDK >= 0.3.169).
 * The shape is explicitly unstable — every field is validated defensively at
 * the access site rather than trusted from this declaration.
 */
interface SdkUsageSnapshot {
  subscription_type?: string | null;
  rate_limits_available?: boolean;
  rate_limits?: Record<string, unknown> | null;
}

/** Context usage breakdown from getContextUsage() */
interface ContextUsage {
  categories: {
    name: string;
    tokens: number;
    color: string;
    isDeferred?: boolean;
    kind?: "used" | "free" | "buffer" | "deferred";
  }[];
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens: number;
  percentage: number;
  model: string;
}

/** Subset of SDKContextUsage from the /context command result (SDK >= 0.3.232) */
interface SdkContextUsage {
  model: string;
  total_tokens: number;
  raw_max_tokens: number;
  categories: { name: string; tokens: number; kind: "used" | "free" | "buffer" | "deferred" }[];
}

/** Model capability info from supportedModels() */
interface SdkModelInfo {
  value: string;
  /** Canonical model id the alias resolves to (e.g. "sonnet" → "claude-sonnet-5").
   *  Newer CLIs only — always feature-detect. */
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: ("low" | "medium" | "high" | "xhigh" | "max")[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

interface QueryHandle extends AsyncIterable<SDKMessageBase> {
  /** Interrupt the running turn. Pass `cancel_queued: true` when the CLI
   *  advertises `interrupt_cancel_queued_v1` to also cancel queued messages. */
  interrupt(opts?: { cancel_queued?: boolean }): Promise<void>;
  /** Stop one background task by its `task_id`; emits a 'stopped' task_notification. */
  stopTask?(taskId: string): Promise<void>;
  /** Resolves with the mode now in effect (SDK >= 0.3.332), which can differ from the one asked for. */
  setPermissionMode(
    mode: "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto",
  ): Promise<{ mode?: string } | undefined | void>;
  setModel(model?: string): Promise<void>;
  setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  accountInfo(): Promise<AccountInfo>;
  getContextUsage(): Promise<ContextUsage>;
  supportedModels(): Promise<SdkModelInfo[]>;
  /**
   * Structured /usage snapshot (SDK >= 0.3.169): plan rate-limit utilization
   * windows. Optional — older SDKs lack it; the name will change when the SDK
   * stabilizes the API, so always feature-detect before calling.
   */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(): Promise<SdkUsageSnapshot>;
  close(): void | Promise<void>;
}

/** WarmQuery from startup() — pre-warmed SDK subprocess */
interface WarmQuery {
  query(prompt: string | AsyncIterable<SDKUserMessage>): QueryHandle;
  close(): void;
}

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    signal: AbortSignal;
    suggestions?: Array<{ type: string; [key: string]: unknown }>;
    toolUseID: string;
    agentID?: string;
    decisionReason?: string;
  },
) => Promise<
  | {
      behavior: "allow";
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: Array<{ type: string; [key: string]: unknown }>;
    }
  | { behavior: "deny"; message: string; interrupt?: boolean }
>;

interface SDKOptions {
  cwd?: string;
  model?: string;
  resume?: string;
  resumeSessionAt?: string;
  /** With `resume`: continue under a new session id (aside forks). */
  forkSession?: boolean;
  permissionMode?: string;
  allowDangerouslySkipPermissions?: boolean;
  includePartialMessages?: boolean;
  /**
   * Forward subagent text/thinking as assistant/user frames carrying
   * `parent_tool_use_id`. Without it only child tool_use/tool_result frames
   * arrive, so nested transcripts would have no prose.
   */
  forwardSubagentText?: boolean;
  canUseTool?: CanUseTool;
  env?: Record<string, string | undefined>;
  allowedTools?: string[];
  mcpServers?: Record<
    string,
    { type: "http"; url: string; headers?: Record<string, string>; timeout?: number }
  >;
  disallowedTools?: string[];
  additionalDirectories?: string[];
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  settings?: Record<string, unknown>;
  /**
   * Declares that this host renders a per-task stop wired to `stopTask`. With
   * it, an interrupt ends the turn but spares running background agents.
   */
  perTaskStopAffordance?: boolean;
  systemPrompt?:
    | string
    | {
        type: "preset";
        preset: "claude_code";
        append?: string;
        excludeDynamicSections?: boolean;
      };
  pathToClaudeCodeExecutable?: string;
  /** How inline `settings` reach Claude Code: stdin (`initialize`, CLI >= 2.1.327) or `--settings`. */
  settingsDelivery?: "argv" | "initialize";
  /** How `mcpServers` reach Claude Code: stdin (`initialize`, CLI >= 2.1.326) or `--mcp-config`. */
  mcpServersDelivery?: "argv" | "initialize";
}

type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: SDKOptions;
}) => QueryHandle;

type StartupFn = (params?: {
  options?: SDKOptions;
  initializeTimeoutMs?: number;
}) => Promise<WarmQuery>;

// =============================================================================
// Prompt Queue
// =============================================================================

/**
 * Simple async iterable backed by an array + resolver queue.
 * push() enqueues a message; terminate() signals end of iteration.
 */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private resolvers: Array<(value: IteratorResult<SDKUserMessage>) => void> = [];
  private done = false;

  push(message: SDKUserMessage): void {
    if (this.done) return;
    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver({ done: false, value: message });
    } else {
      this.queue.push(message);
    }
  }

  terminate(): void {
    if (this.done) return;
    this.done = true;
    for (const resolver of this.resolvers.splice(0)) {
      resolver({ done: true, value: undefined as unknown as SDKUserMessage });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const queued = this.queue.shift();
        if (queued) return Promise.resolve({ done: false as const, value: queued });
        if (this.done)
          return Promise.resolve({
            done: true as const,
            value: undefined as unknown as SDKUserMessage,
          });
        return new Promise((resolve) => {
          this.resolvers.push(resolve);
        });
      },
    };
  }
}

// =============================================================================
// Pending Permission
// =============================================================================

interface PendingPermission {
  toolName: string;
  toolUseId: string;
  input: Record<string, unknown>;
  suggestions?: Array<{ type: string; [key: string]: unknown }>;
  resolve: (
    result:
      | {
          behavior: "allow";
          updatedInput?: Record<string, unknown>;
          updatedPermissions?: Array<{ type: string; [key: string]: unknown }>;
        }
      | { behavior: "deny"; message: string; interrupt?: boolean },
  ) => void;
}

interface PendingStreamMessage {
  textByIndex: Map<number, string>;
  textOrder: number[];
  hasToolUse: boolean;
  hasThinking: boolean;
}

/**
 * Per-agent streaming bookkeeping. The SDK interleaves root and subagent
 * frames on one stream (child frames carry `parent_tool_use_id`), so every
 * accumulator is keyed by agent — a shared one would merge concurrent agents'
 * text into each other and into the orchestrator's turn.
 */
interface AgentStreamState {
  pending: PendingStreamMessage | null;
  /** Text for the current message was already emitted via streaming deltas. */
  hasStreamedText: boolean;
  /** Thinking blocks already emitted for the current message (partials re-send the array). */
  emittedThinkingCount: number;
}

/** Stream-state key for the root conversation (frames without `parent_tool_use_id`). */
const ROOT_STREAM_KEY = "root";

function newAgentStreamState(): AgentStreamState {
  return { pending: null, hasStreamedText: false, emittedThinkingCount: 0 };
}

/** Relay agent key for a frame: the spawning tool_use id, or undefined for root. */
function frameAgentKey(msg: Record<string, unknown>): string | undefined {
  const parent = msg.parent_tool_use_id;
  return typeof parent === "string" && parent ? parent : undefined;
}

// =============================================================================
// Tool / State Tracking
// =============================================================================

/** Max auto-continue attempts per user message to prevent runaway loops */
const MAX_AUTO_CONTINUES = 25;

/**
 * Relay effort value for Claude Code's `ultracode` session mode (the tier above
 * max). It is a flag setting, not an SDK effort level: the CLI owns the effort
 * that goes with it, so Relay sends no `effort` alongside.
 */
const ULTRACODE_EFFORT = "ultracode";

function toSdkEffort(effort: string | undefined): SDKOptions["effort"] {
  if (effort === ULTRACODE_EFFORT) return undefined;
  return effort as SDKOptions["effort"];
}

/**
 * Tools an aside session never gets: writes, plan-mode transitions (they
 * would raise a plan review) and delegation — subagents and Relay delegates
 * don't inherit the aside's read-only guard, and messaging other chats would
 * leak the aside into them. Paired with canUseTool denying approvals.
 */
/**
 * Claude Code's own artifact tools (publish to claude.ai). Relay has its own
 * Artifacts (`artifact_write` on Relay's MCP server), so Relay-managed
 * sessions never get these: one meaning of the word. Names verified against
 * CLI 2.1.332; unknown names are ignored by older CLIs.
 */
export const CLAUDE_NATIVE_ARTIFACT_TOOLS = [
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "ArtifactCheck",
];

const READ_ONLY_DISALLOWED_TOOLS = [
  ...FILE_WRITE_TOOLS,
  "MultiEdit",
  "ExitPlanMode",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "Agent",
  "Task",
  "AskUserQuestion",
  "mcp__relay__delegate_task",
  "mcp__relay__chat_send",
  "mcp__relay__chat_create",
  "mcp__relay__automation_create",
  "mcp__relay__automation_update",
  "mcp__relay__automation_report",
];

// =============================================================================
// ClaudeSdkSession
// =============================================================================

export interface ClaudeSdkSessionOptions {
  /** Working directory for the session */
  cwd: string;
  /** Model to use (e.g. "claude-opus-4-6") */
  model?: string;
  /** Reasoning effort level (low/medium/high/max) */
  reasoningEffort?: string;
  /** Enable fast mode */
  fastMode?: boolean;
  /** Initial runtime mode (defaults to "approval-required") */
  runtimeMode?: ProviderRuntimeMode;
  /** Session ID to resume */
  resumeSessionId?: string;
  /**
   * Fork this session into a new one (aside chats): `resume` + `forkSession`,
   * pinned at `cursor` (a transcript chain uuid) when given.
   */
  forkFrom?: { sessionId: string; cursor?: string };
  /** Read-only side thread: no edits, no delegation, no permission prompts. */
  readOnly?: boolean;
  /**
   * The chat's token totals before this process (a resume). Usage is counted
   * per process from its own frames, so a resumed session continues from these
   * instead of restarting the chat's totals at zero.
   */
  initialStats?: SessionStats;
  /** Logger from CoreConfig */
  logger: CoreConfig["logger"];
  /** Process timeout in ms (0 = no timeout) */
  processTimeout?: number;
  /** Pre-approved tools from a previous session */
  allowedTools?: string[];
  /** Injected query function (for testing) */
  queryFn?: QueryFn;
  /** Structured bootstrap context delivered once when the session is created */
  bootstrapContext?: ProviderSessionBootstrap;
  /**
   * Claude config dir the CLI must run against (providerDirs.claude). Pinned
   * via CLAUDE_CONFIG_DIR so the session writes its transcript where Relay
   * indexes it, whatever the server process inherited.
   */
  configDir?: string;
  /** Relay's MCP endpoint and this chat's token (see `ProviderSessionOptions.relayMcp`). */
  relayMcp?: RelayMcpEndpoint;
  /** Directories outside `cwd` the session may read and write (its Workstream's folder). */
  additionalDirectories?: string[];
}

export interface ClaudeSdkSession extends ProviderSession {
  /** The session ID assigned by the SDK (available after first message from stream) */
  readonly sessionId: string | undefined;
  /** Return accumulated rate limit data (get_usage snapshot + live events), if any. */
  getRateLimitSnapshot(): import("#core/types.js").ProviderRateLimitStatus[] | undefined;
}

/** Cached SDK functions — resolved once, reused for all sessions. */
let cachedQueryFn: QueryFn | null = null;
let cachedStartupFn: StartupFn | null = null;

/**
 * Resolve the claude CLI executable for SDK spawns (sessions and discovery
 * probes). Prefer the system-installed CLI: it auto-updates (and is covered by
 * Relay's provider-version advisory + update flow), so model discovery tracks
 * the freshest CLI instead of the snapshot bundled inside the SDK package —
 * which only changes when Relay's lockfile pin is bumped. Returns undefined
 * (= SDK bundled CLI) when no system CLI is found or when
 * RELAY_CLAUDE_SDK_USE_BUNDLED_CLI is set as an escape hatch.
 */
function resolveClaudeExecutablePath(): string | undefined {
  if (process.env.RELAY_CLAUDE_SDK_USE_BUNDLED_CLI) return undefined;
  return findClaudeBinary() ?? undefined;
}

/**
 * Oldest Claude Code that reads inline settings and MCP servers from the
 * initialize request on stdin (settings need 2.1.327, MCP servers 2.1.326).
 */
const STDIN_DELIVERY_MIN_CLI_VERSION = "2.1.327";

/** `--version` of each system CLI path, probed in the background. */
const claudeCliVersions = new Map<string, string | null | Promise<void>>();

/** Start a `--version` probe for this CLI unless one is known or running. */
function primeClaudeCliVersion(binary: string): void {
  if (claudeCliVersions.has(binary)) return;
  claudeCliVersions.set(
    binary,
    getInstalledVersion(binary).then((version) => {
      claudeCliVersions.set(binary, version);
    }),
  );
}

/**
 * Executable options shared by every SDK spawn. Settings and MCP servers go
 * over stdin when the CLI can read them there, which keeps them (and any
 * credentials in `env`/`headers`) off the command line and silences the SDK's
 * deprecation of the implicit `argv` default. An older CLI, or one whose
 * version isn't known yet (the first spawn after start), keeps `argv`: under
 * `initialize` an old CLI fails at startup. The bundled CLI always qualifies.
 */
function claudeExecutableOptions(): Pick<
  SDKOptions,
  "pathToClaudeCodeExecutable" | "settingsDelivery" | "mcpServersDelivery"
> {
  const binary = resolveClaudeExecutablePath();
  if (!binary) return { settingsDelivery: "initialize", mcpServersDelivery: "initialize" };
  primeClaudeCliVersion(binary);
  const version = claudeCliVersions.get(binary);
  const delivery =
    typeof version === "string" && compareSemver(version, STDIN_DELIVERY_MIN_CLI_VERSION) >= 0
      ? "initialize"
      : "argv";
  return {
    pathToClaudeCodeExecutable: binary,
    settingsDelivery: delivery,
    mcpServersDelivery: delivery,
  };
}

/**
 * Per-config-dir cache of what the SDK discovered for one account: the model
 * list (with the time it was last probed and any in-flight refresh), the raw
 * accountInfo() payload, and the get_usage rate-limit snapshot. Keyed by the
 * normalized config dir — the server's own dir is just one entry — so a
 * second account's session or picker probe never clobbers the first's.
 * Populated eagerly by prewarmSdk() for the default dir, lazily by
 * refreshSdkDiscoveredModelsIfStale() / probeClaudeAccountIdentity() for
 * others, and refreshed by live sessions bound to each dir.
 */
interface SdkDiscoveryEntry {
  models: SdkModelInfo[] | null;
  /** When the model list was last probed (prewarm, session discovery, or refresh). */
  modelsProbedAt: number;
  /** In-flight staleness refresh, deduped so concurrent callers share one probe. */
  modelsRefreshInFlight: Promise<void> | null;
  /** accountInfo() — plan/email/org. */
  accountInfo: AccountInfo | null;
  /**
   * Plan rate-limit utilization from the experimental get_usage snapshot
   * (SDK >= 0.3.169), refreshed by sessions (snapshot fetch + live
   * rate_limit_event), so the UI can show utilization before any turn runs.
   */
  rateLimits: ProviderRateLimitStatus[] | null;
  /** Extra-usage spend from the same snapshot. */
  spendLimit: import("#core/types.js").SpendLimit | null;
  /** When `rateLimits` was last read from a full get_usage snapshot (0 = never). */
  rateLimitsFetchedAt: number;
  /** In-flight standalone usage fetch, deduped per dir. */
  usageInFlight: Promise<ClaudeUsage | null> | null;
}

/** One full get_usage reading: every plan window that currently applies, plus spend. */
export interface ClaudeUsage {
  rateLimits: ProviderRateLimitStatus[];
  spendLimit: import("#core/types.js").SpendLimit | null;
  fetchedAt: number;
}

const sdkDiscovery = new Map<string, SdkDiscoveryEntry>();

/** Normalize a config dir for cache keys: trailing slashes off. */
function discoveryKey(configDir: string): string {
  return configDir.trim().replace(/\/+$/, "") || "/";
}

function discoveryEntry(configDir: string = resolveClaudeConfigDir()): SdkDiscoveryEntry {
  const key = discoveryKey(configDir);
  let entry = sdkDiscovery.get(key);
  if (!entry) {
    entry = {
      models: null,
      modelsProbedAt: 0,
      modelsRefreshInFlight: null,
      accountInfo: null,
      rateLimits: null,
      spendLimit: null,
      rateLimitsFetchedAt: 0,
      usageInFlight: null,
    };
    sdkDiscovery.set(key, entry);
  }
  return entry;
}

/** Test seam: forget every per-dir discovery cache. */
export function clearSdkDiscoveryCache(): void {
  sdkDiscovery.clear();
}

/** Re-probe the model list this often — new models are published server-side,
 *  so a long-running Relay must not serve a boot-time snapshot forever. */
const SDK_MODELS_REFRESH_INTERVAL_MS = 30 * 60_000;

/** One accumulated rate-limit window: utilization as 0-1 fraction, resetsAt as epoch seconds. */
type RateLimitWindowData = {
  utilization: number | undefined;
  resetsAt: number | undefined;
  status: string | undefined;
};

/** Minimum interval between get_usage snapshot probes (per session). */
const USAGE_PROBE_MIN_INTERVAL_MS = 60_000;

/** Known rateLimitType → window duration in minutes. */
const RATE_LIMIT_WINDOW_MINUTES: Record<string, number> = {
  five_hour: 300,
  seven_day: 10080,
  seven_day_opus: 10080,
  seven_day_sonnet: 10080,
  seven_day_oauth_apps: 10080,
  seven_day_overage_included: 10080,
  overage: 10080,
};

/** Window keys in the get_usage response that map onto plan rate-limit windows. */
const USAGE_RATE_LIMIT_WINDOW_KEYS = [
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_oauth_apps",
] as const;

const MODEL_SCOPED_PREFIX = "model_scoped/";

/** Build the normalized ProviderRateLimitStatus array from accumulated windows. */
function buildRateLimitsFromWindows(
  windows: Map<string, RateLimitWindowData>,
): ProviderRateLimitStatus[] {
  return [...windows.entries()].map(([type, data]) => {
    const usedPercent = typeof data.utilization === "number" ? data.utilization * 100 : undefined;
    const isModelScoped = type.startsWith(MODEL_SCOPED_PREFIX);
    const displayName = isModelScoped ? type.slice(MODEL_SCOPED_PREFIX.length) : undefined;
    return {
      name: displayName ?? type,
      scope: type,
      windows: [
        {
          usedPercent,
          remaining:
            typeof usedPercent === "number"
              ? Math.max(0, Math.round(100 - usedPercent))
              : undefined,
          windowMinutes: isModelScoped ? 10080 : RATE_LIMIT_WINDOW_MINUTES[type],
          resetAt: data.resetsAt ? new Date(data.resetsAt * 1000).toISOString() : undefined,
          status: data.status,
        },
      ],
    };
  });
}

/** The raw experimental get_usage snapshot, or null when the SDK lacks the method. */
async function readUsageSnapshot(handle: QueryHandle): Promise<SdkUsageSnapshot | null> {
  const getUsage = handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof getUsage !== "function") return null;
  return (await getUsage.call(handle)) ?? null;
}

function windowsFromUsageSnapshot(
  snapshot: SdkUsageSnapshot | null,
): Map<string, RateLimitWindowData> | null {
  const limits = snapshot?.rate_limits;
  if (!limits || typeof limits !== "object") return null;

  const windows = new Map<string, RateLimitWindowData>();
  for (const key of USAGE_RATE_LIMIT_WINDOW_KEYS) {
    const entry = (limits as Record<string, unknown>)[key];
    if (!entry || typeof entry !== "object") continue;
    const { utilization, resets_at: resetsAt } = entry as Record<string, unknown>;
    const resetsAtEpoch = typeof resetsAt === "string" ? Date.parse(resetsAt) / 1000 : NaN;
    windows.set(key, {
      // get_usage reports utilization as 0-100; events use 0-1 fractions.
      utilization: typeof utilization === "number" ? utilization / 100 : undefined,
      resetsAt: Number.isFinite(resetsAtEpoch) ? resetsAtEpoch : undefined,
      status: undefined, // snapshot has no allowed/warning/rejected signal
    });
  }

  // Per-model weekly windows: model_scoped is an array of { display_name, utilization, resets_at }
  // where utilization is 0-100 and display_name is a server-assigned label (e.g. "Fable").
  const modelScopedRaw = (limits as Record<string, unknown>).model_scoped;
  if (Array.isArray(modelScopedRaw)) {
    for (const entry of modelScopedRaw) {
      if (!entry || typeof entry !== "object") continue;
      const { display_name, utilization, resets_at: resetsAt } = entry as Record<string, unknown>;
      if (typeof display_name !== "string" || !display_name) continue;
      const resetsAtEpoch = typeof resetsAt === "string" ? Date.parse(resetsAt) / 1000 : NaN;
      windows.set(`${MODEL_SCOPED_PREFIX}${display_name}`, {
        utilization: typeof utilization === "number" ? utilization / 100 : undefined,
        resetsAt: Number.isFinite(resetsAtEpoch) ? resetsAtEpoch : undefined,
        status: undefined,
      });
    }
  }

  return windows;
}

/**
 * A full usage reading from a get_usage snapshot, or null when the snapshot
 * carries no rate-limit data at all (signed out, API key, throttled). A valid
 * snapshot with every window null (no usage yet this period) is a reading
 * with no windows — authoritative, so stale windows are dropped.
 */
function usageFromSnapshot(snapshot: SdkUsageSnapshot | null): ClaudeUsage | null {
  const windows = windowsFromUsageSnapshot(snapshot);
  if (!windows) return null;
  return {
    rateLimits: buildRateLimitsFromWindows(windows),
    spendLimit: extraUsageFromSnapshot(snapshot),
    fetchedAt: Date.now(),
  };
}

/** Remember a full usage reading for a dir (prewarm, probe, session, poll). */
function recordUsage(configDir: string, usage: ClaudeUsage): void {
  const entry = discoveryEntry(configDir);
  entry.rateLimits = usage.rateLimits;
  entry.spendLimit = usage.spendLimit;
  entry.rateLimitsFetchedAt = usage.fetchedAt;
}

/** The last full usage reading for a dir, if any. */
export function getSdkDiscoveredUsage(configDir?: string): ClaudeUsage | null {
  const entry = sdkDiscovery.get(discoveryKey(configDir ?? resolveClaudeConfigDir()));
  if (!entry?.rateLimits || !entry.rateLimitsFetchedAt) return null;
  return {
    rateLimits: entry.rateLimits,
    spendLimit: entry.spendLimit,
    fetchedAt: entry.rateLimitsFetchedAt,
  };
}

/**
 * Read plan usage for one config dir the way Usage-Meter does: a short-lived
 * warm CLI subprocess under the dir's credential keying, one get_usage
 * control request, close. Zero tokens. Concurrent callers share one fetch.
 * Returns null when the SDK is unavailable or the snapshot has no data.
 */
export function fetchClaudeUsage(
  configDir: string,
  logger: CoreConfig["logger"],
): Promise<ClaudeUsage | null> {
  const entry = discoveryEntry(configDir);
  if (entry.usageInFlight) return entry.usageInFlight;
  const run = (async (): Promise<ClaudeUsage | null> => {
    if (!cachedStartupFn) return null;
    const mode = claudeConfigDirEnvMode(configDir);
    const warm = await cachedStartupFn({
      options: {
        ...claudeExecutableOptions(),
        env: buildClaudeSpawnEnv(configDir, process.env, mode) as Record<
          string,
          string | undefined
        >,
      },
      initializeTimeoutMs: 30_000,
    });
    const promptQueue = new PromptQueue();
    const handle = warm.query(promptQueue);
    try {
      // The request itself has no timeout: a CLI that never answers would
      // otherwise hold this fetch (and the poller's slot) open for good.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const snapshot = await Promise.race([
        readUsageSnapshot(handle),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("get_usage timed out")), 30_000);
        }),
      ]).finally(() => clearTimeout(timer));
      const usage = usageFromSnapshot(snapshot);
      if (usage) recordUsage(configDir, usage);
      else logger.debug(`[SdkSession] get_usage for ${configDir} returned no rate-limit data`);
      return usage;
    } finally {
      promptQueue.terminate();
      try {
        await handle.close();
      } catch {
        /* ignore close errors */
      }
    }
  })().finally(() => {
    entry.usageInFlight = null;
  });
  entry.usageInFlight = run;
  return run;
}

/**
 * Extract extra-usage spend from the experimental get_usage snapshot.
 * Returns null when extra_usage is absent or missing required fields.
 */
function extraUsageFromSnapshot(
  snapshot: SdkUsageSnapshot | null,
): import("#core/types.js").SpendLimit | null {
  const limits = snapshot?.rate_limits;
  if (!limits || typeof limits !== "object") return null;
  const extra = (limits as Record<string, unknown>).extra_usage;
  if (!extra || typeof extra !== "object") return null;
  const e = extra as Record<string, unknown>;
  const usedCents = typeof e.used_credits === "number" ? e.used_credits : null;
  if (usedCents === null) return null;
  return {
    usedCents,
    limitCents: typeof e.monthly_limit === "number" ? e.monthly_limit : null,
    utilization: typeof e.utilization === "number" ? e.utilization : null,
    currency: typeof e.currency === "string" && e.currency ? e.currency : "USD",
    // Disabled is when this matters most (extra usage can't cover sends), so
    // keep the snapshot and let the UI flag it rather than hiding it.
    enabled: e.is_enabled !== false,
  };
}

/**
 * Resolve the SDK's `query` and `startup` functions via dynamic import.
 * Caches the result so subsequent calls are synchronous.
 * Call this once at startup (e.g. in InstanceManager.restoreInstances())
 * so that session creation can be synchronous.
 */
export async function resolveQueryFn(): Promise<QueryFn> {
  if (cachedQueryFn) return cachedQueryFn;
  try {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    cachedQueryFn = sdk.query as unknown as QueryFn;
    // startup() is exported but not yet typed in the SDK's .d.ts
    const startupFn = (sdk as Record<string, unknown>).startup;
    if (typeof startupFn === "function") {
      cachedStartupFn = startupFn as unknown as StartupFn;
    }
    return cachedQueryFn;
  } catch (err) {
    throw new Error(
      `@anthropic-ai/claude-agent-sdk is not installed. Install it with: npm install @anthropic-ai/claude-agent-sdk\n${err}`,
    );
  }
}

/**
 * Pre-warm the Claude Code subprocess and eagerly discover available models.
 *
 * startup() spawns a subprocess and completes initialization (including the
 * model list) before returning.  We consume the single-use WarmQuery handle
 * to call supportedModels(), populate this dir's discovery cache entry
 * cache, then close the handle.  This means the /api/provider-models endpoint
 * returns SDK-reported models from the moment the server finishes booting,
 * without waiting for a user to start a managed session.
 *
 * The warm subprocess is closed after probing — session creation still goes
 * through queryFn() as before.  Re-using the warm handle for the first real
 * session is a possible future optimisation but adds complexity around cwd
 * compatibility and canUseTool late-binding.
 */
export async function prewarmSdk(
  logger: CoreConfig["logger"],
  configDir: string = resolveClaudeConfigDir(),
): Promise<void> {
  const entry = discoveryEntry(configDir);
  if (entry.models && entry.accountInfo) return; // already discovered
  if (!cachedStartupFn) return;
  // The default dir has two credential keyings (see claudeConfigDirEnvMode).
  // Inspect the preferred one first and fall through to the other when it is
  // logged out, so boot-time models/account/usage describe the login the user
  // actually has — and every later spawn uses the keying that worked.
  const modes = candidateEnvModes(configDir);
  for (const [index, mode] of modes.entries()) {
    const lastMode = index === modes.length - 1;
    let inspection: ClaudeLoginInspection;
    try {
      inspection = await inspectClaudeLogin(configDir, mode, logger, { withModels: true });
    } catch (err) {
      logger.debug(`[SdkSession] startup() pre-warm (${mode}) failed (non-fatal): ${err}`);
      continue;
    }
    if (!inspection.signedIn && !lastMode) {
      logger.info(
        `[SdkSession] Pre-warm: ${configDir} is not signed in with CLAUDE_CONFIG_DIR ${mode}; trying ${modes[index + 1]}`,
      );
      continue;
    }
    if (inspection.signedIn) recordClaudeConfigDirEnvMode(configDir, mode);
    logger.info(`[SdkSession] Pre-warmed Claude Code subprocess (CLAUDE_CONFIG_DIR ${mode})`);
    if (inspection.models) {
      entry.models = inspection.models;
      entry.modelsProbedAt = Date.now();
      logger.info(`[SdkSession] Pre-warm discovered ${inspection.models.length} models`);
    }
    if (inspection.rawAccount) {
      entry.accountInfo = inspection.rawAccount;
      const mapped = accountInfoToStatus(inspection.rawAccount);
      logger.info(
        hasNamedIdentity(mapped)
          ? `[SdkSession] Pre-warm accountInfo: ${mapped?.email ?? mapped?.label ?? mapped?.plan}`
          : `[SdkSession] Pre-warm accountInfo carried no name: ${JSON.stringify(inspection.rawAccount)}`,
      );
    }
    if (inspection.usage) {
      recordUsage(configDir, inspection.usage);
      logger.info(
        `[SdkSession] Pre-warm usage snapshot: ${inspection.usage.rateLimits.length} rate-limit windows`,
      );
    }
    // The Settings Accounts row for this dir can answer from the pre-warm
    // instead of spawning its own probe.
    seedClaudeAccountIdentity(configDir, inspection);
    return;
  }
}

/**
 * Return SDK-discovered model capabilities for one config dir, if available.
 * Populated eagerly by prewarmSdk() for the server's dir, lazily by
 * refreshSdkDiscoveredModelsIfStale() for other accounts, and refreshed by
 * sessions bound to that dir. Absent `configDir` = the server's resolved dir.
 */
export function getSdkDiscoveredModels(configDir?: string): SdkModelInfo[] | null {
  return sdkDiscovery.get(discoveryKey(configDir ?? resolveClaudeConfigDir()))?.models ?? null;
}

/**
 * Re-probe the SDK model list in the background when the cached snapshot is
 * older than SDK_MODELS_REFRESH_INTERVAL_MS. Fire-and-forget from the provider
 * driver's getModels() — callers get the current cache immediately and the UI's
 * next poll picks up the refreshed list. Anthropic publishes new models
 * server-side (no SDK/CLI update needed), so without this a server running
 * across a release date serves a stale list until restart.
 */
export function refreshSdkDiscoveredModelsIfStale(
  logger: CoreConfig["logger"],
  configDir: string = resolveClaudeConfigDir(),
): Promise<void> {
  if (!cachedStartupFn) return Promise.resolve();
  const entry = discoveryEntry(configDir);
  if (Date.now() - entry.modelsProbedAt < SDK_MODELS_REFRESH_INTERVAL_MS) return Promise.resolve();
  if (entry.modelsRefreshInFlight) return entry.modelsRefreshInFlight;
  entry.modelsRefreshInFlight = (async () => {
    try {
      const warm = await cachedStartupFn({
        options: {
          ...claudeExecutableOptions(),
          env: buildClaudeSpawnEnv(configDir) as Record<string, string | undefined>,
        },
        initializeTimeoutMs: 30_000,
      });
      const promptQueue = new PromptQueue();
      const handle = warm.query(promptQueue);
      try {
        const models = await handle.supportedModels();
        entry.models = models;
        logger.info(
          `[SdkSession] Refreshed model discovery for ${configDir}: ${models.length} models`,
        );
      } finally {
        promptQueue.terminate();
        try {
          await handle.close();
        } catch {
          /* ignore close errors */
        }
      }
    } catch (err) {
      logger.debug(`[SdkSession] model discovery refresh failed (non-fatal): ${err}`);
    } finally {
      // Stamp even on failure so a broken environment retries once per
      // interval instead of spawning a probe on every picker open.
      entry.modelsProbedAt = Date.now();
      entry.modelsRefreshInFlight = null;
    }
  })();
  return entry.modelsRefreshInFlight;
}

/**
 * Return SDK-discovered account info (plan/email/org) for one config dir, if
 * available. Populated eagerly by prewarmSdk() for the server's dir, by the
 * identity probe for other accounts, and refreshed by sessions bound to that
 * dir. Absent `configDir` = the server's resolved dir.
 */
export function getSdkDiscoveredAccountInfo(configDir?: string): AccountInfo | null {
  return sdkDiscovery.get(discoveryKey(configDir ?? resolveClaudeConfigDir()))?.accountInfo ?? null;
}

// =============================================================================
// Account identity probe (per config dir)
// =============================================================================

/**
 * What one Claude config dir reports about its login. Kept separate from the
 * per-dir discovery caches above: those hold what the SDK reported for a
 * dir and feed provider global state; this is per account profile.
 */
export interface ClaudeAccountIdentitySnapshot {
  probeState: "unknown" | "probing" | "ok" | "error";
  identity?: ProviderAccountStatus;
  probeError?: string;
  probedAt?: number;
}

interface ClaudeAccountIdentityCacheEntry extends ClaudeAccountIdentitySnapshot {
  inflight: Promise<ClaudeAccountIdentitySnapshot> | null;
}

/** Re-probe an identity older than this (matches the model-discovery TTL). */
export const CLAUDE_ACCOUNT_IDENTITY_TTL_MS = 30 * 60 * 1000;

const claudeAccountIdentityCache = new Map<string, ClaudeAccountIdentityCacheEntry>();

function accountIdentityCacheKey(configDir: string): string {
  return configDir.trim().replace(/\/+$/, "") || "/";
}

/** Map the SDK's AccountInfo onto Relay's account status (same fields fetchAccountInfo emits). */
const API_PROVIDER_LABELS: Record<string, string> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
  anthropicAws: "Anthropic on AWS",
  anthropicGoogleCloud: "Anthropic on Google Cloud",
  mantle: "Mantle",
  gateway: "Enterprise gateway",
};

/**
 * The one mapping from the SDK's accountInfo() to Relay's account status —
 * used by prewarm promotion, live sessions and profile probes alike.
 *
 * Only a claude.ai OAuth login reports email/organization/subscriptionType.
 * Enterprise gateways, API keys / apiKeyHelper and third-party backends
 * report none of those, yet are signed in — treating "no email" as "not
 * signed in" mislabelled a working enterprise account. So any auth signal
 * counts, and the label describes the auth path when there is no org name.
 */
export function accountInfoToStatus(
  info: AccountInfo | null | undefined,
): ProviderAccountStatus | undefined {
  if (!info) return undefined;
  const account: ProviderAccountStatus = {};
  if (info.subscriptionType) account.plan = info.subscriptionType;
  if (info.email) account.email = info.email;
  if (info.organization) account.label = info.organization;
  // The auth path is `status`, never `label`: global-state merges are shallow,
  // so a prewarm patch carrying only the path must not displace an org name a
  // live session reported. `tokenSource`/`apiKeySource` are "none" when unused
  // — the CLI's literal for "no env token", not a sign-in signal.
  const authPath = describeAuthPath(info);
  if (authPath) account.status = authPath;
  return Object.keys(account).length > 0 ? account : undefined;
}

function isRealSource(value: string | undefined): value is string {
  return !!value && value.trim().toLowerCase() !== "none";
}

function describeAuthPath(info: AccountInfo): string | undefined {
  if (info.apiProvider && info.apiProvider !== "firstParty") {
    return API_PROVIDER_LABELS[info.apiProvider] ?? info.apiProvider;
  }
  if (isRealSource(info.apiKeySource)) return `API key (${info.apiKeySource})`;
  if (isRealSource(info.tokenSource)) return `Auth token (${info.tokenSource})`;
  return undefined;
}

/** True when the CLI told us who the account is, not merely how it authenticates. */
function hasNamedIdentity(account: ProviderAccountStatus | undefined): boolean {
  return !!(account?.email || account?.label || account?.plan);
}

/**
 * The experimental get_usage snapshot as a sign-in signal: it only answers for
 * an authenticated subscription, and carries the plan. Some logins (enterprise
 * seats, at least) report no email/org/plan from accountInfo() at startup even
 * though they are signed in — this is how such a profile still shows as live.
 */
function identityFromUsageSnapshot(
  snapshot: SdkUsageSnapshot | null,
): ProviderAccountStatus | null {
  const limits = snapshot?.rate_limits;
  const hasWindows =
    !!limits && typeof limits === "object" && Object.keys(limits as object).length > 0;
  if (!hasWindows && !snapshot?.subscription_type) return null;
  const identity: ProviderAccountStatus = { status: "Signed in" };
  if (snapshot?.subscription_type) identity.plan = snapshot.subscription_type;
  return identity;
}

function publicIdentitySnapshot(
  entry: ClaudeAccountIdentityCacheEntry | undefined,
): ClaudeAccountIdentitySnapshot {
  if (!entry) return { probeState: "unknown" };
  const snapshot: ClaudeAccountIdentitySnapshot = { probeState: entry.probeState };
  if (entry.identity) snapshot.identity = entry.identity;
  if (entry.probeError) snapshot.probeError = entry.probeError;
  if (entry.probedAt) snapshot.probedAt = entry.probedAt;
  return snapshot;
}

/** Synchronous read of the cached identity for a config dir (never probes). */
export function getClaudeAccountIdentitySnapshot(configDir: string): ClaudeAccountIdentitySnapshot {
  return publicIdentitySnapshot(claudeAccountIdentityCache.get(accountIdentityCacheKey(configDir)));
}

/** Test seam: forget every cached identity. */
export function clearClaudeAccountIdentityCache(): void {
  claudeAccountIdentityCache.clear();
}

interface ClaudeLoginInspection {
  mode: ClaudeConfigDirEnvMode;
  rawAccount: AccountInfo | null;
  /** accountInfo() mapped, with the usage snapshot filling in a nameless login. */
  identity: ProviderAccountStatus | undefined;
  /** Any auth signal from accountInfo(), or a usage snapshot (subscription only). */
  signedIn: boolean;
  models?: SdkModelInfo[];
  usage: ClaudeUsage | null;
}

/** Which env keyings to try for a dir: both for the default dir (preferred first), else explicit. */
function candidateEnvModes(configDir: string): ClaudeConfigDirEnvMode[] {
  const preferred = claudeConfigDirEnvMode(configDir);
  if (resolve(configDir) !== defaultClaudeConfigDir()) return [preferred];
  return preferred === "explicit" ? ["explicit", "implicit"] : ["implicit", "explicit"];
}

/**
 * Spawn the CLI once under one env keying and ask what it knows: account
 * (with short retries — the CLI can fill its profile a beat after init), the
 * usage snapshot (a sign-in signal that survives a nameless accountInfo), and
 * optionally the model list. Zero tokens; the subprocess is closed before
 * returning.
 */
async function inspectClaudeLogin(
  configDir: string,
  mode: ClaudeConfigDirEnvMode,
  logger: CoreConfig["logger"],
  options: { withModels?: boolean } = {},
): Promise<ClaudeLoginInspection> {
  if (!cachedStartupFn) throw new Error("Claude SDK not initialized");
  const warm = await cachedStartupFn({
    options: {
      ...claudeExecutableOptions(),
      env: buildClaudeSpawnEnv(configDir, process.env, mode) as Record<string, string | undefined>,
    },
    initializeTimeoutMs: 30_000,
  });
  const promptQueue = new PromptQueue();
  const handle = warm.query(promptQueue);
  try {
    const modelsPromise: Promise<SdkModelInfo[] | undefined> = options.withModels
      ? handle.supportedModels().catch((err: unknown) => {
          logger.debug(`[SdkSession] supportedModels() failed (non-fatal): ${err}`);
          return undefined;
        })
      : Promise.resolve(undefined);
    let rawAccount: AccountInfo | null = null;
    let identity: ProviderAccountStatus | undefined;
    try {
      rawAccount = await handle.accountInfo();
      identity = accountInfoToStatus(rawAccount);
      for (let attempt = 0; attempt < 3 && !hasNamedIdentity(identity); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        rawAccount = await handle.accountInfo();
        identity = accountInfoToStatus(rawAccount);
      }
    } catch (err) {
      logger.debug(`[SdkSession] accountInfo() failed for ${configDir} (${mode}): ${err}`);
    }
    let usage: ClaudeUsage | null = null;
    let usageIdentity: ProviderAccountStatus | null = null;
    try {
      const snapshot = await readUsageSnapshot(handle);
      usage = usageFromSnapshot(snapshot);
      usageIdentity = identityFromUsageSnapshot(snapshot);
    } catch (err) {
      logger.debug(`[SdkSession] get_usage failed for ${configDir} (${mode}): ${err}`);
    }
    const models = await modelsPromise;
    const signedIn = !!identity || !!usageIdentity;
    if (usageIdentity && !hasNamedIdentity(identity)) {
      identity = {
        ...usageIdentity,
        ...identity,
        status: identity?.status ?? usageIdentity.status,
      };
    }
    if (!signedIn) {
      // Surface the raw payload: a signed-in account we fail to recognise is a
      // Relay bug, and this line is the only way to see what the CLI said.
      logger.info(
        `[SdkSession] ${configDir} (CLAUDE_CONFIG_DIR ${mode}): not signed in (accountInfo=${JSON.stringify(rawAccount)}, usage=none)`,
      );
    }
    return { mode, rawAccount, identity, signedIn, models, usage };
  } finally {
    promptQueue.terminate();
    try {
      await handle.close();
    } catch {
      /* ignore close errors */
    }
  }
}

/** Record a pre-warm's answer for a dir so the profile row needn't re-probe. */
function seedClaudeAccountIdentity(configDir: string, inspection: ClaudeLoginInspection): void {
  const key = accountIdentityCacheKey(configDir);
  const existing = claudeAccountIdentityCache.get(key);
  if (existing?.inflight) return;
  claudeAccountIdentityCache.set(key, {
    probeState: inspection.signedIn ? "ok" : "error",
    identity: inspection.signedIn ? inspection.identity : undefined,
    probeError: inspection.signedIn ? undefined : "Not signed in",
    probedAt: Date.now(),
    inflight: null,
  });
}

/**
 * Probe which account a Claude config dir is logged in as, by spawning a
 * short-lived SDK subprocess pinned to that dir (`CLAUDE_CONFIG_DIR`) and
 * asking it for accountInfo(). Zero-token, like the pre-warm. Results are
 * cached per dir for CLAUDE_ACCOUNT_IDENTITY_TTL_MS; concurrent callers share
 * one in-flight probe; `force` bypasses the TTL (never the in-flight dedupe).
 * A probe that yields no identity at all is reported as "Not signed in".
 */
export function probeClaudeAccountIdentity(
  configDir: string,
  logger: CoreConfig["logger"],
  options: { force?: boolean } = {},
): Promise<ClaudeAccountIdentitySnapshot> {
  const key = accountIdentityCacheKey(configDir);
  const existing = claudeAccountIdentityCache.get(key);
  if (existing?.inflight) return existing.inflight;
  if (
    !options.force &&
    existing?.probedAt &&
    existing.probeState !== "unknown" &&
    Date.now() - existing.probedAt < CLAUDE_ACCOUNT_IDENTITY_TTL_MS
  ) {
    return Promise.resolve(publicIdentitySnapshot(existing));
  }

  const entry: ClaudeAccountIdentityCacheEntry = {
    ...existing,
    probeState: "probing",
    inflight: null,
  };
  claudeAccountIdentityCache.set(key, entry);

  const finish = (patch: Partial<ClaudeAccountIdentitySnapshot>): ClaudeAccountIdentitySnapshot => {
    const current = claudeAccountIdentityCache.get(key) ?? entry;
    Object.assign(current, patch, { inflight: null, probedAt: Date.now() });
    claudeAccountIdentityCache.set(key, current);
    return publicIdentitySnapshot(current);
  };

  entry.inflight = (async () => {
    if (!cachedStartupFn) {
      return finish({
        probeState: "error",
        probeError: "Claude SDK not initialized",
        identity: undefined,
      });
    }
    let lastError: string | undefined;
    for (const mode of candidateEnvModes(configDir)) {
      let inspection: ClaudeLoginInspection;
      try {
        inspection = await inspectClaudeLogin(configDir, mode, logger);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        logger.debug(`[SdkSession] account probe for ${configDir} (${mode}) failed: ${lastError}`);
        continue;
      }
      if (!inspection.signedIn) continue;
      recordClaudeConfigDirEnvMode(configDir, mode);
      // The probe already paid for accountInfo() and get_usage under this
      // dir — keep them so provider global state for this account has a
      // plan/email and rate-limit windows without a session ever running.
      const discovery = discoveryEntry(configDir);
      if (inspection.rawAccount) discovery.accountInfo = inspection.rawAccount;
      if (inspection.usage) recordUsage(configDir, inspection.usage);
      const identity = inspection.identity;
      logger.info(
        `[SdkSession] account probe for ${configDir} (CLAUDE_CONFIG_DIR ${mode}): ${identity?.email ?? identity?.label ?? identity?.plan ?? identity?.status}`,
      );
      return finish({ probeState: "ok", identity, probeError: undefined });
    }
    return finish({
      probeState: "error",
      probeError: lastError ?? "Not signed in",
      identity: undefined,
    });
  })();
  return entry.inflight;
}

/**
 * Create a ClaudeSdkSession synchronously using a pre-resolved queryFn.
 * Use `resolveQueryFn()` to obtain the queryFn, or pass one directly for tests.
 */
export function createSdkSessionSync(
  options: ClaudeSdkSessionOptions,
  queryFn: QueryFn,
): ClaudeSdkSession {
  return new ClaudeSdkSessionImpl(options, queryFn);
}

/**
 * Create a ClaudeSdkSession.
 *
 * Uses dynamic import of @anthropic-ai/claude-agent-sdk so the module
 * doesn't fail if the SDK isn't installed. Falls back to provided queryFn
 * for testing.
 */
export async function createSdkSession(
  options: ClaudeSdkSessionOptions,
): Promise<ClaudeSdkSession> {
  const queryFn = options.queryFn ? options.queryFn : await resolveQueryFn();
  return new ClaudeSdkSessionImpl(options, queryFn);
}

const COST_BASIS_RANK = { list: 0, managed: 1, unknown: 2 } as const;

class ClaudeSdkSessionImpl extends EventEmitter implements ClaudeSdkSession {
  private _isProcessing = false;
  private _lastMessageHadToolUse = false;
  /**
   * True when the last assistant message ended by calling ExitPlanMode. That is
   * a deliberate STOP point awaiting user plan approval
   */
  private _lastMessageWasExitPlanMode = false;
  /** True until the first user message is sent — suppresses replay emissions. */
  private _isResumeReplay = false;
  /** Aside session: never edits, never asks for permission. */
  private readOnly = false;
  /** Uuid of the latest root transcript chain entry seen in the stream. */
  private _lastRootUuid: string | undefined;
  /** Chain uuid ending the last completed turn — `getForkCursor()`. */
  private _forkCursor: string | undefined;
  /** Set from the init event when the CLI advertises interrupt_cancel_queued_v1. */
  private _cancelQueuedSupported = false;
  /** Last emitted fast-mode disabled reason; used to emit a null-clear when it lifts. */
  private _lastFastModeDisabledReason: string | undefined;
  private _sessionId: string | undefined;
  private _stopped = false;
  /** Counts each API message's usage once across its per-block frames. */
  private readonly usageTracker = new MessageUsageTracker();
  /** Last cumulative modelUsage thinkingTokens total seen (see handleResult). */
  private _lastCumulativeThinking = 0;
  private _stats: SessionStats = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };

  private promptQueue: PromptQueue;
  private query: QueryHandle;
  private pendingPermission: PendingPermission | null = null;
  private allowedToolSet: Set<string>;
  /** Relay's own MCP server is attached; its tools enforce their own policy server-side. */
  private relayMcpEnabled = false;
  private _runtimeMode: ProviderRuntimeMode = "approval-required";
  /** Streaming state per agent key (ROOT_STREAM_KEY for the main conversation). */
  private streamStates = new Map<string, AgentStreamState>();
  private _autoContinueCount = 0;
  /**
   * Delegated agents seen this session, keyed by Relay agent key (spawning
   * tool_use id). Merged from every emitted agent_update so later frames can
   * resolve provider ids (task_id / agentID) back to the Relay key.
   */
  private agents = new Map<string, AgentInfo>();
  /** tool_use id → Relay agent key of the agent that issued the call (for result attribution). */
  private toolUseAgent = new Map<string, string>();
  /** Late SDK tool_result errors for permission streams we already auto-approved. */
  private ignoredPermissionErrorToolUseIds = new Set<string>();

  // State tracking (mirrors ClaudeProcess)
  private taskMap = new Map<string, TaskItem>();
  private pendingTaskCreates = new Map<string, { subject: string; activeForm?: string }>();
  private fileMap = new Map<string, FileChange>();
  // Map tool_use_id → tool name for tool_result attribution
  private pendingTools = new Map<string, string>();
  // Map tool_use_id → tool_result_meta for non-execution annotation (SDK >= 0.3.216)
  private pendingToolResultMeta = new Map<
    string,
    { nonExecutionKind?: string; userFeedback?: string }
  >();
  /** Raw assistant message for attaching to emitted events */
  private _lastRawAssistantMsg: Record<string, unknown> | null = null;
  /** Unix ms timestamp from the SDK's model-completion event (SDKAssistantMessage.timestamp). */
  private _lastMsgTimestamp: number | undefined;
  /** True when the last assistant message carried aborted:true (interrupt before stream completed). */
  private _lastMsgAborted = false;

  private logger: CoreConfig["logger"];
  private timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  private cwd: string;
  private currentModel: string | null;
  /** Config dir this session runs under — the discovery cache entry it refreshes. */
  private configDir: string;
  readonly bootstrapContext?: ProviderSessionBootstrap;

  constructor(options: ClaudeSdkSessionOptions, queryFn: QueryFn) {
    super();
    this.logger = options.logger;
    this.cwd = options.cwd;
    this.configDir = options.configDir ?? resolveClaudeConfigDir();
    this.currentModel = options.model ?? null;
    this.bootstrapContext = options.bootstrapContext;
    this._runtimeMode = options.runtimeMode ?? "approval-required";
    this.allowedToolSet = new Set(options.allowedTools || []);
    this.promptQueue = new PromptQueue();
    if (options.initialStats) {
      const seed = options.initialStats;
      this._stats = {
        inputTokens: seed.inputTokens,
        outputTokens: seed.outputTokens,
        cacheCreationTokens: seed.cacheCreationTokens,
        cacheReadTokens: seed.cacheReadTokens,
        ...(seed.reasoningTokens !== undefined ? { reasoningTokens: seed.reasoningTokens } : {}),
      };
    }

    // Build SDK options
    const sdkOptions: SDKOptions = {
      cwd: options.cwd,
      model: options.model,
      effort: toSdkEffort(options.reasoningEffort),
      includePartialMessages: true,
      forwardSubagentText: true,
      // Relay offers Stop on each agent card (stopAgentTask), so an interrupt
      // can leave background agents running instead of killing them all.
      perTaskStopAffordance: true,
      env: buildClaudeSpawnEnv(options.configDir ?? resolveClaudeConfigDir()) as Record<
        string,
        string | undefined
      >,
      ...claudeExecutableOptions(),
    };
    // A read-only aside gets no extra writable directory.
    if (options.additionalDirectories?.length && !options.readOnly) {
      sdkOptions.additionalDirectories = options.additionalDirectories;
    }
    const flagSettings: Record<string, unknown> = {};
    if (options.fastMode) flagSettings.fastMode = true;
    if (options.reasoningEffort === ULTRACODE_EFFORT) flagSettings.ultracode = true;
    if (Object.keys(flagSettings).length > 0) sdkOptions.settings = flagSettings;
    // Relay's MCP server. The system prompt append isn't persisted in the
    // transcript, so the orchestration guidance rides along on every start,
    // resumes included — unlike the one-shot bootstrap context.
    // With an older CLI the SDK serializes `mcpServers` into a `--mcp-config
    // <json>` argument, which any local user can read with `ps` (newer CLIs
    // get it over stdin; see claudeExecutableOptions). So the header carries
    // only an env reference (Claude Code expands `${VAR}` in MCP config) and
    // the token itself rides in the child env, like Codex's
    // `bearer_token_env_var`.
    this.relayMcpEnabled = !!options.relayMcp;
    if (options.relayMcp) {
      sdkOptions.env = { ...sdkOptions.env, [RELAY_MCP_TOKEN_ENV]: options.relayMcp.token };
      sdkOptions.mcpServers = {
        [RELAY_MCP_SERVER_NAME]: {
          type: "http",
          url: options.relayMcp.url,
          headers: { Authorization: `Bearer \${${RELAY_MCP_TOKEN_ENV}}` },
          // Per-server tool timeout (ms) so `delegate_task` in wait mode
          // isn't cut off by the global MCP default. Matches Codex's.
          timeout: RELAY_MCP_TOOL_TIMEOUT_MS,
        },
      };
    }
    const appendedBootstrap = [
      options.bootstrapContext?.baseInstructions,
      options.bootstrapContext?.developerInstructions,
      options.relayMcp
        ? `${RELAY_ORCHESTRATION_INSTRUCTIONS}\n\n${RELAY_ORCHESTRATION_CLAUDE_NOTE}`
        : undefined,
    ]
      .filter((value): value is string => !!value?.trim())
      .join("\n\n");
    if (appendedBootstrap) {
      sdkOptions.systemPrompt = {
        type: "preset",
        preset: "claude_code",
        append: appendedBootstrap,
      };
    }

    if (options.resumeSessionId) {
      sdkOptions.resume = options.resumeSessionId;
      this._isResumeReplay = true;
    } else if (options.forkFrom) {
      // A fork gets a fresh session id (captured from the stream like a new
      // chat's) whose transcript starts as a copy of the source's.
      sdkOptions.resume = options.forkFrom.sessionId;
      sdkOptions.forkSession = true;
      if (options.forkFrom.cursor) sdkOptions.resumeSessionAt = options.forkFrom.cursor;
      this._isResumeReplay = true;
    }

    if (options.readOnly) {
      // Default permission mode, never plan: plan mode injects Claude Code's
      // plan workflow prompt (explore, write a plan file, end with
      // ExitPlanMode), which fights the aside instructions. Writes are stopped
      // by disallowedTools plus canUseTool denying anything needing approval.
      this.readOnly = true;
      this._runtimeMode = "approval-required";
      sdkOptions.disallowedTools = [...READ_ONLY_DISALLOWED_TOOLS];
    }
    sdkOptions.disallowedTools = [
      ...(sdkOptions.disallowedTools ?? []),
      ...CLAUDE_NATIVE_ARTIFACT_TOOLS,
    ];

    if (this._runtimeMode === "plan") {
      sdkOptions.permissionMode = "plan";
    } else if (this._runtimeMode === "full-access") {
      sdkOptions.permissionMode = "bypassPermissions";
    } else if (this._runtimeMode === "auto") {
      sdkOptions.permissionMode = "auto";
    } else {
      // Always name the mode: an omitted permissionMode
      // defers to the user's settings (`permissions.defaultMode`), which could
      // run an approval-required chat as acceptEdits or bypassPermissions.
      sdkOptions.permissionMode = "default";
    }

    // Claude Code refuses a later switch to bypassPermissions unless the
    // session was launched allowing it, and Relay lets the user switch a chat
    // to Full access mid-conversation. This only permits the switch; the chat
    // still starts in the mode above. Asides never switch modes.
    if (!options.readOnly) sdkOptions.allowDangerouslySkipPermissions = true;

    // Always set canUseTool so we can toggle bypass at runtime.
    // When bypass is on, the callback auto-approves everything.
    sdkOptions.canUseTool = this.handleCanUseTool.bind(this);

    if (this.allowedToolSet.size > 0) {
      sdkOptions.allowedTools = [...this.allowedToolSet];
    }

    this.logger.info(
      `[SdkSession] Starting session in ${options.cwd}${options.resumeSessionId ? ` (resume: ${options.resumeSessionId})` : ""}`,
    );

    // Start the query — this spawns the Claude Code subprocess
    this.query = queryFn({
      prompt: this.promptQueue,
      options: sdkOptions,
    });

    // Fetch account info (plan, email, org) and emit as provider status
    this.fetchAccountInfo();

    // Discover model capabilities and populate this account's discovery cache
    this.discoverModels();

    // Seed context usage eagerly (useful for resumed sessions that already have context state)
    this.refreshContextUsage();

    // Start consuming the message stream
    this.consumeStream();
  }

  // ===========================================================================
  // ProviderSession interface
  // ===========================================================================

  get isProcessing(): boolean {
    return this._isProcessing;
  }

  get provider(): "claude" {
    return "claude";
  }

  get pid(): number | undefined {
    // SDK manages the subprocess internally — we don't have direct PID access.
    // Discovery exclusion will need to match by other means (CWD, timing).
    return undefined;
  }

  get stats(): SessionStats {
    return { ...this._stats };
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  getForkCursor(): string | undefined {
    return this._forkCursor;
  }

  getRuntimeBinding(): ProviderRuntimeBinding {
    return {
      provider: "claude",
      providerSessionId: this._sessionId,
      resumeCursor: this._sessionId ? { sessionId: this._sessionId } : undefined,
      runtimePayload: {
        cwd: this.cwd,
        model: this.currentModel ?? undefined,
        sessionContext: this.bootstrapContext ? { bootstrap: this.bootstrapContext } : undefined,
      },
      runtimeMode: this._runtimeMode,
    };
  }

  send(message: string): void {
    if (this._stopped) {
      this.logger.warn("[SdkSession] Cannot send — session is stopped");
      return;
    }
    if (this._isProcessing) {
      this.logger.warn("[SdkSession] Already processing, ignoring message");
      return;
    }

    this._isProcessing = true;
    // Reset only the root accumulator: a background child (run_in_background)
    // may still be mid-message across the user's turns, and clearing its
    // stream state would drop the text it has streamed so far.
    this.streamStates.set(ROOT_STREAM_KEY, newAgentStreamState());
    this._lastMessageHadToolUse = false;
    this._lastMessageWasExitPlanMode = false;
    this._isResumeReplay = false;
    this._autoContinueCount = 0;
    this.logger.info(`[SdkSession] Sending: "${message.slice(0, 50)}..."`);

    const userMessage: SDKUserMessage = {
      type: "user",
      parent_tool_use_id: null,
      session_id: this._sessionId || "",
      message: {
        role: "user",
        content: [{ type: "text", text: message }],
      },
    };

    this.promptQueue.push(userMessage);

    // Reset timeout for this turn
    this.resetTimeout();
  }

  interrupt(): void {
    if (this._stopped) return;
    this.logger.info(`[SdkSession] Interrupting... (cancel_queued=${this._cancelQueuedSupported})`);
    this.query
      .interrupt(this._cancelQueuedSupported ? { cancel_queued: true } : undefined)
      .catch((err) => {
        this.logger.debug(`[SdkSession] Interrupt error (expected): ${err}`);
      });
  }

  stopAgentTask(providerAgentId: string): void {
    if (this._stopped) return;
    if (!this.query.stopTask) {
      this.logger.warn("[SdkSession] stopTask is not available in this SDK");
      return;
    }
    this.logger.info(`[SdkSession] Stopping agent task: ${providerAgentId}`);
    this.query.stopTask(providerAgentId).catch((err) => {
      this.logger.warn(`[SdkSession] stopTask failed for ${providerAgentId}: ${err}`);
    });
  }

  close(): void {
    if (this._stopped) return;
    this._stopped = true;
    this.clearTimeout();
    this.promptQueue.terminate();

    // Reject any pending permission
    if (this.pendingPermission) {
      this.pendingPermission.resolve({ behavior: "deny", message: "Session closed" });
      this.pendingPermission = null;
    }

    try {
      this.query.close();
    } catch {
      // ignore — may already be closed
    }
    this.logger.info("[SdkSession] Closed");
  }

  setModel(model: string | null): void {
    if (this._stopped) return;
    this.currentModel = model;
    if (model) {
      this.query.setModel(model).catch((err) => {
        this.logger.warn(`[SdkSession] setModel error: ${err}`);
      });
    } else {
      this.query.setModel(undefined).catch((err) => {
        this.logger.warn(`[SdkSession] setModel(clear) error: ${err}`);
      });
    }
  }

  setModelOptions(modelOptions: import("#core/types.js").ProviderModelOptions): void {
    if (this._stopped) return;
    // Apply effort and fastMode via applyFlagSettings (runtime SDK control).
    // Use "in" checks so cleared fields (set to undefined by instance-manager) are
    // forwarded to the SDK as resets, not silently skipped.
    const flagUpdates: Record<string, unknown> = {};
    if ("reasoningEffort" in modelOptions) {
      if (modelOptions.reasoningEffort === ULTRACODE_EFFORT) {
        // Ultracode carries its own effort; don't pin one alongside it.
        flagUpdates.ultracode = true;
      } else {
        // `null` turns ultracode off; the effort below then replaces its own.
        flagUpdates.ultracode = null;
        // `null` clears a previous level (applyFlagSettings rejects other invalid values).
        flagUpdates.effortLevel = modelOptions.reasoningEffort || null;
      }
    }
    if ("fastMode" in modelOptions) {
      flagUpdates.fastMode = modelOptions.fastMode ?? false;
    }
    if (Object.keys(flagUpdates).length > 0) {
      this.query.applyFlagSettings(flagUpdates).catch((err) => {
        this.logger.warn(`[SdkSession] applyFlagSettings error: ${err}`);
      });
    }
  }

  addAllowedTool(tool: string): void {
    this.allowedToolSet.add(tool);
    // Note: SDK manages allowed tools via canUseTool callback + updatedPermissions.
  }

  setRuntimeMode(mode: ProviderRuntimeMode): void {
    if (this._stopped) return;
    if (this.readOnly) return;
    if (
      mode !== "approval-required" &&
      mode !== "full-access" &&
      mode !== "plan" &&
      mode !== "auto"
    ) {
      this.logger.warn(`[SdkSession] Unknown runtime mode: ${mode}`);
      return;
    }
    this._runtimeMode = mode;
    this.logger.info(`[SdkSession] Runtime mode: ${mode}`);
    const permissionMode =
      mode === "plan"
        ? "plan"
        : mode === "full-access"
          ? "bypassPermissions"
          : mode === "auto"
            ? "auto"
            : "default";
    this.query
      .setPermissionMode(permissionMode)
      .then((result) => {
        // The CLI answers with the mode now in effect, which can differ from
        // the one asked for (e.g. managed settings forbid bypassPermissions).
        const effective = result && typeof result === "object" ? result.mode : undefined;
        if (effective && effective !== permissionMode) {
          this.logger.warn(
            `[SdkSession] Asked for permission mode ${permissionMode}, Claude Code runs ${effective}`,
          );
        }
      })
      .catch((err) => {
        this.logger.warn(`[SdkSession] setPermissionMode error: ${err}`);
      });
    // When switching to full-access, auto-approve any pending permission so the
    // session doesn't stay blocked waiting on a prompt the user already
    // resolved by escalating.
    if (mode === "full-access" && this.pendingPermission) {
      this.logger.info(
        `[SdkSession] Auto-approving pending permission for ${this.pendingPermission.toolName}`,
      );
      this.ignoredPermissionErrorToolUseIds.add(this.pendingPermission.toolUseId);
      this.pendingPermission.resolve({
        behavior: "allow",
        updatedInput: this.pendingPermission.input,
        updatedPermissions: this.pendingPermission.suggestions,
      });
      this.pendingPermission = null;
    }
  }

  respondToRequest(
    requestId: string,
    decision: "accept" | "decline",
    response?: import("#core/types.js").ProviderRequestResponse,
  ): boolean {
    if (!this.pendingPermission || this.pendingPermission.toolUseId !== requestId) return false;
    if (decision !== "accept") {
      this.pendingPermission.resolve({ behavior: "deny", message: "Request declined" });
      this.pendingPermission = null;
      return true;
    }

    const toolName = this.pendingPermission.toolName;
    this.logger.info(`[SdkSession] Approving permission for ${toolName}`);

    let updatedInput = this.pendingPermission.input;

    if (toolName === "AskUserQuestion") {
      // The SDK's built-in AskUserQuestion handler keys answers by the question
      // TEXT ("question text -> answer string", see AskUserQuestionOutput in
      // sdk-tools.d.ts) — NOT by the synthetic q_<index> ids Relay generates
      // (the tool input has no question ids). Translate Relay's
      // { questionId: { answers: string[] } } format into { questionText: string }
      // by mapping each answer back to its question via index/id.
      const inputQuestions = Array.isArray(
        (updatedInput as { questions?: unknown } | undefined)?.questions,
      )
        ? ((updatedInput as { questions: Record<string, unknown>[] }).questions ?? [])
        : [];
      const flatAnswers: Record<string, string> = {};
      inputQuestions.forEach((question, index) => {
        const questionText = question?.question;
        if (typeof questionText !== "string") return;
        const answerKey = typeof question?.id === "string" ? question.id : `q_${index}`;
        const answer = response?.answers?.[answerKey] ?? response?.answers?.[`q_${index}`];
        const values = answer?.answers?.filter((v) => typeof v === "string" && v.trim());
        if (values?.length) flatAnswers[questionText] = values.join(", ");
      });
      // The user declined the offered options and authored a free-text reply instead
      // (no structured answers). Deliver their message to the model as the answer to
      // the first question so their words actually reach the model, rather than an
      // empty tool result.
      const authored = response?.text?.trim();
      if (Object.keys(flatAnswers).length === 0 && authored) {
        const firstQuestionText = inputQuestions.find(
          (question) => typeof question?.question === "string",
        )?.question as string | undefined;
        if (firstQuestionText) flatAnswers[firstQuestionText] = authored;
      }
      updatedInput = { ...updatedInput, answers: flatAnswers };
    } else {
      // Only add non-interactive tools to the pre-approved set.
      // AskUserQuestion must always prompt for user input.
      this.allowedToolSet.add(toolName);
    }

    this.pendingPermission.resolve({
      behavior: "allow",
      updatedInput,
      updatedPermissions: this.pendingPermission.suggestions,
    });
    this.pendingPermission = null;
    return true;
  }

  approvePermission(tool: string): boolean {
    if (!this.pendingPermission || this.pendingPermission.toolName !== tool) return false;
    return this.respondToRequest(this.pendingPermission.toolUseId, "accept");
  }

  // ===========================================================================
  // canUseTool callback
  // ===========================================================================

  private handleCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    callbackOptions: {
      signal: AbortSignal;
      suggestions?: Array<{ type: string; [key: string]: unknown }>;
      toolUseID: string;
      agentID?: string;
      decisionReason?: string;
    },
  ): Promise<
    | {
        behavior: "allow";
        updatedInput?: Record<string, unknown>;
        updatedPermissions?: Array<{ type: string; [key: string]: unknown }>;
      }
    | { behavior: "deny"; message: string; interrupt?: boolean }
  > {
    // Asides are read-only and never stop to ask: anything the CLI wants
    // approval for (edits, non-read-only commands, questions) is refused.
    if (this.readOnly) {
      return Promise.resolve({
        behavior: "deny" as const,
        message:
          "This is a read-only aside: you cannot modify files, run commands that need approval, or ask questions. Answer from the conversation and read-only tools.",
      });
    }

    // AskUserQuestion always blocks — it needs user interaction regardless of
    // bypass/allowed status. We emit a "user_input" request (with questions)
    // so the UI renders the question panel instead of a permission banner.
    if (toolName === "AskUserQuestion") {
      const questions = Array.isArray(input?.questions)
        ? (input.questions as Record<string, unknown>[])
            .filter(
              (question) =>
                typeof question === "object" &&
                question !== null &&
                typeof question.question === "string",
            )
            .map(
              (question, index) =>
                ({
                  ...question,
                  // AskUserQuestion tool input doesn't include `id` — generate one
                  id: typeof question.id === "string" ? question.id : `q_${index}`,
                  // Preserve the tool's multiSelect flag so the UI can offer
                  // multiple selections; normalize to a boolean rather than
                  // relying on the raw spread carrying it through.
                  multiSelect: question.multiSelect === true,
                  // The Claude Code harness always lets the user write their own
                  // answer ("Other") regardless of the offered options. The tool
                  // input carries no flag for this, so mark it here to enable the
                  // freeform composer (matches the Codex driver's explicit isOther).
                  isOther: true,
                }) as UserInputQuestion,
            )
        : [];

      this.logger.info(
        `[SdkSession] AskUserQuestion: waiting for user input (${questions.length} questions)`,
      );
      const request: ProviderRequest = {
        requestId: callbackOptions.toolUseID,
        kind: "user_input",
        tool: "AskUserQuestion",
        description: questions[0]?.question,
        questions,
      };
      this.emit("permissionRequest", request);

      return new Promise((resolve) => {
        this.pendingPermission = {
          toolName,
          toolUseId: callbackOptions.toolUseID,
          input,
          suggestions: callbackOptions.suggestions,
          resolve,
        };

        callbackOptions.signal.addEventListener(
          "abort",
          () => {
            if (this.pendingPermission?.toolUseId === callbackOptions.toolUseID) {
              this.pendingPermission = null;
              resolve({ behavior: "deny", message: "Operation cancelled" });
            }
          },
          { once: true },
        );
      });
    }

    // If full-access mode is on, allow everything
    if (this._runtimeMode === "full-access") {
      return Promise.resolve({ behavior: "allow" as const, updatedInput: input });
    }

    // Relay's own tools never prompt: they run as this chat and apply the
    // account scope and privilege ceiling on the server.
    if (this.relayMcpEnabled && toolName.startsWith(RELAY_MCP_CLAUDE_TOOL_PREFIX)) {
      return Promise.resolve({ behavior: "allow" as const, updatedInput: input });
    }

    // If tool is pre-approved, allow immediately
    if (this.allowedToolSet.has(toolName)) {
      return Promise.resolve({ behavior: "allow" as const, updatedInput: input });
    }

    // File-write group: if any file-write tool is approved, allow all
    if (
      FILE_WRITE_TOOLS.has(toolName) &&
      [...FILE_WRITE_TOOLS].some((t) => this.allowedToolSet.has(t))
    ) {
      this.allowedToolSet.add(toolName);
      return Promise.resolve({ behavior: "allow" as const, updatedInput: input });
    }

    this.logger.info(`[SdkSession] Permission requested for ${toolName}`);

    // Emit a permission request event (not an activity — doesn't appear in chat).
    // InstanceManager wires this to set pendingPermission on the instance info.
    const request: ProviderRequest = {
      requestId: callbackOptions.toolUseID,
      kind: "approval",
      tool: toolName,
      description: describeToolUse(toolName, input),
      agentId: callbackOptions.agentID,
      // Map Claude's native agentID back to the Relay key so the UI can badge
      // the right agent card. Unknown stays unknown.
      relayAgentId: findAgentKeyByProviderId(this.agents, callbackOptions.agentID),
    };
    this.emit("permissionRequest", request);

    // Create a deferred promise that will be resolved by approvePermission()
    return new Promise((resolve) => {
      this.pendingPermission = {
        toolName,
        toolUseId: callbackOptions.toolUseID,
        input,
        suggestions: callbackOptions.suggestions,
        resolve,
      };

      // If the signal is aborted (e.g. session closed), deny
      callbackOptions.signal.addEventListener(
        "abort",
        () => {
          if (this.pendingPermission?.toolUseId === callbackOptions.toolUseID) {
            this.pendingPermission = null;
            resolve({ behavior: "deny", message: "Operation cancelled" });
          }
        },
        { once: true },
      );
    });
  }

  // ===========================================================================
  // Stream Consumer
  // ===========================================================================

  private async consumeStream(): Promise<void> {
    try {
      for await (const message of this.query) {
        if (this._stopped) break;
        this.handleMessage(message as unknown as Record<string, unknown>);
      }
    } catch (err) {
      if (!this._stopped) {
        this.logger.error(`[SdkSession] Stream error: ${err}`);
        const exit: ExitMessage = {
          type: "exit",
          code: 1,
          stderr: String(err),
        };
        this.emit("exit", exit);
      }
    } finally {
      if (!this._stopped) {
        this._stopped = true;
        this.clearTimeout();
        this.finishTurn();
        // Signal to InstanceManager that this session is no longer usable.
        // Without this, the instance stays "idle" but send() silently drops
        // messages, leaving the UI stuck on "working..." forever.
        const exit: ExitMessage = { type: "exit", code: 0 };
        this.emit("exit", exit);
      }
    }
  }

  // ===========================================================================
  // Message Handlers
  // ===========================================================================

  private handleMessage(msg: Record<string, unknown>): void {
    const type = msg.type as string;

    // Capture session ID from any message that has one
    if (!this._sessionId && typeof msg.session_id === "string" && msg.session_id) {
      this._sessionId = msg.session_id;
      this.logger.debug(`[SdkSession] Captured session ID: ${this._sessionId}`);
    }

    // Root assistant/user frames carry the transcript chain uuid; the last one
    // before a turn's result is where a fork can cut without the next turn.
    if (
      (type === "assistant" || type === "user") &&
      typeof msg.uuid === "string" &&
      !frameAgentKey(msg)
    ) {
      this._lastRootUuid = msg.uuid;
    }
    if (type === "result" && this._lastRootUuid) {
      this._forkCursor = this._lastRootUuid;
    }

    switch (type) {
      case "system":
        this.handleSystem(msg);
        break;
      case "assistant":
        this.handleAssistant(msg);
        break;
      case "stream_event":
        this.handleStreamEvent(msg);
        break;
      case "result":
        this.handleResult(msg);
        break;
      case "user":
        this.handleUserMessage(msg);
        break;
      case "tool_progress":
        this.handleToolProgress(msg);
        break;
      case "tool_use_summary":
        // Informational — skip for now
        break;
      case "auth_status":
      case "prompt_suggestion":
        // Telemetry / informational — skip
        break;
      case "rate_limit_event":
        this.handleRateLimitEvent(msg);
        break;
      default:
        this.logger.debug(`[SdkSession] Unhandled message type: ${type}`);
    }
  }

  private handleSystem(msg: Record<string, unknown>): void {
    const subtype = msg.subtype as string;

    switch (subtype) {
      case "init": {
        const capabilities = Array.isArray(msg.capabilities) ? (msg.capabilities as string[]) : [];
        this._cancelQueuedSupported = capabilities.includes("interrupt_cancel_queued_v1");
        this.logger.debug(
          `[SdkSession] Init: model=${msg.model}, cwd=${msg.cwd}, tools=${(msg.tools as string[])?.length}, capabilities=${capabilities.join(",")}`,
        );
        this.emit("systemEvent", buildSessionInitEvent(msg));
        this.syncFastModeDisabledReason(msg.fast_mode_disabled_reason);
        break;
      }
      case "hook_started":
      case "hook_progress":
      case "hook_response":
        // Hook lifecycle — skip
        break;
      case "compact_boundary":
        this.emit("systemEvent", {
          type: "system_event",
          event: "compact_boundary",
          payload: {
            sessionId: this._sessionId,
          },
          raw: msg,
        } satisfies SystemEventMessage);
        break;
      case "informational": {
        const content = typeof msg.content === "string" ? msg.content : "";
        const level = msg.level as string | undefined;
        if (content && level !== "info") {
          this.emit("systemEvent", {
            type: "system_event",
            event: "informational",
            payload: {
              content,
              level: level ?? "notice",
              ...(typeof msg.tool_use_id === "string" ? { toolUseId: msg.tool_use_id } : {}),
              ...(msg.prevent_continuation === true ? { preventContinuation: true } : {}),
            },
            raw: msg,
          } satisfies SystemEventMessage);
        }
        break;
      }
      case "status":
      case "elicitation_complete":
      case "local_command_output":
        // Lifecycle — skip
        break;
      case "task_started":
      case "task_progress":
      case "task_notification":
      case "task_updated":
        this.handleTaskEvent(subtype, msg);
        break;
      case "session_writes_lost":
        this.emit("systemEvent", {
          type: "system_event",
          event: "session_writes_lost",
          raw: msg,
        } satisfies SystemEventMessage);
        break;
      default:
        this.logger.debug(`[SdkSession] Unhandled system subtype: ${subtype}`);
    }
  }

  // ===========================================================================
  // Delegated agents
  // ===========================================================================

  /**
   * Merge and emit a sparse agent update. Every emission also updates the
   * session's agent map so later frames can resolve provider ids
   * (`task_id` / `agentID`, stored as `providerAgentId`) back to Relay keys.
   * `raw` is a small provenance stub, never the provider payload — the
   * tool_use_result / system message would otherwise be duplicated
   * byte-for-byte across the WS, replay ring, and client raw store.
   */
  private emitAgentUpdate(
    patch: AgentInfo,
    raw?: { tool?: string; toolUseId?: string; subtype?: string; fireReason?: string },
  ): void {
    this.agents.set(patch.agentId, mergeAgentInfo(this.agents.get(patch.agentId), patch));
    const update: AgentUpdateMessage = { type: "agent_update", agent: patch };
    if (raw !== undefined) update.raw = raw;
    this.emit("agentUpdate", update);
  }

  /**
   * Resolve the Relay key for a task_* event (or `<task-notification>`).
   * Background tasks are not all agents — `local_bash` and `mcp_task` tasks
   * emit the same events — so an event is only treated as an agent when its
   * `tool_use_id` is an already-known agent key, its `task_id` maps to one,
   * or the event itself says it is an agent (`subagent_type`, or a `task_type`
   * naming an agent/workflow). The bare `task_id` is never used as a key.
   */
  private resolveTaskAgentKey(msg: {
    task_id?: unknown;
    tool_use_id?: unknown;
    subagent_type?: unknown;
    task_type?: unknown;
  }): string | undefined {
    const taskId = typeof msg.task_id === "string" && msg.task_id ? msg.task_id : undefined;
    const toolUseId =
      typeof msg.tool_use_id === "string" && msg.tool_use_id ? msg.tool_use_id : undefined;
    if (toolUseId && this.agents.has(toolUseId)) return toolUseId;
    const known = findAgentKeyByProviderId(this.agents, taskId);
    if (known) return known;
    const taskType = typeof msg.task_type === "string" ? msg.task_type.toLowerCase() : "";
    const isAgentTask =
      (typeof msg.subagent_type === "string" && !!msg.subagent_type) ||
      taskType.includes("agent") ||
      taskType.includes("workflow");
    return isAgentTask ? toolUseId : undefined;
  }

  private readTaskUsage(raw: unknown): AgentInfo["usage"] | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const u = raw as Record<string, unknown>;
    const usage: NonNullable<AgentInfo["usage"]> = {};
    if (typeof u.total_tokens === "number") usage.totalTokens = u.total_tokens;
    if (typeof u.tool_uses === "number") usage.toolUses = u.tool_uses;
    if (typeof u.duration_ms === "number") usage.durationMs = u.duration_ms;
    return Object.keys(usage).length ? usage : undefined;
  }

  /** Map the SDK's background-task lifecycle events onto agent_update. */
  private handleTaskEvent(subtype: string, msg: Record<string, unknown>): void {
    // SDK >= 0.3.247: ambient tasks are routine housekeeping that hosts should
    // suppress from user-facing activity indicators (task panel, sidecar).
    if (msg.ambient === true) return;
    const taskId = typeof msg.task_id === "string" ? msg.task_id : undefined;
    const toolUseId =
      typeof msg.tool_use_id === "string" && msg.tool_use_id ? msg.tool_use_id : undefined;
    const agentKey = this.resolveTaskAgentKey(msg);

    // For completed mcp_task notifications with resource links, emit a tool_result
    // activity patching the pending tool call so the UI shows the resource links.
    // These are not agent tasks (agentKey is undefined), so handle before the guard.
    if (
      !agentKey &&
      subtype === "task_notification" &&
      toolUseId &&
      msg.status === "completed" &&
      Array.isArray(msg.resource_links) &&
      msg.resource_links.length > 0
    ) {
      const resourceLinks = readMcpResourceLinks(msg.resource_links);
      if (resourceLinks) {
        const toolName = this.pendingTools.get(toolUseId);
        const summary = typeof msg.summary === "string" ? msg.summary : "";
        const activity = buildToolResultActivity(
          false,
          toolName,
          summary,
          undefined,
          toolUseId,
          resourceLinks,
        );
        this.emit("activity", activity);
      }
      return;
    }

    if (!agentKey) return;

    if (subtype === "task_notification") {
      const fireReason = typeof msg.fire_reason === "string" ? msg.fire_reason : undefined;
      const raw: { subtype: string; fireReason?: string } = { subtype };
      if (fireReason) raw.fireReason = fireReason;
      this.emitAgentUpdate(
        buildTaskNotificationInfo(
          agentKey,
          {
            taskId,
            toolUseId,
            status: mapTaskStatus(typeof msg.status === "string" ? msg.status : undefined),
            summary: typeof msg.summary === "string" && msg.summary ? msg.summary : undefined,
            outputFile: typeof msg.output_file === "string" ? msg.output_file : undefined,
            usage: this.readTaskUsage(msg.usage),
            fireReason,
          },
          { endedAt: Date.now() },
        ),
        raw,
      );
      return;
    }

    const patch: AgentInfo = { agentId: agentKey };
    if (taskId) patch.providerAgentId = taskId;
    if (toolUseId) patch.originToolUseId = toolUseId;

    switch (subtype) {
      case "task_started": {
        patch.relation = "child";
        patch.status = "running";
        patch.startedAt = Date.now();
        if (typeof msg.description === "string" && msg.description) {
          patch.description = msg.description;
        }
        if (typeof msg.subagent_type === "string" && msg.subagent_type) {
          patch.role = msg.subagent_type;
        }
        if (typeof msg.prompt === "string" && msg.prompt) patch.assignment = msg.prompt;
        if (msg.skip_transcript === true) patch.statusDetail = "background";
        if (typeof msg.is_backgrounded === "boolean") patch.isBackgrounded = msg.is_backgrounded;
        if (typeof msg.spawn_depth === "number") patch.spawnDepth = msg.spawn_depth;
        break;
      }
      case "task_progress": {
        // Late progress is not a restart. A new task_started or task_updated
        // can explicitly resume this agent.
        const status = this.agents.get(agentKey)?.status;
        if (!status || status === "pending" || status === "unknown") patch.status = "running";
        const summary = typeof msg.summary === "string" && msg.summary ? msg.summary : undefined;
        const lastTool =
          typeof msg.last_tool_name === "string" && msg.last_tool_name
            ? msg.last_tool_name
            : undefined;
        if (summary ?? lastTool) patch.lastActivity = summary ?? lastTool;
        if (
          typeof msg.description === "string" &&
          msg.description &&
          !this.agents.get(agentKey)?.description
        ) {
          patch.description = msg.description;
        }
        if (typeof msg.subagent_type === "string" && msg.subagent_type) {
          patch.role = msg.subagent_type;
        }
        const usage = this.readTaskUsage(msg.usage);
        if (usage) patch.usage = usage;
        break;
      }
      case "task_updated": {
        const rawPatch =
          msg.patch && typeof msg.patch === "object" ? (msg.patch as Record<string, unknown>) : {};
        if (typeof rawPatch.status === "string") patch.status = mapTaskStatus(rawPatch.status);
        if (typeof rawPatch.description === "string" && rawPatch.description) {
          patch.description = rawPatch.description;
        }
        if (typeof rawPatch.error === "string" && rawPatch.error) {
          patch.statusDetail = rawPatch.error;
        }
        if (typeof rawPatch.end_time === "number") patch.endedAt = rawPatch.end_time;
        if (typeof rawPatch.is_backgrounded === "boolean") {
          patch.isBackgrounded = rawPatch.is_backgrounded;
          if (rawPatch.is_backgrounded) patch.lastActivity = "Running in background";
        }
        break;
      }
    }

    this.emitAgentUpdate(patch, { subtype });
  }

  private handleAssistant(msg: Record<string, unknown>): void {
    // During resume replay, the SDK re-sends all previous assistant messages.
    // The JSONL parser already built the history from these — skip to avoid duplicates.
    if (this._isResumeReplay) return;

    // Child frames (subagent output forwarded with parent_tool_use_id) are
    // attributed to their agent and must not touch the root turn's bookkeeping.
    const agentKey = frameAgentKey(msg);
    if (!agentKey) {
      this._lastRawAssistantMsg = msg;
      const ts = typeof msg.timestamp === "string" ? msg.timestamp : undefined;
      this._lastMsgTimestamp = ts ? new Date(ts).getTime() : undefined;
      this._lastMsgAborted = msg.aborted === true;
    }
    const message = msg.message as
      | {
          content?: Array<{
            type: string;
            text?: string;
            thinking?: string;
            name?: string;
            id?: string;
            input?: Record<string, unknown>;
          }>;
          /** API message id, shared by every per-block frame of one message. */
          id?: string;
          model?: string;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_read_input_tokens?: number;
          };
        }
      | undefined;

    if (msg.context_usage != null) {
      this.applyContextUsage(msg.context_usage as SdkContextUsage);
    }

    if (!message?.content) return;

    if (agentKey) {
      // The child's model is only visible on its own assistant frames.
      const known = this.agents.get(agentKey);
      if (message.model && known?.model !== message.model) {
        this.emitAgentUpdate({
          agentId: agentKey,
          model: message.model,
          ...(!known?.status || known.status === "pending" || known.status === "unknown"
            ? { status: "running" as const }
            : {}),
        });
      }
    } else {
      // Accumulate usage from root frames only, like transcript replay
      // (subagents write their own transcripts).
      if (message.usage && message.model) {
        this.accumulateUsage(message.model, message.usage, message.id);
      }

      // Track whether this message contained tool_use for auto-continue fallback
      this._lastMessageHadToolUse = message.content.some((block) => block.type === "tool_use");
      // Track on ExitPlanMode terminal tool_use so auto-continue can skip it - the
      // turn must go idle and wait for the user to approve the plan.
      this._lastMessageWasExitPlanMode = message.content.some(
        (block) => block.type === "tool_use" && block.name === "ExitPlanMode",
      );
    }

    const stream = this.streamState(agentKey);

    // Count thinking blocks in this partial message so we only emit new ones.
    // With includePartialMessages the SDK re-sends the full content array on
    // every partial update, so we skip blocks we already emitted.
    let thinkingIndex = 0;
    for (const block of message.content) {
      if (block.type === "thinking" && block.thinking) {
        if (thinkingIndex++ < stream.emittedThinkingCount) continue;
        stream.emittedThinkingCount = thinkingIndex;
        const activity: ActivityMessage = {
          type: "activity",
          activity: "thinking",
          description: "Reasoning...",
          detail: capDetail(block.thinking),
        };
        if (agentKey) activity.agentId = agentKey;
        this.emit("activity", activity);
      } else if (block.type === "tool_use" && block.name) {
        // Reset auto-continue counter on productive progress — the limit should
        // only fire on consecutive empty turns, not during active tool loops.
        if (!agentKey) this._autoContinueCount = 0;
        if (block.id) {
          this.pendingTools.set(block.id, block.name);
          if (agentKey) this.toolUseAgent.set(block.id, agentKey);
        }
        this.handleToolUse(block.name, block.input, block.id, agentKey);
      } else if (block.type === "tool_result") {
        this.handleToolResult(block as unknown as Record<string, unknown>);
      } else if (block.type === "text" && block.text) {
        // Emit text only as a fallback when no streaming occurred.
        // With includePartialMessages, the SDK sends partial assistant messages
        // interleaved with stream_event deltas. If we emit text here while
        // streaming is active (pending exists), flushPendingStreamText()
        // will also emit the accumulated text on message_stop → duplicate.
        // `hasStreamedText` is set only by the stream flush (and reset on the
        // next message_start): a frame-only path — e.g. forwarded child text
        // that never gets child stream_events — must emit every message, not
        // just the first.
        if (!stream.hasStreamedText && !stream.pending) {
          const output: OutputMessage = {
            type: "output",
            text: block.text,
            isWaiting: false,
            raw: msg,
          };
          if (agentKey) output.agentId = agentKey;
          this.emit("output", output);
        }
      }
    }
  }

  private handleStreamEvent(msg: Record<string, unknown>): void {
    // stream_event contains partial/streaming content via event.delta
    const event = msg.event as Record<string, unknown> | undefined;
    if (!event) return;

    const eventType = event.type as string;
    // Root and subagent deltas interleave on one stream; every accumulator is
    // per agent so a child's text never lands in the orchestrator's message.
    const agentKey = frameAgentKey(msg);

    if (eventType === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : 0;
      const block = event.content_block as { type?: string } | undefined;
      const state = this.ensurePendingStreamMessage(agentKey);
      if (block?.type === "text") {
        if (!state.textByIndex.has(index)) {
          state.textByIndex.set(index, "");
          state.textOrder.push(index);
        }
      } else if (block?.type === "tool_use") {
        // Flush the text streamed so far before the tool's activity: the tool
        // can start (and even finish) before this message's message_stop, and
        // its text must still read before it. Later text in the same message
        // starts a fresh accumulator; `hasStreamedText` keeps the assistant
        // frame fallback from emitting the flushed text again.
        this.flushPendingStreamText(agentKey);
        this.ensurePendingStreamMessage(agentKey).hasToolUse = true;
      } else if (block?.type === "thinking") {
        state.hasThinking = true;
      }
    } else if (eventType === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : 0;
      const delta = event.delta as { type?: string; text?: string; thinking?: string } | undefined;
      if (!delta) return;

      if (delta.type === "text_delta" && delta.text) {
        const state = this.ensurePendingStreamMessage(agentKey);
        if (!state.textByIndex.has(index)) {
          state.textByIndex.set(index, "");
          state.textOrder.push(index);
        }
        state.textByIndex.set(index, (state.textByIndex.get(index) || "") + delta.text);
      }
      if (delta.type === "thinking_delta" || delta.type === "signature_delta") {
        this.ensurePendingStreamMessage(agentKey).hasThinking = true;
      }
      if (delta.type === "input_json_delta") {
        this.ensurePendingStreamMessage(agentKey).hasToolUse = true;
      }
    } else if (eventType === "message_start") {
      // Message started — reset only this agent's stream state
      this.streamStates.set(agentKey ?? ROOT_STREAM_KEY, newAgentStreamState());
      if (!agentKey && !this._isProcessing) {
        this._isProcessing = true;
      }
    } else if (eventType === "message_stop") {
      this.flushPendingStreamText(agentKey);
    }
  }

  private handleResult(msg: Record<string, unknown>): void {
    const stopReason = msg.stop_reason as string | null;
    const numTurns = msg.num_turns as number | undefined;
    this.logger.info(
      `[SdkSession] Result: subtype=${msg.subtype}, stop_reason=${stopReason}, num_turns=${numTurns}, is_error=${msg.is_error}`,
    );

    // Extract usage from result
    const modelUsage = msg.modelUsage as
      | Record<
          string,
          {
            inputTokens: number;
            outputTokens: number;
            cacheReadInputTokens: number;
            cacheCreationInputTokens: number;
            /** Extended thinking tokens (SDK >= 0.3.257); already counted inside outputTokens. */
            thinkingTokens?: number;
            /** Canonical model id used for pricing (SDK >= 0.3.218); may differ from the map key alias. */
            canonicalModel?: string;
            /** API provider that served this model (SDK >= 0.3.218). */
            provider?: string;
            /** Which price table was used: 'list', 'managed', or 'unknown' (SDK >= 0.3.246). */
            costBasis?: "list" | "managed" | "unknown";
          }
        >
      | undefined;

    if (modelUsage) {
      // Never derive the chat's model from modelUsage: it also bills Claude
      // Code's background Haiku calls (session titling, summaries) and
      // subagents, so its first key is often not the model the chat runs on.
      // The chat model comes from root assistant frames (accumulateUsage).
      // Its token counts are a running total for the whole query() (each
      // result carries the total so far), so they are never added to the
      // chat's totals: those come from root frames, counted once per message.
      let turnCostBasis: "list" | "managed" | "unknown" | undefined;
      let cumulativeThinking: number | undefined;
      for (const usage of Object.values(modelUsage)) {
        if (typeof usage.thinkingTokens === "number") {
          cumulativeThinking = (cumulativeThinking ?? 0) + usage.thinkingTokens;
        }
        // costBasis across models: unknown > managed > list, so the most
        // consequential basis wins regardless of model order.
        if (
          usage.costBasis &&
          COST_BASIS_RANK[usage.costBasis] > (turnCostBasis ? COST_BASIS_RANK[turnCostBasis] : -1)
        ) {
          turnCostBasis = usage.costBasis;
        }
      }
      if (turnCostBasis) this._stats.costBasis = turnCostBasis;
      if (cumulativeThinking !== undefined) {
        // modelUsage is a running total for this query() (each result carries
        // the total so far), so add only the growth since the previous result.
        // A smaller total means the SDK reset it (/clear, restart): count it whole.
        const delta =
          cumulativeThinking >= this._lastCumulativeThinking
            ? cumulativeThinking - this._lastCumulativeThinking
            : cumulativeThinking;
        this._lastCumulativeThinking = cumulativeThinking;
        if (delta > 0) this._stats.reasoningTokens = (this._stats.reasoningTokens ?? 0) + delta;
      }
      this.emit("stats", { ...this._stats });
    }

    // Surface fast mode availability from the turn result (SDK >= 0.3.219)
    this.syncFastModeDisabledReason(msg.fast_mode_disabled_reason);

    // Handle error results
    if (msg.subtype !== "success") {
      const errors = msg.errors as string[] | undefined;
      // Claude Code refused to start (sign-in, managed settings, missing
      // worktree, ...). `errors` already carries its explanation and fix.
      const startupFailure = msg.startup_failure_reason as string | undefined;
      if (startupFailure) {
        this.logger.warn(`[SdkSession] Claude Code refused to start: ${startupFailure}`);
      }
      const stderr = errors?.join("\n") || undefined;
      if (stderr) {
        const exit: ExitMessage = {
          type: "exit",
          code: 1,
          stderr,
        };
        this.emit("exit", exit);
      }
      this.finishTurn();
      return;
    }

    // Auto-continue: if the turn ended with stop_reason "tool_use", it means
    // Claude was mid-agent-loop but the CLI subprocess ended the turn prematurely.
    // Push a continuation prompt to keep the work going.
    // Also continue when stop_reason is missing but the last message had tool_use
    // blocks — the SDK sometimes omits stop_reason when the subprocess exits.
    const shouldContinue =
      (stopReason === "tool_use" || (stopReason == null && this._lastMessageHadToolUse)) &&
      // ExitPlanMode is a deliberate stop awaiting user approval, not a turn the
      // CLI cut off mid-loop. Auto-continuing here would execute the plan before
      // the user approves it.
      !this._lastMessageWasExitPlanMode;
    if (shouldContinue && this._autoContinueCount < MAX_AUTO_CONTINUES && !this._stopped) {
      this._autoContinueCount++;
      this.logger.info(
        `[SdkSession] Turn ended mid-tool-loop (stop_reason=${stopReason}) — auto-continuing (${this._autoContinueCount}/${MAX_AUTO_CONTINUES})`,
      );
      this.promptQueue.push({
        type: "user",
        parent_tool_use_id: null,
        session_id: this._sessionId || "",
        message: {
          role: "user",
          content: [{ type: "text", text: "Continue." }],
        },
      });
      return;
    }

    // Turn is complete — go idle
    if (shouldContinue) {
      this.logger.warn(
        `[SdkSession] Turn ended mid-tool-loop but auto-continue blocked (stop_reason=${stopReason}, count=${this._autoContinueCount}/${MAX_AUTO_CONTINUES}, stopped=${this._stopped})`,
      );
    }
    // A turn cut off by a full context window must not look like a normal
    // finish. Unknown stop reasons (e.g. future ones) end the turn quietly.
    const notice = claudeStopReasonNotice(stopReason);
    if (notice) {
      this.emit("systemEvent", {
        type: "system_event",
        event: "informational",
        payload: { content: notice, level: "warning" },
      } satisfies SystemEventMessage);
    }
    this.finishTurn();
  }

  /** Stream state for an agent key (root when undefined), created on demand. */
  private streamState(agentKey: string | undefined): AgentStreamState {
    const key = agentKey ?? ROOT_STREAM_KEY;
    let state = this.streamStates.get(key);
    if (!state) {
      state = newAgentStreamState();
      this.streamStates.set(key, state);
    }
    return state;
  }

  private ensurePendingStreamMessage(agentKey: string | undefined): PendingStreamMessage {
    const state = this.streamState(agentKey);
    if (!state.pending) {
      state.pending = {
        textByIndex: new Map(),
        textOrder: [],
        hasToolUse: false,
        hasThinking: false,
      };
    }
    return state.pending;
  }

  private flushPendingStreamText(agentKey: string | undefined): void {
    const state = this.streamState(agentKey);
    const pending = state.pending;
    state.pending = null;
    if (!pending) return;

    const text = pending.textOrder
      .sort((a, b) => a - b)
      .map((index) => pending.textByIndex.get(index) || "")
      .join("");
    if (!text) return;

    const output: OutputMessage = {
      type: "output",
      text,
      isWaiting: false,
    };
    if (agentKey) output.agentId = agentKey;
    state.hasStreamedText = true;
    this.emit("output", output);
  }

  private handleToolProgress(msg: Record<string, unknown>): void {
    const toolName = msg.tool_name as string;
    const elapsed = msg.elapsed_time_seconds as number;
    const toolUseId = typeof msg.tool_use_id === "string" ? msg.tool_use_id : "";

    if (toolName === "Bash" || toolName === "bash") {
      const activity: ActivityMessage = {
        type: "activity",
        activity: "tool_use",
        tool: "Bash",
        description: `Running... ${Math.round(elapsed)}s`,
      };
      const agentKey = frameAgentKey(msg);
      if (agentKey) activity.agentId = agentKey;
      this.emit("activity", activity);
    } else if (toolUseId.startsWith("hook-")) {
      // Periodic heartbeat while a turn is waiting on a long-running
      // PreToolUse or PostToolUse hook. Surface as a transient activity so
      // the chat doesn't look frozen.
      const activity: ActivityMessage = {
        type: "activity",
        activity: "tool_use",
        tool: toolName,
        description: `Waiting for hook… ${Math.round(elapsed)}s`,
      };
      const agentKey = frameAgentKey(msg);
      if (agentKey) activity.agentId = agentKey;
      this.emit("activity", activity);
    }
  }

  // ===========================================================================
  // Account Info
  // ===========================================================================

  private accountInfoFetched = false;

  /**
   * Fetch account info from the SDK (plan, email, org) and emit as a
   * provider_status system event. Called once after session init.
   */
  private fetchAccountInfo(): void {
    if (this.accountInfoFetched) return;
    this.accountInfoFetched = true;

    void this.query
      .accountInfo()
      .then((info) => {
        // Always refresh this account's cache so the pre-warmed copy
        // doesn't go stale (e.g. if plan tier changes mid-day).
        discoveryEntry(this.configDir).accountInfo = info;

        const account = accountInfoToStatus(info);
        if (!account) return;

        this.emit("systemEvent", {
          type: "system_event",
          event: "provider_status",
          payload: { account },
        } as SystemEventMessage);
      })
      .catch((err) => {
        this.logger.debug(`[SdkSession] accountInfo() unavailable: ${err}`);
      });

    // Plan rate-limit utilization via the experimental get_usage snapshot
    // (SDK >= 0.3.169) — surfaces the windows at session start instead of
    // waiting for a mid-session rate_limit_event.
    this.refreshUsageRateLimits();
  }

  // ===========================================================================
  // Model Capability Discovery
  // ===========================================================================

  private _cachedModelCapabilities: SdkModelInfo[] | null = null;

  /**
   * Fetch model capabilities from the SDK's supportedModels() API.
   * Returns SDK-reported models with capability flags (effort levels,
   * adaptive thinking, fast mode, etc.). Cached after first successful fetch.
   */
  private async fetchModelCapabilities(): Promise<SdkModelInfo[] | null> {
    if (this._cachedModelCapabilities) return this._cachedModelCapabilities;
    try {
      const models = await this.query.supportedModels();
      this._cachedModelCapabilities = models;
      // Always update this account's cache so the provider driver serves fresh data
      const entry = discoveryEntry(this.configDir);
      entry.models = models;
      entry.modelsProbedAt = Date.now();
      this.logger.info(`[SdkSession] Discovered ${models.length} models with capabilities`);
      return models;
    } catch (err) {
      this.logger.debug(`[SdkSession] supportedModels() unavailable: ${err}`);
      return null;
    }
  }

  /**
   * Kick off model capability discovery to populate this account's cache.
   * Called once after session init alongside account info.
   */
  private discoverModels(): void {
    void this.fetchModelCapabilities();
  }

  // ===========================================================================
  // Rate Limit Events
  // ===========================================================================

  /**
   * Map from rateLimitType → { utilization, resetsAt, status }. We accumulate
   * across events because each event reports only one window at a time.
   * `utilization` may be undefined for `allowed` status — Claude only sends it
   * for `allowed_warning` or `rejected`.
   */
  private rateLimitWindows = new Map<string, RateLimitWindowData>();
  private _spendLimit: import("#core/types.js").SpendLimit | null = null;

  /**
   * Handle `rate_limit_event` from the Claude SDK stream. Converts the
   * SDK-specific payload into the same ProviderAccountStatus/rateLimits
   * shape used by Codex, then emits a `provider_status` system event.
   */
  private handleRateLimitEvent(msg: Record<string, unknown>): void {
    const info = msg.rate_limit_info as Record<string, unknown> | undefined;
    if (!info) return;

    const rateLimitType = info.rateLimitType as string | undefined;
    this.logger.debug(
      `[SdkSession] rate_limit_event: type=${rateLimitType} utilization=${info.utilization} status=${info.status} resetsAt=${info.resetsAt}`,
    );
    if (!rateLimitType) return;

    // utilization is 0-1 fraction; only present for `allowed_warning` or
    // `rejected` status. For `allowed`, we still store the window so we can
    // show the reset time even without a percentage.
    const utilization = typeof info.utilization === "number" ? info.utilization : undefined;
    const resetsAt = typeof info.resetsAt === "number" ? info.resetsAt : undefined;
    const status = typeof info.status === "string" ? info.status : "allowed";

    // Field-level merge: an `allowed` event carries no utilization, and must
    // not erase a percentage we already know from the get_usage snapshot or
    // an earlier warning/rejected event. Status always reflects the latest
    // event — it's the live signal.
    const prev = this.rateLimitWindows.get(rateLimitType);
    const next: RateLimitWindowData = {
      utilization: utilization ?? prev?.utilization,
      resetsAt: resetsAt ?? prev?.resetsAt,
      status,
    };
    this.rateLimitWindows.set(rateLimitType, next);

    // A live event describes one window only: publish just that window as a
    // partial update, so it can't drop or resurrect any other window.
    this.emitRateLimitsStatus(buildRateLimitsFromWindows(new Map([[rateLimitType, next]])));
  }

  /**
   * Replace the accumulated windows with a full get_usage reading. The
   * snapshot is authoritative for which windows exist (a window it reports
   * null — e.g. five_hour before any use this period — is gone) and for
   * utilization; a live event's status is kept for windows still present,
   * except a stale `rejected` the snapshot proves is below 100%.
   */
  private seedUsageWindows(windows: Map<string, RateLimitWindowData>): void {
    const next = new Map<string, RateLimitWindowData>();
    for (const [type, data] of windows) {
      const existing = this.rateLimitWindows.get(type);
      const utilization = data.utilization ?? existing?.utilization;
      // utilization is a 0-1 fraction here (windowsFromUsageSnapshot normalizes
      // the snapshot's 0-100 values on ingest).
      const status =
        existing?.status === "rejected" && typeof utilization === "number" && utilization < 1
          ? undefined
          : existing?.status;
      next.set(type, {
        utilization,
        resetsAt: data.resetsAt ?? existing?.resetsAt,
        status,
      });
    }
    this.rateLimitWindows = next;
  }

  private _usageProbeInflight = false;
  private _lastUsageProbeAt = 0;

  /**
   * Probe the get_usage snapshot and publish it as a full reading. Called at
   * session start and after each completed turn (throttled) so the windows
   * stay current while the chat is in use; the manager's poller covers the
   * time in between.
   */
  private refreshUsageRateLimits(): void {
    if (this._stopped || this._usageProbeInflight) return;
    if (Date.now() - this._lastUsageProbeAt < USAGE_PROBE_MIN_INTERVAL_MS) return;
    this._usageProbeInflight = true;
    void readUsageSnapshot(this.query)
      .then((snapshot) => {
        this._lastUsageProbeAt = Date.now();
        const windows = windowsFromUsageSnapshot(snapshot);
        if (!windows) return;
        this.seedUsageWindows(windows);
        this._spendLimit = extraUsageFromSnapshot(snapshot);
        const usage: ClaudeUsage = {
          rateLimits: this.buildRateLimitsSnapshot(),
          spendLimit: this._spendLimit,
          fetchedAt: Date.now(),
        };
        recordUsage(this.configDir, usage);
        this.emitRateLimitsStatus(usage.rateLimits, usage);
      })
      .catch((err) => {
        this.logger.debug(`[SdkSession] get_usage snapshot unavailable: ${err}`);
      })
      .finally(() => {
        this._usageProbeInflight = false;
      });
  }

  /**
   * Emit rate-limit windows as a provider_status event. With `full`, the
   * windows are a complete reading (`rateLimitsFetchedAt` set, spend
   * included) that replaces the account's windows; without it they are a
   * partial update merged over the existing ones.
   */
  private emitRateLimitsStatus(
    rateLimits: import("#core/types.js").ProviderRateLimitStatus[],
    full?: ClaudeUsage,
  ): void {
    const account: import("#core/types.js").ProviderAccountStatus = { rateLimits };
    if (full) {
      account.spendLimit = full.spendLimit;
      account.rateLimitsFetchedAt = full.fetchedAt;
    } else if (!rateLimits.length) {
      return;
    }
    this.emit("systemEvent", {
      type: "system_event",
      event: "provider_status",
      payload: { account },
    } as SystemEventMessage);
  }

  /** Build the normalized rate limits array from accumulated windows. */
  private buildRateLimitsSnapshot(): import("#core/types.js").ProviderRateLimitStatus[] {
    return buildRateLimitsFromWindows(this.rateLimitWindows);
  }

  /**
   * Public accessor so the instance manager can harvest accumulated rate limit
   * data from active sessions (e.g. to hydrate provider global state on
   * client reconnect without waiting for a new turn).
   */
  getRateLimitSnapshot(): import("#core/types.js").ProviderRateLimitStatus[] | undefined {
    const snapshot = this.buildRateLimitsSnapshot();
    return snapshot.length ? snapshot : undefined;
  }

  getSpendLimitSnapshot(): import("#core/types.js").SpendLimit | null {
    return this._spendLimit;
  }

  // ===========================================================================
  // Tool Handling (mirrors ClaudeProcess logic)
  // ===========================================================================

  private handleToolUse(
    toolName: string,
    input: Record<string, unknown> | undefined,
    toolUseId: string | undefined,
    agentKey?: string,
  ): void {
    // Task tools. A child agent's todo bookkeeping must not clobber the chat's
    // task list, so for child frames these fall through to a plain activity.
    if (TASK_TOOLS.has(toolName) && !agentKey) {
      if (toolName === "TodoWrite" && input) {
        this.applyTodoWrite(input);
      } else if (toolName === "TaskCreate" && input && toolUseId) {
        this.pendingTaskCreates.set(toolUseId, {
          subject: (input.subject as string) || "Untitled task",
          activeForm: input.activeForm as string | undefined,
        });
      } else if (toolName === "TaskUpdate" && input) {
        const taskId = input.taskId as string;
        const status = input.status as string | undefined;
        if (taskId && status === "deleted") {
          this.taskMap.delete(taskId);
          this.emitTaskList();
        } else if (taskId && status && this.taskMap.has(taskId)) {
          const task = this.taskMap.get(taskId)!;
          task.status = status as TaskItem["status"];
          if (input.subject) task.subject = input.subject as string;
          if (input.activeForm) task.activeForm = input.activeForm as string;
          this.emitTaskList();
        }
      }
      // TaskList/TaskGet: suppress
      return;
    }

    // File change tracking
    this.trackFileChange(toolName, input, agentKey);

    // Normalize Edit input into the same EditToolInput shape as Codex:
    // generate a patch diff from old/new strings so the UI has one rendering path.
    let activityInput: Record<string, unknown> | undefined = input;
    if (toolName === "Edit" && input) {
      const filePath = (input.file_path ?? input.path) as string | undefined;
      const oldStr = input.old_string as string | undefined;
      const newStr = input.new_string as string | undefined;
      if (filePath && typeof oldStr === "string" && typeof newStr === "string") {
        // Generate a patch diff string, stripping the Index/=== header lines
        const raw = createPatch(filePath, oldStr, newStr, undefined, undefined, { context: 3 });
        const diff = raw.split("\n").slice(4).join("\n"); // skip Index, ===, ---, +++
        const { additions, deletions } = countPatchLines(diff);
        const editInput: EditToolInput = {
          file_path: filePath,
          extension: extFromPath(filePath),
          diff,
          additions,
          deletions,
        };
        activityInput = editInput as unknown as Record<string, unknown>;
      }
    } else if (toolName === "AskUserQuestion" && toolUseId) {
      activityInput = { ...input, requestId: toolUseId };
    }

    // Note: AskUserQuestion user_input permissionRequest is emitted from
    // handleCanUseTool (which always blocks for this tool). No duplicate here.

    // Regular tool use activity
    const activity: ActivityMessage = {
      type: "activity",
      activity: "tool_use",
      tool: toolName,
      toolUseId,
      description: describeToolUse(toolName, input),
      detail: describeToolDetail(toolName, input),
      input: activityInput,
      inputDescription: extractInputDescription(toolName, input),
      raw: { tool: toolName, toolUseId, input: activityInput },
    };
    if (agentKey) activity.agentId = agentKey;
    this.emit("activity", activity);

    // Delegation: announce the agent right after the tool_use it anchors to.
    // The frame's own parent (if any) becomes parentAgentId — nested delegation.
    if (isAgentDelegationTool(toolName) && toolUseId) {
      this.emitAgentUpdate(
        buildAgentSpawnInfo(toolUseId, input, { parentAgentId: agentKey, startedAt: Date.now() }),
        { tool: toolName, toolUseId },
      );
    }
  }

  /** Emit a provider_status update when the fast-mode disabled reason changes.
   *  The SDK signals "available again" by omitting the field, so absence after a
   *  known reason emits an explicit null to clear it — a reason must never latch. */
  private syncFastModeDisabledReason(raw: unknown): void {
    const reason = typeof raw === "string" ? raw : undefined;
    if (reason === this._lastFastModeDisabledReason) return;
    this._lastFastModeDisabledReason = reason;
    this.emit("systemEvent", {
      type: "system_event",
      event: "provider_status",
      payload: { fastModeDisabledReason: reason ?? null },
    } as SystemEventMessage);
  }

  private handleUserMessage(msg: Record<string, unknown>): void {
    // Resumed sessions replay every earlier user frame (tool results, peer
    // notes, task notifications). History already holds them; re-processing
    // would duplicate agent notes and stamp bogus `endedAt`s on agent_updates.
    if (this._isResumeReplay) return;
    const message = (msg as Record<string, unknown>).message;
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const agentKey = frameAgentKey(msg);
    const content = (message as Record<string, unknown>).content;
    const blocks: unknown[] =
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? content
          : [];
    const textParts: string[] = [];
    for (const block of blocks) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        textParts.push(b.text);
        continue;
      }
      if (b.type !== "tool_result") continue;
      const toolUseId = typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
      if (!toolUseId) continue;
      const meta = (b as Record<string, unknown>).tool_result_meta;
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        const m = meta as Record<string, unknown>;
        const nonExecutionKind =
          typeof m.non_execution_kind === "string" ? m.non_execution_kind : undefined;
        const userFeedback = typeof m.user_feedback === "string" ? m.user_feedback : undefined;
        if (nonExecutionKind !== undefined || userFeedback !== undefined) {
          this.pendingToolResultMeta.set(toolUseId, { nonExecutionKind, userFeedback });
        }
      }
      this.handleToolResult(b, msg.tool_use_result);
    }

    const text = textParts.join("\n").trim();
    if (!text) return;

    if (agentKey) {
      // A child's own user-role frames (its assignment, coordinator notes)
      // belong to the child's transcript, never the main stream.
      const classified = classifyUserEnvelope(text, msg.origin as UserMessageOrigin | undefined);
      if (classified.kind === "internal" || classified.kind === "task-notification") return;
      // Harness-injected meta frames (e.g. the image-resize note after a Read).
      if (classified.kind !== "agent" && msg.isMeta === true) return;
      const userMessage: UserMessage = {
        type: "user",
        text: classified.kind === "agent" ? classified.body : text,
        agentId: agentKey,
      };
      if (classified.kind === "agent") {
        userMessage.author = { kind: "agent", name: classified.name };
      }
      this.emit("userMessage", userMessage);
      return;
    }

    // Root user-role text. The human's own messages are already in history
    // (InstanceManager emits them on send), so only agent-authored envelopes
    // and task notifications produce anything here.
    const classified = classifyUserEnvelope(text, msg.origin as UserMessageOrigin | undefined);
    if (classified.kind === "agent") {
      const userMessage: UserMessage = {
        type: "user",
        text: classified.body,
        author: {
          kind: "agent",
          name: classified.name,
          agentId: findAgentKeyByProviderId(this.agents, classified.senderTaskId),
        },
      };
      this.emit("userMessage", userMessage);
    } else if (classified.kind === "task-notification") {
      const agentKeyForTask = this.resolveTaskAgentKey({
        task_id: classified.taskId,
        tool_use_id: classified.toolUseId,
      });
      if (!agentKeyForTask) return;
      const tnRaw: { subtype: string; fireReason?: string } = { subtype: "task_notification" };
      if (classified.fireReason) tnRaw.fireReason = classified.fireReason;
      this.emitAgentUpdate(
        buildTaskNotificationInfo(agentKeyForTask, classified, { endedAt: Date.now() }),
        tnRaw,
      );
    }
  }

  private handleToolResult(block: Record<string, unknown>, toolUseResult?: unknown): void {
    const toolUseId = block.tool_use_id as string;
    const toolName = this.pendingTools.get(toolUseId);
    const isError = block.is_error as boolean | undefined;
    const content = extractToolResultText(block.content);
    const agentKey = this.toolUseAgent.get(toolUseId);
    this.toolUseAgent.delete(toolUseId);

    if (
      isError &&
      this.ignoredPermissionErrorToolUseIds.has(toolUseId) &&
      content.includes("Tool permission request failed") &&
      content.includes("Stream closed")
    ) {
      this.ignoredPermissionErrorToolUseIds.delete(toolUseId);
      return;
    }
    this.ignoredPermissionErrorToolUseIds.delete(toolUseId);

    if (TASK_TOOLS.has(toolName || "") && !agentKey) {
      if (toolName === "TaskCreate") {
        const idMatch = content.match(/Task #(\d+)/);
        const pending = this.pendingTaskCreates.get(toolUseId);
        if (idMatch && pending) {
          this.taskMap.set(idMatch[1], {
            id: idMatch[1],
            subject: pending.subject,
            status: "pending",
            activeForm: pending.activeForm,
          });
          this.pendingTaskCreates.delete(toolUseId);
          this.emitTaskList();
        }
      }
      return;
    }

    // Delegation result: the structured tool_use_result is the subagent's final
    // report plus run totals (or the async-launch handshake). Update the agent
    // first, then still emit the tool_result — it is the orchestrator's view.
    if (isAgentDelegationTool(toolName)) {
      this.emitAgentUpdate(
        buildAgentResultInfo(toolUseId, toolUseResult, {
          isError,
          contentText: content,
          endedAt: Date.now(),
        }),
        { tool: toolName, toolUseId },
      );
    }

    // For non-task tools, emit a tool_result activity
    const meta = this.pendingToolResultMeta.get(toolUseId);
    this.pendingToolResultMeta.delete(toolUseId);
    const resourceLinks = readToolResultResourceLinks(block, toolUseResult);
    const activity = buildToolResultActivity(
      isError,
      toolName,
      content,
      meta,
      toolUseId,
      resourceLinks,
    );
    if (agentKey) activity.agentId = agentKey;
    this.emit("activity", activity);
  }

  // ===========================================================================
  // State tracking helpers (mirrors ClaudeProcess)
  // ===========================================================================

  private applyTodoWrite(input: Record<string, unknown>): void {
    const todos = input.todos as
      | Array<{ content?: string; status?: string; activeForm?: string }>
      | undefined;
    if (!Array.isArray(todos)) return;
    this.taskMap.clear();
    for (let i = 0; i < todos.length; i++) {
      const t = todos[i];
      if (!t.content) continue;
      const id = `todo-${i}`;
      this.taskMap.set(id, {
        id,
        subject: t.content,
        status: (t.status as TaskItem["status"]) || "pending",
        activeForm: t.activeForm,
      });
    }
    this.emitTaskList();
  }

  private emitTaskList(): void {
    const activity: ActivityMessage = {
      type: "activity",
      activity: "task_list",
      description: "Tasks",
      tasks: Array.from(this.taskMap.values()).map((t) => ({ ...t })),
    };
    this.emit("activity", activity);
  }

  private trackFileChange(
    toolName: string,
    input: Record<string, unknown> | undefined,
    agentKey?: string,
  ): void {
    if (!input || !FILE_WRITE_TOOLS.has(toolName)) return;
    const filePath = (input.file_path || input.path || input.notebook_path) as string | undefined;
    if (!filePath) return;
    if (!isPathWithinWorkspace(this.cwd, filePath)) return;
    const existing = this.fileMap.get(filePath);
    if (existing) {
      existing.editCount++;
    } else {
      this.fileMap.set(filePath, {
        path: filePath,
        editCount: 1,
        type: toolName === "Write" ? "added" : "edited",
      });
    }
    this.emitFileList(agentKey);
  }

  /**
   * The list is always the whole workspace set. `agentKey` marks a change made
   * by a delegated agent, so the chat's own turn state isn't driven by it.
   */
  private emitFileList(agentKey?: string): void {
    const activity: ActivityMessage = {
      type: "activity",
      activity: "file_list",
      description: "Files changed",
      files: Array.from(this.fileMap.values()).map((f) => ({ ...f })),
    };
    if (agentKey) activity.agentId = agentKey;
    this.emit("activity", activity);
  }

  private accumulateUsage(
    model: string,
    usage: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    },
    messageId: string | undefined,
  ): void {
    if (!usage.input_tokens && !usage.output_tokens) return;
    const u = {
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
    };
    // One frame per content block, each repeating the message's usage:
    // count it once per message id (matching transcript replay).
    this.usageTracker.add(this._stats, messageId, u);
    // Latest root frame wins, so a mid-session model switch is reflected
    // (matching transcript replay). CLI-generated frames use "<synthetic>".
    if (model !== "<synthetic>") {
      this._stats.model = model;
    }
    this.emit("stats", { ...this._stats });

    // Fetch accurate context usage from the SDK (async, non-blocking).
    // This replaces the old manual estimate (input + cached tokens).
    this.refreshContextUsage();
  }

  /**
   * Fetch context window usage from the SDK's getContextUsage() API.
   * Updates stats with accurate per-category token counts and context window size.
   * Non-blocking — errors are silently logged.
   */
  private _contextUsageInflight = false;
  private refreshContextUsage(): void {
    if (this._contextUsageInflight || this._stopped) return;
    this._contextUsageInflight = true;
    this.query
      .getContextUsage()
      .then((ctx) => {
        this._stats.contextTokens = ctx.totalTokens;
        // SDK maxTokens/rawMaxTokens may report the effective limit (200k), not the
        // full model context window (1M for Opus 4.6 / Sonnet 4.6). Use the known
        // model mapping as the authoritative source when available.
        const knownWindow =
          getContextWindow(ctx.model) ||
          (this._stats.model ? getContextWindow(this._stats.model) : undefined);
        this._stats.contextWindow = knownWindow || ctx.rawMaxTokens || ctx.maxTokens;
        this._stats.contextCategories = ctx.categories;
        this.emit("stats", { ...this._stats });
      })
      .catch((err) => {
        this.logger.debug(`[SdkSession] getContextUsage() failed: ${err}`);
      })
      .finally(() => {
        this._contextUsageInflight = false;
      });
  }

  private applyContextUsage(ctx: SdkContextUsage): void {
    this._stats.contextTokens = ctx.total_tokens;
    const knownWindow =
      getContextWindow(ctx.model) ||
      (this._stats.model ? getContextWindow(this._stats.model) : undefined);
    this._stats.contextWindow = knownWindow || ctx.raw_max_tokens;
    this._stats.contextCategories = ctx.categories.map((c) => ({
      name: c.name,
      tokens: c.tokens,
      color: "",
      isDeferred: c.kind === "deferred",
      kind: c.kind,
    }));
    this.emit("stats", { ...this._stats });
  }

  // ===========================================================================
  // Lifecycle helpers
  // ===========================================================================

  private finishTurn(): void {
    this.clearTimeout();
    this._isProcessing = false;
    // Refresh plan rate-limit utilization after each completed turn
    // (throttled) — live events rarely carry a percentage for the 5h window.
    this.refreshUsageRateLimits();
    const modelTimestamp = this._lastMsgTimestamp;
    this._lastMsgTimestamp = undefined;
    const aborted = this._lastMsgAborted || undefined;
    this._lastMsgAborted = false;
    const done: OutputMessage = {
      type: "output",
      text: "",
      isWaiting: true,
      modelTimestamp,
      aborted,
      raw: this._lastRawAssistantMsg ?? undefined,
    };
    this._lastRawAssistantMsg = null;
    this.emit("output", done);
  }

  private resetTimeout(): void {
    // Note: processTimeout only applies to the CLI fallback.
    // The SDK has its own timeout handling. We keep a generous safety net.
    // Not implemented for SDK sessions — the SDK handles timeouts internally.
  }

  private clearTimeout(): void {
    if (this.timeoutHandle) {
      clearTimeout(this.timeoutHandle);
      this.timeoutHandle = null;
    }
  }
}

/**
 * Parse a raw `resource_links` / `resourceLinks` array from an SDK message
 * into typed `McpResourceLink[]`. Returns `undefined` if there are no valid links.
 */
/**
 * Resource links for a foreground tool result. The CLI reports them on the
 * message's structured `tool_use_result.resourceLinks`, not on the content
 * block; the block is checked too in case a future shape inlines them.
 */
export function readToolResultResourceLinks(
  block: { resourceLinks?: unknown },
  toolUseResult: unknown,
): McpResourceLink[] | undefined {
  const structured =
    toolUseResult && typeof toolUseResult === "object" && !Array.isArray(toolUseResult)
      ? (toolUseResult as Record<string, unknown>).resourceLinks
      : undefined;
  return readMcpResourceLinks(structured) ?? readMcpResourceLinks(block.resourceLinks);
}

export function readMcpResourceLinks(raw: unknown): McpResourceLink[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const links: McpResourceLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.uri !== "string" || !r.uri) continue;
    if (typeof r.name !== "string") continue;
    const link: McpResourceLink = { uri: r.uri, name: r.name };
    if (typeof r.title === "string") link.title = r.title;
    if (typeof r.description === "string") link.description = r.description;
    if (typeof r.mimeType === "string") link.mimeType = r.mimeType;
    if (typeof r.size === "number") link.size = r.size;
    links.push(link);
  }
  return links.length ? links : undefined;
}
