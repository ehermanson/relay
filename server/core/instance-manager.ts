/**
 * Instance Manager for Relay
 *
 * Manages multiple Claude Code instances, each with its own
 * provider session (SDK or CLI), metadata, and conversation history.
 *
 * Also discovers and monitors externally-running Claude Code sessions
 * by watching ~/.claude/session-env/ and their JSONL transcript files.
 */

import { EventEmitter } from "events";
import {
  TranscriptReader,
  TranscriptHistory,
  readTranscriptLines,
  readTranscriptFirstLine,
} from "#core/transcript-reader.js";
import { randomUUID } from "crypto";
import { constants as osConstants } from "os";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  statSync,
  fstatSync,
  existsSync,
  openSync,
  readSync,
  closeSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  watch as watchFs,
} from "fs";
import type { FSWatcher } from "fs";
import { basename, dirname, join, relative, resolve } from "path";
import { homedir, tmpdir } from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { findProjectIcon } from "#core/favicon-scanner.js";
import { addMessageUsage } from "#core/message-usage.js";
import { HtmlRenderImageError, inlineLocalImages } from "#core/html-render-images.js";
import {
  ArtifactService,
  type ArtifactWriteInput,
  type ArtifactWriteResult,
} from "#core/artifact-service.js";
import { ARTIFACT_EVENT, type ArtifactEventReference } from "#core/artifacts.js";
import {
  HTML_RENDER_EVENT,
  injectHtmlRenderBootstrap,
  isHtmlRenderId,
  type HtmlRenderReference,
} from "#core/html-render.js";
import {
  readUiView,
  resolveUiResponse,
  UI_RENDER_EVENT,
  UI_RENDER_VERSION,
  UiViewAnswerError,
  type UiNode,
  type UiView,
} from "#core/ui-render.js";
import type { ProviderSession } from "#core/provider.js";
import {
  resolveQueryFn,
  prewarmSdk,
  accountInfoToStatus,
  getSdkDiscoveredAccountInfo,
  getSdkDiscoveredModels,
  getSdkDiscoveredUsage,
  fetchClaudeUsage,
  readMcpResourceLinks,
  readToolResultResourceLinks,
} from "#core/providers/claude-sdk.js";
import type { ClaudeSdkSession } from "#core/providers/claude-sdk.js";
import { claudeStopReasonNotice } from "#core/providers/claude-stop-reason.js";
import {
  convertCodexTranscriptEntry,
  extractCodexConversationMessage,
} from "#core/providers/codex-transcript.js";
import { splitCodexBrowserComplete } from "#core/providers/codex-directives.js";
import {
  antigravityBrainDirFromTranscriptPath,
  antigravitySessionIdFromTranscriptPath,
  convertAntigravityTranscriptEntry,
  seedAntigravityReplayContext,
  parseAntigravityTranscript,
  readAntigravityTranscriptTitle,
  readFirstAntigravityUserMessage,
  readLastAntigravityMessage,
  readAntigravityConversationMetadata,
  readAntigravityConversationWorkspaces,
  listAntigravityChildConversationIds,
  antigravityTranscriptPath,
  type AntigravityReplayContext,
  type AntigravityTranscriptStep,
} from "#core/providers/antigravity-transcript.js";
import { isSubagentSessionMeta } from "#core/providers/codex-discovery.js";
import { fetchCodexProviderGlobalStateSnapshot } from "#core/providers/codex-app-server.js";
import { getCachedCodexModels, prewarmCodexModels } from "#core/providers/codex-models.js";
import { isCodexInstalled } from "#core/providers/codex-cli.js";
import { fetchAntigravityUsage } from "#core/providers/antigravity-usage.js";
import { readAgentModelFromTranscript } from "#core/agent-model.js";
import {
  antigravityDataDir,
  isAntigravityInstalled,
  resolveAntigravityHomeDir,
} from "#core/providers/antigravity-cli.js";
import {
  getCachedAntigravityModels,
  refreshAntigravityModelsIfStale,
} from "#core/providers/antigravity-models.js";
import {
  extractClaudeTitleRecord,
  mayBeClaudeTitleLine,
  readClaudeTranscriptTitle,
} from "#core/providers/claude-session-title.js";
import { SessionDB } from "#core/db.js";
import type {
  DelegatedTaskRecord,
  SessionRow,
  ManagedInstanceRow,
  SessionEventRow,
} from "#core/db.js";
import {
  BUILTIN_PROVIDER_MODELS,
  getProviderDisplayName,
  resolveProviderDefaultModelOption,
} from "#core/provider-catalog.js";
import { overlayManagedMcpConfiguration } from "#core/mcp.js";
import { SpinOffManager } from "#core/spin-off-manager.js";
import { ProjectManager, safeRealpath } from "#core/project-manager.js";
import type { Project } from "#core/types.js";
import { discoverSkills } from "#core/skills.js";
import { hasTasks, loadTasks } from "#core/task-manager.js";
import type { CoreConfig } from "#core/config.js";
import { relayDir } from "#core/config.js";
import {
  providerStateFilePath,
  loadPersistedProviderState,
  persistProviderState,
} from "#core/provider-state-file.js";
import { createPatch } from "diff";
import { extFromPath } from "#core/paths.js";
import {
  buildKnownJsonlMap,
  collectActiveExternalSessions,
  emptyDiscoveryPollStats,
  formatSlowDiscoveryWarning,
  normalizeDiscoveryResult,
  type DiscoveryPollStats,
} from "#core/instance-discovery.js";
import {
  hasSessionStats,
  sortChatsByLastActivity,
  summaryFromManagedRow,
  summaryFromSessionRow,
  toChatSummaryInfo,
} from "#core/instance-listing.js";
import {
  buildPersistenceOwnershipReconciliation,
  getPersistenceRowProjectDirectory,
  getProjectDirectoryCandidates,
  normalizeProjectDirectory,
} from "#core/instance-ownership.js";
import {
  buildBackfilledManagedRow,
  buildBackfilledSessionRow,
  compareManagedCanonicalRows,
  hasPersistedTokenUsage,
  isSameManagedSessionIdentity,
  mergeBackfilledStats,
  toManagedInstanceRow,
  toSessionRow,
} from "#core/instance-persistence.js";
import { parseManagedRestoreState } from "#core/managed-session-restore.js";
import { restorePersistedRows } from "#core/instance-restore-pass.js";
import {
  buildExternalRestoreState,
  buildManagedRestoreState,
} from "#core/instance-restore-state.js";
import { getAttachedReviewIds } from "#core/review-sessions.js";
import {
  collectManagedSessionKeys,
  isManagedShadowInstance,
  isManagedShadowSessionRow,
  mergeProviderBinding,
} from "#core/managed-session-identity.js";
import type {
  ServerMessage,
  OutputMessage,
  ExitMessage,
  ActivityMessage,
  UserMessage,
  InstanceStatus,
  LastMessagePreview,
  InstanceInfo,
  HistoryEntry,
  TaskItem,
  FileChange,
  FileStatsMessage,
  SessionStats,
  ProjectArtifacts,
  ProjectPlan,
  ProviderKind,
  ProviderDescriptor,
  ProviderModelOptions,
  ProviderSkill,
  ProviderSlashCommand,
  ProviderContextBlock,
  ProviderRequest,
  ProviderRuntimeBinding,
  ProviderRuntimeMode,
  ProviderSessionBootstrap,
  Workstream,
  RelayMcpEndpoint,
  ReasoningEffort,
  ProviderModelOption,
  UserInputQuestion,
  SystemEventMessage,
  SystemEventType,
  EditToolInput,
  AgentInfo,
  AgentUpdateMessage,
  AutomationEventReference,
  AutomationKind,
  ChatAutomation,
  ChatDelegation,
} from "#core/types.js";
import {
  captureManagedSessionForProvider,
  createManagedProviderSession,
  discoverLiveExternalSessions,
  getProviderAccountIdentitySnapshot,
  getProviderCapabilities,
  getProviderModels,
  getRegisteredProviders,
  isProviderAvailable,
  listAvailableProviders,
  listProviderSkillCatalog,
  parseTranscriptForProvider,
  probeProviderAccountIdentity,
  readAgentHistoryForProvider,
  readAgentModelForProvider,
  resolveAgentTranscriptPathForProvider,
  readSessionWorkingDirectoryForProvider,
  resolveManagedTranscriptPathForProvider,
} from "#core/provider-registry.js";
import type { SkillCatalogResponse } from "#core/skill-catalog.js";
import { estimateRetainedBytes } from "#core/retained-size.js";
import {
  buildAgentResultInfo,
  buildAgentSpawnInfo,
  buildTaskNotificationInfo,
  classifyUserEnvelope,
  collectAgentsFromHistory,
  findAgentKeyByProviderId,
  mergeAgentInfo,
  type UserMessageOrigin,
} from "#core/agent-messages.js";
import {
  AUTO_CONTINUE_MSG,
  buildAsidePrompt,
  buildCustomInstructionsPrompt,
  buildFirstTurnTaskContextPrompt,
  buildPermissionGrantedRetryMessage,
  isInternalInjectedUserText,
  stripInjectedWrapper,
} from "#core/internal-user-messages.js";
import {
  buildSessionBootstrapContext,
  withRelayBootstrapBlock,
  withoutRelayBootstrapBlock,
  CUSTOM_INSTRUCTIONS_BLOCK_KIND,
  getAutomationFromRuntimePayload,
  getDelegationFromRuntimePayload,
  getSessionContextFromRuntimePayload,
  hasSessionBootstrapBlock,
  TASK_CONTEXT_BLOCK_KIND,
} from "#core/session-context.js";
import {
  WORKSTREAM_BLOCK_KIND,
  buildWorkstreamContextBlock,
  isUsableWorkstreamFolder,
} from "#core/workstream-context.js";
import {
  describeToolUse,
  describeToolDetail,
  extractInputDescription,
  extractToolResultText,
  extractAskQuestionTexts,
  parseAskUserQuestionAnswerText,
  INTERACTIVE_TOOLS,
  buildToolResultActivity,
  capDetail,
  TASK_TOOLS,
  FILE_WRITE_TOOLS,
  FILE_WRITE_GROUP,
  isAgentDelegationTool,
} from "#core/tools.js";
import { buildSessionInitEvent } from "#core/session-init.js";
import {
  isGitRepo,
  getRepoRoot,
  getCurrentBranch,
  removeWorktree,
  isWorktreeDirty,
  hasWorktreeChanges,
  commitAll,
  mergeWorktreeBranch,
  isRelayWorktreePath,
  resolveWorktreeOrigin,
  isGitWorktree,
  resolveAnyWorktreeOrigin,
  enrichDiffStats,
  getGitInfo as getGitInfoAsync,
  readGitHeadInfo,
  getFullDiff,
  getFileDiff,
  withRepoLock,
} from "#core/git.js";
import { resolveExternalRestorePaths, resolveManagedRestorePaths } from "#core/instance-restore.js";
import { searchWorkspaceEntries, type WorkspaceEntry } from "#core/workspace-entries.js";
import { KeyedTrailingDebouncer } from "#core/keyed-debouncer.js";
import { invalidateRepoStatus } from "#core/repo-status-service.js";
import {
  captureWorktreeSnapshot,
  detectEnteredWorktreeChanges,
  detectTurnWorktreeChanges,
  parseWorktreeSnapshot,
  serializeWorktreeSnapshot,
  type DetectedFileChange,
  type WorktreeSnapshot,
} from "#core/worktree-changes.js";
import { isPathWithinWorkspace } from "#core/workspace-paths.js";
import { findClaudeBinary, resolveClaudeConfigDir } from "#core/providers/claude-cli.js";
import { normalizeConfigDir, type DefaultLogins } from "#core/accounts.js";
import { AccountStore } from "#core/account-store.js";
import {
  DEFAULT_ACCOUNT_ID,
  type Account,
  type AsideSessionInfo,
  type ProviderDefaults,
} from "#core/types.js";
import { OrchestrationCredentials } from "#core/orchestration/credentials.js";
import {
  agentInfoForTask,
  buildChatMessage,
  buildDelegatedChildNote,
  buildSpinOffMessage,
  buildHeldResultMessage,
  buildTaskWakeMessage,
  type CreateChatRequest,
  DELEGATED_CHILD_BLOCK_KIND,
  type DelegateTaskRequest,
  exceedsRuntimeModeCeiling,
  lastAssistantText,
  parseRelayAgentMessage,
  relayTaskAgentKey,
  resolveChildRuntimeMode,
  titleFromTask,
} from "#core/orchestration/delegation.js";
import {
  RELAY_MCP_CLAUDE_TOOL_PREFIX,
  RELAY_MCP_SERVER_NAME,
} from "#core/orchestration/instructions.js";
import { McpToolError } from "#core/orchestration/mcp-protocol.js";
import type {
  ChatWaitOutcome,
  OrchestrationHost,
  OrchestrationProviderInfo,
} from "#core/orchestration/tools.js";

// =============================================================================
// Re-exports
// =============================================================================

export type {
  InstanceStatus,
  LastMessagePreview,
  InstanceInfo,
  HistoryEntry,
} from "#core/types.js";

// =============================================================================
// Internal Types
// =============================================================================

interface ExternalState {
  jsonlPath: string;
  sessionId: string;
  /** PID of the external Claude CLI process (for SIGINT on takeover) */
  pid?: number;
}

interface WatchState {
  jsonlPath: string;
  fileOffset: number;
  /** Tracks tool_use_id → tool name for permission denial attribution */
  pendingTools: Map<string, string>;
  pendingTaskCreates: Map<string, { subject: string; activeForm?: string }>;
  pendingProviderCalls: Map<string, { name: string; arguments?: string }>;
  providerCommandIds: Set<string>;
  /** Codex collaboration dedup + agent-path state, carried across watched entries. */
  codexCollabIds: Set<string>;
  codexCollabResultIds: Set<string>;
  codexAgentPaths: Map<string, string>;
  /** True once the codex maps above have been seeded from the pre-EOF transcript. */
  codexMappingsSeeded?: boolean;
  /** Antigravity replay state (pending tool calls, subagents) across watched steps. */
  antigravityCtx?: AntigravityReplayContext;
  /** Claude message ids whose stop-reason notice was already shown (one per message). */
  claudeStopNoticeIds?: Set<string>;
  stats: SessionStats;
}

interface TranscriptParseResult {
  cwd: string;
  /** Session start recorded in the transcript, when the provider stores one. */
  createdAt?: number;
  history: HistoryEntry[];
  tasks: Map<string, TaskItem>;
  files: Map<string, FileChange>;
  stats: SessionStats;
}

interface TranscriptCacheEntry {
  cacheKey: string;
  parsed: TranscriptParseResult;
  estimatedBytes: number;
}

function isUsableStoredWorktreePath(
  worktreePath: string | null | undefined,
): worktreePath is string {
  return Boolean(worktreePath && existsSync(worktreePath) && isGitRepo(worktreePath));
}

interface TaskWatchScope {
  key: string;
  projectId: string;
  directory: string;
}

interface Instance {
  info: InstanceInfo;
  process: ProviderSession | null;
  providerBinding?: ProviderRuntimeBinding;
  history: HistoryEntry[];
  /** JSONL entries at or before this timestamp were already handled by the managed process */
  processHandledUntil?: number;
  externalState?: ExternalState;
  /** JSONL file watching state — independent of external vs managed */
  watchState?: WatchState;
  /** Auto-generate a title from the first user message */
  autoTitle?: boolean;
  /** Claude Code session ID (captured after first message exchange) */
  sessionId?: string;
  /** Path to the JSONL transcript file for this session */
  jsonlPath?: string;
  /** Accumulated task list state for task_list activity rendering */
  tasks?: Map<string, TaskItem>;
  /** Accumulated file change state for file_list activity rendering */
  files?: Map<string, FileChange>;
  /**
   * Delegated agents seen for this chat, keyed by Relay agent key. Merged from
   * every `agent_update` (live and replay) so child-history reads can resolve
   * the provider-native id without booting the session.
   */
  agents?: Map<string, AgentInfo>;
  /**
   * Agents learned only from child transcripts (grandchildren announced in a
   * subagent's own JSONL). Lookup-only for `readAgentHistory` so nested
   * delegation stays resolvable; never surfaced by `getAgents()` — the chat's
   * own history is the source of truth for the agents it lists.
   */
  nestedAgents?: Map<string, AgentInfo>;
  /** Monotonic revision for file-state refreshes to guard async enrichment */
  fileStateRevision: number;
  /** Queued retry message when tool approval arrives while process is still running */
  pendingRetry?: string;
  /** Messages queued by the user while the agent is mid-turn */
  pendingMessages?: Array<{
    /** Stable id so a queued message can be removed/edited before dispatch */
    id: string;
    text: string;
    images?: string[];
    attachments?: string[];
    internal?: boolean;
  }>;
  /** Set when interrupt was triggered specifically to deliver queued messages */
  interruptedToSend?: boolean;
  /** "Send now" on one queued message: the next drain delivers only this one. */
  sendNowQueuedId?: string;
  /** Last plan file path detected from Edit/Write activity while in plan mode */
  planFilePath?: string;
  /** Path to the git worktree (if this instance runs in isolation) */
  worktreePath?: string;
  /** Git branch name for this instance's worktree */
  gitBranch?: string;
  /** Original project directory before worktree substitution */
  originalDirectory?: string;
  /** Actual CWD passed to the provider session (worktree path or original) */
  actualCwd?: string;
  /** False when only skeleton metadata is loaded from DB; true after full JSONL parse + git info */
  hydrated: boolean;
  /** True after task context has been injected into this session */
  taskContextInjected?: boolean;
  /** True after custom instructions have been injected into this session */
  customInstructionsInjected?: boolean;
  /** True while an async git-branch refresh is in flight */
  refreshingGitBranch?: boolean;
  /** True when the user explicitly cancelled — suppresses error exit messages */
  cancelledByUser?: boolean;
  /**
   * Resolved model id that the most recent user-visible turn was dispatched
   * under. Used to emit a `model_switched` divider at send time only when the
   * model actually changed between turns (so pre-send toggling produces no
   * noise). In-memory only — reset to undefined on restore, so the first send
   * after a server restart re-establishes the baseline without a divider.
   */
  lastTurnModel?: string;
  /**
   * Worktree snapshot taken when the current turn was dispatched (see
   * `reconcileTurnWorktree`). `undefined` = no turn being tracked; `null` = a
   * turn is running but has no git baseline (not a repo, timeout, too many
   * paths), so it gets no git attribution.
   */
  turnWorktreeBaseline?: WorktreeSnapshot | null;
  /** Tail of the per-chat reconcile chain, so reconciles never overlap. */
  worktreeReconcile?: Promise<void>;
}

/** Turn-start snapshot budget: on timeout the turn just gets no git attribution. */
const TURN_BASELINE_TIMEOUT_MS = 1500;
/** `session_events` row recording the files one turn changed per git (never a visible event). */
const FILES_DETECTED_EVENT = "files_detected";

/** Completions this close together share one wake. */
const TASK_WAKE_COALESCE_MS = 200;
const TASK_WAKE_MAX_ATTEMPTS = 3;

/** One task end a wake reports; delivery is marked per end, not per task. */
type TaskWakeEnd = { id: string; endedAt?: number };

function taskWakeEnds(tasks: readonly DelegatedTaskRecord[]): TaskWakeEnd[] {
  return tasks.map((task) => ({ id: task.id, endedAt: task.endedAt }));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTaskWakeEntry(entry: HistoryEntry): boolean {
  const message = entry.message;
  return (
    message.type === "user" &&
    !message.author &&
    !message.agentId &&
    parseRelayAgentMessage(message.text ?? "") !== null
  );
}

function asTaskWakeNote(entry: HistoryEntry): HistoryEntry {
  const message = entry.message as UserMessage;
  const wake = parseRelayAgentMessage(message.text)!;
  return {
    ...entry,
    message: { ...message, text: wake.body, author: { kind: "agent", name: wake.name } },
  };
}

/** Insert after the last entry at or before `entry`'s timestamp. */
function insertByTimestamp(history: HistoryEntry[], entry: HistoryEntry): void {
  let insertAt = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].timestamp <= entry.timestamp) {
      insertAt = i + 1;
      break;
    }
    insertAt = i;
  }
  history.splice(insertAt, 0, entry);
}

export interface InstanceManagerEvents {
  "instance:output": [instanceId: string, message: OutputMessage];
  "instance:activity": [instanceId: string, message: ActivityMessage];
  "instance:system_event": [instanceId: string, message: SystemEventMessage];
  "instance:exit": [instanceId: string, message: ExitMessage];
  "instance:status": [instanceId: string, info: InstanceInfo];
  "instance:created": [instanceId: string, info: InstanceInfo];
  "instance:removed": [instanceId: string];
  "instance:error": [instanceId: string, message: string];
  "instance:user": [instanceId: string, message: UserMessage];
  "instance:queued_removed": [
    instanceId: string,
    message: import("#core/types.js").QueuedRemovedMessage,
  ];
  "instance:queued_reordered": [
    instanceId: string,
    message: import("#core/types.js").QueuedReorderedMessage,
  ];
  /** Sparse upsert of a delegated agent (replayable, broadcast like activity). */
  "instance:agent_update": [instanceId: string, message: AgentUpdateMessage];
  "instance:file_stats": [instanceId: string, message: FileStatsMessage];
  /** A bulk mutation touched many chats at once — re-send the whole list. */
  "instances:changed": [];
  "scan:complete": [];
  "projects:changed": [];
  /** Invalidate task queries for a project. */
  "tasks:changed": [projectId: string];
  /** An artifact was written or moved; clients refetch artifact queries. */
  "artifacts:changed": [artifactId: string];
  /** Automations or runs changed; clients refetch automation queries. */
  "automations:changed": [automationId?: string, runId?: string];
  "automation:turn_end": [
    instanceId: string,
    runId: string,
    outcome: { aborted?: boolean; error?: string; lastText?: string },
  ];
  "automation:human_message": [instanceId: string];
  "automation:chat_pinned": [instanceId: string];
  "automation:chat_removed": [
    instanceId: string,
    options: { purged: boolean; preSendCleanup?: boolean },
  ];
  "provider_global_state:updated": [
    provider: import("#core/types.js").ProviderKind,
    state: import("#core/types.js").ProviderGlobalState,
  ];
}

export interface InstanceManager {
  on<E extends keyof InstanceManagerEvents>(
    event: E,
    listener: (...args: InstanceManagerEvents[E]) => void,
  ): this;
  emit<E extends keyof InstanceManagerEvents>(event: E, ...args: InstanceManagerEvents[E]): boolean;
  off<E extends keyof InstanceManagerEvents>(
    event: E,
    listener: (...args: InstanceManagerEvents[E]) => void,
  ): this;
}

// =============================================================================
// InstanceManager Class
// =============================================================================

const MAX_HISTORY = 1000;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 100;
const MAX_TRANSCRIPT_CACHE_BYTES = 32 * 1024 * 1024;
const DISCOVERY_INTERVAL = 30_000; // 30s
const SLOW_DISCOVERY_WARN_MS = 1_000;
/** Git branch refresh runs at most this often (multiple of discovery interval) */
const GIT_REFRESH_INTERVAL = 30_000; // 30s
const TASK_WATCH_RECONCILE_INTERVAL = 5_000;
const TASK_WATCH_DEBOUNCE_MS = 75;
const execFileAsync = promisify(execFile);

const WATCH_POLL_INTERVAL = 2_000; // 2s
/** Quiet period before a chat's diff stats are recomputed after file edits. */
const FILE_STATS_DEBOUNCE_MS = 800;
/** Upper bound on how long a continuous edit burst can defer diff stats. */
const FILE_STATS_MAX_WAIT_MS = 5_000;
const WATCH_DEDUP_GRACE_MS = 2_000; // Allow JSONL writes to catch up to managed process output
/** Number of consecutive discovery misses before marking an external session as ended */
const STALE_THRESHOLD = 3; // 3 × 30s = 90s grace period
const MAX_TITLE_LENGTH = 50;
const PLAN_TRANSCRIPT_RE = /read the full transcript at:\s*(\S+\.jsonl)/;
const TRANSCRIPT_AVAILABLE_RE = /^Full transcript available at:\s+(\S+)$/;
const COMPACT_COMMAND_RE = /^\s*\/compact\s*$/i;

// =============================================================================
// Rate-limit merge helpers
// =============================================================================

/** Severity ordering: rejected > allowed_warning > allowed */
const RL_SEVERITY: Record<string, number> = { rejected: 2, allowed_warning: 1, allowed: 0 };
export function rlSeverity(status?: string): number {
  return RL_SEVERITY[status ?? "allowed"] ?? 0;
}

/**
 * Merge incoming rate limit windows against the previously stored ones,
 * keeping the more severe status unless the window's resetAt has already
 * passed. This prevents a new session's opening "allowed" event from
 * wiping out a "rejected" status that is still active.
 */
/**
 * Map key for one provider login's global state. The default account (no
 * config dir) keys as `<provider>:` so a single-account install has exactly
 * the keys it had before accounts existed.
 */
export function providerStateKey(provider: ProviderKind, configDir?: string): string {
  return `${provider}:${configDir ? normalizeConfigDir(configDir) : ""}`;
}

let testProviderStateDir: string | null = null;

/**
 * Where `provider-state.json` lives: the relay home — except under the test
 * runner, where a manager must never read or write the user's real file (the
 * same backstop `getWorktreeBase()` applies). One temp dir per process.
 */
function resolveProviderStateDir(): string {
  if (!process.env.NODE_TEST_CONTEXT) return relayDir;
  testProviderStateDir ??= mkdtempSync(join(tmpdir(), "relay-test-provider-state-"));
  return testProviderStateDir;
}

/** How often the rate-limit poller checks which logins are due. */
const RATE_LIMIT_POLL_TICK_MS = 60_000;

/**
 * Per-provider poll cadence, from Usage-Meter: Claude's usage endpoint is
 * itself rate-limited, so settle to 5 min and back off 3→6→12→15 min on
 * failure; Codex is a cheap local app-server read.
 */
const RATE_LIMIT_POLL_POLICY: Partial<
  Record<ProviderKind, { success: number; backoffBase: number; backoffMax: number }>
> = {
  claude: { success: 5 * 60_000, backoffBase: 3 * 60_000, backoffMax: 15 * 60_000 },
  codex: { success: 2 * 60_000, backoffBase: 2 * 60_000, backoffMax: 15 * 60_000 },
  // `agy -p /usage`: a ~1.5s read-only print-mode command, no turn.
  antigravity: { success: 2 * 60_000, backoffBase: 2 * 60_000, backoffMax: 15 * 60_000 },
};

export function rateLimitPollInterval(
  policy: { success: number; backoffBase: number; backoffMax: number },
  failures: number,
): number {
  if (failures <= 0) return policy.success;
  return Math.min(policy.backoffBase * 2 ** (failures - 1), policy.backoffMax);
}

export function mergeRateLimitWindows(
  prevWindows: import("#core/types.js").ProviderRateLimitWindow[] | undefined,
  patchWindows: import("#core/types.js").ProviderRateLimitWindow[] | undefined,
): import("#core/types.js").ProviderRateLimitWindow[] | undefined {
  if (!patchWindows) return prevWindows?.map((w) => ({ ...w }));
  return patchWindows.map((pw, i) => {
    const prev = prevWindows?.[i];
    if (!prev) return { ...pw };
    if (rlSeverity(prev.status) > rlSeverity(pw.status)) {
      // A patch carrying real utilization below 100% (get_usage snapshot or
      // a warning event) is affirmative evidence the window is no longer
      // exhausted — the patch is already known to be less severe here.
      const patchShowsCleared = typeof pw.usedPercent === "number" && pw.usedPercent < 100;
      // Otherwise keep the more severe status until its own reset time passes.
      // Carry prev.resetAt (not the patch's rolling next-window reset) so the
      // carried status can actually expire instead of sticking forever.
      const resetAt = prev.resetAt ? new Date(prev.resetAt).getTime() : null;
      const stillActive = resetAt !== null && Date.now() < resetAt;
      if (!patchShowsCleared && stillActive) {
        const hasFreshUsage = typeof pw.usedPercent === "number";
        return {
          ...pw,
          status: prev.status,
          usedPercent: hasFreshUsage ? pw.usedPercent : prev.usedPercent,
          remaining: hasFreshUsage ? pw.remaining : prev.remaining,
          resetAt: prev.resetAt,
        };
      }
    }
    // Field-level carry: a patch window without utilization (e.g. a live
    // `allowed` event) must not erase a previously known percentage while
    // the previous window is still current.
    if (typeof pw.usedPercent !== "number" && typeof prev.usedPercent === "number") {
      const prevResetAt = prev.resetAt ? new Date(prev.resetAt).getTime() : null;
      const prevStillCurrent = prevResetAt !== null && Date.now() < prevResetAt;
      if (prevStillCurrent) {
        return { ...pw, usedPercent: prev.usedPercent, remaining: prev.remaining };
      }
    }
    return { ...pw };
  });
}

/**
 * Whether two rate-limit entries are the same limit: by scope, else by name.
 * Two entries with neither are the provider's one unnamed limit.
 */
function sameRateLimit(
  a: import("#core/types.js").ProviderRateLimitStatus,
  b: import("#core/types.js").ProviderRateLimitStatus,
): boolean {
  if (a.scope && a.scope === b.scope) return true;
  if (a.name && a.name === b.name) return true;
  return !a.scope && !a.name && !b.scope && !b.name;
}

/**
 * Merge incoming rate limit statuses against previously stored ones,
 * matching limits by scope/name and delegating window merging to
 * mergeRateLimitWindows.
 */
export function mergeRateLimits(
  prev: import("#core/types.js").ProviderRateLimitStatus[] | undefined,
  patch: import("#core/types.js").ProviderRateLimitStatus[] | undefined,
): import("#core/types.js").ProviderRateLimitStatus[] | undefined {
  if (!patch) return prev?.map((l) => ({ ...l }));
  return patch.map((patchLimit) => {
    const prevLimit = prev?.find((pl) => sameRateLimit(pl, patchLimit));
    return {
      ...patchLimit,
      windows: mergeRateLimitWindows(prevLimit?.windows, patchLimit.windows),
    };
  });
}

/**
 * Apply a partial rate-limit update (a live event describing some windows)
 * over the stored list: matched limits merge field by field, every other
 * stored limit is kept. Never used for full snapshots, which replace the list
 * (`mergeRateLimits`) so windows that no longer apply disappear.
 */
export function overlayRateLimits(
  prev: import("#core/types.js").ProviderRateLimitStatus[] | undefined,
  patch: import("#core/types.js").ProviderRateLimitStatus[],
): import("#core/types.js").ProviderRateLimitStatus[] {
  const matches = sameRateLimit;
  const merged = mergeRateLimits(prev, patch) ?? [];
  // Keep the stored order; limits the patch introduces go at the end.
  const out = (prev ?? []).map((limit) => merged.find((m) => matches(m, limit)) ?? { ...limit });
  for (const limit of merged) {
    if (!(prev ?? []).some((p) => matches(limit, p))) out.push(limit);
  }
  return out;
}

/**
 * Strip internal Claude CLI XML tags from message text.
 * These are metadata injected by the CLI (system reminders, local command
 * wrappers, hook output, IDE events, etc.) and should never be shown to users.
 * Returns the cleaned text, or empty string if nothing meaningful remains.
 */
const INTERNAL_TAGS = [
  "system-reminder",
  "local-command-caveat",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "user-prompt-submit-hook",
  "ide_opened_file",
  "synthetic",
  "task-notification",
  "task-id",
  "task_id",
  "task_type",
  "retrieval_status",
  "output-file",
  "session-id",
  "project-path",
  "partial_json_fragment",
  "more_fragments",
  "persisted-output",
  "tool_use_error",
];

const INTERNAL_TAG_RE = new RegExp(`<(${INTERNAL_TAGS.join("|")})[^>]*>[\\s\\S]*?</\\1>`, "g");

function stripInternalTags(text: string): string {
  return text.replace(INTERNAL_TAG_RE, "").trim();
}

/** Human-readable label for a provider, used in fallback session titles. */
function providerLabel(provider?: ProviderKind): string {
  switch (provider) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    default:
      return "";
  }
}

/**
 * The title a provider recorded for its own conversation: Claude's ai-title /
 * custom-title transcript records, Antigravity's conversation metadata.
 */
function readRecordedTranscriptTitle(
  provider: ProviderKind,
  transcriptPath: string,
): { title: string } | null {
  if (provider === "claude") return readClaudeTranscriptTitle(transcriptPath);
  if (provider === "antigravity") {
    const title = readAntigravityTranscriptTitle(transcriptPath);
    return title ? { title } : null;
  }
  return null;
}

/** Default title when no content is available to derive one from. */
function defaultSessionTitle(provider?: ProviderKind): string {
  const label = providerLabel(provider);
  return label ? `External ${label} Session` : "New Session";
}

/**
 * True if `name` is a placeholder/default session title (provider-agnostic),
 * and therefore a candidate to be upgraded to a real generated/summary title.
 * Matches the values produced by `defaultSessionTitle()` case-insensitively.
 */
function isDefaultSessionTitle(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === "new session") return true;
  return /^External (?:Claude|Codex) Session$/i.test(trimmed);
}

/**
 * Sanitise user message text into plain-text suitable for a session title.
 * 1. Strip XML/HTML-style tags (self-closing and paired) — covers
 *    task_reference, terminal_context, image tags, and anything else.
 * 2. Decode `@task:<id>:<encoded>` inline mentions to readable titles.
 * 3. Unescape common XML/HTML entities that may survive after tag removal.
 * 4. Collapse whitespace.
 */
export function sanitiseForTitle(text: string): string {
  return (
    text
      // Strip XML/HTML tags (opening, closing, and self-closing)
      .replace(/<\/?[a-zA-Z_][\w.-]*(?:\s[^>]*)?\/?>/g, "")
      // Strip truncated/unclosed XML-like tags (no closing >, e.g. from line splitting)
      .replace(/<\/?[a-zA-Z_][\w.-]*(?:\s[^>]*)?$/g, "")
      // Decode @task:id:encoded inline mentions
      .replace(/@task:([a-f0-9]{8})(?::([^\s@]*))?/g, (_m, _id, encoded) => {
        if (!encoded) return "";
        try {
          return decodeURIComponent(encoded);
        } catch {
          return encoded;
        }
      })
      // Unescape common XML/HTML entities
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&") // must be last
      // Collapse runs of whitespace into a single space
      .replace(/\s+/g, " ")
      .trim()
      // Strip leading pipe(s) and whitespace (markdown table artifacts)
      .replace(/^[\s|]+/, "")
  );
}

/** Generate a short session title from a user message. */
function generateTitle(text: string, provider?: ProviderKind): string {
  // Take the first line, strip markdown/special chars, then sanitise
  const firstLine = sanitiseForTitle(text.split("\n")[0].replace(/[#*`_~[\]>|]/g, ""));
  if (!firstLine) return defaultSessionTitle(provider);
  if (firstLine.length <= MAX_TITLE_LENGTH) return firstLine;
  // Truncate at word boundary
  const truncated = firstLine.slice(0, MAX_TITLE_LENGTH);
  const lastSpace = truncated.lastIndexOf(" ");
  return (lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated) + "\u2026";
}

/** Words/patterns that make a user message useless as a title. */
const TRIVIAL_MESSAGE_RE =
  /^(ok|okay|yes|no|yep|nah|sure|thanks|thank you|great|good|done|lgtm|go ahead|sounds good|perfect|commit|commit this|ship it|push it|nice|cool|looks good|approved|continue|proceed|tool loaded|human turned off|👍|y|n)\.?!?$/i;

/** True if the message text is too short or too generic to be a useful title. */
function isTrivialMessage(text: string): boolean {
  const cleaned = text
    .replace(/[#*`_~[\]>|]/g, "")
    .split("\n")[0]
    .trim();
  return cleaned.length < 8 || TRIVIAL_MESSAGE_RE.test(cleaned);
}

/**
 * The first user message in `history` that could serve as a title: authored
 * by the human (not an agent note or child-agent frame), not server-injected,
 * and not a throwaway like "ok" or "commit this".
 */
function firstSubstantiveUserText(history: HistoryEntry[]): string | null {
  for (const entry of history) {
    const msg = entry.message;
    if (msg.type !== "user") continue;
    const user = msg as UserMessage;
    if (user.internal || user.agentId || user.author?.kind === "agent") continue;
    if (!user.text || isTrivialMessage(user.text)) continue;
    return user.text;
  }
  return null;
}

/**
 * Extract meaningful text from a conversation transcript for search indexing.
 *
 * Includes both user and assistant messages, filtering out short throwaway
 * messages (acknowledgments, "ok sounds good", etc.) and non-text content
 * like tool use/results and thinking blocks. Internal/injected user messages
 * (auto-continue, permission grants, etc.) are stripped or excluded.
 */
const MIN_SEARCHABLE_LENGTH = 80;
/**
 * Bump when `extractSearchableText` (or the transcript parsers feeding it)
 * changes output, so startup re-extracts transcripts it would otherwise skip
 * as unchanged.
 */
const SEARCH_CONTENT_VERSION = 1;
const TASK_REF_SEARCH_RE = /@task:[a-f0-9]{8}(?::[^\s@]*)?\b/i;

export function extractSearchableText(history: HistoryEntry[]): string {
  const parts: string[] = [];
  for (const entry of history) {
    const msg = entry.message;
    if (msg.type === "user") {
      const userMsg = msg as UserMessage;
      // Skip hidden server-injected messages (auto-continue, permission grants)
      if (userMsg.internal) continue;
      // Strip injected wrappers (task context, custom instructions, legacy space context)
      // to get the real user text
      let text = userMsg.text;
      if (text && isInternalInjectedUserText(text)) {
        text = stripInjectedWrapper(text);
      }
      if (text && (text.length >= MIN_SEARCHABLE_LENGTH || TASK_REF_SEARCH_RE.test(text))) {
        parts.push(text);
      }
    } else if (msg.type === "output") {
      const text = (msg as OutputMessage).text;
      if (text && text.length >= MIN_SEARCHABLE_LENGTH) {
        parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

function buildUserInputReply(
  request: ProviderRequest,
  decision: "accept" | "decline",
  response?: import("#core/types.js").ProviderRequestResponse,
): { text: string; resolution: "approved" | "dismissed" } {
  const answers = decision === "accept" ? (response?.answers ?? {}) : {};
  const questions = request.questions ?? [];
  const answerBlocks = questions
    .map((question) => {
      const values = answers[question.id]?.answers?.filter(
        (answer): answer is string => typeof answer === "string" && answer.trim().length > 0,
      );
      if (!values?.length) return null;
      const normalized = values.map((value) => value.trim()).join(", ");
      const prefix = `> ${question.question}`;
      return `${prefix}\n\n${normalized}`;
    })
    .filter((value): value is string => !!value);

  if (answerBlocks.length > 0) {
    return {
      text: answerBlocks.join("\n\n"),
      resolution: "approved",
    };
  }

  // The user declined the options but authored their own reply — send it verbatim
  // rather than a canned message.
  const authored = response?.text?.trim();
  if (authored) {
    return {
      text: authored,
      resolution: "approved",
    };
  }

  return {
    text: "I prefer not to answer that question. Please continue without it if possible.",
    resolution: "dismissed",
  };
}

function countPatchLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

function buildToolActivityInput(
  toolName: string | undefined,
  input: Record<string, unknown> | undefined,
  toolUseId?: string,
): Record<string, unknown> | undefined {
  if (toolName === "AskUserQuestion" && toolUseId) {
    return { ...input, requestId: toolUseId };
  }
  // Normalize Edit input: generate a patch diff from old/new strings so the
  // UI has the same EditToolInput shape as the live provider path.
  if (toolName === "Edit" && input) {
    const filePath = (input.file_path ?? input.path) as string | undefined;
    const oldStr = input.old_string as string | undefined;
    const newStr = input.new_string as string | undefined;
    if (filePath && typeof oldStr === "string" && typeof newStr === "string") {
      const raw = createPatch(filePath, oldStr, newStr, undefined, undefined, { context: 3 });
      const diff = raw.split("\n").slice(4).join("\n");
      const { additions, deletions } = countPatchLines(diff);
      const editInput: EditToolInput = {
        file_path: filePath,
        extension: extFromPath(filePath),
        diff,
        additions,
        deletions,
      };
      return editInput as unknown as Record<string, unknown>;
    }
  }
  return input;
}

function extractUserInputRequest(activity: ActivityMessage): ProviderRequest | null {
  if (activity.activity !== "tool_use" || activity.tool !== "AskUserQuestion") return null;
  if (!activity.input || typeof activity.input !== "object") return null;
  const requestId = activity.input.requestId;
  if (typeof requestId !== "string") return null;

  const questions = Array.isArray(activity.input.questions)
    ? activity.input.questions
        .filter(
          (question): question is Record<string, unknown> =>
            typeof question === "object" &&
            question !== null &&
            typeof (question as { question?: unknown }).question === "string",
        )
        // AskUserQuestion tool input doesn't include `id` — generate one
        // deterministically by index so it matches the live permissionRequest
        // path (see claude-sdk.ts handleCanUseTool).
        .map(
          (question, index) =>
            ({
              ...question,
              id: typeof question.id === "string" ? question.id : `q_${index}`,
              // Preserve multiSelect through replay/restore so a rehydrated prompt
              // keeps its multiple-selection affordance (see claude-sdk.ts).
              multiSelect: question.multiSelect === true,
              // The Claude harness always offers a freeform "Other" answer; the
              // tool input has no flag for it, so mark it here so replayed/restored
              // AskUserQuestion prompts enable the composer (see claude-sdk.ts).
              isOther: true,
            }) as UserInputQuestion,
        )
    : [];
  if (questions.length === 0) return null;

  return {
    requestId,
    kind: "user_input",
    tool: "AskUserQuestion",
    description: questions[0]?.question,
    questions,
  };
}

/**
 * Extract the final assistant text output from a background agent transcript file.
 * Transcript files are JSONL (same format as session files) containing the agent's
 * full conversation — prompt, tool calls, and final output.
 * Returns { title, result } or null if the file is missing/unparseable.
 */
function extractTranscriptResult(filePath: string): { title: string; result: string } | null {
  try {
    let firstUserText: string | null = null;
    let lastAssistantText: string | null = null;

    for (const line of readTranscriptLines(filePath)) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "user" && entry.message?.content && !firstUserText) {
          const content = entry.message.content;
          if (typeof content === "string") {
            firstUserText = stripInternalTags(content);
          } else if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "text" && typeof block.text === "string") {
                const cleaned = stripInternalTags(block.text);
                if (cleaned) {
                  firstUserText = cleaned;
                  break;
                }
              }
            }
          }
        } else if (entry.type === "assistant" && entry.message?.content) {
          const content = entry.message.content;
          if (Array.isArray(content)) {
            const textParts: string[] = [];
            for (const block of content) {
              if (block.type === "text" && typeof block.text === "string") {
                textParts.push(block.text);
              }
            }
            if (textParts.length > 0) {
              lastAssistantText = textParts.join("\n");
            }
          }
        }
      } catch {
        // skip malformed lines
      }
    }

    if (!lastAssistantText) return null;
    const title = firstUserText ? generateTitle(firstUserText) : "Background agent";
    return { title, result: lastAssistantText };
  } catch {
    // File missing or unreadable
    return null;
  }
}

/**
 * Read the first user message from a JSONL file by scanning the first ~64KB.
 * Returns the user message text, or null if not found.
 */
function readFirstUserMessage(jsonlPath: string): string | null {
  try {
    const fd = openSync(jsonlPath, "r");
    try {
      const buf = Buffer.alloc(65536);
      const bytesRead = readSync(fd, buf, 0, 65536, 0);
      const text = buf.toString("utf-8", 0, bytesRead);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === "user" && !parsed.isMeta && parsed.message?.content) {
            // User message content is an array of blocks
            for (const block of parsed.message.content) {
              if (block.type === "text" && typeof block.text === "string") {
                let cleaned = stripInternalTags(block.text);
                cleaned = stripInjectedWrapper(cleaned);
                if (cleaned && !isInternalInjectedUserText(cleaned) && !isTrivialMessage(cleaned))
                  return cleaned;
              }
            }
          }
        } catch {
          // partial line at end of buffer — skip
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // file read error
  }
  return null;
}

/** Read the last user or assistant message from a JSONL file by scanning the tail. */
function readLastMessage(
  jsonlPath: string,
  provider: ProviderKind = "claude",
): LastMessagePreview | null {
  if (provider === "codex") return readLastCodexMessage(jsonlPath);
  if (provider === "antigravity") return readLastAntigravityMessage(jsonlPath);
  try {
    const fd = openSync(jsonlPath, "r");
    try {
      const stat = fstatSync(fd);
      const tailSize = Math.min(stat.size, 32768);
      const offset = stat.size - tailSize;
      const buf = Buffer.alloc(tailSize);
      readSync(fd, buf, 0, tailSize, offset);
      const text = buf.toString("utf-8");
      const lines = text.split("\n");

      // Walk backwards to find the last substantive message
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          const ts = parsed.timestamp ? new Date(parsed.timestamp).getTime() : 0;

          // User message
          if (parsed.type === "user" && !parsed.isMeta && parsed.message?.content) {
            for (const block of parsed.message.content) {
              if (block.type === "text" && typeof block.text === "string") {
                const cleaned = stripInternalTags(block.text);
                if (cleaned && !isTrivialMessage(cleaned)) {
                  return { text: cleaned, from: "user", timestamp: ts || Date.now() };
                }
              }
            }
            continue;
          }

          // Assistant message — extract text from content blocks
          if (parsed.type === "assistant" && parsed.message?.content) {
            for (const block of parsed.message.content) {
              if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
                const preview =
                  block.text.length > 120 ? block.text.slice(0, 120) + "\u2026" : block.text;
                return { text: preview, from: "assistant", timestamp: ts || Date.now() };
              }
            }
            continue;
          }
        } catch {
          // partial line — skip
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // file read error
  }
  return null;
}

/**
 * Codex counterpart of `readLastMessage`: the rollout tail is dominated by
 * tool I/O and token-usage records, so read a larger window and walk back for
 * the last user/agent turn in either rollout format.
 */
function readLastCodexMessage(jsonlPath: string): LastMessagePreview | null {
  try {
    const fd = openSync(jsonlPath, "r");
    try {
      const stat = fstatSync(fd);
      const tailSize = Math.min(stat.size, 256 * 1024);
      const buf = Buffer.alloc(tailSize);
      readSync(fd, buf, 0, tailSize, stat.size - tailSize);
      const lines = buf.toString("utf-8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          const turn = extractCodexConversationMessage(parsed);
          if (!turn) continue;
          const ts = parsed.timestamp ? new Date(parsed.timestamp).getTime() : 0;
          const timestamp = ts || Date.now();
          if (turn.role === "user") {
            const cleaned = stripInjectedWrapper(turn.text).trim();
            if (cleaned && !isTrivialMessage(cleaned)) {
              return { text: cleaned, from: "user", timestamp };
            }
            continue;
          }
          // A browser-complete directive is an activity marker, not a reply.
          const text = (splitCodexBrowserComplete(turn.text)?.rest ?? turn.text).trim();
          if (!text) continue;
          const preview = text.length > 120 ? text.slice(0, 120) + "…" : text;
          return { text: preview, from: "assistant", timestamp };
        } catch {
          // partial line — skip
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // file read error
  }
  return null;
}

/**
 * Extract the most recent model ID from the tail of a JSONL file.
 * Reads last 32KB and walks backwards for an assistant entry with `message.model`.
 */
function readModelFromJsonl(jsonlPath: string): string | null {
  try {
    const fd = openSync(jsonlPath, "r");
    try {
      const stat = fstatSync(fd);
      const tailSize = Math.min(stat.size, 32768);
      const offset = stat.size - tailSize;
      const buf = Buffer.alloc(tailSize);
      readSync(fd, buf, 0, tailSize, offset);
      const text = buf.toString("utf-8");
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('"model"')) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === "assistant" && parsed.message?.model) {
            return parsed.message.model;
          }
        } catch {
          // partial line
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // file read error
  }
  return null;
}

/**
 * Bump when Claude transcript token counting changes, so each project's stored
 * chat totals are recomputed once (backfillProjectTranscriptStats).
 * 1: usage counted once per API message instead of once per content-block record.
 */
const CLAUDE_USAGE_COUNT_VERSION = 1;

function readClaudeStatsFromJsonl(jsonlPath: string): SessionStats | undefined {
  try {
    const stats: SessionStats = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };

    for (const line of readTranscriptLines(jsonlPath)) {
      if (!line || !line.includes('"assistant"')) continue;
      try {
        const entry = JSON.parse(line) as {
          type?: string;
          message?: {
            id?: string;
            model?: string;
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_creation_input_tokens?: number;
              cache_read_input_tokens?: number;
            };
          };
        };
        if (entry.type !== "assistant" || !entry.message) continue;
        if (entry.message.model) {
          stats.model = entry.message.model;
        }
        if (!entry.message.usage) continue;
        addMessageUsage(stats, entry.message.id, entry.message.usage);
      } catch {
        // skip malformed lines
      }
    }

    return hasSessionStats(stats) ? stats : undefined;
  } catch {
    return undefined;
  }
}

function readCodexStatsFromJsonl(jsonlPath: string): SessionStats | undefined {
  try {
    const stats: SessionStats = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };

    for (const line of readTranscriptLines(jsonlPath)) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as {
          type?: string;
          payload?: Record<string, unknown>;
        };

        if (entry.type === "turn_context") {
          const model = entry.payload?.model;
          if (typeof model === "string" && model.trim()) {
            stats.model = model;
          }
          continue;
        }

        if (entry.type !== "event_msg" || entry.payload?.type !== "token_count") continue;
        const info =
          typeof entry.payload.info === "object" && entry.payload.info !== null
            ? (entry.payload.info as Record<string, unknown>)
            : null;
        const total =
          info && typeof info.total_token_usage === "object" && info.total_token_usage !== null
            ? (info.total_token_usage as Record<string, unknown>)
            : null;
        const last =
          info && typeof info.last_token_usage === "object" && info.last_token_usage !== null
            ? (info.last_token_usage as Record<string, unknown>)
            : null;

        if (total) {
          stats.inputTokens =
            typeof total.input_tokens === "number" ? total.input_tokens : stats.inputTokens;
          stats.cacheReadTokens =
            typeof total.cached_input_tokens === "number"
              ? total.cached_input_tokens
              : stats.cacheReadTokens;
          stats.outputTokens =
            typeof total.output_tokens === "number" ? total.output_tokens : stats.outputTokens;
          if (typeof total.reasoning_output_tokens === "number") {
            stats.reasoningTokens = total.reasoning_output_tokens;
          }
        }
        if (last) {
          if (typeof last.total_tokens === "number") {
            stats.contextTokens = last.total_tokens;
          } else if (typeof last.input_tokens === "number") {
            stats.contextTokens =
              last.input_tokens +
              (typeof last.cached_input_tokens === "number" ? last.cached_input_tokens : 0);
          }
        }
        if (info && typeof info.model_context_window === "number") {
          stats.contextWindow = info.model_context_window;
        }
      } catch {
        // skip malformed lines
      }
    }

    return hasSessionStats(stats) ? stats : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read cwd from a JSONL file by scanning the first ~32KB for an entry with a `cwd` field.
 * The init/system entry contains `cwd` but isn't always the first line
 * (file-history-snapshot can precede it), and can span many KB.
 */
function readCwdFromJsonl(jsonlPath: string): string | null {
  try {
    const fd = openSync(jsonlPath, "r");
    try {
      const buf = Buffer.alloc(32768);
      const bytesRead = readSync(fd, buf, 0, 32768, 0);
      const text = buf.toString("utf-8", 0, bytesRead);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.cwd) return parsed.cwd;
        } catch {
          // partial line at end of buffer — skip
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // file read error
  }
  return null;
}

/**
 * Decode a Claude CLI encoded project directory name back to a filesystem path.
 * Claude encodes `/` → `-`, but decoding `-` → `/` is lossy for paths containing dashes.
 * This uses greedy filesystem validation: builds the path left-to-right, checking
 * `existsSync` at each step, accumulating segments with dashes when `/` doesn't match.
 */
function decodeProjectDir(encodedName: string): string {
  // Strip leading dash (represents the leading /)
  const stripped = encodedName.startsWith("-") ? encodedName.slice(1) : encodedName;
  const segments = stripped.split("-");
  if (segments.length === 0) return "/" + stripped;

  let path = "";
  let accumulator = segments[0];

  for (let i = 1; i < segments.length; i++) {
    // Try treating the separator as / (new path component)
    const candidate = path + "/" + accumulator;
    if (existsSync(candidate)) {
      path = candidate;
      accumulator = segments[i];
    } else {
      // Accumulate with dash (segment is part of a dashed name)
      accumulator += "-" + segments[i];
    }
  }

  // Final segment
  const finalPath = path + "/" + accumulator;
  if (existsSync(finalPath)) return finalPath;

  // If nothing validated, fall back to naive decode but keep dashes for the last component
  // by returning what we've built so far
  return finalPath;
}

// Git info detection with per-directory caching (60s TTL)
const gitInfoCache = new Map<
  string,
  { info: { branch: string; isWorktree: boolean } | null; cachedAt: number }
>();
const GIT_CACHE_TTL = 60_000;

/**
 * Synchronous git info for restore/scan paths. Filesystem-only (reads HEAD /
 * commondir; never spawns git), cached per directory.
 */
function getGitInfo(dir: string): { branch: string; isWorktree: boolean } | null {
  const cached = gitInfoCache.get(dir);
  if (cached && Date.now() - cached.cachedAt < GIT_CACHE_TTL) return cached.info;
  const info = readGitHeadInfo(dir);
  gitInfoCache.set(dir, { info, cachedAt: Date.now() });
  return info;
}

/** Extract the last user or assistant message from parsed history for dashboard preview. */
function extractLastMessage(history: HistoryEntry[]): LastMessagePreview | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i].message;
    // Skip agent lifecycle messages — they shouldn't be the sidebar preview
    if (msg.type === "agent_update") continue;
    if (msg.type === "user" && (msg as UserMessage).agentId) continue;
    if (msg.type === "output" && (msg as OutputMessage).agentId) continue;
    if (msg.type === "user" && (msg as UserMessage).text) {
      if ((msg as UserMessage).author?.kind === "agent") continue;
      return {
        text: (msg as UserMessage).text,
        from: "user",
        timestamp: history[i].timestamp,
      };
    } else if (msg.type === "output") {
      const output = msg as OutputMessage;
      if (output.text && output.text.trim() && !output.isWaiting) {
        return { text: output.text, from: "assistant", timestamp: history[i].timestamp };
      }
    }
  }
  return undefined;
}

/** Create an initialized WatchState for a JSONL file. */
function createWatchState(
  jsonlPath: string,
  fileOffset: number,
  existingStats?: SessionStats,
): WatchState {
  return {
    jsonlPath,
    fileOffset,
    pendingTools: new Map(),
    pendingTaskCreates: new Map(),
    pendingProviderCalls: new Map(),
    providerCommandIds: new Set(),
    codexCollabIds: new Set(),
    codexCollabResultIds: new Set(),
    codexAgentPaths: new Map(),
    stats: existingStats
      ? { ...existingStats }
      : {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        },
  };
}

function extractResumeSessionId(resumeCursor: unknown): string | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object") return undefined;
  const value = (resumeCursor as Record<string, unknown>).sessionId;
  return typeof value === "string" && value ? value : undefined;
}

function statsChanged(before: SessionStats, after: SessionStats): boolean {
  return (
    before.inputTokens !== after.inputTokens ||
    before.outputTokens !== after.outputTokens ||
    before.cacheCreationTokens !== after.cacheCreationTokens ||
    before.cacheReadTokens !== after.cacheReadTokens ||
    before.model !== after.model ||
    before.contextTokens !== after.contextTokens ||
    before.contextWindow !== after.contextWindow
  );
}

/**
 * Thrown by createInstance when the concurrent managed-process cap is reached.
 * Carries the limit so callers (HTTP route → UI) can surface a structured
 * "free up capacity" affordance instead of a bare error string.
 */
export class MaxProcessesError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Maximum processes (${limit}) reached`);
    this.name = "MaxProcessesError";
    this.limit = limit;
  }
}

/**
 * Thrown by createInstance when the requested account has no login for the
 * chat's provider. A provider without a login in an account is unavailable
 * there — Relay never falls back to another account's login.
 */
/** An aside could not be forked from its source chat (409 on the REST route). */
export class AsideUnavailableError extends Error {
  readonly code = "aside_unavailable";

  constructor(message: string) {
    super(message);
    this.name = "AsideUnavailableError";
  }
}

export class ProviderUnavailableInAccountError extends Error {
  readonly code = "provider_unavailable_in_account";
  readonly provider: ProviderKind;
  readonly accountId: string;

  constructor(provider: ProviderKind, account: Pick<Account, "id" | "label">) {
    super(`${getProviderDisplayName(provider)} has no login in the "${account.label}" account`);
    this.name = "ProviderUnavailableInAccountError";
    this.provider = provider;
    this.accountId = account.id;
  }
}

/**
 * A chat whose working directory (typically a removed worktree) no longer
 * exists is read-only: it stays readable, but sending, resuming and booting
 * are refused rather than silently moving it into another checkout.
 */
export class ChatReadOnlyError extends Error {
  readonly code = "chat_read_only";
  readonly workingDirectory: string;

  constructor(workingDirectory: string) {
    super(`This chat is read-only: its working directory ${workingDirectory} no longer exists`);
    this.name = "ChatReadOnlyError";
    this.workingDirectory = workingDirectory;
  }
}

/** How long a Skills & Plugins catalog read is reused. */
const SKILL_CATALOG_TTL_MS = 60_000;
const SKILL_CATALOG_DEGRADED_TTL_MS = 10_000;

export class InstanceManager extends EventEmitter {
  /**
   * Provider global state (account identity, rate limits, MCP servers,
   * notices) keyed by `providerStateKey(provider, configDir)`: one entry per
   * provider login. The default account's entry carries no `configDir`, so
   * the single-account wire shape is unchanged.
   */
  private providerGlobalState = new Map<string, import("#core/types.js").ProviderGlobalState>();
  private providerGlobalHydrationInFlight = new Map<string, Promise<void>>();
  private _providerStateFilePath = providerStateFilePath(resolveProviderStateDir());
  private _persistStateTimeout: ReturnType<typeof setTimeout> | null = null;
  private instances = new Map<string, Instance>();
  private instanceMutationChains = new Map<string, Promise<void>>();
  private acceptingMessages = true;
  /** Missing worktree paths already warned about at restore. */
  private warnedMissingWorktrees = new Set<string>();
  private baseConfig: CoreConfig;
  private db: SessionDB;
  private instanceCounter = 0;
  private discoveryInterval: ReturnType<typeof setInterval> | null = null;
  private watchIntervals = new Map<string, ReturnType<typeof setInterval>>();
  /** Filesystem watches on each project's task files. */
  private taskWatchInterval: ReturnType<typeof setInterval> | null = null;
  private taskWatchers = new Map<
    string,
    { watcher: FSWatcher; directory: string; relayIdentity: string }
  >();
  private taskWatchDebounces = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Per-chat diff-stat enrichment. `file_list` events are emitted immediately
   * with last-known stats; one trailing-debounced git pass per chat then
   * refreshes additions/deletions and emits `instance:file_stats`. Never
   * overlaps itself per chat; forced (immediate) at turn end.
   */
  private fileStatsDebouncer = new KeyedTrailingDebouncer({
    delayMs: FILE_STATS_DEBOUNCE_MS,
    maxWaitMs: FILE_STATS_MAX_WAIT_MS,
    run: (id) => this.refreshFileStats(id),
    onError: (id, err) =>
      this.baseConfig.logger.debug(`[InstanceManager] Diff stats failed for ${id}: ${err}`),
  });
  /** Tracks consecutive discovery misses per external instance (grace period before marking stopped) */
  private staleCounts = new Map<string, number>();
  /** Instance IDs that were auto-continued after a restart — excluded from the next processing-at-shutdown save to prevent restart loops */
  private recentlyAutoContinued = new Set<string>();
  /** Timestamp of the last git branch refresh pass (throttled to GIT_REFRESH_INTERVAL) */
  private lastGitRefreshAt = 0;
  private providerDirs: Record<ProviderKind, string>;
  /**
   * The account list (default + stored): which login (config dir) each account
   * has per provider. The one source for creation, discovery, and Settings.
   */
  readonly accounts: AccountStore;
  /** Artifacts: named, versioned documents agents write (`plans/artifacts.md`). */
  readonly artifacts: ArtifactService;
  /** Transcript roots seen at the last account change — a new one triggers a rescan. */
  private knownProviderRoots = new Set<string>();
  /**
   * Relay's own MCP endpoint (`/mcp`), set by the server once it listens.
   * Null = not serving it (tests, embedded use): sessions get no Relay tools.
   */
  private orchestrationUrl: string | null = null;
  /** One bearer token per chat for `/mcp`; see `OrchestrationCredentials`. */
  private readonly orchestrationCredentials = new OrchestrationCredentials();
  /** `waitForDelegatedTask` callers, resolved when the task ends. */
  private readonly delegatedTaskWaiters = new Map<
    string,
    Set<(task: DelegatedTaskRecord) => void>
  >();
  /** Active automation-owned turn per chat; cleared only when the turn authoritatively ends. */
  private readonly activeAutomationTurns = new Map<
    string,
    {
      runId: string;
      automationId: string;
      kind: AutomationKind;
      cancelling?: boolean;
      lastProviderError?: string;
    }
  >();
  /** Optional runtime hooks wired by AutomationManager for quiescence/update safety. */
  private automationPendingProvider: (() => number) | null = null;
  private automationHoldHandler: ((hold: boolean) => void) | null = null;
  private _automationManager: import("#core/automation-manager.js").AutomationManager | null = null;
  /** `waitForChatTurn` callers; see `addChatTurnWaiter`. */
  private readonly chatTurnWaiters = new Set<(id: string) => void>();
  /** `<chatId>:<viewId>` while an answer to that view is being sent. */
  private readonly uiViewAnswersInFlight = new Set<string>();
  private readonly notifyChatTurnWaiters = (id: string): void => {
    for (const waiter of this.chatTurnWaiters) waiter(id);
  };
  /** Pending coalesced wake per parent chat. */
  private readonly taskWakeTimers = new Map<string, NodeJS.Timeout>();
  /** Consecutive failed wake dispatches per parent (bounded retry). */
  private readonly taskWakeFailures = new Map<string, number>();
  /** Chats auto-continued after a restart: their running tasks will still end. */
  private restartContinuedIds = new Set<string>();
  private taskRecoveryTimer: NodeJS.Timeout | null = null;
  /** A wake waiting in a parent's queue, and the tasks it reports. */
  private readonly queuedTaskWakes = new Map<string, { queuedId: string; ends: TaskWakeEnd[] }>();
  /** A wake `deliverTaskWakes` is dispatching right now, claimed by `dispatchUserMessageLocked`. */
  private readonly directTaskWakes = new Map<string, TaskWakeEnd[]>();
  /** Pre-resolved SDK query function — null if SDK not available (falls back to CLI) */
  private _sdkQueryFn: ((params: { prompt: unknown; options?: unknown }) => unknown) | null = null;
  /** Cached project icon paths: dir → absolute file path (null = scanned, not found) */
  private projectIconCache = new Map<string, string | null>();
  /** Parsed transcript cache keyed by provider + path + file metadata */
  private transcriptParseCache = new Map<string, TranscriptCacheEntry>();
  private transcriptParseCacheBytes = 0;
  /** Files written by each delegated agent, keyed by child transcript path (mtime/size checked). */
  private agentFileChangeCache = new Map<
    string,
    { mtimeMs: number; size: number; files: FileChange[] }
  >();
  /** True once the background filesystem scan has completed */
  scanComplete = false;
  /** Guard to prevent concurrent discovery polls from overlapping */
  private discovering = false;
  /** Prevent late process/watcher events from mutating state after shutdown begins */
  private shuttingDown = false;
  /**
   * JSONL paths from instances the user explicitly removed.  Kept in memory
   * so the external-discovery loop doesn't immediately re-import a managed
   * session whose subprocess hasn't fully exited yet.  Entries are
   * auto-expired after 60 s — long enough for the process to die.
   */
  private dismissedJsonlPaths = new Map<string, number>();
  /** Spin-off generation and persistence */
  private spinOffManager: SpinOffManager;
  /** Project manager for explicit project registration */
  private _projectManager: ProjectManager;

  constructor(config: CoreConfig) {
    super();
    this.baseConfig = config;
    const home = homedir();
    this.providerDirs = {
      claude: config.providerDirs.claude ?? resolveClaudeConfigDir(),
      codex: config.providerDirs.codex ?? join(home, ".codex"),
      antigravity: config.providerDirs.antigravity ?? resolveAntigravityHomeDir(),
    };
    // The search index files each chat under its login root; unbound rows go
    // under the server's own dir for their provider (the default account).
    this.db = new SessionDB(config.dbPath, config.logger, {
      defaultLoginRoots: this.providerDirs,
    });
    this.accounts = new AccountStore(this.db, () => this.defaultLogins());
    this.artifacts = new ArtifactService(this.db, join(dirname(config.dbPath), "artifacts"), {
      getChat: (instanceId) =>
        this.getInstance(instanceId) ?? this.getChatSummary(instanceId) ?? undefined,
      accountIdOf: (chat) => this.normalizedAccountId(chat),
      workstreamOf: (instanceId) => this.resolveWorkstream(instanceId),
    });
    this.knownProviderRoots = this.collectProviderRootKeys();
    this.accounts.onChange(() => this.handleAccountsChanged());
    this.spinOffManager = new SpinOffManager(this.db, config.logger);
    this._projectManager = new ProjectManager(this.db, config.logger);
    // Keep in-memory instances aligned with project registration changes.
    this._projectManager.on("project:created", (project) => {
      this.refreshInstanceProjectIds(project);
      this.emit("projects:changed");
    });
    this._projectManager.on("project:removed", (removedId) => {
      // Clear projectId on instances that belonged to the removed project
      for (const instance of this.instances.values()) {
        if (instance.info.projectId === removedId) {
          instance.info.projectId = undefined;
          instance.info.projectSlug = undefined;
        }
      }
      this.emit("projects:changed");
    });
    this._projectManager.on("project:updated", () => {
      this.emit("projects:changed");
    });
    this._projectManager.recoverProjectsFromSessionDirectories();

    // Restore persisted provider global state (rate limits, account info, etc.)
    // from the previous run. Treated as stale-but-valid: shown immediately while
    // live sessions push fresh updates.
    this.restorePersistedProviderState(this._providerStateFilePath);
  }

  /**
   * Load `provider-state.json` into the per-account map. Older files carry
   * no `configDir` (= default account); a dir equal to the server's own
   * collapses onto the default key as well, so the default account's state
   * never grows a `configDir` field. Public for tests; the constructor is
   * the only production caller.
   */
  restorePersistedProviderState(filePath: string): void {
    const persisted = loadPersistedProviderState(filePath);
    for (const state of persisted) {
      const configDir = this.scopeConfigDir(state.provider, state.configDir);
      const { configDir: _dropped, ...rest } = state;
      const normalized: import("#core/types.js").ProviderGlobalState = configDir
        ? { ...rest, configDir }
        : rest;
      this.providerGlobalState.set(providerStateKey(state.provider, configDir), normalized);
    }
    if (persisted.length > 0) {
      this.baseConfig.logger.debug(
        `[InstanceManager] Restored provider state for: ${Array.from(this.providerGlobalState.keys()).join(", ")}`,
      );
    }
  }

  /** Access the project manager for project CRUD operations. */
  get projectManager(): ProjectManager {
    return this._projectManager;
  }

  /** Access the session DB for global settings. */
  /** Provider data roots the server resolved at boot (Claude: the default account's config dir). */
  getProviderDirs(): Readonly<Record<ProviderKind, string>> {
    return this.providerDirs;
  }

  /**
   * The default account's logins: the server's own dir for every provider
   * whose driver is available on this machine.
   */
  private defaultLogins(): DefaultLogins {
    const context = {
      providerDirs: this.providerDirs,
      logger: this.baseConfig.logger,
      sdkQueryFn: this._sdkQueryFn,
    };
    const logins: DefaultLogins = {};
    for (const provider of getRegisteredProviders()) {
      if (isProviderAvailable(provider, context)) logins[provider] = this.providerDirs[provider];
    }
    return logins;
  }

  /**
   * Every config dir whose transcripts Relay indexes for a provider — the
   * server's own first, then each account login's dir, deduped. The server's
   * dir is always included: transcripts on disk are indexed whether or not the
   * provider binary is currently installed.
   */
  getProviderRoots(provider: ProviderKind): string[] {
    const roots = [this.providerDirs[provider], ...this.accounts.roots(provider)];
    const seen = new Set<string>();
    return roots.filter((root) => {
      const key = normalizeConfigDir(root);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private collectProviderRootKeys(): Set<string> {
    const keys = new Set<string>();
    for (const provider of getRegisteredProviders()) {
      for (const root of this.getProviderRoots(provider)) {
        keys.add(providerStateKey(provider, root));
      }
    }
    return keys;
  }

  /**
   * Accounts changed (added/edited/removed in Settings): pick up sessions
   * under any newly added login root. `scanAllSessions()` is idempotent (known
   * paths are refreshed, not duplicated), so a full re-scan is safe; it only
   * runs once a root is new.
   */
  private handleAccountsChanged(): void {
    const previous = this.knownProviderRoots;
    const next = this.collectProviderRootKeys();
    this.knownProviderRoots = next;
    const added = [...next].filter((key) => !previous.has(key));
    this.baseConfig.logger.info(
      `[InstanceManager] Account login roots: ${[...next].join(", ")}${added.length ? ` (new: ${added.join(", ")})` : ""}`,
    );
    if (added.length === 0 || !this.scanComplete || this.shuttingDown) return;
    try {
      this.scanAndRestoreNew();
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Re-scan after account change failed: ${err}`);
    }
  }

  /**
   * Provider data roots for one chat: the shared dirs with the chat's own
   * provider's replaced by its bound login (`InstanceInfo.configDir`). Every
   * per-instance driver context/config (session spawn, capture, transcript
   * path, child history, plans) goes through here.
   */
  private providerDirsFor(instance: Pick<Instance, "info">): Record<ProviderKind, string> {
    return this.providerDirsForLogin(instance.info.provider, instance.info.configDir);
  }

  private providerDirsForLogin(
    provider: ProviderKind,
    configDir: string | undefined,
  ): Record<ProviderKind, string> {
    const scoped = this.scopeConfigDir(provider, configDir);
    if (!scoped) return this.providerDirs;
    return { ...this.providerDirs, [provider]: scoped };
  }

  /**
   * The login a config dir names for provider-global purposes: `undefined`
   * for the default account (absent, or the server's own dir), else the
   * normalized dir.
   */
  private scopeConfigDir(
    provider: ProviderKind,
    configDir: string | undefined,
  ): string | undefined {
    if (!configDir) return undefined;
    const dir = normalizeConfigDir(configDir);
    const own = this.providerDirs[provider];
    return own && dir === normalizeConfigDir(own) ? undefined : dir;
  }

  /**
   * The account binding of a transcript: the non-default login root it lives
   * under (longest match), and the account owning that login. Empty for the
   * server's own root and for roots no account registers — those belong to the
   * default account. Derived, never stored: `sessions` rows keep only the path.
   */
  private accountBindingForTranscript(
    provider: ProviderKind,
    jsonlPath: string | null | undefined,
  ): { accountId?: string; configDir?: string } {
    if (!jsonlPath) return {};
    let match: string | undefined;
    for (const root of this.getProviderRoots(provider)) {
      const dir = normalizeConfigDir(root);
      if (!jsonlPath.startsWith(`${dir}/`)) continue;
      if (!match || dir.length > match.length) match = dir;
    }
    const configDir = this.scopeConfigDir(provider, match);
    if (!configDir) return {};
    const account = this.accounts.findForLogin(provider, configDir);
    if (!account || account.id === DEFAULT_ACCOUNT_ID) return {};
    return { accountId: account.id, configDir };
  }

  /** Stamp an external chat's derived account binding onto its info. */
  private applyTranscriptAccount(info: InstanceInfo, jsonlPath: string | null | undefined): void {
    const binding = this.accountBindingForTranscript(info.provider, jsonlPath);
    if (binding.accountId) info.accountId = binding.accountId;
    if (binding.configDir) info.configDir = binding.configDir;
  }

  /** External summary with the account stamped from the transcript's login root. */
  private externalSummaryFromRow(row: SessionRow, slugs?: Map<string, string>): InstanceInfo {
    const summary = summaryFromSessionRow(row, slugs);
    this.applyTranscriptAccount(summary, row.jsonl_path);
    return summary;
  }

  /** The binding for a known login dir: its owning account, default when unregistered. */
  private accountBindingForLogin(
    provider: ProviderKind,
    configDir: string | undefined,
  ): { accountId?: string; configDir?: string } {
    const scoped = this.scopeConfigDir(provider, configDir);
    if (!scoped) return {};
    const account = this.accounts.findForLogin(provider, scoped);
    return {
      accountId: account && account.id !== DEFAULT_ACCOUNT_ID ? account.id : undefined,
      configDir: scoped,
    };
  }

  /**
   * Bind a new chat to the login its account has for `provider`. Absent or
   * unknown ids are the default account, whose binding is empty
   * (`InstanceInfo.accountId`/`configDir` stay absent). A non-default account
   * with no login for the provider throws — never another account's login. A
   * provider missing from the default account is simply not installed; session
   * creation reports that itself.
   */
  private resolveCreateLogin(
    provider: ProviderKind,
    accountId: string | undefined,
  ): { accountId?: string; configDir?: string } {
    const resolved = this.accounts.resolveLogin(accountId, provider);
    if (resolved.account.id === DEFAULT_ACCOUNT_ID) return {};
    if (!resolved.available) {
      throw new ProviderUnavailableInAccountError(provider, resolved.account);
    }
    return {
      accountId: resolved.account.id,
      configDir: this.scopeConfigDir(provider, resolved.configDir),
    };
  }

  /**
   * Provider for a chat created without an explicit one: the first preference
   * (project default, then global default), then any registered provider, that
   * the account has a login for. With no usable login at all the first
   * preference is returned and creation reports the failure.
   */
  private resolveDefaultProviderForAccount(
    accountId: string | undefined,
    preferences: Array<ProviderKind | null | undefined>,
  ): ProviderKind {
    const preferred = preferences.filter((provider): provider is ProviderKind => !!provider);
    const candidates = [...new Set([...preferred, ...getRegisteredProviders()])];
    return (
      candidates.find((provider) => this.accounts.resolveLogin(accountId, provider).available) ??
      preferred[0] ??
      "claude"
    );
  }

  /**
   * For a resume: the login root that already holds the session's transcript,
   * so the resume runs under the login that owns it. Returns the non-default
   * root, `null` when it lives under the server's own root, and `undefined`
   * when no root has it (caller falls back to the requested account).
   */
  private findTranscriptRoot(
    provider: ProviderKind,
    sessionId: string,
    workingDirectory: string,
  ): string | null | undefined {
    for (const root of this.getProviderRoots(provider)) {
      const path = resolveManagedTranscriptPathForProvider(provider, {
        providerDirs: this.providerDirsForLogin(provider, root),
        sessionId,
        workingDirectory,
      });
      if (!path || !existsSync(path)) continue;
      return this.scopeConfigDir(provider, root) ?? null;
    }
    return undefined;
  }

  get sessionDb(): SessionDB {
    return this.db;
  }

  /**
   * Assign projectId to instances that don't have one yet but match
   * the given project's directory.
   */
  private refreshInstanceProjectIds(project: Project): void {
    for (const instance of this.instances.values()) {
      if (instance.info.projectId) continue;
      const instanceProjectDir = getPersistenceRowProjectDirectory({
        original_directory: instance.originalDirectory ?? instance.info.originalDirectory,
        working_directory: instance.info.workingDirectory,
      });
      // A plain-folder project is stored by realpath; match other spellings
      // of the same directory (never subfolders).
      if (
        instanceProjectDir === project.directory ||
        (!project.repoRoot && safeRealpath(instanceProjectDir) === project.directory)
      ) {
        instance.info.projectId = project.id;
        instance.info.projectSlug = project.slug;
      }
    }
  }

  private getRegisteredProjectForDirectory(directory: string | null | undefined): Project | null {
    for (const candidate of getProjectDirectoryCandidates(directory)) {
      const project = this._projectManager.getProjectByDirectory(candidate);
      if (project) return project;
    }
    return null;
  }

  private pruneLiveManagedShadows(managedKeys: {
    providerSessionIds: Set<string>;
    transcriptPaths: Set<string>;
  }): void {
    for (const [instanceId, instance] of this.instances) {
      if (!isManagedShadowInstance(this.toManagedShadowIdentity(instance), managedKeys)) {
        continue;
      }

      const watchInterval = this.watchIntervals.get(instanceId);
      if (watchInterval) {
        clearInterval(watchInterval);
        this.watchIntervals.delete(instanceId);
      }
      this.staleCounts.delete(instanceId);
      this.instances.delete(instanceId);

      if (instance.sessionId) {
        this.db.archive(instance.sessionId);
      }

      this.emit("instance:removed", instanceId);
      this.baseConfig.logger.info(
        `[InstanceManager] Pruned live external shadow ${instanceId} for managed session`,
      );
    }
  }

  private getAttachedReviewIds(source: InstanceInfo): string[] {
    return getAttachedReviewIds(
      source,
      Array.from(this.instances.values()).map((candidate) => candidate.info),
    );
  }

  private toManagedShadowIdentity(instance: Instance) {
    return {
      external: instance.info.external,
      providerBinding: instance.providerBinding,
      processBinding: instance.process?.getRuntimeBinding(),
      sessionId: instance.sessionId,
      infoSessionId: instance.info.sessionId,
      jsonlPath: instance.jsonlPath,
      externalJsonlPath: instance.externalState?.jsonlPath,
    };
  }

  private isRegisteredProjectPath(directory: string): boolean {
    if (this._projectManager.getProjectByDirectory(directory)) {
      return true;
    }

    // For any git worktree (relay or external like .t3), resolve to the
    // parent repo and check if that is registered.
    if (isGitWorktree(directory)) {
      const origin = isRelayWorktreePath(directory)
        ? resolveWorktreeOrigin(directory)
        : resolveAnyWorktreeOrigin(directory);
      if (origin && this._projectManager.getProjectByDirectory(origin)) {
        return true;
      }
    }

    return false;
  }

  private shouldScanClaudeProjectDir(projectsDir: string, name: string): boolean {
    if (!name.startsWith("-")) return false;

    const fullProjDir = join(projectsDir, name);
    try {
      if (!statSync(fullProjDir).isDirectory()) return false;
    } catch {
      return false;
    }

    const decoded = decodeProjectDir(name);
    if (this.isRegisteredProjectPath(decoded)) {
      return true;
    }

    // Claude's encoded directory names are lossy for some worktree paths
    // (notably ~/.relay/worktrees/<name>). Fall back to transcript cwd.
    try {
      const jsonlFiles = readdirSync(fullProjDir).filter((file) => file.endsWith(".jsonl"));
      for (const jsonlFile of jsonlFiles) {
        const cwd = readCwdFromJsonl(join(fullProjDir, jsonlFile));
        if (cwd && this.isRegisteredProjectPath(cwd)) {
          return true;
        }
      }
    } catch {
      return false;
    }

    return false;
  }

  /**
   * Eagerly resolve the Agent SDK's query function and discover available models.
   * Call this once at startup before creating instances.
   * If the SDK is not installed, falls back to CLI provider silently.
   */
  async initSdkProvider(): Promise<void> {
    try {
      this._sdkQueryFn = (await resolveQueryFn()) as typeof this._sdkQueryFn;
      this.baseConfig.logger.info("[InstanceManager] Agent SDK provider initialized");
      this.baseConfig.logger.info(
        `[InstanceManager] Claude config dir: ${this.providerDirs.claude}; CLI: ${findClaudeBinary() ?? "not found (SDK bundled)"}`,
      );
      // Spawn a short-lived subprocess to discover models + account info from
      // the SDK so both are available immediately (not just after the first
      // session). Fire-and-forget — pre-warm is best-effort; builtins are the
      // fallback for models, and account info remains null until a real
      // session runs if the pre-warm fails.
      void prewarmSdk(this.baseConfig.logger, this.providerDirs.claude).then(() => {
        // Promote pre-warmed Claude account info into the provider global
        // state so the UI's global settings page sees plan/email at boot.
        void this.ensureProviderGlobalState("claude");
      });
    } catch {
      this.baseConfig.logger.info("[InstanceManager] Agent SDK not available, using CLI provider");
    }
  }

  /**
   * Pre-warm Codex: discover the model list and hydrate provider global
   * state (account + rate limits + MCP servers + apps) before the UI asks
   * for any of it. Fire-and-forget; non-fatal if the Codex binary is absent.
   *
   * Called alongside `initSdkProvider()` at server start so both providers'
   * model lists and account status are hot from the moment the HTTP server
   * begins accepting connections.
   */
  initCodexProvider(): void {
    if (!isCodexInstalled()) {
      this.baseConfig.logger.info(
        "[InstanceManager] Codex binary not available, skipping pre-warm",
      );
      return;
    }
    // Model discovery → populates module-level cache in codex-models.ts,
    // consumed by the codex provider driver's getModels() on next call.
    void prewarmCodexModels({
      logger: this.baseConfig.logger,
      codexHome: this.providerDirs.codex,
    });
    // Account info + MCP + apps + rate limits → populates providerGlobalState,
    // served to the UI on connect; the rate-limit poller keeps limits fresh.
    void this.ensureProviderGlobalState("codex");
  }

  /** A provider's discovered model list, when it is cached (no probing). */
  private cachedDiscoveredModels(
    provider: ProviderKind,
    configDir: string | undefined,
  ): ProviderModelOption[] | undefined {
    if (provider === "codex") {
      return getCachedCodexModels(configDir ?? this.providerDirs.codex) ?? undefined;
    }
    if (provider === "antigravity") {
      return getCachedAntigravityModels(configDir ?? this.providerDirs.antigravity) ?? undefined;
    }
    return undefined;
  }

  /**
   * Pre-warm Antigravity's model list (`agy models`) so the first picker open
   * is instant. Fire-and-forget; skipped when `agy` isn't installed.
   */
  initAntigravityProvider(): void {
    if (!isAntigravityInstalled()) return;
    void refreshAntigravityModelsIfStale({
      home: this.providerDirs.antigravity,
      logger: this.baseConfig.logger,
    });
  }

  /**
   * Driver context for shared (non-chat-specific) work: discovery, model
   * lists, availability. Pass a login to scope it to one chat's account.
   */
  private getProviderContext(login?: { provider: ProviderKind; configDir?: string }) {
    const registeredDirectories = new Set(
      this.getKnownDirectories().map((directoryInfo) => directoryInfo.path),
    );
    const providerDirs = login
      ? this.providerDirsForLogin(login.provider, login.configDir)
      : this.providerDirs;
    const providerRoots: Partial<Record<ProviderKind, string[]>> = {};
    for (const provider of getRegisteredProviders()) {
      providerRoots[provider] = this.getProviderRoots(provider);
    }
    return {
      providerDirs,
      providerRoots,
      logger: this.baseConfig.logger,
      sdkQueryFn: this._sdkQueryFn,
      registeredDirectories,
      // Only a non-default login rebinds the dirs; the flag tells drivers
      // they may await a cold discovery probe for it.
      ...(login && providerDirs !== this.providerDirs
        ? { accountConfigDir: providerDirs[login.provider] }
        : {}),
    };
  }

  /**
   * Create a ProviderSession for the requested provider using the driver registry.
   */
  private createProviderSession(
    config: CoreConfig,
    options?: {
      provider?: ProviderKind;
      resumeSessionId?: string;
      model?: string;
      runtimeMode?: ProviderRuntimeMode;
      allowedTools?: string[];
      modelOptions?: ProviderModelOptions;
      bootstrapContext?: ProviderSessionBootstrap;
      /** The chat's bound login (`InstanceInfo.configDir`); absent = server default. */
      configDir?: string;
      /** The chat this session serves; it gets the Relay MCP token, when served. */
      instanceId?: string;
      /** Fork the given provider session (aside chats) instead of starting fresh. */
      forkFrom?: { sessionId: string; cursor?: string };
      /** Read-only side thread (aside chats). */
      readOnly?: boolean;
      /**
       * The chat whose Workstream this session belongs to, when it isn't
       * `instanceId` itself or isn't registered yet (a delegated child being
       * created belongs through its parent).
       */
      workstreamOf?: string;
    },
  ): ProviderSession {
    const provider = options?.provider ?? "claude";
    options = this.withWorkstreamSessionOptions(options);
    // Asides are read-only side threads: they never get Relay's orchestration
    // tools (delegates wouldn't inherit the read-only guard).
    const relayMcp = options?.readOnly
      ? undefined
      : this.issueRelayMcp(options?.instanceId, provider);
    // A bound chat's config and driver context both point at its login dir,
    // so the spawn and any path the driver derives from `providerDirs` agree
    // on where the transcript lives.
    const providerDirs = this.providerDirsForLogin(provider, options?.configDir);
    const sessionConfig: CoreConfig =
      providerDirs === this.providerDirs ? config : { ...config, providerDirs };
    // A resumed session continues the chat's token totals rather than
    // restarting them (drivers that report whole-thread totals ignore this).
    const initialStats =
      options?.resumeSessionId && options.instanceId
        ? this.instances.get(options.instanceId)?.info.stats
        : undefined;
    return createManagedProviderSession(
      provider,
      sessionConfig,
      relayMcp || initialStats
        ? {
            ...options,
            ...(relayMcp ? { relayMcp } : {}),
            ...(initialStats ? { initialStats: { ...initialStats } } : {}),
          }
        : options,
      this.getProviderContext({ provider, configDir: options?.configDir }),
    );
  }

  /**
   * The Workstream a chat belongs to. A delegated child belongs through its
   * parent, so membership is looked up along the delegation chain.
   */
  private resolveWorkstream(instanceId: string | undefined): Workstream | null {
    let current = instanceId;
    for (let depth = 0; current && depth < 12; depth++) {
      const workstream = this.db.getChatWorkstream(current);
      if (workstream) return workstream;
      current = this.instances.get(current)?.info.delegation?.parentInstanceId;
    }
    return null;
  }

  /**
   * Give a session its Workstream: access to the linked folder and a context
   * block with its README and STATUS. Applied where every session is created,
   * so new, resumed and revived sessions all get the folder as it is now. A
   * provider that only reads instructions on a new thread (Codex) still gets
   * the access on a resume, but not the block.
   */
  private withWorkstreamSessionOptions<
    T extends {
      instanceId?: string;
      workstreamOf?: string;
      readOnly?: boolean;
      bootstrapContext?: ProviderSessionBootstrap;
    },
  >(options: T | undefined): (T & { additionalDirectories?: string[] }) | undefined {
    if (!options || options.readOnly) return options;
    const workstream = this.resolveWorkstream(options.workstreamOf ?? options.instanceId);
    if (!workstream || workstream.status === "done") return options;
    const block = buildWorkstreamContextBlock(
      workstream,
      this.artifacts.listForWorkstream(workstream),
    );
    if (!block) return options;
    // The folder is only given when it exists; artifacts alone add just the block.
    const folder = isUsableWorkstreamFolder(workstream.folderPath)
      ? workstream.folderPath
      : undefined;
    return {
      ...options,
      ...(folder ? { additionalDirectories: [folder] } : {}),
      bootstrapContext: withRelayBootstrapBlock(options.bootstrapContext, block),
    };
  }

  /**
   * A chat whose session started but was never sent anything: nothing to keep,
   * so its session can be replaced to pick up changed context.
   */
  private isUnusedSession(instance: Instance): boolean {
    return (
      !instance.info.external &&
      !instance.info.aside &&
      !!instance.process &&
      !instance.sessionId &&
      !instance.info.sessionId &&
      !instance.providerBinding?.providerSessionId &&
      instance.info.status !== "processing" &&
      !instance.process.isProcessing &&
      (instance.pendingMessages?.length ?? 0) === 0 &&
      !instance.history.some((entry) => entry.message.type === "user")
    );
  }

  /**
   * The Workstream reaches a session only when it starts, and a chat's session
   * starts when the chat is created. So a chat that joins (or leaves) a
   * Workstream before its first message restarts its unused session, giving
   * the first turn the folder and context block. Chats with a conversation
   * keep theirs; they pick the change up the next time their session starts.
   * Returns true when the session was replaced.
   */
  async refreshUnusedSessionWorkstream(id: string): Promise<boolean> {
    if (!this.instances.has(id)) return false;
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (!this.isUnusedSession(instance)) return false;
      const previous = instance.process;
      const provider = instance.info.provider;
      const bootstrapContext = withoutRelayBootstrapBlock(
        instance.info.sessionContext?.bootstrap,
        WORKSTREAM_BLOCK_KIND,
      );
      const proc = this.createProviderSession(
        {
          ...this.baseConfig,
          workingDirectory: instance.actualCwd || instance.info.workingDirectory,
          defaultRuntimeMode: instance.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
        },
        {
          provider,
          model:
            instance.info.preferredModel ??
            (provider === "claude" && getSdkDiscoveredModels()?.length
              ? undefined
              : resolveProviderDefaultModelOption(
                  provider,
                  this.cachedDiscoveredModels(provider, instance.info.configDir),
                )?.id),
          runtimeMode: instance.info.runtimeMode,
          modelOptions: instance.info.modelOptions,
          bootstrapContext,
          configDir: instance.info.configDir,
          instanceId: id,
        },
      );
      // Swap before closing: event handlers ignore a process that isn't current.
      instance.process = proc;
      const delivered = proc.bootstrapContext ?? bootstrapContext;
      instance.info.sessionContext = delivered ? { bootstrap: delivered } : undefined;
      const binding =
        mergeProviderBinding(instance.providerBinding, proc.getRuntimeBinding()) ??
        proc.getRuntimeBinding();
      const { sessionContext: _stale, ...payload } = binding.runtimePayload ?? {};
      instance.providerBinding = {
        ...binding,
        runtimePayload: delivered
          ? { ...payload, sessionContext: { bootstrap: delivered } }
          : payload,
      };
      this.wireProcessEvents(id, proc);
      this.captureSessionId(id, instance, proc);
      await Promise.resolve(previous?.close());
      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      this.baseConfig.logger.info(
        `[InstanceManager] Restarted unused session of ${id} for its workstream change`,
      );
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  /** `refreshUnusedSessionWorkstream` for every live chat of a Workstream. */
  async refreshUnusedSessionsInWorkstream(workstreamId: string): Promise<number> {
    let restarted = 0;
    for (const id of Array.from(this.instances.keys())) {
      if (this.resolveWorkstream(id)?.id !== workstreamId) continue;
      if (await this.refreshUnusedSessionWorkstream(id)) restarted++;
    }
    return restarted;
  }

  // ===========================================================================
  // Relay orchestration (cross-chat MCP tools)
  // ===========================================================================

  /**
   * Serve Relay's MCP endpoint at `url` (null stops serving it). Only sessions
   * started afterwards get the tools; clearing revokes every token.
   */
  setOrchestrationEndpoint(url: string | null): void {
    this.orchestrationUrl = url;
    if (!url) this.orchestrationCredentials.revokeAll();
  }

  /** A fresh endpoint + token for a session about to start, or undefined when not served. */
  private issueRelayMcp(
    instanceId: string | undefined,
    provider: ProviderKind,
  ): RelayMcpEndpoint | undefined {
    if (!this.orchestrationUrl || !instanceId) return undefined;
    if (!getProviderCapabilities(provider).supportsRelayOrchestration) return undefined;
    return { url: this.orchestrationUrl, token: this.orchestrationCredentials.issue(instanceId) };
  }

  /** The chat a `/mcp` bearer token belongs to, while that chat still exists. */
  resolveOrchestrationCaller(token: string | undefined): string | undefined {
    const instanceId = this.orchestrationCredentials.resolve(token);
    return instanceId && this.instances.has(instanceId) ? instanceId : undefined;
  }

  /** The read/act surface Relay's MCP tools run against. */
  getOrchestrationHost(): OrchestrationHost {
    return {
      getChat: (instanceId) =>
        this.getInstance(instanceId) ?? this.getChatSummary(instanceId) ?? undefined,
      listProjectChats: (projectId) => this.listProjectChats(projectId),
      getProject: (projectId) => this._projectManager.getProject(projectId) ?? undefined,
      getHistory: (instanceId) => this.getHistory(instanceId),
      accountIdOf: (chat) => this.normalizedAccountId(chat),
      listProviders: (accountId) => this.listOrchestrationProviders(accountId),
      delegateTask: (parentId, request) => this.delegateTask(parentId, request),
      createChat: (callerId, request) => this.createChatForAgent(callerId, request),
      getDelegatedTask: (taskId) => this.getDelegatedTask(taskId),
      waitForDelegatedTask: (taskId, timeoutMs, signal) =>
        this.waitForDelegatedTask(taskId, timeoutMs, signal),
      cancelDelegatedTask: (taskId) =>
        this.cancelDelegatedTask(taskId, "cancelled by the delegating chat"),
      sendChatMessage: (callerId, chatId, text) =>
        this.sendOrchestrationMessage(callerId, chatId, text),
      waitForChatTurn: (callerId, chatId, timeoutMs, signal) =>
        this.waitForChatTurn(callerId, chatId, timeoutMs, signal),
      publishHtmlRender: (callerId, page) => this.publishHtmlRender(callerId, page),
      publishUiView: (callerId, view) => this.publishUiView(callerId, view),
      writeArtifact: (callerId, input) => this.writeArtifact(callerId, input),
      readArtifact: (callerId, ref, options) => this.artifacts.read(callerId, ref, options),
      describeArtifact: (artifactId, accountId) => {
        const artifact = this.artifacts.get(artifactId);
        return artifact?.accountId === accountId ? artifact.description : undefined;
      },
      listArtifacts: (callerId, scope) => {
        const workstream = this.resolveWorkstream(callerId);
        return {
          artifacts: this.artifacts.listForChat(callerId, scope),
          ...(workstream ? { workstream: { id: workstream.id, name: workstream.name } } : {}),
        };
      },
      getActiveAutomationTurn: (instanceId) => this.isAutomationTurnActive(instanceId),
      listAutomations: (filter) => this._automationManager?.listAutomations(filter) ?? [],
      createAutomation: async (callerId, input) => {
        if (!this._automationManager) {
          throw new McpToolError("unavailable", "Automations are not enabled on this server.");
        }
        const caller = this.instances.get(callerId);
        if (!caller) throw new McpToolError("caller_not_found", "Calling chat no longer exists.");
        return this._automationManager.createAutomation(input, {
          source: "agent",
          accountId: this.normalizedAccountId(caller.info),
          callerInstanceId: callerId,
          callerProjectId: caller.info.projectId,
          callerMode: caller.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
        });
      },
      updateAutomation: async (callerId, id, patch, options) => {
        if (!this._automationManager) {
          throw new McpToolError("unavailable", "Automations are not enabled on this server.");
        }
        const caller = this.instances.get(callerId);
        if (!caller) throw new McpToolError("caller_not_found", "Calling chat no longer exists.");
        return this._automationManager.updateAutomation(id, patch, {
          source: "agent",
          accountId: this.normalizedAccountId(caller.info),
          callerInstanceId: callerId,
          callerProjectId: caller.info.projectId,
          callerMode: caller.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
          selfPause: options?.selfPause === true,
        });
      },
      deleteAutomation: async (callerId, id) => {
        if (!this._automationManager) {
          throw new McpToolError("unavailable", "Automations are not enabled on this server.");
        }
        const caller = this.instances.get(callerId);
        if (!caller) throw new McpToolError("caller_not_found", "Calling chat no longer exists.");
        return this._automationManager.deleteAutomation(id, {
          source: "agent",
          accountId: this.normalizedAccountId(caller.info),
          callerInstanceId: callerId,
          callerProjectId: caller.info.projectId,
          callerMode: caller.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
        });
      },
      reportAutomationOutcome: (callerId, input) => {
        if (!this._automationManager) {
          throw new McpToolError("unavailable", "Automations are not enabled on this server.");
        }
        return this._automationManager.recordAgentReport(callerId, input);
      },
    };
  }

  /** Move a chat-scoped artifact into a Workstream (UI action). */
  moveArtifactToWorkstream(artifactId: string, workstream: Workstream): boolean {
    const moved = this.artifacts.moveToWorkstream(artifactId, workstream);
    if (moved) this.emit("artifacts:changed", artifactId);
    return moved;
  }

  /**
   * A chat joined a Workstream: its chat-scoped artifacts, and its delegated
   * children's, follow it there.
   */
  moveChatArtifactsIntoWorkstream(instanceId: string, workstreamId: string): number {
    const family = new Set([instanceId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const instance of this.instances.values()) {
        const parent = instance.info.delegation?.parentInstanceId;
        if (parent && family.has(parent) && !family.has(instance.info.id)) {
          family.add(instance.info.id);
          grew = true;
        }
      }
    }
    const moved = this.artifacts.followChatIntoWorkstream([...family], workstreamId);
    // Membership alone changes the list even when no artifacts moved.
    this.emit("artifacts:changed", "*");
    return moved;
  }

  /** A chat's owning account, normalized (unknown/absent → the default account). */
  private normalizedAccountId(chat: Pick<InstanceInfo, "accountId">): string {
    const id = chat.accountId || DEFAULT_ACCOUNT_ID;
    return this.accounts.get(id) ? id : DEFAULT_ACCOUNT_ID;
  }

  // ===========================================================================
  // Artifacts (`artifact_write`)
  // ===========================================================================

  /**
   * Write an artifact version and show it in the writer's chat as an
   * `artifact` system event, persisted like `html_render` so it replays for
   * every provider (Codex calls MCP tools from inside code-mode scripts).
   */
  async writeArtifact(instanceId: string, input: ArtifactWriteInput): Promise<ArtifactWriteResult> {
    if (!this.instances.has(instanceId)) throw new Error(`Unknown chat ${instanceId}`);
    const result = await this.artifacts.write(instanceId, input);
    const instance = this.instances.get(instanceId);
    if (!instance) return result;
    const reference: ArtifactEventReference = {
      artifactId: result.artifact.id,
      version: result.version,
      title: result.artifact.title,
      kind: result.artifact.kind,
      ...(input.note ? { note: input.note } : {}),
      ...(result.created ? { created: true } : {}),
    };
    const message: SystemEventMessage = {
      type: "system_event",
      event: ARTIFACT_EVENT,
      instanceId,
      payload: { ...reference },
    };
    this.pushHistory(instance, message);
    this.db.insertSessionEvent(instanceId, Date.now(), ARTIFACT_EVENT, JSON.stringify(reference));
    this.emit("instance:system_event", instanceId, message);
    this.emit("artifacts:changed", result.artifact.id);
    return result;
  }

  // ===========================================================================
  // Inline HTML pages (`html_render`)
  // ===========================================================================

  /** Pages live next to the DB, one directory per chat. */
  private htmlRenderDir(instanceId: string): string {
    return join(dirname(this.baseConfig.dbPath), "html-renders", instanceId);
  }

  /**
   * Store a page an agent showed and put it in the chat. The page is a file
   * (it can be large and is served on its own); the chat gets a `html_render`
   * system event, persisted like a model-switch divider so it replays for
   * every provider — Codex calls MCP tools from inside code-mode scripts, so
   * its transcript has no tool call of its own to anchor a page to.
   */
  async publishHtmlRender(
    instanceId: string,
    page: { html: string; title: string; height: number },
  ): Promise<HtmlRenderReference> {
    if (!this.instances.has(instanceId)) throw new Error(`Unknown chat ${instanceId}`);
    let html: string;
    try {
      html = injectHtmlRenderBootstrap(await inlineLocalImages(page.html));
    } catch (error) {
      if (error instanceof HtmlRenderImageError) {
        throw new McpToolError("invalid_request", error.message);
      }
      throw error;
    }
    // Re-read: the chat may have been removed while images were read.
    const instance = this.instances.get(instanceId);
    if (!instance) throw new Error(`Unknown chat ${instanceId}`);
    const render: HtmlRenderReference = {
      id: randomUUID(),
      title: page.title,
      height: page.height,
    };
    const dir = this.htmlRenderDir(instanceId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${render.id}.html`), html, "utf8");
    const message: SystemEventMessage = {
      type: "system_event",
      event: HTML_RENDER_EVENT,
      instanceId,
      payload: { ...render },
    };
    this.pushHistory(instance, message);
    this.db.insertSessionEvent(instanceId, Date.now(), HTML_RENDER_EVENT, JSON.stringify(render));
    this.emit("instance:system_event", instanceId, message);
    return render;
  }

  // ===========================================================================
  // Agent views (`ui_render`)
  // ===========================================================================

  /**
   * A view lives in one `ui_render` session event per chat. Updating it
   * rewrites that row's payload in place, so it keeps its position in the
   * chat and only its current state is stored.
   */
  private findUiViewRow(
    instanceId: string,
    viewId: string,
  ): { rowId: number; view: UiView } | undefined {
    for (const row of this.db.getSessionEvents(instanceId)) {
      if (row.event !== UI_RENDER_EVENT || !row.payload_json) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        continue;
      }
      const view = readUiView(payload);
      if (view?.id === viewId) return { rowId: row.id, view };
    }
    return undefined;
  }

  /** Persist a view's new state, patch it into live history, and broadcast it. */
  private storeUiView(instance: Instance, view: UiView, rowId?: number): void {
    const json = JSON.stringify(view);
    if (rowId !== undefined) this.db.updateSessionEventPayload(rowId, json);
    else this.db.insertSessionEvent(instance.info.id, view.updatedAt, UI_RENDER_EVENT, json);
    const message: SystemEventMessage = {
      type: "system_event",
      event: UI_RENDER_EVENT,
      instanceId: instance.info.id,
      payload: { ...view },
    };
    const index = instance.history.findIndex(
      (entry) =>
        entry.message.type === "system_event" &&
        (entry.message as SystemEventMessage).event === UI_RENDER_EVENT &&
        (entry.message as SystemEventMessage).payload?.id === view.id,
    );
    if (index !== -1) instance.history[index] = { ...instance.history[index], message };
    else this.pushHistory(instance, message);
    this.emit("instance:system_event", instance.info.id, message);
  }

  /**
   * Show a view an agent described, or replace its view with the same id.
   * An update replaces the whole spec and clears any earlier answer.
   */
  publishUiView(
    instanceId: string,
    input: { id?: string; title: string; root: UiNode },
  ): { id: string; updated: boolean } {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new Error(`Unknown chat ${instanceId}`);
    const existing = input.id ? this.findUiViewRow(instanceId, input.id) : undefined;
    const view: UiView = {
      id: input.id ?? randomUUID(),
      title: input.title,
      version: UI_RENDER_VERSION,
      root: input.root,
      updatedAt: Date.now(),
    };
    this.storeUiView(instance, view, existing?.rowId);
    return { id: view.id, updated: existing !== undefined };
  }

  /**
   * The user answered a view: send the reply the view defines (never text
   * from the client) as their own message, then record the answer so every
   * device shows it. A click is the user's turn, so it may revive a done
   * chat and queues behind a running turn like any send.
   */
  async answerUiView(
    instanceId: string,
    viewId: string,
    actionId: string,
    values?: unknown,
  ): Promise<void> {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new UiViewAnswerError("Chat not found.", 404);
    const found = this.findUiViewRow(instanceId, viewId);
    if (!found) throw new UiViewAnswerError("View not found.", 404);
    const resolution = resolveUiResponse(found.view, actionId, values);
    if (!resolution.ok) {
      throw new UiViewAnswerError(resolution.message, found.view.response ? 409 : 400);
    }
    const key = `${instanceId}:${viewId}`;
    if (this.uiViewAnswersInFlight.has(key)) {
      throw new UiViewAnswerError("This view is already being answered.", 409);
    }
    this.uiViewAnswersInFlight.add(key);
    try {
      await this.sendMessage(instanceId, resolution.reply);
      // The agent may have replaced the view meanwhile; never stamp this
      // answer onto a newer spec.
      const latest = this.findUiViewRow(instanceId, viewId);
      const current = this.instances.get(instanceId);
      if (!latest || !current || latest.view.updatedAt !== found.view.updatedAt) return;
      this.storeUiView(
        current,
        {
          ...latest.view,
          response: {
            actionId,
            reply: resolution.reply,
            at: Date.now(),
            ...(resolution.values ? { values: resolution.values } : {}),
          },
        },
        latest.rowId,
      );
    } finally {
      this.uiViewAnswersInFlight.delete(key);
    }
  }

  /** Path of a stored page, or null when the ids are malformed or it is gone. */
  getHtmlRenderPath(instanceId: string, renderId: string): string | null {
    if (!isHtmlRenderId(renderId) || !/^[\w-]+$/.test(instanceId)) return null;
    const path = join(this.htmlRenderDir(instanceId), `${renderId}.html`);
    return existsSync(path) ? path : null;
  }

  private async listOrchestrationProviders(
    accountId: string,
  ): Promise<OrchestrationProviderInfo[]> {
    return Promise.all(
      this.getAvailableProviders().map(async ({ provider, label, capabilities }) => {
        const login = this.accounts.resolveLogin(accountId, provider);
        const runtimeModes = capabilities.runtimeModes
          ? (Object.keys(capabilities.runtimeModes) as ProviderRuntimeMode[])
          : undefined;
        if (!login.available) {
          return {
            provider,
            label,
            available: false,
            unavailableReason: `No ${label} login in this account.`,
            models: [],
            ...(runtimeModes ? { runtimeModes } : {}),
          };
        }
        let models: OrchestrationProviderInfo["models"] = [];
        try {
          models = (await this.getProviderModels(provider, login.configDir))
            .filter((model) => !model.hidden)
            .map((model) => ({
              id: model.id,
              label: model.label,
              ...(model.isDefault ? { isDefault: true } : {}),
            }));
        } catch (err) {
          this.baseConfig.logger.debug(`[Orchestration] ${provider} model list failed: ${err}`);
        }
        return {
          provider,
          label,
          available: true,
          models,
          ...(runtimeModes ? { runtimeModes } : {}),
        };
      }),
    );
  }

  // ===========================================================================
  // Cross-chat messages (`chat_send` / `chat_wait`)
  // ===========================================================================

  /**
   * Deliver `text` from `callerId` into `targetId` as an agent note, starting
   * a turn there. Only an idle chat that isn't waiting on its user takes one:
   * a queued message would drain into whatever that turn leaves behind, and a
   * message into a pending plan or approval would answer for the user. Never
   * into a chat running with more access than the caller. The tool layer has
   * already checked the account and that the target isn't the caller.
   */
  async sendOrchestrationMessage(callerId: string, targetId: string, text: string): Promise<void> {
    const caller = this.instances.get(callerId);
    if (!caller) throw new McpToolError("caller_not_found", "The calling chat no longer exists.");
    if (!this.instances.has(targetId)) {
      throw new McpToolError("chat_not_found", `No chat ${targetId} in this account.`);
    }
    if (!this.acceptingMessages) {
      throw new McpToolError("relay_restarting", "Relay is restarting; try again shortly.");
    }
    const callerMode = caller.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode;
    await this.enqueueInstanceMutation(targetId, async (target) => {
      if (!this.acceptingMessages) {
        throw new McpToolError("relay_restarting", "Relay is restarting; try again shortly.");
      }
      if (target.info.external) {
        throw new McpToolError(
          "chat_not_sendable",
          "That chat is a terminal session Relay doesn't manage.",
        );
      }
      if (!this.isChatWritable(target)) {
        throw new McpToolError(
          "chat_not_sendable",
          "That chat is read-only: its working directory no longer exists.",
        );
      }
      // Like a wake, a message never revives a chat its user put away.
      if (this.isChatDone(target)) {
        throw new McpToolError("chat_not_sendable", "That chat is marked done.");
      }
      if (target.info.pendingPermission || target.info.pendingTool || target.info.pendingPlan) {
        throw new McpToolError(
          "chat_needs_input",
          "That chat is waiting on its user. Don't answer for them; tell your user instead.",
        );
      }
      if (target.process?.isProcessing || target.pendingMessages?.length) {
        throw new McpToolError(
          "chat_busy",
          "That chat is mid-turn. Call chat_wait on it, then send.",
        );
      }
      const targetMode = target.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode;
      if (exceedsRuntimeModeCeiling(callerMode, targetMode)) {
        throw new McpToolError(
          "mode_escalation_denied",
          `That chat runs with more access (${targetMode}) than this one (${callerMode}).`,
        );
      }
      try {
        await this.dispatchUserMessageLocked(targetId, target, buildChatMessage(caller.info, text));
      } catch (err) {
        if (err instanceof MaxProcessesError) {
          throw new McpToolError(
            "capacity",
            "Relay is at its concurrent-chat limit. Report this to the user; don't retry.",
          );
        }
        throw err;
      }
    });
    this.baseConfig.logger.info(`[InstanceManager] Chat ${callerId} sent a message to ${targetId}`);
  }

  /**
   * Resolve when `chatId` has no turn running or queued (`finished`, or
   * `error` when its last turn failed), is waiting on its user
   * (`needs_input`), was deleted (`gone`), or on timeout / `signal` abort
   * (`timeout`). Settled chats resolve at once. When the caller waits on its
   * own delegate, the wait also covers the task: it settles once the task
   * ends, and a result seen here isn't woken again.
   */
  waitForChatTurn(
    callerId: string,
    chatId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ChatWaitOutcome> {
    const ownTask = () => {
      const delegation = this.instances.get(chatId)?.info.delegation;
      return delegation?.parentInstanceId === callerId
        ? (this.db.getDelegatedTask(delegation.taskId) ?? undefined)
        : undefined;
    };
    const check = (): ChatWaitOutcome | undefined => {
      const instance = this.instances.get(chatId);
      if (!instance) return "gone";
      const info = instance.info;
      if (info.pendingPermission || info.pendingTool || info.pendingPlan) return "needs_input";
      const busy =
        instance.process?.isProcessing ||
        !!instance.pendingMessages?.length ||
        info.status === "processing";
      if (busy || ownTask()?.status === "running") return undefined;
      return info.status === "error" ? "error" : "finished";
    };
    const settle = (outcome: ChatWaitOutcome): ChatWaitOutcome => {
      const task = outcome === "finished" || outcome === "error" ? ownTask() : undefined;
      if (task && task.status !== "running" && task.deliveredAt === undefined) {
        this.db.markDelegatedTasksDelivered([task.id], Date.now());
      }
      return outcome;
    };
    const initial = check();
    if (initial) return Promise.resolve(settle(initial));
    return new Promise((resolve) => {
      const done = (outcome: ChatWaitOutcome) => {
        clearTimeout(timer);
        clearInterval(recheck);
        signal?.removeEventListener("abort", onAbort);
        this.removeChatTurnWaiter(onChange);
        resolve(outcome === "timeout" || signal?.aborted ? outcome : settle(outcome));
      };
      // The target's status, its removal, and (for an own delegate) the
      // task's card update on the caller.
      const onChange = (id: string) => {
        if (id !== chatId && id !== callerId) return;
        const outcome = check();
        if (outcome) done(outcome);
      };
      const onAbort = () => done("timeout");
      const timer = setTimeout(onAbort, timeoutMs);
      timer.unref?.();
      // Events cover every transition we know of; this catches one that
      // settles without an event.
      const recheck = setInterval(() => onChange(chatId), 2_000);
      recheck.unref?.();
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.addChatTurnWaiter(onChange);
    });
  }

  /** `chat_wait` callers share one subscription, however many are waiting. */
  private addChatTurnWaiter(waiter: (id: string) => void): void {
    if (this.chatTurnWaiters.size === 0) {
      this.on("instance:status", this.notifyChatTurnWaiters);
      this.on("instance:removed", this.notifyChatTurnWaiters);
      this.on("instance:agent_update", this.notifyChatTurnWaiters);
    }
    this.chatTurnWaiters.add(waiter);
  }

  private removeChatTurnWaiter(waiter: (id: string) => void): void {
    if (!this.chatTurnWaiters.delete(waiter) || this.chatTurnWaiters.size > 0) return;
    this.off("instance:status", this.notifyChatTurnWaiters);
    this.off("instance:removed", this.notifyChatTurnWaiters);
    this.off("instance:agent_update", this.notifyChatTurnWaiters);
  }

  // ===========================================================================
  // Relay-delegated tasks (`delegate_task`)
  // ===========================================================================

  /**
   * Start a child chat for `task` on behalf of `parentId`. The child inherits
   * the parent's account and checkout; runs at the parent's runtime
   * mode or narrower; and receives only the task text. Idempotent per
   * `clientRequestId`.
   */
  async delegateTask(
    parentId: string,
    request: DelegateTaskRequest,
    options: {
      /**
       * Started by the user, not the parent's agent (a Code Review): the
       * result is held for the user, the card isn't tied to a tool call, the
       * panel's model options apply, and an external (terminal) chat may be
       * the parent since nothing is ever sent into it unasked.
       */
      heldForUser?: boolean;
      modelOptions?: ProviderModelOptions;
    } = {},
  ): Promise<DelegatedTaskRecord> {
    const heldForUser = options.heldForUser === true;
    const parent = this.instances.get(parentId);
    if (!parent || (parent.info.external && !heldForUser)) {
      throw new McpToolError("parent_not_active", "This chat can't delegate right now.");
    }
    if (request.clientRequestId) {
      const existing = this.db.findDelegatedTaskByRequest(parentId, request.clientRequestId);
      if (existing) return existing;
    }
    try {
      this.assertChatWritable(parent);
    } catch (err) {
      throw new McpToolError("parent_not_active", errorMessage(err));
    }

    const target = await this.resolveAgentStartedChatTarget(parent, request);
    const { provider, model, runtimeMode } = target;
    const modelOptions = options.modelOptions ?? target.modelOptions;
    const accountId = parent.info.accountId;

    // The delegate_task call is already in the parent's stream; let the
    // parent's queued events land so the card can anchor to it. A
    // user-started task has no call: its card is inserted where it starts.
    const originToolUseId = heldForUser
      ? undefined
      : await this.enqueueInstanceMutation(parentId, (live) => this.findDelegationToolUse(live));

    // Re-check after the awaits: a concurrent retry may have won. From here
    // to the insert is synchronous, so the check holds.
    if (request.clientRequestId) {
      const existing = this.db.findDelegatedTaskByRequest(parentId, request.clientRequestId);
      if (existing) return existing;
    }
    const taskId = randomUUID();
    const title = request.title?.trim() || titleFromTask(request.task);
    let child: InstanceInfo;
    try {
      child = this.createInstance({
        provider,
        model,
        runtimeMode,
        modelOptions,
        workingDirectory: parent.actualCwd || parent.info.workingDirectory,
        accountId,
        name: title,
        delegation: {
          parentInstanceId: parentId,
          taskId,
          ...(request.role ? { role: request.role } : {}),
        },
      });
    } catch (err) {
      // The user's own start keeps the typed cap error, so the UI can offer
      // to free a slot; an agent gets the tool error.
      if (heldForUser && err instanceof MaxProcessesError) throw err;
      throw this.toDelegationError(err);
    }

    const record: DelegatedTaskRecord = {
      id: taskId,
      parentInstanceId: parentId,
      childInstanceId: child.id,
      status: "running",
      title,
      task: request.task,
      ...(request.role ? { role: request.role } : {}),
      createdAt: Date.now(),
      ...(request.clientRequestId ? { clientRequestId: request.clientRequestId } : {}),
      ...(originToolUseId ? { originToolUseId } : {}),
      ...(heldForUser ? { heldForUser: true } : {}),
    };
    this.db.insertDelegatedTask(record);
    this.emitDelegatedTaskUpdate(record);
    this.baseConfig.logger.info(
      `[InstanceManager] Chat ${parentId} delegated task ${taskId} to ${provider} chat ${child.id}`,
    );

    try {
      await this.sendMessage(child.id, request.task);
    } catch (err) {
      this.finishDelegatedTask(record.id, {
        status: "failed",
        statusDetail: `Couldn't start the child chat: ${errorMessage(err)}`,
        drop: true,
      });
    }
    return this.db.getDelegatedTask(record.id) ?? record;
  }

  /**
   * Provider, model and runtime mode for a chat an agent starts (a delegate or
   * a `chat_create` spin-off): the caller's provider and model unless asked
   * otherwise, in the caller's account, never with more access than it has.
   */
  private async resolveAgentStartedChatTarget(
    caller: Instance,
    request: { provider?: ProviderKind; model?: string; runtimeMode?: ProviderRuntimeMode },
  ): Promise<{
    provider: ProviderKind;
    model: string | undefined;
    modelOptions: ProviderModelOptions | undefined;
    runtimeMode: ProviderRuntimeMode;
  }> {
    const provider = request.provider ?? caller.info.provider;
    const descriptor = this.getAvailableProviders().find((p) => p.provider === provider);
    if (!descriptor) {
      throw new McpToolError("provider_unavailable", `Provider ${provider} is not available.`);
    }
    const login = this.accounts.resolveLogin(caller.info.accountId, provider);
    if (!login.available) {
      throw new McpToolError(
        "provider_unavailable_in_account",
        `This account has no ${descriptor.label} login.`,
      );
    }
    const sameProvider = provider === caller.info.provider;
    let model = request.model ?? (sameProvider ? caller.info.preferredModel : undefined);
    if (request.model) {
      const models = await this.getProviderModels(provider, login.configDir).catch(() => []);
      if (models.length > 0 && !models.some((m) => m.id === request.model)) {
        throw new McpToolError(
          "model_unavailable",
          `${descriptor.label} doesn't offer model ${request.model}. Call relay_capabilities for the list.`,
        );
      }
      model = request.model;
    }
    const offeredModes = Object.keys(
      descriptor.capabilities.runtimeModes ?? {},
    ) as ProviderRuntimeMode[];
    const mode = resolveChildRuntimeMode(
      caller.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
      request.runtimeMode,
      offeredModes,
    );
    if (!mode.ok) throw new McpToolError(mode.code, mode.message);
    return {
      provider,
      model,
      modelOptions: sameProvider ? caller.info.modelOptions : undefined,
      runtimeMode: mode.mode,
    };
  }

  // ===========================================================================
  // Agent-started chats (`chat_create`)
  // ===========================================================================

  /**
   * Start a new top-level chat for `callerId`, like the UI's spin-off: an
   * ordinary chat with its own nav row, not a delegate. It has no parent, so
   * it never wakes the caller and no cascade reaches it. Same account; the
   * caller's checkout or another project's directory; the caller's Workstream
   * (they span projects). The first message is sent at once.
   */
  async createChatForAgent(
    callerId: string,
    request: CreateChatRequest,
  ): Promise<{ chat: InstanceInfo; started: boolean; error?: string }> {
    const caller = this.instances.get(callerId);
    if (!caller || caller.info.external) {
      throw new McpToolError("caller_not_active", "This chat can't start chats right now.");
    }
    try {
      this.assertChatWritable(caller);
    } catch (err) {
      throw new McpToolError("caller_not_active", errorMessage(err));
    }
    const accountId = this.normalizedAccountId(caller.info);
    const otherProject = !!request.projectId && request.projectId !== caller.info.projectId;
    if (otherProject && request.useCallerCheckout) {
      throw new McpToolError(
        "invalid_request",
        "useCallerCheckout and another projectId can't be combined.",
      );
    }
    let workingDirectory: string;
    if (otherProject) {
      const project = this._projectManager.getProject(request.projectId!);
      const members = project?.accountIds?.length ? project.accountIds : [DEFAULT_ACCOUNT_ID];
      if (!project || !members.includes(accountId)) {
        throw new McpToolError(
          "project_not_found",
          `No project ${request.projectId} in this account.`,
        );
      }
      workingDirectory = project.directory;
    } else if (request.useCallerCheckout) {
      // Continue on the caller's branch: where it works now, including a
      // worktree its agent entered.
      workingDirectory = this.getGitDirectory(callerId) || this.runnableCwd(caller);
    } else {
      // Separate work starts in the project's main checkout, not in whatever
      // worktree the caller was spawned in or moved into.
      const home = caller.info.projectId
        ? this._projectManager.getProject(caller.info.projectId)?.directory
        : undefined;
      workingDirectory = home && existsSync(home) ? home : this.runnableCwd(caller);
    }
    const target = await this.resolveAgentStartedChatTarget(caller, request);
    const { provider, modelOptions, runtimeMode } = target;
    // "This chat's model" means the one it runs, even when it never picked
    // one: another project's default must not swap it out.
    const model =
      target.model ??
      (provider === caller.info.provider
        ? (caller.info.providerStatus?.effectiveModel ?? caller.info.stats?.model)
        : undefined);
    const workstream = this.resolveWorkstream(callerId);
    // createInstance's own guard throws a plain Error; keep the typed code.
    if (!this.acceptingMessages) {
      throw new McpToolError("relay_restarting", "Relay is restarting; try again shortly.");
    }
    let chat: InstanceInfo;
    try {
      chat = this.createInstance({
        provider,
        model,
        runtimeMode,
        modelOptions,
        workingDirectory,
        accountId: caller.info.accountId,
        name: request.title?.trim() || titleFromTask(request.message),
        ...(workstream && workstream.status !== "done" ? { workstreamId: workstream.id } : {}),
      });
    } catch (err) {
      throw this.toDelegationError(err);
    }
    this.baseConfig.logger.info(
      `[InstanceManager] Chat ${callerId} started ${provider} chat ${chat.id}`,
    );
    try {
      await this.sendMessage(chat.id, buildSpinOffMessage(caller.info, request.message));
    } catch (err) {
      return { chat: this.getInstance(chat.id) ?? chat, started: false, error: errorMessage(err) };
    }
    return { chat: this.getInstance(chat.id) ?? chat, started: true };
  }

  getDelegatedTask(taskId: string): DelegatedTaskRecord | undefined {
    return this.db.getDelegatedTask(taskId) ?? undefined;
  }

  /** Expected child-creation failures as typed tool errors. */
  private toDelegationError(err: unknown): unknown {
    if (err instanceof MaxProcessesError) {
      return new McpToolError(
        "capacity",
        "Relay is at its concurrent-chat limit. Report this to the user; don't retry.",
      );
    }
    if (err instanceof ProviderUnavailableInAccountError) {
      return new McpToolError("provider_unavailable_in_account", err.message);
    }
    return err;
  }

  /** Throws `MaxProcessesError` when another managed process would exceed the cap. */
  private assertProcessCapacity(): void {
    const activeCount = [...this.instances.values()].filter(
      (i) => i.process && !i.info.external,
    ).length;
    const maxProcesses = this.resolveMaxProcesses();
    if (activeCount >= maxProcesses) throw new MaxProcessesError(maxProcesses);
  }

  /**
   * Resolve once the task ends, or with its running state after `timeoutMs`
   * or when `signal` aborts (the caller hung up). Never cancels. A result
   * handed back here counts as delivered — the wake that would otherwise
   * follow is skipped — but only while the caller is still listening.
   */
  waitForDelegatedTask(
    taskId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DelegatedTaskRecord> {
    const current = this.db.getDelegatedTask(taskId);
    if (!current) return Promise.reject(new Error(`Unknown task ${taskId}`));
    if (current.status !== "running") return Promise.resolve(current);
    return new Promise((resolve) => {
      let waiters = this.delegatedTaskWaiters.get(taskId);
      if (!waiters) this.delegatedTaskWaiters.set(taskId, (waiters = new Set()));
      const done = (task: DelegatedTaskRecord) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters!.delete(done);
        if (waiters!.size === 0) this.delegatedTaskWaiters.delete(taskId);
        if (task.status !== "running" && !signal?.aborted) {
          this.db.markDelegatedTasksDelivered([task.id], Date.now());
          return resolve(this.db.getDelegatedTask(task.id) ?? task);
        }
        resolve(task);
      };
      const onAbort = () => done(this.db.getDelegatedTask(taskId) ?? current);
      const timer = setTimeout(onAbort, timeoutMs);
      timer.unref?.();
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.add(done);
    });
  }

  /**
   * Stop a task's child (and its own delegates). The parent is told only when
   * someone else cancelled (the user from its card); `task_cancel` and the
   * stop/done/delete cascades already know.
   */
  cancelDelegatedTask(
    taskId: string,
    reason = "cancelled",
    options: { notifyParent?: boolean } = {},
  ): DelegatedTaskRecord {
    const task = this.db.getDelegatedTask(taskId);
    if (!task) throw new McpToolError("task_not_found", `No task ${taskId}.`);
    if (task.status !== "running") return task;
    const child = this.instances.get(task.childInstanceId);
    this.finishDelegatedTask(taskId, {
      status: "cancelled",
      result: child ? lastAssistantText(child.history) : undefined,
      statusDetail: reason,
      drop: !options.notifyParent,
    });
    this.haltDelegatedChild(task.childInstanceId);
    return this.db.getDelegatedTask(taskId) ?? task;
  }

  /**
   * "Send to chat": hand a held result to the parent as an agent note. Sent
   * like a typed message (queued behind a running turn, boots a stopped
   * chat). The task keeps its result, so it can be sent again after a
   * follow-up turn.
   */
  async releaseDelegatedTask(taskId: string): Promise<DelegatedTaskRecord> {
    const task = this.db.getDelegatedTask(taskId);
    if (!task) throw new McpToolError("task_not_found", `No task ${taskId}.`);
    if (!task.heldForUser) {
      throw new McpToolError("invalid_request", "Only a held result can be sent to the chat.");
    }
    if (task.status === "running") {
      throw new McpToolError("task_running", "The task is still running.");
    }
    if (!task.result?.trim()) {
      throw new McpToolError("invalid_request", "The task has no result to send.");
    }
    if (!this.instances.has(task.parentInstanceId)) {
      throw new McpToolError("chat_not_found", "The chat this task belongs to is gone.");
    }
    await this.sendMessage(task.parentInstanceId, buildHeldResultMessage(task));
    this.db.markDelegatedTaskReleased(taskId, Date.now());
    const released = this.db.getDelegatedTask(taskId) ?? task;
    this.emitDelegatedTaskUpdate(released);
    return released;
  }

  /** The task behind a parent's `relay-task:<id>` agent key, if it is one of its own. */
  private findDelegatedTaskForAgent(
    parentId: string,
    agentId: string,
  ): DelegatedTaskRecord | undefined {
    const prefix = relayTaskAgentKey("");
    if (!agentId.startsWith(prefix)) return undefined;
    const task = this.db.getDelegatedTask(agentId.slice(prefix.length));
    return task?.parentInstanceId === parentId ? task : undefined;
  }

  private delegatedChildNote(delegation: ChatDelegation): string {
    const parent = this.instances.get(delegation.parentInstanceId);
    return buildDelegatedChildNote({
      id: delegation.parentInstanceId,
      name: parent?.info.name ?? "the delegating chat",
    });
  }

  /** The newest `delegate_task` tool call in the parent's stream not yet tied to a task. */
  private findDelegationToolUse(parent: Instance): string | undefined {
    const anchored = new Set(
      this.db
        .listDelegatedTasksForParent(parent.info.id)
        .map((task) => task.originToolUseId)
        .filter(Boolean),
    );
    for (let i = parent.history.length - 1; i >= 0; i--) {
      const toolUseId = delegationToolUseId(parent.history[i]);
      if (toolUseId && !anchored.has(toolUseId)) return toolUseId;
    }
    return undefined;
  }

  /**
   * A task whose recorded tool call isn't in the replayed history (a provider
   * whose transcript ids differ from its live ones) re-anchors to the newest
   * unclaimed `delegate_task` call at or before its creation, and the new id
   * is stored so live updates keep pointing at it. Tasks whose call is
   * present are untouched.
   */
  private reanchorDelegatedTasks(tasks: DelegatedTaskRecord[], history: HistoryEntry[]): void {
    const calls: Array<{ id: string; timestamp: number }> = [];
    for (const entry of history) {
      const id = delegationToolUseId(entry);
      if (id) calls.push({ id, timestamp: entry.timestamp });
    }
    if (calls.length === 0) return;
    const present = new Set(calls.map((call) => call.id));
    const claimed = new Set(
      tasks
        .map((task) => task.originToolUseId)
        .filter((id): id is string => !!id && present.has(id)),
    );
    const orphans = tasks
      .filter(
        (task) =>
          !task.heldForUser && (!task.originToolUseId || !present.has(task.originToolUseId)),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const task of orphans) {
      let match: string | undefined;
      for (const call of calls) {
        if (call.timestamp > task.createdAt + 1_000) break;
        if (!claimed.has(call.id)) match = call.id;
      }
      if (!match) continue;
      claimed.add(match);
      task.originToolUseId = match;
      try {
        this.db.setDelegatedTaskOrigin(task.id, match);
      } catch (err) {
        this.baseConfig.logger.warn(
          `[InstanceManager] Failed to re-anchor task ${task.id}: ${err}`,
        );
      }
    }
  }

  /** Broadcast a task's state as a relay-origin agent on its parent (card + sidecar). */
  private emitDelegatedTaskUpdate(task: DelegatedTaskRecord): void {
    this.syncChildTaskState(task);
    const parent = this.instances.get(task.parentInstanceId);
    if (!parent) return;
    const message: AgentUpdateMessage = {
      type: "agent_update",
      agent: agentInfoForTask(task, this.instances.get(task.childInstanceId)?.info),
      instanceId: parent.info.id,
    };
    this.mergeInstanceAgent(parent, message.agent);
    // History only once hydrated; an unhydrated parent replays it from the table.
    // No lastActivityAt bump: a child's progress must not revive a done parent.
    if (parent.hydrated) this.pushHistory(parent, message);
    this.emit("instance:agent_update", parent.info.id, message);
  }

  /**
   * Move a running task to a terminal state, once. `drop` records the result
   * without waking the parent (it asked, or it was put away).
   */
  private finishDelegatedTask(
    taskId: string,
    outcome: {
      status: "completed" | "failed" | "cancelled";
      result?: string;
      resultIsError?: boolean;
      statusDetail?: string;
      drop?: boolean;
    },
  ): DelegatedTaskRecord | undefined {
    const endedAt = Date.now();
    const waiters = this.delegatedTaskWaiters.get(taskId);
    // A live `wait` caller marks delivery itself; the wake is scheduled anyway
    // and finds nothing owed if it did. A held result is the user's to send
    // ("Send to chat"), so it counts as delivered now and never wakes anyone,
    // before or after a restart.
    const held = this.db.getDelegatedTask(taskId)?.heldForUser === true;
    const deliveredAt = outcome.drop || held ? endedAt : undefined;
    const changed = this.db.finishDelegatedTask(taskId, {
      status: outcome.status,
      result: outcome.result,
      resultIsError: outcome.resultIsError,
      statusDetail: outcome.statusDetail,
      endedAt,
      deliveredAt,
    });
    if (!changed) return undefined;
    const task = this.db.getDelegatedTask(taskId);
    if (!task) return undefined;
    this.emitDelegatedTaskUpdate(task);
    for (const resolve of waiters ?? []) resolve(task);
    if (deliveredAt === undefined) this.scheduleTaskWake(task.parentInstanceId);
    return task;
  }

  /**
   * Mirror a task's state onto its child chat (`delegation.taskStatus`) and
   * broadcast it, so the child's own page (tab strip) updates live without
   * the parent's history. A status broadcast never bumps `lastActivityAt`.
   */
  private syncChildTaskState(task: DelegatedTaskRecord): void {
    const child = this.instances.get(task.childInstanceId);
    const delegation = child?.info.delegation;
    if (!child || delegation?.taskId !== task.id) return;
    if (delegation.taskStatus === task.status && delegation.taskEndedAt === task.endedAt) return;
    const { taskEndedAt: _, ...rest } = delegation;
    child.info.delegation = {
      ...rest,
      taskStatus: task.status,
      ...(task.endedAt !== undefined ? { taskEndedAt: task.endedAt } : {}),
    };
    this.emitInstanceStatus(child);
  }

  /** `delegation` with its task's current state from the table. */
  private withDelegatedTaskState(
    delegation: ChatDelegation | undefined,
  ): ChatDelegation | undefined {
    if (!delegation) return undefined;
    const { taskStatus: _status, taskEndedAt: _ended, ...lineage } = delegation;
    let task: DelegatedTaskRecord | null = null;
    try {
      task = this.db.getDelegatedTask(delegation.taskId);
    } catch {
      // DB closed during shutdown
    }
    if (!task) return lineage;
    return {
      ...lineage,
      taskStatus: task.status,
      ...(task.endedAt !== undefined ? { taskEndedAt: task.endedAt } : {}),
    };
  }

  private withAutomationState(
    automation: ChatAutomation | undefined,
    fallbackCreatedAt?: number,
  ): ChatAutomation | undefined {
    if (!automation) return undefined;
    const lineage: ChatAutomation = {
      automationId: automation.automationId,
      runId: automation.runId,
      ...(typeof automation.surfacedAt === "number" ? { surfacedAt: automation.surfacedAt } : {}),
      ...(automation.humanInteracted ? { humanInteracted: true } : {}),
    };
    try {
      const run = this.db.getAutomationRun(automation.runId);
      const auto = this.db.getAutomation(automation.automationId, { includeArchived: true });
      if (!run) {
        // If 90-day run-history pruning removed the run row, fail visible so
        // previously surfaced/human-used Chats never vanish from the Inbox.
        return {
          ...lineage,
          ...(auto?.name ? { automationName: auto.name } : {}),
          surfacedAt: lineage.surfacedAt ?? fallbackCreatedAt ?? 1,
        };
      }
      const surfacedAt = typeof run.surfacedAt === "number" ? run.surfacedAt : lineage.surfacedAt;
      return {
        automationId: lineage.automationId,
        runId: lineage.runId,
        ...(auto?.name ? { automationName: auto.name } : {}),
        runStatus: run.status,
        ...(run.outcome !== undefined ? { outcome: run.outcome } : {}),
        ...(run.headline ? { headline: run.headline } : {}),
        ...(typeof surfacedAt === "number" ? { surfacedAt } : {}),
        ...(lineage.humanInteracted ? { humanInteracted: true } : {}),
      };
    } catch {
      return {
        ...lineage,
        surfacedAt: lineage.surfacedAt ?? fallbackCreatedAt ?? 1,
      };
    }
  }

  private withSummaryTaskState(info: InstanceInfo): InstanceInfo {
    if (info.delegation) info.delegation = this.withDelegatedTaskState(info.delegation);
    if (info.automation) {
      info.automation = this.withAutomationState(info.automation, info.createdAt);
    }
    return info;
  }

  // ===========================================================================
  // Automation execution contract
  // ===========================================================================

  setAutomationManager(
    manager: import("#core/automation-manager.js").AutomationManager | null,
  ): void {
    this._automationManager = manager;
  }

  get automationManager(): import("#core/automation-manager.js").AutomationManager | null {
    return this._automationManager;
  }

  setAutomationRuntimeHooks(
    hooks: {
      getPendingAdmissions: () => number;
      setHold: (hold: boolean) => void;
    } | null,
  ): void {
    this.automationPendingProvider = hooks?.getPendingAdmissions ?? null;
    this.automationHoldHandler = hooks?.setHold ?? null;
  }

  isAutomationTurnActive(
    instanceId: string,
  ): { runId: string; automationId: string; kind: AutomationKind } | null {
    return this.activeAutomationTurns.get(instanceId) ?? null;
  }

  /** Re-hydrate `info.automation` from DB, persist durable promotion, and broadcast status. */
  syncAutomationChatState(instanceId: string): void {
    const instance = this.instances.get(instanceId);
    if (!instance || !instance.info.automation) return;
    const prevSurfaced = instance.info.automation.surfacedAt;
    instance.info.automation = this.withAutomationState(
      instance.info.automation,
      instance.info.createdAt,
    );
    if (instance.info.automation?.surfacedAt !== prevSurfaced) {
      this.dbSave(instance);
    }
    this.emitInstanceStatus(instance);
  }

  /** Broadcast a lightweight invalidation when automations or runs change. */
  notifyAutomationsChanged(automationId?: string, runId?: string): void {
    this.emit("automations:changed", automationId, runId);
  }

  /** Emit a durable replayable card in `instanceId` announcing a created automation. */
  emitAutomationCreatedEvent(instanceId: string, reference: AutomationEventReference): void {
    const instance = this.instances.get(instanceId);
    if (!instance) return;
    const message: SystemEventMessage = {
      type: "system_event",
      event: "automation_created",
      instanceId,
      payload: { ...reference },
    };
    this.pushHistory(instance, message);
    this.db.insertSessionEvent(
      instanceId,
      Date.now(),
      "automation_created",
      JSON.stringify(reference),
    );
    this.emit("instance:system_event", instanceId, message);
  }

  /**
   * Authoritative fresh-chat execution for a standing Automation run.
   * Caller must have already validated account, project, checkout, and login.
   */
  async startAutomationFreshRun(params: {
    runId: string;
    automationId: string;
    automationName: string;
    accountId: string;
    projectId: string;
    workingDirectory: string;
    workstreamId?: string;
    provider?: ProviderKind;
    model?: string;
    modelOptions?: ProviderModelOptions;
    runtimeMode: ProviderRuntimeMode;
    name: string;
    promptText: string;
    /**
     * Called synchronously right after Chat creation and before async dispatch
     * (including git baseline capture). Return false to abort before sending.
     */
    onChatCreated: (chatId: string) => boolean;
  }): Promise<InstanceInfo> {
    if (typeof params.onChatCreated !== "function") {
      throw new Error("Execution contract violation: onChatCreated callback is required.");
    }
    if (!this.acceptingMessages) {
      throw new Error("Relay is restarting; retry after it reconnects");
    }
    const chat = this.createInstance({
      provider: params.provider,
      model: params.model,
      modelOptions: params.modelOptions,
      runtimeMode: params.runtimeMode,
      workingDirectory: params.workingDirectory,
      accountId: params.accountId,
      name: params.name,
      ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
      automation: {
        automationId: params.automationId,
        runId: params.runId,
        automationName: params.automationName,
        runStatus: "running",
      },
    });
    this.activeAutomationTurns.set(chat.id, {
      runId: params.runId,
      automationId: params.automationId,
      kind: "project",
    });
    if (!params.onChatCreated(chat.id)) {
      this.activeAutomationTurns.delete(chat.id);
      this.removeInstance(chat.id, { purge: true });
      throw new Error("Automation run was cancelled before dispatch.");
    }
    try {
      await this.enqueueInstanceMutation(chat.id, async (instance) => {
        if (!this.acceptingMessages) {
          throw new Error("Relay is restarting; retry after it reconnects");
        }
        const liveTurn = this.activeAutomationTurns.get(chat.id);
        if (!liveTurn || liveTurn.runId !== params.runId || liveTurn.cancelling) {
          throw new Error("Automation run was cancelled before dispatch.");
        }
        await this.dispatchUserMessageLocked(
          chat.id,
          instance,
          params.promptText,
          undefined,
          undefined,
          undefined,
          undefined,
          params.runId,
        );
      });
    } catch (err) {
      this.activeAutomationTurns.delete(chat.id);
      // Pre-send cancellation/failure: never leak a fresh Chat process slot that
      // never dispatched its first prompt (and thus may never receive a sessionId).
      this.disposeUntouchedAutomationChat(chat.id, params.runId);
      throw err;
    }
    return this.getInstance(chat.id) ?? chat;
  }

  /**
   * Authoritative one-shot follow-up dispatch into an existing chat.
   * Validates eligibility + process capacity, invokes `onBeforeSend` to durably
   * claim `running` BEFORE provider I/O, then dispatches under the per-chat lock.
   */
  async dispatchAutomationFollowup(params: {
    runId: string;
    automationId: string;
    targetInstanceId: string;
    accountId: string;
    projectId: string;
    authorizedModeCeiling: ProviderRuntimeMode;
    promptText: string;
    /** Atomically claim the queued run as `running` before provider I/O. */
    onBeforeSend: () => boolean;
  }): Promise<
    | { ok: true }
    | {
        ok: false;
        code:
          | "not_found"
          | "not_sendable"
          | "needs_input"
          | "busy"
          | "mode_escalation_denied"
          | "capacity"
          | "restarting"
          | "claim_failed";
        message: string;
        dispatched?: boolean;
      }
  > {
    if (typeof params.onBeforeSend !== "function") {
      throw new Error("Execution contract violation: onBeforeSend callback is required.");
    }
    if (!this.acceptingMessages) {
      return { ok: false, code: "restarting", message: "Relay is restarting." };
    }
    if (!this.instances.has(params.targetInstanceId)) {
      return { ok: false, code: "not_found", message: "Target chat no longer exists." };
    }
    return this.enqueueInstanceMutation(params.targetInstanceId, async (target) => {
      if (!this.acceptingMessages) {
        return { ok: false as const, code: "restarting" as const, message: "Relay is restarting." };
      }
      if (target.info.external) {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Target chat is an unmanaged external session.",
        };
      }
      if (target.info.aside || target.info.review || target.info.delegation) {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Scheduled follow-ups cannot target aside, review, or delegated chats.",
        };
      }
      if (
        this.normalizedAccountId(target.info) !== params.accountId ||
        target.info.projectId !== params.projectId
      ) {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Target chat no longer matches the automation's account or project.",
        };
      }
      if (!this.isChatWritable(target)) {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Target chat is read-only: its working directory no longer exists.",
        };
      }
      if (this.isChatDone(target)) {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Target chat is marked done.",
        };
      }
      if (target.info.pendingPermission || target.info.pendingTool || target.info.pendingPlan) {
        return {
          ok: false as const,
          code: "needs_input" as const,
          message: "Target chat is waiting on user input.",
        };
      }
      if (target.process?.isProcessing || target.pendingMessages?.length) {
        return {
          ok: false as const,
          code: "busy" as const,
          message: "Target chat is currently mid-turn.",
        };
      }
      const targetMode = target.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode;
      if (targetMode === "plan") {
        return {
          ok: false as const,
          code: "not_sendable" as const,
          message: "Target chat is currently in plan mode.",
        };
      }
      if (exceedsRuntimeModeCeiling(params.authorizedModeCeiling, targetMode)) {
        return {
          ok: false as const,
          code: "mode_escalation_denied" as const,
          message: `Target chat mode (${targetMode}) exceeds authorized ceiling (${params.authorizedModeCeiling}).`,
        };
      }
      // Check managed process capacity BEFORE durable claim when booting a stopped target.
      if (!target.process) {
        try {
          this.assertProcessCapacity();
        } catch (err) {
          if (err instanceof MaxProcessesError) {
            return {
              ok: false as const,
              code: "capacity" as const,
              message: "Relay is at its concurrent-chat limit.",
            };
          }
          throw err;
        }
      }
      // Durably claim `running` with `instanceId` BEFORE any provider I/O (at-most-once).
      if (!params.onBeforeSend()) {
        return {
          ok: false as const,
          code: "claim_failed" as const,
          message: "Follow-up run was already claimed or cancelled.",
        };
      }
      this.activeAutomationTurns.set(params.targetInstanceId, {
        runId: params.runId,
        automationId: params.automationId,
        kind: "followup",
      });
      try {
        await this.dispatchUserMessageLocked(
          params.targetInstanceId,
          target,
          params.promptText,
          undefined,
          undefined,
          undefined,
          undefined,
          params.runId,
        );
        return { ok: true as const };
      } catch (err) {
        this.activeAutomationTurns.delete(params.targetInstanceId);
        if (err instanceof MaxProcessesError) {
          return {
            ok: false as const,
            code: "capacity" as const,
            message: "Relay is at its concurrent-chat limit.",
          };
        }
        throw err;
      }
    });
  }

  /**
   * Cancel an automation-owned turn only if that exact `runId` still owns it.
   * Marks `cancelling` so MCP restrictions stay enforced until the turn
   * authoritatively terminates (turn-end / exit / stop).
   */
  async cancelAutomationTurn(instanceId: string, runId: string): Promise<boolean> {
    const active = this.activeAutomationTurns.get(instanceId);
    if (!active || active.runId !== runId) return false;
    active.cancelling = true;
    return this.enqueueInstanceMutation(instanceId, async (instance) => {
      const liveActive = this.activeAutomationTurns.get(instanceId);
      if (!liveActive || liveActive.runId !== runId) return false;
      liveActive.cancelling = true;
      if (instance.process && !instance.info.external) {
        instance.cancelledByUser = true;
        try {
          instance.process.interrupt();
        } catch {
          // best-effort
        }
      } else {
        this.completeActiveAutomationTurn(instance, { aborted: true });
      }
      return true;
    }).catch(() => false);
  }

  /**
   * Release an idle fresh project-automation run's provider process so slots
   * never leak. Never stops user follow-up chats or human-interacted runs.
   */
  releaseIdleAutomationProcess(instanceId: string, expectedRunId?: string): boolean {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.info.external || !instance.process) return false;
    if (!instance.info.automation) return false;
    if (expectedRunId && instance.info.automation.runId !== expectedRunId) return false;
    if (
      instance.process.isProcessing ||
      instance.info.pendingPermission ||
      instance.info.pendingTool ||
      instance.info.pendingPlan ||
      instance.pendingMessages?.length ||
      this.activeAutomationTurns.has(instanceId)
    ) {
      return false;
    }
    if (this.hasHumanMessageInChat(instanceId)) return false;
    if (!instance.sessionId) return false;
    return this.stopInstance(instanceId);
  }

  /**
   * Dispose of a newly created, untouched fresh-run Chat whose first provider
   * prompt was never dispatched (e.g. cancelled during git baseline capture).
   * Verifies run ownership, zero history, and no human interaction; never
   * applies to follow-up Chats.
   */
  disposeUntouchedAutomationChat(instanceId: string, expectedRunId: string): boolean {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.info.external) return false;
    if (!instance.info.automation || instance.info.automation.runId !== expectedRunId) return false;
    if (
      instance.info.automation.humanInteracted ||
      instance.history.length > 0 ||
      instance.process?.isProcessing
    ) {
      return false;
    }
    return this.removeInstance(instanceId, { purge: true, preSendCleanup: true });
  }

  /**
   * Whether a human has sent any message in this chat.
   * Uses persisted `humanInteracted` plus message authorship (`author.kind !== "agent"`).
   * For unhydrated restored quiet-run chats, requires an inspectable transcript
   * on disk and fails closed if the transcript is missing or unreadable.
   */
  hasHumanMessageInChat(instanceId: string): boolean {
    const instance = this.instances.get(instanceId);
    if (!instance) return false;
    if (instance.info.automation?.humanInteracted) return true;
    if (instance.info.transcriptMissing) return true;
    if (!instance.hydrated) {
      const transcriptPath =
        instance.jsonlPath ??
        instance.providerBinding?.transcriptPath ??
        instance.externalState?.jsonlPath;
      if (!transcriptPath || !existsSync(transcriptPath)) {
        return true; // Transcript unavailable — fail closed before destructive cleanup
      }
      try {
        this.hydrateInstance(instanceId, instance);
      } catch {
        return true; // fail closed if transcript cannot be inspected
      }
      if (!instance.hydrated || instance.info.transcriptMissing) return true;
    }
    return instance.history.some(
      (entry) =>
        entry.message.type === "user" &&
        !entry.message.internal &&
        entry.message.author?.kind !== "agent" &&
        parseRelayAgentMessage(entry.message.text) === null,
    );
  }

  /** Fail closed on DB errors so retention never deletes artifact-bearing chats. */
  hasChatArtifacts(instanceId: string): boolean {
    try {
      return this.db.listArtifactsByInstances([instanceId]).length > 0;
    } catch {
      return true;
    }
  }

  /** Whether this chat owns attached reviews, asides, or delegated children. */
  hasDependentChats(instanceId: string): boolean {
    const instance = this.instances.get(instanceId);
    if (!instance) return false;
    if (this.getAttachedReviewIds(instance.info).length > 0) return true;
    for (const candidate of this.instances.values()) {
      if (candidate.info.aside?.sourceInstanceId === instanceId) return true;
    }
    try {
      if (this.db.listDelegatedTasksForParent(instanceId).length > 0) return true;
    } catch {
      return true;
    }
    return false;
  }

  /** Check whether this chat's provider login is configured in `accountId`. */
  isProviderAvailableInAccount(provider: ProviderKind, accountId: string): boolean {
    if (!this.isProviderAvailable(provider)) return false;
    return this.accounts.resolveLogin(accountId, provider).available;
  }

  /** Validate whether `accountId` is a known account (default or stored). */
  hasAccount(accountId: string): boolean {
    if (accountId === DEFAULT_ACCOUNT_ID) return true;
    return this.accounts.list().some((account) => account.id === accountId);
  }

  private completeActiveAutomationTurn(
    instance: Instance,
    outcome: { aborted?: boolean; error?: string },
  ): void {
    const active = this.activeAutomationTurns.get(instance.info.id);
    if (!active) return;
    this.activeAutomationTurns.delete(instance.info.id);
    const lastText = lastAssistantText(instance.history);
    const aborted = Boolean(outcome.aborted || active.cancelling);
    const error = aborted ? undefined : (outcome.error ?? active.lastProviderError);
    this.emit("automation:turn_end", instance.info.id, active.runId, {
      aborted,
      ...(error ? { error } : {}),
      lastText,
    });
  }

  /**
   * This chat's own delegates that still hold its task open: still running,
   * or ended with a result a wake hasn't handed it yet (that wake starts the
   * turn whose end finishes the task).
   */
  private outstandingDelegates(chatId: string): { running: number; owed: number } {
    let running = 0;
    let owed = 0;
    for (const task of this.db.listDelegatedTasksForParent(chatId)) {
      // A user-started (held) task is the user's, not this chat's work: its
      // end never wakes the chat, so waiting on it would never finish.
      if (task.heldForUser) continue;
      if (task.status === "running") running++;
      else if (task.deliveredAt === undefined) owed++;
    }
    return { running, owed };
  }

  private hasOutstandingDelegates(chatId: string): boolean {
    const { running, owed } = this.outstandingDelegates(chatId);
    return running + owed > 0;
  }

  /**
   * A new turn in a child whose task already ended reopens it: the same row
   * goes back to running (result kept until the next end replaces it), and
   * that turn's end publishes a fresh result and wake. Cancelled tasks never
   * reopen, except held ones (see `SessionDB.reopenDelegatedTask`). Idempotent.
   */
  private reopenDelegatedTask(child: Instance): void {
    const taskId = child.info.delegation?.taskId;
    if (!taskId || !this.db.reopenDelegatedTask(taskId)) return;
    const task = this.db.getDelegatedTask(taskId);
    if (!task) return;
    this.emitDelegatedTaskUpdate(task);
    this.baseConfig.logger.info(
      `[InstanceManager] Delegated task ${taskId} reopened by a new turn in ${child.info.id}`,
    );
  }

  /**
   * Finish a waiting child's task once nothing holds it open any more: no
   * turn running or queued, no pending input, no outstanding delegates.
   * Covers a child that went idle waiting on its delegates when no wake will
   * start another turn (the wake was dropped, delivered by a wait, or the
   * child is done or errored). A turn end runs the same check itself.
   */
  private settleDelegatedChild(childId: string, dropped = 0): void {
    const child = this.instances.get(childId);
    const taskId = child?.info.delegation?.taskId;
    if (!child || !taskId) return;
    if (child.process?.isProcessing || child.pendingMessages?.length) return;
    if (child.info.status === "processing") return;
    if (this.db.getDelegatedTask(taskId)?.status !== "running") return;
    try {
      this.hydrateInstance(childId, child);
    } catch {
      // Unreadable transcript: the result is just missing.
    }
    this.onDelegatedChildTurnEnd(child, {
      exitError: child.info.status === "error" ? "the child chat stopped with an error" : undefined,
      settling: { dropped },
    });
  }

  /** A child chat's turn ended: publish its reply as the task result. */
  private onDelegatedChildTurnEnd(
    child: Instance,
    ending: {
      aborted?: boolean;
      exitError?: string;
      /** Set by `settleDelegatedChild`: no wake is coming; `dropped` results were discarded unread. */
      settling?: { dropped: number };
    },
  ): void {
    const taskId = child.info.delegation?.taskId;
    if (!taskId) return;
    if (this.db.getDelegatedTask(taskId)?.status !== "running") return;
    // Still waiting on the user (approval, question, plan): not finished yet.
    if (child.info.pendingPermission || child.info.pendingTool || child.info.pendingPlan) return;
    // A provider can report idle before the task was ever dispatched.
    if (!child.history.some((entry) => entry.message.type === "user")) return;
    // Its own delegates are part of the work: wait for them (an interrupt
    // ends it regardless). Their completion wake starts the turn whose end
    // finishes this task; an errored child gets no wake, so only running
    // delegates hold it.
    let unread = 0;
    if (!ending.aborted) {
      const { running, owed } = this.outstandingDelegates(child.info.id);
      // While settling, an owed result has no wake coming: it went unread.
      if (ending.settling) unread = ending.settling.dropped + owed;
      if (running > 0 || (owed > 0 && !ending.exitError && !ending.settling)) {
        const detail =
          running > 0
            ? `Waiting for ${running} delegated ${running === 1 ? "task" : "tasks"}`
            : "Reading delegated results";
        if (this.db.setDelegatedTaskDetail(taskId, detail)) {
          const task = this.db.getDelegatedTask(taskId);
          if (task) this.emitDelegatedTaskUpdate(task);
        }
        return;
      }
    }
    const result = lastAssistantText(child.history);
    if (ending.exitError) {
      this.finishDelegatedTask(taskId, {
        status: "failed",
        result,
        resultIsError: true,
        statusDetail: ending.exitError,
      });
    } else if (ending.aborted) {
      // The user interrupted the child itself: failed, so a later turn can
      // reopen it. Parent-side cancels are already `cancelled` by now.
      this.finishDelegatedTask(taskId, {
        status: "failed",
        result,
        statusDetail: "interrupted",
      });
    } else if (unread > 0) {
      // Parked waiting on its delegates, then never got their results: its
      // last reply ("waiting…") is not a result.
      this.finishDelegatedTask(taskId, {
        status: "failed",
        result,
        statusDetail: `Ended without reading ${unread} delegated ${unread === 1 ? "result" : "results"}`,
      });
    } else if (result) {
      this.finishDelegatedTask(taskId, { status: "completed", result });
    } else {
      this.finishDelegatedTask(taskId, {
        status: "failed",
        statusDetail: "the child chat ended its turn without a reply",
      });
    }
  }

  /**
   * Cancel every running task this chat delegated, depth first, without
   * waking it: it was stopped, put away, or deleted.
   */
  private cascadeDelegatedTasks(parentId: string, reason: string): void {
    this.dropQueuedTaskWake(parentId);
    for (const task of this.db.listDelegatedTasksForParent(parentId)) {
      if (task.status === "running") {
        // A reopened child is a conversation the user resumed, and a task the
        // user started (a review) isn't the parent's work: leave both be.
        if (task.firstEndedAt === undefined && !task.heldForUser) {
          this.cancelDelegatedTask(task.id, reason);
        }
      } else if (task.deliveredAt === undefined) {
        this.db.markDelegatedTasksDelivered([task.id], Date.now());
      }
    }
  }

  /** Stop a child chat through the normal path (which cascades to its own delegates). */
  private haltDelegatedChild(childId: string): void {
    const child = this.instances.get(childId);
    if (!child) return;
    if (this.stopInstance(childId)) return;
    // Not resumable yet (no session id): interrupt the turn instead.
    if (child.process?.isProcessing) {
      child.cancelledByUser = true;
      try {
        child.process.interrupt();
      } catch (err) {
        this.baseConfig.logger.warn(`[InstanceManager] Failed to interrupt ${childId}: ${err}`);
      }
    }
    this.cascadeDelegatedTasks(childId, "parent task cancelled");
  }

  private clearDelegationTimers(): void {
    if (this.taskRecoveryTimer) clearTimeout(this.taskRecoveryTimer);
    this.taskRecoveryTimer = null;
    for (const timer of this.taskWakeTimers.values()) clearTimeout(timer);
    this.taskWakeTimers.clear();
  }

  private scheduleTaskWake(parentId: string): void {
    // Coalesce near-simultaneous completions into one wake.
    if (this.taskWakeTimers.has(parentId)) return;
    const timer = setTimeout(() => {
      this.taskWakeTimers.delete(parentId);
      void this.deliverTaskWakes(parentId);
    }, TASK_WAKE_COALESCE_MS);
    timer.unref?.();
    this.taskWakeTimers.set(parentId, timer);
  }

  /**
   * Tell the parent which of its tasks ended: one message covering every
   * undelivered result, sent now when idle or queued behind its turn. A
   * still-queued earlier wake is replaced, never duplicated. Rows count as
   * delivered only once the message is dispatched, so a restart re-offers.
   */
  private async deliverTaskWakes(parentId: string): Promise<void> {
    if (this.shuttingDown || !this.instances.has(parentId)) return;
    const deliver = async (parent: Instance): Promise<number> => {
      const pending = this.db
        .listDelegatedTasksForParent(parentId)
        .filter((task) => task.status !== "running" && task.deliveredAt === undefined);
      if (pending.length === 0) return 0;
      if (this.isChatDone(parent) || !this.isChatWritable(parent)) {
        // Record, don't revive: opening the parent shows the finished cards.
        this.db.markDelegatedTaskEndsDelivered(taskWakeEnds(pending), Date.now());
        return pending.length;
      }
      // The parent is waiting on the user (plan review, approval, question):
      // a message now would answer for them — dispatching into a pending plan
      // approves it. The parent's next turn end re-offers the wake.
      if (
        !parent.process?.isProcessing &&
        (parent.info.pendingPlan || parent.info.pendingPermission || parent.info.pendingTool)
      ) {
        return 0;
      }
      // An errored parent's transport may be dead; its next turn end re-offers.
      if (parent.info.status === "error") return 0;
      this.dropQueuedTaskWakeLocked(parentId, parent);
      const text = buildTaskWakeMessage(pending);
      const ends = taskWakeEnds(pending);
      if (parent.process?.isProcessing) {
        const queuedId = this.queueUserMessageLocked(parentId, parent, text);
        this.queuedTaskWakes.set(parentId, { queuedId, ends });
        return 0;
      }
      // Dispatch rebuilds the text from current rows and marks what it sent.
      this.directTaskWakes.set(parentId, ends);
      try {
        await this.dispatchUserMessageLocked(parentId, parent, text);
      } finally {
        this.directTaskWakes.delete(parentId);
      }
      this.taskWakeFailures.delete(parentId);
      return 0;
    };
    await this.enqueueInstanceMutation(parentId, async (parent) => {
      const dropped = await deliver(parent);
      // When nothing was dispatched (dropped, already handed over by a wait,
      // or the chat can't take it now), a delegated child that went idle
      // waiting on these results may be finished.
      this.settleDelegatedChild(parentId, dropped);
    }).catch((err) => {
      const failures = (this.taskWakeFailures.get(parentId) ?? 0) + 1;
      this.baseConfig.logger.warn(
        `[InstanceManager] Task wake for ${parentId} failed (attempt ${failures}): ${err}`,
      );
      if (failures < TASK_WAKE_MAX_ATTEMPTS) {
        this.taskWakeFailures.set(parentId, failures);
        setTimeout(() => this.scheduleTaskWake(parentId), failures * 5_000).unref?.();
        return;
      }
      // Give up: the results stay on the cards and in task_status.
      this.taskWakeFailures.delete(parentId);
      let dropped = 0;
      try {
        const owed = this.db
          .listDelegatedTasksForParent(parentId)
          .filter((task) => task.status !== "running" && task.deliveredAt === undefined);
        this.db.markDelegatedTaskEndsDelivered(taskWakeEnds(owed), Date.now());
        dropped = owed.length;
      } catch {
        // DB closed during shutdown
      }
      void this.enqueueInstanceMutation(parentId, () =>
        this.settleDelegatedChild(parentId, dropped),
      ).catch(() => {});
    });
  }

  /** Re-offer results a parent is still owed (e.g. after its pending input cleared). */
  private offerOwedTaskWakes(parentId: string): void {
    try {
      const owed = this.db
        .listDelegatedTasksForParent(parentId)
        .some((task) => task.status !== "running" && task.deliveredAt === undefined);
      if (owed) this.scheduleTaskWake(parentId);
    } catch {
      // DB closed during shutdown
    }
  }

  /**
   * At turn end, a wake at the head of the queue is never drained directly:
   * the turn may have just left the parent waiting on the user (a plan to
   * review — Claude's is only detected in the idle branch), and dispatching
   * would answer for them. It goes back through `deliverTaskWakes`, which
   * checks.
   */
  private deferQueuedTaskWake(parentId: string, parent: Instance): void {
    const queued = this.queuedTaskWakes.get(parentId);
    // "Send now" on the wake is the user choosing it: let it go through.
    if (parent.sendNowQueuedId && parent.sendNowQueuedId === queued?.queuedId) return;
    if (queued && parent.pendingMessages?.[0]?.id === queued.queuedId) {
      this.dropQueuedTaskWakeLocked(parentId, parent);
      this.scheduleTaskWake(parentId);
    }
  }

  /** A queued wake left the queue without reaching the provider. */
  private forgetQueuedTaskWake(
    parentId: string,
    removedIds: readonly string[],
    disposition: "reoffer" | "dismissed",
  ): void {
    const queued = this.queuedTaskWakes.get(parentId);
    if (!queued || !removedIds.includes(queued.queuedId)) return;
    this.queuedTaskWakes.delete(parentId);
    if (disposition === "dismissed") {
      this.db.markDelegatedTaskEndsDelivered(queued.ends, Date.now());
    } else {
      this.scheduleTaskWake(parentId);
    }
  }

  /**
   * The wake this dispatch carries, if any: a queued wake leaving the queue
   * (normal drain, "Send now", interrupt-to-send) or `deliverTaskWakes`'s
   * direct one. Claimed once.
   */
  private claimTaskWakeForDispatch(
    parentId: string,
    dequeuedIds: readonly string[] | undefined,
  ): TaskWakeEnd[] | undefined {
    const queued = this.queuedTaskWakes.get(parentId);
    if (queued && dequeuedIds?.includes(queued.queuedId)) {
      this.queuedTaskWakes.delete(parentId);
      return queued.ends;
    }
    const direct = this.directTaskWakes.get(parentId);
    this.directTaskWakes.delete(parentId);
    return direct;
  }

  /**
   * Rebuild a wake from current rows at the moment it is sent: a task that
   * reopened since reads as running again (no stale result), one that ended
   * again carries its fresh result, one a wait already delivered is left out,
   * and any other owed result rides along. `ends` is what the message reports.
   */
  private freshTaskWake(
    parentId: string,
    claimed: readonly TaskWakeEnd[],
  ): { text: string; ends: TaskWakeEnd[] } {
    const owed = this.db
      .listDelegatedTasksForParent(parentId)
      .filter((task) => task.status !== "running" && task.deliveredAt === undefined);
    const ids = new Set([...claimed.map((end) => end.id), ...owed.map((task) => task.id)]);
    const tasks: DelegatedTaskRecord[] = [];
    for (const id of ids) {
      const task = this.db.getDelegatedTask(id);
      if (!task) continue;
      if (task.status === "running") tasks.push({ ...task, result: undefined });
      else if (task.deliveredAt === undefined) tasks.push(task);
    }
    return {
      text: buildTaskWakeMessage(tasks),
      ends: taskWakeEnds(tasks.filter((task) => task.status !== "running")),
    };
  }

  private dropQueuedTaskWake(parentId: string): void {
    const parent = this.instances.get(parentId);
    if (parent) this.dropQueuedTaskWakeLocked(parentId, parent);
    const timer = this.taskWakeTimers.get(parentId);
    if (timer) {
      clearTimeout(timer);
      this.taskWakeTimers.delete(parentId);
    }
  }

  private dropQueuedTaskWakeLocked(parentId: string, parent: Instance): void {
    const queued = this.queuedTaskWakes.get(parentId);
    if (!queued) return;
    this.queuedTaskWakes.delete(parentId);
    const index = parent.pendingMessages?.findIndex((m) => m.id === queued.queuedId) ?? -1;
    if (index === -1 || !parent.pendingMessages) return;
    parent.pendingMessages.splice(index, 1);
    if (parent.pendingMessages.length === 0) parent.pendingMessages = undefined;
    parent.info.queuedMessageCount = parent.pendingMessages?.length || undefined;
    this.emit("instance:queued_removed", parentId, {
      type: "queued_removed",
      instanceId: parentId,
      queuedId: queued.queuedId,
    });
    this.emitInstanceStatus(parent);
  }

  /**
   * After a restart: fail tasks whose child is gone, and re-offer results
   * that ended but never reached their parent.
   */
  private recoverDelegatedTasks(): void {
    for (const task of this.db.listRunningDelegatedTasks()) {
      const child = this.instances.get(task.childInstanceId);
      if (!child) {
        this.finishDelegatedTask(task.id, {
          status: "failed",
          statusDetail: "the child chat no longer exists",
        });
      } else if (
        !child.process &&
        !this.restartContinuedIds.has(task.childInstanceId) &&
        !this.hasOutstandingDelegates(task.childInstanceId)
      ) {
        // Not mid-turn at shutdown (e.g. waiting on input, which isn't
        // persisted), so nothing will end its turn: tell the parent. A child
        // waiting on its own delegates is left alone: their end (failed here
        // too if they can't continue) wakes it, and that turn finishes it.
        this.finishDelegatedTask(task.id, {
          status: "failed",
          statusDetail: "interrupted by a Relay restart; the child chat can be resumed",
        });
      }
    }
    this.restartContinuedIds.clear();
    const parents = new Set(this.db.listUndeliveredDelegatedTasks().map((t) => t.parentInstanceId));
    for (const parentId of parents) this.scheduleTaskWake(parentId);
  }

  /** Parent history entries for its tasks, rebuilt from the table (transcripts never hold them). */
  private delegatedTaskHistoryEntries(parentId: string, history: HistoryEntry[]): HistoryEntry[] {
    let tasks: DelegatedTaskRecord[];
    try {
      tasks = this.db.listDelegatedTasksForParent(parentId);
    } catch {
      return [];
    }
    this.reanchorDelegatedTasks(tasks, history);
    return tasks.map((task) => ({
      timestamp: task.createdAt,
      message: {
        type: "agent_update",
        agent: agentInfoForTask(task, this.instances.get(task.childInstanceId)?.info),
        instanceId: parentId,
      } satisfies AgentUpdateMessage,
    }));
  }

  private isChatDone(instance: Instance): boolean {
    const doneAt = instance.info.doneAt;
    if (doneAt === undefined) return false;
    const recency = Math.max(
      instance.info.lastMessage?.timestamp ?? 0,
      instance.info.lastActivityAt ?? 0,
    );
    return recency <= doneAt;
  }

  private buildBootstrapContext(
    project: Project | undefined,
    options?: {
      workingDirectory?: string;
      includeProjectInstructions?: boolean;
      includeTaskContext?: boolean;
      /** Tells a delegated child chat that it is one (see `buildDelegatedChildNote`). */
      delegatedChildNote?: string;
    },
  ): ProviderSessionBootstrap | undefined {
    const customInstructionBlocks = this.getProjectCustomInstructionBlocks(
      project,
      options?.includeProjectInstructions ?? true,
    );
    const relayInstructionBlocks: ProviderContextBlock[] = [];
    const includeTaskContext = options?.includeTaskContext ?? true;

    if (options?.delegatedChildNote) {
      relayInstructionBlocks.push({
        key: "relay-delegated-child",
        kind: DELEGATED_CHILD_BLOCK_KIND,
        title: "Delegated task",
        source: "Relay",
        text: options.delegatedChildNote,
      });
    }

    return buildSessionBootstrapContext({
      customInstructionBlocks,
      relayInstructionBlocks,
      includeTaskContext:
        project && includeTaskContext
          ? hasTasks(options?.workingDirectory ?? project.directory)
          : false,
    });
  }

  private getProjectCustomInstructionBlocks(
    project: Project | undefined,
    includeProjectInstructions = true,
  ): ProviderContextBlock[] {
    if (!project || !includeProjectInstructions) return [];

    const blocks: ProviderContextBlock[] = [];
    const globalCustomInstructions = this.db.getGlobalSettings().custom_instructions?.trim();
    if (globalCustomInstructions) {
      blocks.push({
        key: "global-custom-instructions",
        kind: CUSTOM_INSTRUCTIONS_BLOCK_KIND,
        title: "Global custom instructions",
        source: "Global settings",
        text: globalCustomInstructions,
      });
    }

    if (project.customInstructions?.trim()) {
      blocks.push({
        key: "project-custom-instructions",
        kind: CUSTOM_INSTRUCTIONS_BLOCK_KIND,
        title: "Project custom instructions",
        source: "Project settings",
        text: project.customInstructions.trim(),
      });
    }

    const instructionsPath = join(project.directory, ".relay", "instructions.md");
    try {
      if (existsSync(instructionsPath)) {
        const fileInstructions = readFileSync(instructionsPath, "utf8").trim();
        if (fileInstructions) {
          blocks.push({
            key: "relay-instructions-md",
            kind: CUSTOM_INSTRUCTIONS_BLOCK_KIND,
            title: "Project instructions file",
            source: ".relay/instructions.md",
            text: fileInstructions,
          });
        }
      }
    } catch {
      // Non-critical — skip if file can't be read.
    }

    return blocks;
  }

  /**
   * Check if a provider session is a Claude SDK session (exposes sessionId eagerly).
   */
  private isSdkSession(proc: ProviderSession): proc is ClaudeSdkSession & ProviderSession {
    return proc.provider === "claude" && "sessionId" in proc;
  }

  /**
   * The directory a chat's provider runs in. Never rewritten: a chat whose
   * directory is gone (a removed worktree) is read-only, not moved into
   * another checkout — see `assertChatWritable`.
   */
  private runnableCwd(instance: Instance): string {
    return instance.actualCwd || instance.info.workingDirectory;
  }

  private isChatWritable(instance: Instance): boolean {
    return existsSync(this.runnableCwd(instance));
  }

  /** Refuse to send to, resume, or boot a chat whose working directory is gone. */
  private assertChatWritable(instance: Instance): void {
    if (!this.isChatWritable(instance)) {
      throw new ChatReadOnlyError(this.runnableCwd(instance));
    }
  }

  /** One warning per missing worktree path, not one per restored chat. */
  private warnMissingWorktree(worktreePath: string): void {
    if (this.warnedMissingWorktrees.has(worktreePath)) return;
    this.warnedMissingWorktrees.add(worktreePath);
    this.baseConfig.logger.warn(
      `[InstanceManager] Worktree ${worktreePath} no longer exists; its chats are read-only`,
    );
  }

  // ===========================================================================
  // Managed instances (read-write, spawned by relay)
  // ===========================================================================

  /**
   * Effective concurrent-process cap, resolved live from the global setting and
   * falling back to the server default (MAX_PROCESSES env / config). Reading it
   * per-create means changes apply immediately, no restart. Also keeps the
   * process listener ceiling in sync so a raised cap doesn't trip Node's
   * max-listeners warning (mirrors bin.ts's `setMaxListeners(max + 20)`).
   */
  private resolveMaxProcesses(): number {
    const configured = this.db.getGlobalSettings().max_processes;
    const max =
      typeof configured === "number" && configured > 0 ? configured : this.baseConfig.maxProcesses;
    if (process.getMaxListeners() < max + 20) {
      process.setMaxListeners(max + 20);
    }
    return max;
  }

  /**
   * Fork a chat into a read-only aside ("btw") thread: same provider, model,
   * account and working directory, its provider session forked at the end of
   * the source's last completed turn. The source chat is never touched.
   */
  createAside(sourceId: string): InstanceInfo {
    const source = this.instances.get(sourceId);
    if (!source) throw new AsideUnavailableError("Chat not found");
    if (source.info.aside) throw new AsideUnavailableError("An aside can't have its own aside");
    const provider = source.info.provider;
    if (!getProviderCapabilities(provider).supportsAside) {
      throw new AsideUnavailableError(
        `${getProviderDisplayName(provider)} chats don't support asides`,
      );
    }
    const forkFrom = this.asideForkPoint(source);
    if (!forkFrom) {
      throw new AsideUnavailableError("Nothing to fork yet — wait for the first reply");
    }
    const sessionId = forkFrom.sessionId;
    // Opening a new aside discards earlier ones that were never used, so
    // opening and abandoning the composer doesn't pile up empty asides.
    for (const [candidateId, candidate] of Array.from(this.instances)) {
      if (candidate.info.aside?.sourceInstanceId === sourceId && this.isUnusedAside(candidate)) {
        this.removeInstance(candidateId);
      }
    }
    const forkedAt = Date.now();
    return this.createInstance({
      provider,
      workingDirectory: source.info.workingDirectory,
      accountId: source.info.accountId,
      model: source.info.preferredModel ?? source.lastTurnModel,
      modelOptions: source.info.modelOptions,
      runtimeMode: "approval-required",
      // No parentSessionId: that marks plan continuations, and `aside` already
      // records the source.
      forkFrom,
      aside: {
        sourceInstanceId: source.info.id,
        sourceSessionId: sessionId,
        sourceName: source.info.name,
        forkedAt,
      },
    });
  }

  /**
   * Where to fork `source` now: its provider session, cut at the end of the
   * last completed turn when it is mid-turn (an aside never sees half a turn).
   * Idle (or unknown), fork everything on disk.
   */
  private asideForkPoint(source: Instance): { sessionId: string; cursor?: string } | null {
    const sessionId =
      source.sessionId ??
      source.info.sessionId ??
      source.providerBinding?.providerSessionId ??
      source.process?.getRuntimeBinding().providerSessionId;
    if (!sessionId) return null;
    const processing = source.info.status === "processing" || !!source.process?.isProcessing;
    const cursor = processing ? source.process?.getForkCursor?.() : undefined;
    return { sessionId, cursor };
  }

  /** An aside that was opened but never sent anything (no session of its own). */
  private isUnusedAside(instance: Instance): boolean {
    return (
      !!instance.info.aside &&
      !instance.sessionId &&
      !instance.info.sessionId &&
      !instance.history.some((entry) => entry.message.type === "user")
    );
  }

  /**
   * An aside is created when its composer opens, but the source keeps moving
   * while you type — so its first message re-forks from the source as it is
   * now, replacing the unused session.
   */
  private reforkAsideForFirstMessage(id: string, instance: Instance): void {
    const sourceId = instance.info.aside?.sourceInstanceId;
    const source = sourceId ? this.instances.get(sourceId) : undefined;
    const forkFrom = source ? this.asideForkPoint(source) : null;
    if (!forkFrom || !instance.info.aside) return;
    const previous = instance.process;
    const proc = this.createProviderSession(
      {
        ...this.baseConfig,
        workingDirectory: instance.actualCwd || instance.info.workingDirectory,
        defaultRuntimeMode: instance.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
      },
      {
        provider: instance.info.provider,
        model: instance.info.preferredModel,
        runtimeMode: instance.info.runtimeMode,
        modelOptions: instance.info.modelOptions,
        bootstrapContext: instance.info.sessionContext?.bootstrap,
        configDir: instance.info.configDir,
        forkFrom,
        readOnly: true,
      },
    );
    // Swap before closing: event handlers ignore a process that isn't current.
    instance.process = proc;
    instance.providerBinding = mergeProviderBinding(
      instance.providerBinding,
      proc.getRuntimeBinding(),
    );
    instance.info.aside = {
      ...instance.info.aside,
      sourceSessionId: forkFrom.sessionId,
      sourceName: source?.info.name ?? instance.info.aside.sourceName,
      forkedAt: Date.now(),
    };
    this.wireProcessEvents(id, proc);
    this.captureSessionId(id, instance, proc);
    void previous?.close();
  }

  /** History an aside shows: its own turns, not the conversation it forked. */
  private ownHistory(instance: Instance, history: HistoryEntry[]): HistoryEntry[] {
    const forkedAt = instance.info.aside?.forkedAt;
    if (forkedAt === undefined) return history;
    return history.filter((entry) => entry.timestamp >= forkedAt);
  }

  createInstance(options?: {
    provider?: ProviderKind;
    name?: string;
    workingDirectory?: string;
    runtimeMode?: ProviderRuntimeMode;
    resumeSessionId?: string;
    model?: string;
    modelOptions?: ProviderModelOptions;
    parentSessionId?: string;
    review?: import("#core/types.js").ReviewSessionInfo;
    /** Aside metadata + fork source (set only by `createAside`). */
    aside?: AsideSessionInfo;
    forkFrom?: { sessionId: string; cursor?: string };
    /** Account the chat is created in (`Account.id`); absent/unknown = the default account. */
    accountId?: string;
    /** Set when another chat delegates this one (`delegate_task`). */
    delegation?: ChatDelegation;
    /** Set when this chat was created by an Automation run. */
    automation?: ChatAutomation;
    /** Start the chat inside this Workstream (ignored when it doesn't exist). */
    workstreamId?: string;
  }): InstanceInfo {
    if (!this.acceptingMessages) throw new Error("Relay is restarting; retry after it reconnects");
    this.assertProcessCapacity();

    const id = randomUUID();
    this.instanceCounter++;
    const workingDirectory = options?.workingDirectory || this.baseConfig.workingDirectory;
    const now = Date.now();

    const resumeId = options?.resumeSessionId;

    // Auto-register project early so we can apply project-level defaults
    const projectDirectory = normalizeProjectDirectory(workingDirectory);
    let project = this._projectManager.getProjectByDirectory(projectDirectory);
    if (!project) {
      try {
        project = this._projectManager.addProject(projectDirectory);
      } catch {
        // Directory may not exist (e.g. remote sessions) — skip project registration
      }
    }

    // Resolve provider and model: explicit options > project defaults > global defaults > system defaults
    const globalSettings = this.db.getGlobalSettings();
    // A defaulted provider must be one the account has a login for — a
    // provider with no login in an account is unavailable there.
    const provider: ProviderKind =
      options?.provider ??
      this.resolveDefaultProviderForAccount(options?.accountId, [
        project?.defaultProvider as ProviderKind | undefined,
        globalSettings.default_provider as ProviderKind | undefined,
      ]);

    // Parse per-provider defaults from global settings
    let providerDefaults: Record<string, ProviderDefaults> = {};
    if (globalSettings.provider_defaults_json) {
      try {
        providerDefaults = JSON.parse(globalSettings.provider_defaults_json);
      } catch {}
    }
    const perProvider = providerDefaults[provider];

    // Account binding — fixed for the chat's whole life, like the provider.
    // A resume follows its transcript: it must run under the login whose dir
    // the transcript lives in (and takes that login's account), whatever
    // account the caller asked for.
    // A fork reads the source transcript, so it binds to the same login.
    const transcriptRootSessionId = resumeId ?? options?.forkFrom?.sessionId;
    const transcriptRoot = transcriptRootSessionId
      ? this.findTranscriptRoot(provider, transcriptRootSessionId, workingDirectory)
      : undefined;
    const { accountId, configDir } =
      transcriptRoot !== undefined
        ? this.accountBindingForLogin(provider, transcriptRoot ?? undefined)
        : this.resolveCreateLogin(provider, options?.accountId);

    // Resolve model: explicit > project default > per-provider default.
    // `isExplicitModel` tracks whether this came from a user choice (vs. being
    // inferred). It drives `preferredModel` on InstanceInfo, which the UI reads
    // to show the "Default" label when no explicit model was selected.
    // The *effective* session model (used in createProviderSession below) falls
    // back to the catalog default so the SDK/binary doesn't silently override
    // with its own internal default (which may not match our catalog).
    let model = options?.model ?? project?.defaultModel ?? perProvider?.model;
    let isExplicitModel = !!model;

    if (model) {
      // Cross-provider mismatch guard: clear the model when the requested ID
      // belongs to a *different* provider's builtin catalog (e.g. a Claude
      // model ID got stored while this session is Codex). Unknown model IDs
      // pass through — they may be newly discovered models the binary
      // supports but we don't list in the hardcoded catalog.
      const belongsToOtherProvider = (Object.keys(BUILTIN_PROVIDER_MODELS) as ProviderKind[]).some(
        (kind) => kind !== provider && BUILTIN_PROVIDER_MODELS[kind].some((m) => m.id === model),
      );
      if (belongsToOtherProvider) {
        model = undefined;
        isExplicitModel = false;
      }
    }

    // Resolve runtime mode: explicit options > per-provider global default > base config
    const resolvedRuntimeMode: ProviderRuntimeMode =
      options?.runtimeMode ??
      (perProvider?.runtimeMode as ProviderRuntimeMode | undefined) ??
      this.baseConfig.defaultRuntimeMode;

    const instanceConfig: CoreConfig = {
      ...this.baseConfig,
      workingDirectory,
      defaultRuntimeMode: resolvedRuntimeMode,
    };

    // Build canonical modelOptions: explicit modelOptions wins, then per-provider defaults
    let modelOptions: ProviderModelOptions | undefined =
      options?.modelOptions ??
      (perProvider?.reasoningEffort
        ? { reasoningEffort: perProvider.reasoningEffort as ReasoningEffort }
        : undefined);

    // Apply per-provider fastMode default only if caller didn't explicitly set it
    if (perProvider?.fastMode != null && options?.modelOptions?.fastMode === undefined) {
      modelOptions = { ...modelOptions, fastMode: perProvider.fastMode };
    }

    // Effective session model: explicit choice, or a provider fallback as a stable seed.
    // Claude is the exception: when the SDK has reported model metadata, leaving
    // the model unset lets Claude Code use its own current default without Relay
    // pinning a stale catalog ID.
    // This is separate from `preferredModel` on InstanceInfo, which stays undefined
    // so the UI renders the "Default" label and the user can always override.
    const effectiveSessionModel =
      model ??
      (provider === "claude" && getSdkDiscoveredModels()?.length
        ? undefined
        : resolveProviderDefaultModelOption(
            provider,
            this.cachedDiscoveredModels(provider, configDir),
          )?.id);
    // An aside continues the source conversation, so like a resume it gets no
    // re-injected project context — the fork already carries it.
    // Membership first, so the session below starts with the Workstream's
    // folder and context.
    if (options?.workstreamId && !options.aside && !options.delegation) {
      const workstream = this.db.getWorkstream(options.workstreamId);
      if (workstream) this.db.setChatWorkstream(id, workstream.id, "started_inside", now);
    }
    const bootstrapContext =
      resumeId || options?.aside
        ? this.buildBootstrapContext(project, {
            workingDirectory,
            includeProjectInstructions: false,
            includeTaskContext: false,
          })
        : this.buildBootstrapContext(project, {
            workingDirectory,
            delegatedChildNote: options?.delegation
              ? this.delegatedChildNote(options.delegation)
              : undefined,
          });

    const proc = this.createProviderSession(instanceConfig, {
      provider,
      resumeSessionId: resumeId,
      model: effectiveSessionModel,
      runtimeMode: resolvedRuntimeMode,
      modelOptions,
      bootstrapContext,
      configDir,
      instanceId: id,
      forkFrom: options?.forkFrom,
      readOnly: !!options?.aside,
      workstreamOf: options?.delegation?.parentInstanceId,
    });
    // The session's own copy first: it also carries context added where the
    // session is created (the chat's Workstream).
    const deliveredBootstrap = proc.bootstrapContext ?? bootstrapContext;
    const initialBinding = proc.getRuntimeBinding();
    const providerBinding: ProviderRuntimeBinding = deliveredBootstrap
      ? {
          ...initialBinding,
          runtimePayload: {
            ...(initialBinding.runtimePayload ?? {}),
            sessionContext: { bootstrap: deliveredBootstrap },
          },
        }
      : initialBinding;
    if (options?.review) {
      providerBinding.runtimePayload = {
        ...(providerBinding.runtimePayload ?? {}),
        review: options.review,
      };
    }
    if (options?.delegation) {
      providerBinding.runtimePayload = {
        ...providerBinding.runtimePayload,
        delegation: options.delegation,
      };
    }
    if (options?.aside) {
      providerBinding.runtimePayload = {
        ...providerBinding.runtimePayload,
        aside: options.aside,
      };
    }
    if (options?.automation) {
      providerBinding.runtimePayload = {
        ...providerBinding.runtimePayload,
        automation: {
          automationId: options.automation.automationId,
          runId: options.automation.runId,
        },
      };
    }

    // Resolve name: explicit > title recorded in the transcript > auto-title from first message
    let name = options?.name || "";
    if (!name && resumeId) {
      const resumePath = this.resolveManagedTranscriptPath(provider, {
        sessionId: resumeId,
        workingDirectory,
        configDir,
      });
      const recorded = resumePath ? readRecordedTranscriptTitle(provider, resumePath) : null;
      if (recorded) name = sanitiseForTitle(recorded.title) || recorded.title;
    }
    if (!name) name = "New Session";

    const initialGitInfo = getGitInfo(workingDirectory) ?? undefined;
    const info: InstanceInfo = {
      id,
      provider,
      name,
      workingDirectory,
      status: "idle",
      createdAt: now,
      lastActivityAt: now,
      gitInfo: initialGitInfo,
      originalGitBranch: initialGitInfo?.branch,
      parentSessionId: options?.parentSessionId,
      preferredModel: isExplicitModel ? model : undefined,
      modelOptions,
      accountId,
      configDir,
      runtimeMode: resolvedRuntimeMode,
      projectId: project?.id,
      projectSlug: project?.slug,
      sessionContext: deliveredBootstrap ? { bootstrap: deliveredBootstrap } : undefined,
      review: options?.review,
      // The task row is inserted right after; it starts running.
      delegation: options?.delegation
        ? { ...options.delegation, taskStatus: "running" }
        : undefined,
      aside: options?.aside,
      automation: options?.automation,
    };

    const dirBasename = workingDirectory.split("/").pop() || "";
    const hasCustomName = !!(options?.name && options.name !== dirBasename);
    const instance: Instance = {
      info,
      process: proc,
      providerBinding,
      history: [],
      fileStateRevision: 0,
      autoTitle: !hasCustomName && !resumeId,
      hydrated: true,
      // An aside's fork already carries the source's injected context.
      taskContextInjected:
        !!options?.aside ||
        !!deliveredBootstrap?.blocks.some((b) => b.kind === TASK_CONTEXT_BLOCK_KIND),
      customInstructionsInjected:
        !!options?.aside ||
        !!deliveredBootstrap?.blocks.some((b) => b.kind === CUSTOM_INSTRUCTIONS_BLOCK_KIND),
    };
    this.instances.set(id, instance);

    this.wireProcessEvents(id, proc);

    if (resumeId) {
      // We already know the session ID — set it up directly instead of waiting for captureSessionId
      const transcriptPath = this.resolveManagedTranscriptPath(provider, {
        sessionId: resumeId,
        workingDirectory,
        configDir,
      });
      instance.sessionId = resumeId;
      instance.jsonlPath = transcriptPath;
      info.sessionId = resumeId;
      instance.providerBinding = {
        ...(instance.providerBinding ?? proc.getRuntimeBinding()),
        provider,
        providerSessionId: resumeId,
        resumeCursor: { sessionId: resumeId },
        transcriptPath,
        runtimeMode: resolvedRuntimeMode,
      };
      proc.setSessionId?.(resumeId);

      // Parse existing history so the UI shows the full conversation
      if (transcriptPath && existsSync(transcriptPath)) {
        const { history, tasks, files, stats } = this.parseProviderTranscript(
          provider,
          transcriptPath,
        );
        instance.history = history;
        if (tasks.size > 0) instance.tasks = tasks;
        if (files.size > 0) {
          instance.files = files;
          instance.fileStateRevision += 1;
          // Diff stats need git — enrich asynchronously (emits a status update).
          this.enrichGitDataAsync(id, instance).catch((err) => {
            this.baseConfig.logger.debug(
              `[InstanceManager] Git enrichment failed for ${id}: ${err}`,
            );
          });
        }
        if (hasSessionStats(stats)) info.stats = stats;

        // Start JSONL watcher
        try {
          instance.watchState = createWatchState(
            transcriptPath,
            statSync(transcriptPath).size,
            info.stats,
          );
          this.startWatching(id, instance);
        } catch {
          /* ignore */
        }
      }

      this.dbSave(instance);
      this.removeLiveExternalShadow(info.id, resumeId, transcriptPath);
    } else {
      this.dbSave(instance);
      this.captureSessionId(id, instance, proc);
    }

    this.baseConfig.logger.info(
      `[InstanceManager] Created instance "${name}" (${id})${resumeId ? ` resuming ${resumeId}` : ""}${configDir ? ` bound to config dir ${configDir}` : ""}`,
    );
    const result = { ...info };
    this.emit("instance:created", id, result);
    return result;
  }

  /** Record an instance's JSONL paths as dismissed so discovery ignores them. */
  private dismissJsonlPaths(instance: Instance): void {
    const now = Date.now();
    if (instance.jsonlPath) this.dismissedJsonlPaths.set(instance.jsonlPath, now);
    if (instance.providerBinding?.transcriptPath) {
      this.dismissedJsonlPaths.set(instance.providerBinding.transcriptPath, now);
    }
    if (instance.externalState?.jsonlPath) {
      this.dismissedJsonlPaths.set(instance.externalState.jsonlPath, now);
    }
  }

  /** Check if a JSONL path was recently dismissed (within 60 s). */
  private isJsonlDismissed(jsonlPath: string): boolean {
    const dismissedAt = this.dismissedJsonlPaths.get(jsonlPath);
    if (dismissedAt === undefined) return false;
    if (Date.now() - dismissedAt > 60_000) {
      this.dismissedJsonlPaths.delete(jsonlPath);
      return false;
    }
    return true;
  }

  private deleteInstanceTranscriptFiles(instance: Instance): void {
    const transcriptPaths = new Set<string>();
    const bindingTranscriptPath = instance.providerBinding?.transcriptPath;
    if (bindingTranscriptPath) transcriptPaths.add(bindingTranscriptPath);
    if (instance.jsonlPath) transcriptPaths.add(instance.jsonlPath);

    for (const transcriptPath of transcriptPaths) {
      if (!existsSync(transcriptPath)) continue;
      try {
        unlinkSync(transcriptPath);
      } catch (err) {
        this.baseConfig.logger.warn(
          `[InstanceManager] Failed to delete transcript ${transcriptPath}: ${err}`,
        );
      }
    }
  }

  removeInstance(id: string, options?: { purge?: boolean; preSendCleanup?: boolean }): boolean {
    const instance = this.instances.get(id);
    if (!instance) return false;
    const purge = options?.purge === true;

    // Legacy review chats go with their source (delegated reviews go below).
    const attachedReviewIds = this.getAttachedReviewIds(instance.info);
    for (const attachedReviewId of attachedReviewIds) {
      if (this.instances.has(attachedReviewId)) {
        this.removeInstance(attachedReviewId, purge ? { purge: true } : undefined);
      }
    }
    // Asides exist only for their source chat; they go with it.
    for (const [candidateId, candidate] of Array.from(this.instances)) {
      if (candidate.info.aside?.sourceInstanceId === id) {
        this.removeInstance(candidateId, purge ? { purge: true } : undefined);
      }
    }

    // Delegated children live and die with their parent (recursively). A
    // child deleted on its own ends its task; the parent keeps the record.
    this.cascadeDelegatedTasks(id, "the delegating chat was deleted");
    for (const task of this.db.listDelegatedTasksForParent(id)) {
      if (this.instances.has(task.childInstanceId)) {
        this.removeInstance(task.childInstanceId, purge ? { purge: true } : undefined);
      }
    }
    this.db.deleteDelegatedTasksForParent(id);
    this.dropQueuedTaskWake(id);
    const ownTask = instance.info.delegation?.taskId;
    if (ownTask) {
      this.finishDelegatedTask(ownTask, {
        status: "cancelled",
        statusDetail: "the child chat was deleted",
      });
    }

    if (instance.process) {
      instance.process.close();
    }

    // Stop JSONL watcher
    const watchInterval = this.watchIntervals.get(id);
    if (watchInterval) {
      clearInterval(watchInterval);
      this.watchIntervals.delete(id);
    }
    this.staleCounts.delete(id);
    this.fileStatsDebouncer.cancel(id);
    this.orchestrationCredentials.revoke(id);
    this.activeAutomationTurns.delete(id);

    instance.info.status = "stopped";

    // Track JSONL paths so external discovery doesn't immediately re-import
    // this session while the subprocess is still winding down.
    this.dismissJsonlPaths(instance);

    this.instances.delete(id);
    if (purge) {
      if (instance.sessionId) this.db.deleteBySessionId(instance.sessionId);
      this.db.deleteByInstanceId(instance.info.id);
      this.db.deleteManagedByInstanceId(instance.info.id);
      this.deleteInstanceTranscriptFiles(instance);
      rmSync(this.htmlRenderDir(instance.info.id), { recursive: true, force: true });
      this.artifacts.deleteChatArtifacts(instance.info.id);
    } else {
      if (instance.sessionId) this.db.archive(instance.sessionId);
      this.db.archiveManaged(instance.info.id);
    }

    // Deleting a chat never touches its checkout: Relay doesn't create
    // worktrees, so a chat's worktree is the user's (and may be shared with
    // other chats). Only "Merge to main" cleans one up (`mergeInstance`).

    this.baseConfig.logger.info(
      `[InstanceManager] ${purge ? "Purged" : "Removed"} instance "${instance.info.name}" (${id})`,
    );
    this.emit("automation:chat_removed", id, {
      purged: purge,
      ...(options?.preSendCleanup ? { preSendCleanup: true } : {}),
    });
    return true;
  }

  /**
   * Stop a managed session's process without removing the chat. This frees a
   * process slot (the cap counts `i.process && !external`) while keeping the
   * session in the sidebar and resumable: the next user message cold-boots it
   * again via bootManagedInstance (resume from sessionId).
   *
   * Returns false (no-op) when the instance is unknown, external, lacks a live
   * process, or has no resumable session id yet — a brand-new chat that has
   * never produced a session id cannot be revived, so stopping it would strand
   * it; such chats should be removed instead.
   */
  stopInstance(id: string): boolean {
    const instance = this.instances.get(id);
    if (!instance) return false;
    if (instance.info.external) return false;
    if (!instance.process) return false;
    // Must be resumable — bootManagedInstance needs a session id to revive.
    const resumable =
      instance.sessionId ?? instance.info.sessionId ?? instance.providerBinding?.providerSessionId;
    if (!resumable) return false;

    // Stopping a chat stops what it delegated, and a stopped child's task ends.
    // (Only a stop that stops something: a no-op stop must not cancel children.)
    this.completeActiveAutomationTurn(instance, { aborted: true });
    this.cascadeDelegatedTasks(id, "the delegating chat was stopped");
    const ownTask = instance.info.delegation?.taskId;
    if (ownTask) {
      this.finishDelegatedTask(ownTask, {
        status: "cancelled",
        result: lastAssistantText(instance.history),
        statusDetail: "stopped in the child chat",
      });
    }

    try {
      instance.process.close();
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to close process during stop: ${err}`);
    }
    // Drop the binding so the active-process count frees a slot.
    instance.process = null;
    // A stopped chat has no agent to act for; revive issues a fresh token.
    this.orchestrationCredentials.revoke(id);

    // Stop the JSONL watcher; it is re-established on revive.
    const watchInterval = this.watchIntervals.get(id);
    if (watchInterval) {
      clearInterval(watchInterval);
      this.watchIntervals.delete(id);
    }
    this.staleCounts.delete(id);
    void this.reconcileTurnWorktree(instance);

    this.setStatus(instance, "stopped");
    this.dbSave(instance);
    this.baseConfig.logger.info(
      `[InstanceManager] Stopped instance "${instance.info.name}" (${id})`,
    );
    return true;
  }

  /**
   * Merge a worktree instance's branch into the original directory's current branch,
   * then clean up the worktree and archive the instance.
   *
   * Throws if the instance has no worktree, the worktree is dirty, or the merge fails.
   */
  async mergeInstance(id: string): Promise<{ targetBranch: string }> {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Instance ${id} not found`);

    if (!instance.worktreePath || !instance.gitBranch || !instance.originalDirectory) {
      throw new Error("Instance does not have a worktree to merge");
    }
    this.assertChatWritable(instance);
    const { worktreePath, gitBranch } = instance;

    const repoRoot = getRepoRoot(instance.originalDirectory);
    if (!repoRoot) {
      throw new Error("Could not determine git repository root");
    }

    const targetBranch = await withRepoLock(repoRoot, async () => {
      // Auto-commit dirty worktrees — safe because worktrees are isolated Claude work
      if (await isWorktreeDirty(worktreePath)) {
        const commitMsg = instance.info.name || "Relay work";
        this.baseConfig.logger.info(
          `[InstanceManager] Auto-committing changes in worktree for "${commitMsg}"`,
        );
        const commitResult = await commitAll(worktreePath, commitMsg);
        if (!commitResult.success) {
          throw new Error(`Auto-commit failed: ${commitResult.error}`);
        }
      }

      const branch = (await getCurrentBranch(repoRoot)) || "unknown";
      const result = await mergeWorktreeBranch(repoRoot, gitBranch);
      if (!result.success) {
        throw new Error(`Merge failed: ${result.error}`);
      }
      return branch;
    });

    this.baseConfig.logger.info(
      `[InstanceManager] Merged branch ${instance.gitBranch} into ${targetBranch}`,
    );

    // Clean up: archive the chat, then remove its merged worktree — unless
    // another chat still works in it.
    this.removeInstance(id);
    this.emit("instance:removed", id);
    if (this.isWorktreeInUse(worktreePath)) {
      this.baseConfig.logger.info(
        `[InstanceManager] Kept worktree ${worktreePath}: another chat still uses it`,
      );
    } else {
      removeWorktree(repoRoot, worktreePath, gitBranch).then(
        () =>
          this.baseConfig.logger.info(
            `[InstanceManager] Removed worktree ${worktreePath} and branch ${gitBranch}`,
          ),
        (err) => this.baseConfig.logger.warn(`[InstanceManager] Failed to remove worktree: ${err}`),
      );
    }

    return { targetBranch };
  }

  /** True when any live chat's checkout is `worktreePath` or inside it. */
  private isWorktreeInUse(worktreePath: string): boolean {
    const canonical = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const root = canonical(worktreePath);
    for (const other of this.instances.values()) {
      const dirs = [other.worktreePath, other.actualCwd, other.info.workingDirectory];
      if (dirs.some((dir) => dir && isPathWithinWorkspace(root, canonical(dir)))) return true;
    }
    return false;
  }

  getSpinOffManager(): SpinOffManager {
    return this.spinOffManager;
  }

  getChangedFiles(instanceId: string): FileChange[] | null {
    const instance = this.instances.get(instanceId);
    if (!instance?.files || instance.files.size === 0) return null;
    return Array.from(instance.files.values());
  }

  private cloneInstanceInfo(info: InstanceInfo): InstanceInfo {
    return {
      ...info,
      lastMessage: info.lastMessage ? { ...info.lastMessage } : undefined,
      pendingPermission: info.pendingPermission
        ? {
            ...info.pendingPermission,
            questions: info.pendingPermission.questions?.map((question) => ({
              ...question,
              options: question.options?.map((option) => ({ ...option })) ?? question.options,
            })),
          }
        : undefined,
      providerStatus: info.providerStatus
        ? {
            ...info.providerStatus,
            slashCommands: info.providerStatus.slashCommands?.map((command) => ({
              ...command,
              input: command.input ? { ...command.input } : undefined,
            })),
            skills: info.providerStatus.skills?.map((skill) => ({ ...skill })),
            mcpServers: info.providerStatus.mcpServers?.map((server) => ({ ...server })),
            account: info.providerStatus.account
              ? {
                  ...info.providerStatus.account,
                  rateLimits: info.providerStatus.account.rateLimits?.map((limit) => ({
                    ...limit,
                  })),
                }
              : undefined,
            diff: info.providerStatus.diff ? { ...info.providerStatus.diff } : undefined,
            apps: info.providerStatus.apps ? [...info.providerStatus.apps] : undefined,
            notices: info.providerStatus.notices?.map((notice) => ({ ...notice })),
          }
        : undefined,
      stats: info.stats ? { ...info.stats } : undefined,
      gitInfo: info.gitInfo ? { ...info.gitInfo } : undefined,
      branchChanged: info.branchChanged ? { ...info.branchChanged } : undefined,
      modelOptions: info.modelOptions ? { ...info.modelOptions } : undefined,
      sessionContext: info.sessionContext
        ? {
            bootstrap: info.sessionContext.bootstrap
              ? {
                  ...info.sessionContext.bootstrap,
                  blocks: info.sessionContext.bootstrap.blocks.map((block) => ({ ...block })),
                }
              : undefined,
          }
        : undefined,
      review: info.review
        ? {
            ...info.review,
            filePaths: info.review.filePaths ? [...info.review.filePaths] : undefined,
          }
        : undefined,
    };
  }

  private deriveInstanceView(instance: Instance): InstanceInfo {
    return this.cloneInstanceInfo(instance.info);
  }

  private cloneProviderGlobalState(
    state: import("#core/types.js").ProviderGlobalState,
  ): import("#core/types.js").ProviderGlobalState {
    return {
      ...state,
      account: state.account
        ? {
            ...state.account,
            rateLimits: state.account.rateLimits?.map((limit) => ({ ...limit })),
          }
        : undefined,
      mcpServers: state.mcpServers?.map((server) => ({ ...server })),
      apps: state.apps ? [...state.apps] : undefined,
      notices: state.notices?.map((notice) => ({ ...notice })),
    };
  }

  listProviderGlobalState(): import("#core/types.js").ProviderGlobalState[] {
    return Array.from(this.providerGlobalState.values()).map((state) =>
      this.cloneProviderGlobalState(state),
    );
  }

  /** One account's global state (`configDir` absent = the default account), if known. */
  getProviderGlobalState(
    provider: ProviderKind,
    configDir?: string,
  ): import("#core/types.js").ProviderGlobalState | undefined {
    const state = this.providerGlobalState.get(
      providerStateKey(provider, this.scopeConfigDir(provider, configDir)),
    );
    return state ? this.cloneProviderGlobalState(state) : undefined;
  }

  /**
   * Hydrate one login's global state. `configDir` scopes it to a non-default
   * account's login for the provider (absent = the server's own). Concurrent
   * calls for the same key share one run; a fresh entry (< 5 min) is left
   * alone unless `force`.
   */
  async ensureProviderGlobalState(
    provider: ProviderKind,
    force = false,
    configDir?: string,
  ): Promise<void> {
    const scopedDir = this.scopeConfigDir(provider, configDir);
    const key = providerStateKey(provider, scopedDir);
    const existing = this.providerGlobalState.get(key);
    if (!force && existing && Date.now() - existing.updatedAt < 5 * 60_000) {
      return;
    }
    const inFlight = this.providerGlobalHydrationInFlight.get(key);
    if (inFlight) return inFlight;

    const run = (async () => {
      try {
        if (provider === "claude") {
          const dir = scopedDir ?? this.providerDirs.claude;
          // Plan/email/org come from the SDK account info cached for this
          // dir if available — the pre-warm fills the default account's at
          // boot, a session or identity probe fills another account's — so
          // the UI sees the plan without waiting for a managed session.
          const accountInfo = getSdkDiscoveredAccountInfo(dir);
          // An answer with no name falls back to the dir's identity probe,
          // which also consults the usage snapshot (see claude-sdk.ts). A
          // non-default account nobody has probed yet gets probed now; the
          // driver dedupes in-flight probes and honours its own TTL.
          const mapped = accountInfoToStatus(accountInfo);
          let identity = getProviderAccountIdentitySnapshot("claude", dir);
          if (scopedDir && identity.probeState === "unknown" && this._sdkQueryFn) {
            identity = await probeProviderAccountIdentity(
              "claude",
              dir,
              this.baseConfig.logger,
            ).catch(() => identity);
          }
          const accountPatch: import("#core/types.js").ProviderAccountStatus = {
            ...(mapped?.email || mapped?.label || mapped?.plan
              ? mapped
              : (identity.identity ?? mapped ?? {})),
          };

          // Rate limits: the last full get_usage reading for this dir (prewarm,
          // identity probe, a session, or the poller), when it is newer than
          // what the state already holds.
          const usage = getSdkDiscoveredUsage(dir);
          if (usage && usage.fetchedAt > (existing?.account?.rateLimitsFetchedAt ?? 0)) {
            accountPatch.rateLimits = usage.rateLimits;
            accountPatch.spendLimit = usage.spendLimit;
            accountPatch.rateLimitsFetchedAt = usage.fetchedAt;
          }

          if (Object.keys(accountPatch).length > 0) {
            this.updateProviderGlobalState("claude", { account: accountPatch }, scopedDir);
          }
          return;
        }
        if (provider !== "codex") return;
        const cwd =
          Array.from(this.instances.values()).find(
            (instance) => instance.info.provider === provider,
          )?.actualCwd ??
          Array.from(this.instances.values()).find(
            (instance) => instance.info.provider === provider,
          )?.info.workingDirectory ??
          this.baseConfig.workingDirectory ??
          process.cwd();
        const snapshot = await fetchCodexProviderGlobalStateSnapshot({
          cwd,
          logger: this.baseConfig.logger,
          // A non-default login reads its own CODEX_HOME.
          ...(scopedDir ? { codexHome: scopedDir } : {}),
        });
        this.updateProviderGlobalState(provider, snapshot, scopedDir);
      } catch (err) {
        this.baseConfig.logger.debug(
          `[InstanceManager] Failed to hydrate provider global state for ${key}: ${err}`,
        );
      } finally {
        this.providerGlobalHydrationInFlight.delete(key);
      }
    })();

    this.providerGlobalHydrationInFlight.set(key, run);
    return run;
  }

  // ===========================================================================
  // Rate-limit poller
  // ===========================================================================
  //
  // Plan limits change while no Relay chat runs (the terminal CLI, another
  // machine, a window rolling over), so they are read on a timer per login,
  // the way Usage-Meter does it: a full snapshot that replaces the stored
  // windows. Sessions and live events still update in between, and a fresh
  // reading from a session defers the next poll. Polling only runs while a
  // client is connected; nobody sees the numbers otherwise.

  private rateLimitPollRefs = 0;
  private rateLimitPollTimer: ReturnType<typeof setInterval> | null = null;
  private rateLimitPollState = new Map<
    string,
    { lastAttempt: number; failures: number; inFlight: boolean }
  >();

  /** Keep rate limits polled while the returned release hasn't been called (one per client). */
  retainRateLimitPolling(): () => void {
    this.rateLimitPollRefs++;
    if (!this.rateLimitPollTimer && !process.env.NODE_TEST_CONTEXT) {
      this.rateLimitPollTimer = setInterval(
        () => this.pollDueRateLimits(),
        RATE_LIMIT_POLL_TICK_MS,
      );
      this.rateLimitPollTimer.unref?.();
    }
    if (!process.env.NODE_TEST_CONTEXT) this.pollDueRateLimits();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.rateLimitPollRefs = Math.max(0, this.rateLimitPollRefs - 1);
      if (this.rateLimitPollRefs === 0 && this.rateLimitPollTimer) {
        clearInterval(this.rateLimitPollTimer);
        this.rateLimitPollTimer = null;
      }
    };
  }

  private stopRateLimitPolling(): void {
    if (this.rateLimitPollTimer) clearInterval(this.rateLimitPollTimer);
    this.rateLimitPollTimer = null;
    this.rateLimitPollRefs = 0;
  }

  /** Every login whose limits are polled: each provider's default plus account logins. */
  private rateLimitLogins(): Array<{ provider: ProviderKind; configDir: string | undefined }> {
    const logins: Array<{ provider: ProviderKind; configDir: string | undefined }> = [];
    if (this._sdkQueryFn) {
      logins.push({ provider: "claude", configDir: undefined });
      for (const dir of this.listAccountConfigDirs("claude")) {
        logins.push({ provider: "claude", configDir: dir });
      }
    }
    if (isCodexInstalled()) {
      logins.push({ provider: "codex", configDir: undefined });
      for (const dir of this.listAccountConfigDirs("codex")) {
        logins.push({ provider: "codex", configDir: dir });
      }
    }
    // Antigravity has no account logins yet: only the server's own home.
    if (isAntigravityInstalled()) logins.push({ provider: "antigravity", configDir: undefined });
    return logins;
  }

  private pollDueRateLimits(): void {
    if (this.shuttingDown) return;
    for (const { provider, configDir } of this.rateLimitLogins()) {
      void this.refreshRateLimits(provider, configDir);
    }
  }

  /**
   * Read one login's plan limits if due (or `force`), and publish them as a
   * full reading. A failure keeps the last reading (its `rateLimitsFetchedAt`
   * shows its age) and backs off.
   */
  async refreshRateLimits(
    provider: ProviderKind,
    configDir?: string,
    force = false,
  ): Promise<void> {
    const scopedDir = this.scopeConfigDir(provider, configDir);
    const key = providerStateKey(provider, scopedDir);
    const state = this.rateLimitPollState.get(key) ?? {
      lastAttempt: 0,
      failures: 0,
      inFlight: false,
    };
    this.rateLimitPollState.set(key, state);
    if (state.inFlight) return;
    const now = Date.now();
    const policy = RATE_LIMIT_POLL_POLICY[provider];
    if (!policy) return;
    if (!force) {
      const interval = rateLimitPollInterval(policy, state.failures);
      if (now - state.lastAttempt < interval) return;
      // A session (or another path) already published a fresh full reading.
      const fetchedAt = this.providerGlobalState.get(key)?.account?.rateLimitsFetchedAt ?? 0;
      if (now - fetchedAt < policy.success) return;
    }
    state.inFlight = true;
    state.lastAttempt = now;
    try {
      let account: import("#core/types.js").ProviderAccountStatus | undefined;
      if (provider === "claude") {
        const usage = await fetchClaudeUsage(
          scopedDir ?? this.providerDirs.claude,
          this.baseConfig.logger,
        );
        if (usage) {
          account = {
            rateLimits: usage.rateLimits,
            spendLimit: usage.spendLimit,
            rateLimitsFetchedAt: usage.fetchedAt,
          };
        }
      } else if (provider === "antigravity") {
        const rateLimits = await fetchAntigravityUsage({
          home: scopedDir ?? this.providerDirs.antigravity,
          logger: this.baseConfig.logger,
        });
        if (rateLimits) account = { rateLimits, rateLimitsFetchedAt: Date.now() };
      } else {
        const snapshot = await fetchCodexProviderGlobalStateSnapshot({
          cwd: this.baseConfig.workingDirectory ?? process.cwd(),
          logger: this.baseConfig.logger,
          rateLimitsOnly: true,
          ...(scopedDir ? { codexHome: scopedDir } : {}),
        });
        if (snapshot.account?.rateLimitsFetchedAt) account = snapshot.account;
      }
      if (!account) throw new Error("no rate-limit data");
      state.failures = 0;
      if (!this.shuttingDown) this.updateProviderGlobalState(provider, { account }, scopedDir);
    } catch (err) {
      state.failures++;
      this.baseConfig.logger.debug(
        `[InstanceManager] Rate-limit poll for ${key} failed (${state.failures}): ${err}`,
      );
    } finally {
      state.inFlight = false;
    }
  }

  /** Every non-default login of a provider whose global state should be hydrated alongside the default. */
  listAccountConfigDirs(provider: ProviderKind): string[] {
    return this.accounts
      .roots(provider)
      .map((dir) => this.scopeConfigDir(provider, dir))
      .filter((dir): dir is string => !!dir);
  }

  recordManagedMcpConfiguration(provider: ProviderKind, name: string, configDir?: string): void {
    const scopedDir = this.scopeConfigDir(provider, configDir);
    const existing =
      this.providerGlobalState.get(providerStateKey(provider, scopedDir))?.mcpServers ?? [];
    this.updateProviderGlobalState(
      provider,
      { mcpServers: overlayManagedMcpConfiguration(existing, provider, name) },
      scopedDir,
    );
  }

  /**
   * Merge a patch into one account's global state and broadcast it.
   * `configDir` is the account (already scoped by the caller or scoped here);
   * the default account's state never carries the field.
   */
  private updateProviderGlobalState(
    provider: import("#core/types.js").ProviderKind,
    patch: Partial<import("#core/types.js").ProviderGlobalState>,
    configDir?: string,
  ): void {
    const scopedDir = this.scopeConfigDir(provider, configDir);
    const key = providerStateKey(provider, scopedDir);
    const prev = this.providerGlobalState.get(key);
    const { configDir: _patchDir, ...patchFields } = patch;
    // A patch carrying `rateLimitsFetchedAt` is a complete reading and
    // replaces the windows; one without is a partial live update.
    const patchLimits = patch.account?.rateLimits;
    const nextRateLimits = !patchLimits
      ? prev?.account?.rateLimits?.map((limit) => ({ ...limit }))
      : patch.account?.rateLimitsFetchedAt
        ? (mergeRateLimits(prev?.account?.rateLimits, patchLimits) ?? [])
        : overlayRateLimits(prev?.account?.rateLimits, patchLimits);
    const next: import("#core/types.js").ProviderGlobalState = {
      provider,
      ...prev,
      ...patchFields,
      updatedAt: Date.now(),
      ...(scopedDir ? { configDir: scopedDir } : {}),
      account: patch.account
        ? {
            ...prev?.account,
            ...patch.account,
            rateLimits: nextRateLimits,
            rateLimitsFetchedAt:
              patch.account.rateLimitsFetchedAt ?? prev?.account?.rateLimitsFetchedAt,
          }
        : prev?.account
          ? {
              ...prev.account,
              rateLimits: prev.account.rateLimits?.map((limit) => ({ ...limit })),
            }
          : undefined,
      mcpServers: patch.mcpServers
        ? patch.mcpServers.map((server) => ({ ...server }))
        : prev?.mcpServers?.map((server) => ({ ...server })),
      apps: patch.apps ? [...patch.apps] : prev?.apps ? [...prev.apps] : undefined,
      notices: patch.notices
        ? patch.notices.map((notice) => ({ ...notice }))
        : prev?.notices?.map((notice) => ({ ...notice })),
    };
    this.providerGlobalState.set(key, next);
    this.emit("provider_global_state:updated", provider, this.cloneProviderGlobalState(next));

    // Debounced persistence: write all provider state to disk ~500 ms after the
    // last update so rapid consecutive updates collapse into a single write.
    if (this._persistStateTimeout !== null) {
      clearTimeout(this._persistStateTimeout);
    }
    this._persistStateTimeout = setTimeout(() => {
      this._persistStateTimeout = null;
      persistProviderState(
        this._providerStateFilePath,
        Array.from(this.providerGlobalState.values()),
      );
    }, 500);
  }

  private emitInstanceStatus(instance: Instance): void {
    if (this.shuttingDown) return;
    this.emit("instance:status", instance.info.id, this.deriveInstanceView(instance));
  }

  private isInstanceNotFoundError(err: unknown): boolean {
    return err instanceof Error && /Instance .* not found/.test(err.message);
  }

  private logQueuedMutationError(context: string, instanceId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (this.shuttingDown || this.isInstanceNotFoundError(err)) {
      this.baseConfig.logger.debug(
        `[InstanceManager] ${context} dropped for ${instanceId}: ${message}`,
      );
      return;
    }
    this.baseConfig.logger.error(
      `[InstanceManager] ${context} failed for ${instanceId}: ${message}`,
    );
  }

  private enqueueInstanceMutation<T>(
    instanceId: string,
    mutate: (instance: Instance) => T | Promise<T>,
  ): Promise<T> {
    const previous = this.instanceMutationChains.get(instanceId) ?? Promise.resolve();
    const run = previous
      .catch(() => {})
      .then(async () => {
        const instance = this.instances.get(instanceId);
        if (!instance) throw new Error(`Instance ${instanceId} not found`);
        return mutate(instance);
      });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.instanceMutationChains.set(instanceId, tail);
    return run.finally(() => {
      if (this.instanceMutationChains.get(instanceId) === tail) {
        this.instanceMutationChains.delete(instanceId);
      }
    });
  }

  private async flushInstanceMutations(): Promise<void> {
    await Promise.all(
      [...this.instanceMutationChains.values()].map((chain) => chain.catch(() => {})),
    );
  }

  /**
   * Snapshot of `project_id -> slug` for every registered project. Built fresh
   * on each call so callers always see the current state; the lookup is small
   * (one entry per project) so this is cheap to recompute per listing.
   */
  private projectSlugLookup(): Map<string, string> {
    return new Map(this._projectManager.listProjects().map((p) => [p.id, p.slug] as const));
  }

  listInstances(): InstanceInfo[] {
    if (this.shuttingDown || this.instances.size === 0) {
      return [];
    }
    const managedKeys = this.collectManagedSessionKeys();
    return Array.from(this.instances.values())
      .filter(
        (i) =>
          !!i.info.projectId &&
          !isManagedShadowInstance(this.toManagedShadowIdentity(i), managedKeys),
      )
      .map((i) => this.deriveInstanceView(i));
  }

  getInstance(id: string): InstanceInfo | undefined {
    const instance = this.instances.get(id);
    return instance ? this.deriveInstanceView(instance) : undefined;
  }

  getChatSummary(id: string): InstanceInfo | null {
    const live = this.instances.get(id);
    if (live) {
      return toChatSummaryInfo(this.deriveInstanceView(live));
    }

    const slugs = this.projectSlugLookup();

    const external = this.db.getByInstanceId(id);
    if (external) {
      return this.externalSummaryFromRow(external, slugs);
    }

    const managed = this.db.getManagedByInstanceId(id);
    if (managed) {
      return this.withSummaryTaskState(summaryFromManagedRow(managed, slugs, this.accounts));
    }

    return null;
  }

  listProjectChats(projectId: string): InstanceInfo[] {
    const chats = new Map<string, InstanceInfo>();
    const managedProviderSessionIds = new Set<string>();
    const managedTranscriptPaths = new Set<string>();
    const managedKeys = {
      providerSessionIds: managedProviderSessionIds,
      transcriptPaths: managedTranscriptPaths,
    };
    const managedRows = this.db.getManagedByProjectId(projectId);
    const slugs = this.projectSlugLookup();

    for (const instance of this.instances.values()) {
      if (instance.info.projectId !== projectId) {
        continue;
      }
      if (!instance.info.external) {
        const binding = instance.providerBinding ?? instance.process?.getRuntimeBinding();
        const providerSessionId =
          binding?.providerSessionId ?? instance.sessionId ?? instance.info.sessionId;
        const transcriptPath = binding?.transcriptPath ?? instance.jsonlPath;
        if (providerSessionId) managedProviderSessionIds.add(providerSessionId);
        if (transcriptPath) managedTranscriptPaths.add(transcriptPath);
      }
    }

    for (const row of managedRows) {
      if (row.provider_session_id) managedProviderSessionIds.add(row.provider_session_id);
      if (row.transcript_path) managedTranscriptPaths.add(row.transcript_path);
    }

    for (const instance of this.instances.values()) {
      if (instance.info.projectId !== projectId) {
        continue;
      }
      if (isManagedShadowInstance(this.toManagedShadowIdentity(instance), managedKeys)) {
        continue;
      }
      chats.set(instance.info.id, toChatSummaryInfo(this.deriveInstanceView(instance)));
    }

    for (const row of managedRows) {
      if (!chats.has(row.instance_id)) {
        chats.set(
          row.instance_id,
          this.withSummaryTaskState(summaryFromManagedRow(row, slugs, this.accounts)),
        );
      }
    }

    for (const row of this.db.getByProjectId(projectId)) {
      if (
        managedProviderSessionIds.has(row.session_id) ||
        managedTranscriptPaths.has(row.jsonl_path)
      ) {
        continue;
      }
      if (!chats.has(row.instance_id)) {
        chats.set(row.instance_id, this.externalSummaryFromRow(row, slugs));
      }
    }

    return sortChatsByLastActivity(Array.from(chats.values()));
  }

  async getWorkspaceEntries(id: string, query: string): Promise<WorkspaceEntry[] | null> {
    const instance = this.instances.get(id);
    if (!instance) return null;
    const root = instance.actualCwd || instance.info.workingDirectory;
    return searchWorkspaceEntries(root, query);
  }

  getAvailableProviders(): ProviderDescriptor[] {
    return listAvailableProviders(this.getProviderContext());
  }

  isProviderAvailable(provider: ProviderKind): boolean {
    return isProviderAvailable(provider, this.getProviderContext());
  }

  getProviderCapabilities(provider: ProviderKind) {
    return getProviderCapabilities(provider);
  }

  /**
   * Model list for a provider, optionally scoped to one account's config dir
   * (`configDir` absent or equal to the server's own = the default account,
   * exactly today's path).
   */
  async getProviderModels(
    provider: ProviderKind,
    configDir?: string,
  ): Promise<ProviderModelOption[]> {
    if (!this.isProviderAvailable(provider)) {
      throw new Error(`Provider '${provider}' is not available`);
    }
    return getProviderModels(
      provider,
      this.getProviderContext({ provider, configDir: this.scopeConfigDir(provider, configDir) }),
    );
  }

  /**
   * Where a chat's git status, diff and git actions run: the worktree the
   * agent moved itself into when it still exists, else its working directory.
   * The branch the UI shows comes from the same place (`gitInfo`), so the two
   * can't disagree.
   */
  getGitDirectory(id: string): string | null {
    const instance = this.instances.get(id);
    if (!instance) return null;
    const moved = instance.info.gitInfo?.directory;
    return moved && existsSync(moved) ? moved : this.runnableCwd(instance);
  }

  /**
   * The repo root the paths in `getInstanceDiff` are relative to, in every
   * spelling a chat's file paths can use: as the chat knows it (tool paths) and
   * canonical (git-detected paths). They differ under a symlink.
   */
  getInstanceDiffRoots(id: string): string[] {
    const dir = this.getGitDirectory(id);
    const root = dir ? getRepoRoot(dir) : null;
    if (!dir || !root) return [];
    try {
      return Array.from(new Set([resolve(dir, relative(realpathSync(dir), root)), root]));
    } catch {
      return [root];
    }
  }

  async getInstanceDiff(id: string, filePath?: string): Promise<string | null> {
    const instance = this.instances.get(id);
    if (!instance) return null;
    const cwd = this.getGitDirectory(id) ?? this.runnableCwd(instance);
    // A read-only chat's checkout is gone: there is nothing to diff.
    if (!existsSync(cwd)) return null;
    const origBranch = instance.originalDirectory
      ? ((await getCurrentBranch(instance.originalDirectory).catch(() => null)) ?? undefined)
      : undefined;
    const opts = {
      originalBranch: origBranch,
      sessionCreatedAt: instance.info.createdAt,
    };
    return filePath ? getFileDiff(cwd, filePath, opts) : getFullDiff(cwd, opts);
  }

  private async dispatchUserMessageLocked(
    id: string,
    instance: Instance,
    text: string,
    images?: string[],
    internal?: boolean,
    attachments?: string[],
    dequeuedIds?: string[],
    expectedAutomationRunId?: string,
  ): Promise<InstanceInfo | undefined> {
    this.hydrateInstance(id, instance);
    this.assertChatWritable(instance);

    if (!internal && this.isUnusedAside(instance)) {
      this.reforkAsideForFirstMessage(id, instance);
    }

    let resumed: InstanceInfo | undefined;
    if (instance.info.external) {
      resumed = await this.resumeInstanceLocked(id, instance);
    } else if (!instance.process) {
      this.bootManagedInstance(id, instance);
    } else if (instance.info.status === "stopped" && instance.sessionId) {
      resumed = this.reviveInstanceLocked(id, instance);
    }

    if (!instance.process) {
      throw new Error("Instance could not be started");
    }

    let shouldInjectTaskContext = false;
    let customInstructions: string | null = null;

    // A Relay agent note (task wake, chat_send) is never the user request the
    // first-turn wrappers frame — wrapping would hide its marker from replay.
    // The flags stay unset, so the chat's first human turn still gets them.
    const isTaskWake = parseRelayAgentMessage(text) !== null;
    if (!instance.taskContextInjected && !internal && !isTaskWake && instance.info.projectId) {
      instance.taskContextInjected = true;
      const taskProject = this._projectManager.getProject(instance.info.projectId);
      if (taskProject && hasTasks(this.runnableCwd(instance))) {
        shouldInjectTaskContext = true;
      }
    }

    if (!instance.customInstructionsInjected && !internal && !isTaskWake) {
      instance.customInstructionsInjected = true;
      const project = instance.info.projectId
        ? this._projectManager.getProject(instance.info.projectId)
        : undefined;
      const blocks = this.getProjectCustomInstructionBlocks(project);
      if (blocks.length > 0) {
        customInstructions = blocks.map((block) => block.text.trim()).join("\n\n");
      }
    }

    // An agent note never names the chat; its first human turn does.
    if (!internal && !isTaskWake && instance.info.automation) {
      if (!instance.info.automation.humanInteracted) {
        instance.info.automation = { ...instance.info.automation, humanInteracted: true };
        this.dbSave(instance);
      }
      this.emit("automation:human_message", id);
    }
    if (instance.autoTitle && !isTaskWake) {
      instance.info.name = generateTitle(text);
      instance.autoTitle = false;
    }

    let messageText = text;
    if (images && images.length > 0) {
      const markers = images.map((p) => `[Image: source: ${p}]`).join("\n");
      messageText = messageText ? `${messageText}\n${markers}` : markers;
    }
    if (attachments && attachments.length > 0) {
      const markers = attachments.map((p) => `[File: source: ${p}]`).join("\n");
      messageText = messageText ? `${messageText}\n${markers}` : markers;
    }

    const isCompactCommand =
      !internal && !images?.length && !attachments?.length && COMPACT_COMMAND_RE.test(text);
    const canUseNativeCompact =
      isCompactCommand &&
      instance.info.provider === "codex" &&
      !!instance.process.compactThread &&
      !!(
        instance.sessionId ||
        instance.info.sessionId ||
        instance.providerBinding?.providerSessionId ||
        instance.process.getRuntimeBinding().providerSessionId
      );

    let outboundMessage = messageText;
    if (shouldInjectTaskContext) {
      outboundMessage = buildFirstTurnTaskContextPrompt(outboundMessage);
    }
    if (customInstructions) {
      outboundMessage = buildCustomInstructionsPrompt(outboundMessage, customInstructions);
    }
    if (instance.info.aside && !internal) {
      outboundMessage = buildAsidePrompt(outboundMessage);
    }

    // A task wake is an agent note from the delegated chat, never a human turn.
    const wake = parseRelayAgentMessage(messageText);
    const userMessage: UserMessage = {
      type: "user",
      text: wake ? wake.body : messageText,
      images,
      attachments,
      instanceId: id,
      internal,
      ...(dequeuedIds?.length ? { dequeuedIds } : {}),
      ...(wake ? { author: { kind: "agent", name: wake.name } } : {}),
    };
    const claimedWake = isTaskWake ? this.claimTaskWakeForDispatch(id, dequeuedIds) : undefined;
    // Turn-start worktree baseline, before the provider sees the message. A
    // dispatch into a turn that is still tracked (queued drain, interrupt-to-
    // send, a request reply) keeps the existing baseline.
    if (instance.info.aside) {
      // Read-only: anything that changes in the checkout meanwhile is the
      // source chat's (or someone else's) work, never the aside's.
      instance.turnWorktreeBaseline = null;
    } else if (instance.turnWorktreeBaseline === undefined) {
      await this.captureTurnBaseline(instance);
    }
    // P0: Recheck automation ownership, cancellation, and acceptingMessages AFTER
    // the final async prep (git baseline capture), BEFORE emitting or sending!
    if (expectedAutomationRunId) {
      const liveTurn = this.activeAutomationTurns.get(id);
      if (
        !this.acceptingMessages ||
        !liveTurn ||
        liveTurn.runId !== expectedAutomationRunId ||
        liveTurn.cancelling
      ) {
        this.completeActiveAutomationTurn(instance, { aborted: true });
        throw new Error("Automation run was cancelled before dispatch.");
      }
    }
    // A wake reports its tasks as they are now, not as they were when it was
    // built or queued: a child may have reopened (or ended again) since.
    let wakeEnds: TaskWakeEnd[] | undefined;
    if (claimedWake) {
      const fresh = this.freshTaskWake(id, claimedWake);
      const parsed = parseRelayAgentMessage(fresh.text);
      outboundMessage = fresh.text;
      if (parsed) {
        userMessage.text = parsed.body;
        userMessage.author = { kind: "agent", name: parsed.name };
      }
      wakeEnds = fresh.ends;
    }
    this.noteManagedProcessActivity(instance);
    // Emit a model-switch divider above this turn if the model changed since the
    // previous user turn. Skipped for internal (system-injected) messages, which
    // aren't user-visible turns. Must precede the user message pushHistory below.
    if (!internal) this.recordModelSwitchOnDispatch(instance);
    this.pushHistory(instance, userMessage);
    this.emit("instance:user", id, userMessage);

    instance.info.lastActivityAt = Date.now();
    instance.info.pendingTool = undefined;
    instance.info.pendingPermission = undefined;

    if (instance.info.pendingPlan && instance.info.runtimeMode === "plan") {
      instance.info.runtimeMode = "approval-required";
      instance.process?.setRuntimeMode("approval-required");
      this.baseConfig.logger.info(
        "[InstanceManager] Plan approved — exiting plan mode for execution",
      );
    }
    instance.info.pendingPlan = undefined;
    instance.planFilePath = undefined;
    // Any turn into a delegated child (its user, chat_send, a wake from its
    // own delegates) reopens a task that already completed or failed.
    this.reopenDelegatedTask(instance);
    this.setStatus(instance, "processing");

    if (canUseNativeCompact) {
      instance.process.compactThread!();
    } else {
      instance.process.send(outboundMessage);
    }
    if (wakeEnds) this.db.markDelegatedTaskEndsDelivered(wakeEnds, Date.now());
    return resumed ? this.cloneInstanceInfo(resumed) : undefined;
  }

  private async resolveRequestLocked(
    id: string,
    instance: Instance,
    requestId: string,
    decision: "accept" | "decline",
    response?: import("#core/types.js").ProviderRequestResponse,
  ): Promise<void> {
    this.assertChatWritable(instance);
    if (instance.info.external) throw new Error("Cannot approve tools on external instances");
    if (!instance.process) throw new Error("Instance is not running");
    const pendingRequest = instance.info.pendingPermission;
    if (!pendingRequest) throw new Error("Instance has no pending request");
    const pendingStateBefore = this.pendingStateSignature(instance);

    if (pendingRequest.kind === "user_input") {
      instance.info.pendingTool = undefined;
      instance.info.pendingPermission = undefined;
      this.emitPendingStateIfChanged(instance, pendingStateBefore);
      if (instance.process.respondToRequest?.(requestId, decision, response)) {
        // The SDK consumed the answer internally — emit a visible user message so
        // the answer appears in the chat (no re-send to the provider).
        const reply = buildUserInputReply(pendingRequest, decision, response);
        const userMessage: UserMessage = { type: "user", text: reply.text, instanceId: id };
        this.noteManagedProcessActivity(instance);
        this.pushHistory(instance, userMessage);
        this.emit("instance:user", id, userMessage);
        this.setStatus(instance, "processing");
        return;
      }

      const reply = buildUserInputReply(pendingRequest, decision, response);
      const activity: ActivityMessage = {
        type: "activity",
        activity: "tool_result",
        tool: "AskUserQuestion",
        description: "Tool completed",
        resolution: reply.resolution,
        input: { requestId },
      };
      this.noteManagedProcessActivity(instance);
      this.pushHistory(instance, activity);
      this.emit("instance:activity", id, activity);
      await this.dispatchUserMessageLocked(id, instance, reply.text);
      return;
    }

    if (pendingRequest.kind === "terminal_input") {
      instance.info.pendingTool = undefined;
      instance.info.pendingPermission = undefined;
      this.emitPendingStateIfChanged(instance, pendingStateBefore);
      if (instance.process.respondToRequest?.(requestId, decision, response)) {
        this.setStatus(instance, "processing");
        return;
      }

      const text = decision === "accept" ? (response?.text?.trim() ?? "") : "";
      if (text) {
        await this.dispatchUserMessageLocked(id, instance, text);
      }
      return;
    }

    const tool = pendingRequest.tool ?? requestId;
    const isFileWrite = FILE_WRITE_GROUP.includes(tool);
    const toolsToAdd = decision === "accept" ? (isFileWrite ? FILE_WRITE_GROUP : [tool]) : [];

    instance.info.pendingTool = undefined;
    instance.info.pendingPermission = undefined;
    this.emitPendingStateIfChanged(instance, pendingStateBefore);

    if (decision === "accept" && instance.sessionId) {
      try {
        const allTools = [...new Set(toolsToAdd)];
        const row = this.db.getBySessionId(instance.sessionId);
        if (row) {
          try {
            const existing = JSON.parse(row.allowed_tools) as string[];
            for (const allowedTool of existing) {
              if (!allTools.includes(allowedTool)) allTools.push(allowedTool);
            }
          } catch {
            // ignore parse errors
          }
        }
        this.db.updateAllowedTools(instance.sessionId, allTools);
      } catch (err) {
        this.baseConfig.logger.warn(`[InstanceManager] Failed to persist allowed tools: ${err}`);
      }
    }

    if (instance.process.respondToRequest) {
      for (const allowedTool of toolsToAdd) {
        instance.process.addAllowedTool(allowedTool);
      }
      instance.process.respondToRequest(requestId, decision, response);
      this.setStatus(instance, decision === "accept" ? "processing" : "idle");
      return;
    }

    if (decision !== "accept") {
      this.setStatus(instance, "idle");
      return;
    }

    for (const allowedTool of toolsToAdd) {
      instance.process.addAllowedTool(allowedTool);
    }

    const retryText = buildPermissionGrantedRetryMessage(isFileWrite ? "file writes" : tool);
    if (instance.process.isProcessing) {
      instance.pendingRetry = retryText;
      return;
    }

    const userMessage: UserMessage = {
      type: "user",
      text: retryText,
      instanceId: id,
      internal: true,
    };
    this.noteManagedProcessActivity(instance);
    this.pushHistory(instance, userMessage);
    this.emit("instance:user", id, userMessage);
    instance.info.lastActivityAt = Date.now();
    this.setStatus(instance, "processing");
    instance.process.send(retryText);
  }

  /**
   * Send a message to an instance. If the instance is external (read-only),
   * transparently resumes it first. Returns the updated InstanceInfo if a
   * resume happened (so callers can broadcast the transition), undefined otherwise.
   */
  async sendMessage(
    id: string,
    text: string,
    images?: string[],
    internal?: boolean,
    attachments?: string[],
    allowQueue = true,
  ): Promise<InstanceInfo | undefined> {
    if (!this.acceptingMessages) throw new Error("Relay is restarting; retry after it reconnects");
    return this.enqueueInstanceMutation(id, (instance) => {
      if (!this.acceptingMessages)
        throw new Error("Relay is restarting; retry after it reconnects");
      if (
        !allowQueue &&
        (instance.info.pendingPermission || instance.info.pendingTool || instance.info.pendingPlan)
      ) {
        throw new Error("Chat needs input before sending another message");
      }
      // If the agent is mid-turn, queue the message for delivery when the turn ends
      if (instance.process?.isProcessing && !instance.info.external) {
        if (!allowQueue) throw new Error("Chat is busy; try again when the current turn finishes");
        this.queueUserMessageLocked(id, instance, text, images, internal, attachments);
        return undefined;
      }
      return this.dispatchUserMessageLocked(id, instance, text, images, internal, attachments);
    });
  }

  /** Queue a message behind the current turn; returns its queued id. */
  private queueUserMessageLocked(
    id: string,
    instance: Instance,
    text: string,
    images?: string[],
    internal?: boolean,
    attachments?: string[],
  ): string {
    if (!instance.pendingMessages) instance.pendingMessages = [];
    const queuedId = randomUUID();
    instance.pendingMessages.push({ id: queuedId, text, images, attachments, internal });

    // Emit to the UI so the queued message appears in the chat immediately,
    // but do NOT push to history — dispatchUserMessageLocked will create
    // the real history entry when the queue is drained.
    // Apply the same marker transform that dispatchUserMessageLocked uses,
    // so the placeholder text is self-contained and renderable.
    const wake = parseRelayAgentMessage(text);
    let displayText = wake ? wake.body : text;
    if (images && images.length > 0) {
      const markers = images.map((p) => `[Image: source: ${p}]`).join("\n");
      displayText = displayText ? `${displayText}\n${markers}` : markers;
    }
    if (attachments && attachments.length > 0) {
      const markers = attachments.map((p) => `[File: source: ${p}]`).join("\n");
      displayText = displayText ? `${displayText}\n${markers}` : markers;
    }
    const userMessage: import("#core/types.js").UserMessage = {
      type: "user",
      text: displayText,
      images,
      attachments,
      instanceId: id,
      internal,
      queued: true,
      queuedId,
      queuedSourceText: text,
    };
    this.emit("instance:user", id, userMessage);
    instance.info.queuedMessageCount = instance.pendingMessages.length;
    this.emitInstanceStatus(instance);
    return queuedId;
  }

  /**
   * Take over an external session — resumes it as a managed instance
   * without sending any user message. Returns the updated InstanceInfo.
   */
  async takeoverInstance(id: string): Promise<InstanceInfo | undefined> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (!instance.info.external) throw new Error("Instance is not external");
      this.hydrateInstance(id, instance);
      this.assertChatWritable(instance);
      const resumed = await this.resumeInstanceLocked(id, instance);
      return resumed;
    });
  }

  async cancelMessage(id: string): Promise<void> {
    await this.enqueueInstanceMutation(id, async (instance) => {
      if (instance.info.external) throw new Error("Cannot cancel on external instances");
      if (!instance.process) throw new Error("Instance is not running");
      instance.cancelledByUser = true;
      instance.process.interrupt();
      this.cascadeDelegatedTasks(id, "the delegating chat was interrupted");
      // An idle child waiting on those delegates gets no turn end: settle it.
      this.settleDelegatedChild(id);
    });
  }

  /** Stop one delegated agent task without interrupting the whole turn. */
  async stopAgentTask(id: string, providerAgentId: string): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) => {
      if (instance.info.external) throw new Error("Cannot stop agent task on external instances");
      if (!instance.process?.stopAgentTask)
        throw new Error("Provider does not support per-task stop");
      instance.process.stopAgentTask(providerAgentId);
    });
  }

  /**
   * Interrupt the current agent turn so queued messages are delivered sooner.
   * The queued messages will be drained by the normal output/exit handler
   * once the process responds to the interrupt.
   */
  async interruptAndSend(id: string, queuedId?: string): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) => {
      if (instance.info.external) throw new Error("Cannot interrupt external instances");
      if (!instance.process) throw new Error("Instance is not running");
      if (!instance.pendingMessages?.length) throw new Error("No queued messages to send");
      if (queuedId && !instance.pendingMessages.some((m) => m.id === queuedId)) {
        throw new Error("Message is no longer queued");
      }
      // With a queuedId only that message is delivered; the rest stay queued
      // and drain after its turn as usual.
      instance.sendNowQueuedId = queuedId;
      // Use interruptedToSend so the exit handler knows to drain the queue
      // (distinct from cancelledByUser which is a plain cancel)
      instance.interruptedToSend = true;
      instance.process.interrupt();
    });
  }

  /**
   * Take the next queued delivery off the queue: just the "Send now" message
   * when one was picked, otherwise the whole queue coalesced into one message.
   * Updates the queue count; the caller dispatches the result.
   */
  private takeQueuedForDispatch(instance: Instance): {
    text: string;
    images?: string[];
    attachments?: string[];
    internal?: boolean;
    dequeuedIds: string[];
  } {
    const queue = instance.pendingMessages ?? [];
    const pickedIndex = instance.sendNowQueuedId
      ? queue.findIndex((m) => m.id === instance.sendNowQueuedId)
      : -1;
    instance.sendNowQueuedId = undefined;
    // A task wake or any other Relay note (a released review, a chat_send)
    // is an agent note: never coalesce it with human messages. Take the
    // messages before the first one, or the note alone when it leads.
    const wakeId = this.queuedTaskWakes.get(instance.info.id)?.queuedId;
    const wakeIndex = queue.findIndex(
      (m) => m.id === wakeId || parseRelayAgentMessage(m.text ?? "") !== null,
    );
    const splitAtWake = pickedIndex === -1 && wakeIndex !== -1 && queue.length > 1;
    const taken = splitAtWake
      ? queue.splice(0, wakeIndex === 0 ? 1 : wakeIndex)
      : pickedIndex === -1
        ? queue
        : queue.splice(pickedIndex, 1);
    const coalesced = this.coalescePendingMessages(taken);
    instance.pendingMessages =
      (pickedIndex === -1 && !splitAtWake) || queue.length === 0 ? undefined : queue;
    instance.info.queuedMessageCount = instance.pendingMessages?.length || undefined;
    return { ...coalesced, dequeuedIds: taken.map((m) => m.id) };
  }

  /**
   * Coalesce queued messages into a single message for dispatch.
   * Combines text with double-newline separators and merges image arrays.
   */
  private coalescePendingMessages(msgs: NonNullable<Instance["pendingMessages"]>): {
    text: string;
    images?: string[];
    attachments?: string[];
    internal?: boolean;
  } {
    const texts = msgs.map((m) => m.text).filter(Boolean);
    const images = msgs.flatMap((m) => m.images ?? []);
    const attachments = msgs.flatMap((m) => m.attachments ?? []);
    // If any message is non-internal, treat the coalesced result as non-internal
    const allInternal = msgs.every((m) => m.internal);
    return {
      text: texts.join("\n\n"),
      images: images.length ? images : undefined,
      attachments: attachments.length ? attachments : undefined,
      internal: allInternal ? true : undefined,
    };
  }

  async respondToRequest(
    id: string,
    requestId: string,
    decision: "accept" | "decline",
    response?: import("#core/types.js").ProviderRequestResponse,
  ): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) =>
      this.resolveRequestLocked(id, instance, requestId, decision, response),
    );
  }

  async approveToolUse(id: string, tool: string): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) => {
      const requestId =
        typeof instance.info.pendingPermission === "object" &&
        instance.info.pendingPermission.tool === tool
          ? instance.info.pendingPermission.requestId
          : tool;
      return this.resolveRequestLocked(id, instance, requestId, "accept");
    });
  }

  private async waitForPidExit(pid: number, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          return true;
        }
        if (code === "EPERM") {
          this.baseConfig.logger.warn(
            `[InstanceManager] Lost permission to inspect external PID ${pid}; assuming it is still running`,
          );
          return false;
        }
        return true;
      }
      // kill(pid, 0) succeeds on zombies — processes that exited but haven't
      // been reaped by their parent. Treat zombies as exited: they can't hold
      // the session, and they may never disappear if the parent isn't reaping.
      if (await this.isZombieProcess(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  private async isZombieProcess(pid: number): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf-8",
        timeout: 2000,
      });
      return stdout.trim().startsWith("Z");
    } catch {
      // ps failed or PID is gone — the kill(pid, 0) probe handles existence
      return false;
    }
  }

  /**
   * Resume an external session — converts it from read-only monitoring
   * to an interactive managed instance.
   */
  private async resumeInstanceLocked(id: string, instance: Instance): Promise<InstanceInfo> {
    this.assertChatWritable(instance);
    const sessionId = instance.externalState?.sessionId ?? instance.sessionId;
    const jsonlPath = instance.externalState?.jsonlPath ?? instance.jsonlPath;
    if (!sessionId) throw new Error("Instance has no session ID to resume");
    const cwd = this.runnableCwd(instance);

    // SIGINT the external CLI process so it exits cleanly before we take over
    if (instance.externalState?.pid) {
      const externalPid = instance.externalState.pid;
      try {
        let alreadyExited = false;
        try {
          process.kill(externalPid, "SIGINT");
          this.baseConfig.logger.info(
            `[InstanceManager] Sent SIGINT to external CLI process (PID ${externalPid})`,
          );
        } catch (err) {
          // ESRCH: the tracked PID is already gone (stale discovery data) —
          // there's nothing to stop, so proceed with the resume.
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
          alreadyExited = true;
          this.baseConfig.logger.info(
            `[InstanceManager] External CLI process (PID ${externalPid}) already exited — resuming without signals`,
          );
        }
        if (!alreadyExited && !(await this.waitForPidExit(externalPid))) {
          try {
            process.kill(externalPid, osConstants.signals.SIGKILL);
            this.baseConfig.logger.warn(
              `[InstanceManager] External PID ${externalPid} did not exit after SIGINT; sent SIGKILL before resuming`,
            );
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ESRCH") {
              throw err;
            }
          }
          if (!(await this.waitForPidExit(externalPid, 2000))) {
            throw new Error(
              `External CLI process (PID ${externalPid}) did not exit after shutdown signals`,
            );
          }
        }
      } catch (err) {
        this.baseConfig.logger.warn(
          `[InstanceManager] Failed to stop external PID ${externalPid} before resume: ${err}`,
        );
        throw err;
      }
    } else {
      this.baseConfig.logger.warn(
        `[InstanceManager] No PID tracked for external session "${instance.info.name}" — cannot SIGINT`,
      );
    }

    // JSONL watcher keeps running — watchState is independent of externalState.
    // The watcher suppresses emissions while the process is active (dedup),
    // and picks up terminal-side changes when the process is idle.

    // Create a provider session that resumes — do this BEFORE
    // mutating instance state so a failure leaves the instance unchanged.
    const instanceConfig: CoreConfig = {
      ...this.baseConfig,
      workingDirectory: cwd,
    };

    let proc: ProviderSession;
    try {
      proc = this.createProviderSession(instanceConfig, {
        readOnly: !!instance.info.aside,
        provider: instance.info.provider,
        resumeSessionId: sessionId,
        model: instance.info.preferredModel,
        runtimeMode: instance.info.runtimeMode,
        modelOptions: instance.info.modelOptions,
        configDir: instance.info.configDir,
        instanceId: instance.info.id,
      });
    } catch (err) {
      this.baseConfig.logger.error(`[InstanceManager] Failed to create process for resume: ${err}`);
      throw err;
    }

    // Preserve session info so discovery doesn't re-create this instance
    instance.sessionId = sessionId;
    instance.jsonlPath = jsonlPath;
    instance.info.sessionId = sessionId;

    // Convert from external to managed — save previous state for rollback
    const prevExternal = instance.info.external;
    const prevExternalState = instance.externalState;
    const prevProcess = instance.process;

    instance.process = proc;
    instance.providerBinding = mergeProviderBinding(
      instance.providerBinding,
      proc.getRuntimeBinding(),
    );
    instance.info.external = false;
    delete instance.externalState;

    try {
      this.wireProcessEvents(id, proc);
      this.captureSessionId(id, instance, proc);
    } catch (err) {
      // Rollback: restore previous external state so discovery doesn't duplicate
      instance.process = prevProcess;
      instance.info.external = prevExternal;
      instance.externalState = prevExternalState;
      proc.close();
      this.baseConfig.logger.error(
        `[InstanceManager] Failed to wire resumed session, rolled back: ${err}`,
      );
      throw err;
    }

    this.setStatus(instance, "idle");
    this.dbSave(instance);
    this.baseConfig.logger.info(
      `[InstanceManager] Resumed session "${instance.info.name}" (claude session: ${sessionId})`,
    );

    return { ...instance.info };
  }

  /**
   * Revive a stopped session — creates a new provider session with resume
   * so the user can continue a previously ended conversation.
   */
  private reviveInstanceLocked(id: string, instance: Instance): InstanceInfo {
    this.assertChatWritable(instance);
    if (instance.info.status !== "stopped") throw new Error("Instance is not stopped");
    if (!instance.sessionId) throw new Error("Instance has no session to revive");

    const sessionId = instance.sessionId;
    const cwd = instance.actualCwd || instance.info.workingDirectory;

    const instanceConfig: CoreConfig = {
      ...this.baseConfig,
      workingDirectory: cwd,
    };

    let proc: ProviderSession;
    try {
      proc = this.createProviderSession(instanceConfig, {
        readOnly: !!instance.info.aside,
        provider: instance.info.provider,
        resumeSessionId: sessionId,
        model: instance.info.preferredModel,
        runtimeMode: instance.info.runtimeMode,
        modelOptions: instance.info.modelOptions,
        configDir: instance.info.configDir,
        instanceId: instance.info.id,
      });
    } catch (err) {
      this.baseConfig.logger.error(`[InstanceManager] Failed to create process for revive: ${err}`);
      throw err;
    }

    const prevProcess = instance.process;
    instance.process = proc;
    instance.providerBinding = mergeProviderBinding(
      instance.providerBinding,
      proc.getRuntimeBinding(),
    );

    try {
      this.wireProcessEvents(id, proc);
    } catch (err) {
      instance.process = prevProcess;
      proc.close();
      this.baseConfig.logger.error(
        `[InstanceManager] Failed to wire revived session, rolled back: ${err}`,
      );
      throw err;
    }

    // After reviving, this is a managed instance — clear external flag
    // so subsequent sendMessage calls route directly to process.send()
    // instead of hitting resumeInstance (which requires externalState).
    instance.info.external = false;
    delete instance.externalState;

    this.setStatus(instance, "idle");
    this.dbSave(instance);
    this.baseConfig.logger.info(
      `[InstanceManager] Revived session "${instance.info.name}" (claude session: ${sessionId})`,
    );

    return { ...instance.info };
  }

  // Only overlay updates actually received from the current session. The
  // instance's full agent map also contains potentially older transcript data.
  private readonly liveAgentUpdates = new WeakMap<
    ProviderSession,
    Map<string, { agent: AgentInfo; statusAt: number; firstAt: number }>
  >();

  getHistory(id: string): HistoryEntry[] {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Instance ${id} not found`);

    const transcriptPath =
      instance.jsonlPath ??
      instance.providerBinding?.transcriptPath ??
      instance.externalState?.jsonlPath;
    const hasTranscript = !!transcriptPath && existsSync(transcriptPath);
    this.noteTranscriptPresence(instance, hasTranscript);

    // Codex writes completed items, not the deltas already broadcast to
    // subscribers. A full replay advances the cursor past those deltas, so
    // reparsing here would lose the prefix AND overwrite the live accumulator.
    // Use the same bounded history that fed the socket until the turn ends.
    const streamingCodex =
      instance.info.provider === "codex" &&
      instance.process &&
      instance.hydrated &&
      instance.info.status === "processing";
    if (!hasTranscript || streamingCodex) {
      return this.buildHistoryView(
        instance.history,
        this.withDetectedFileChanges(id, instance.files),
      );
    }

    const hydrateStartedAt = Date.now();
    const { parsed, cacheHit } = this.parseProviderTranscriptCached(
      instance.info.provider,
      transcriptPath,
    );
    this.baseConfig.logger.debug(
      `[InstanceManager] Read passive history for ${id} from ${transcriptPath} in ${Date.now() - hydrateStartedAt}ms (${cacheHit ? "cache hit" : "cache miss"}, ${parsed.history.length} history entries)`,
    );

    const history = this.mergeSessionEvents(id, this.ownHistory(instance, parsed.history));
    // A full replay advances the client's cursor past live updates. Mirror
    // the provider state here too, even if the transcript is still catching up.
    // Relay tasks already come from the authoritative delegated_tasks table.
    const updates = instance.process && this.liveAgentUpdates.get(instance.process);
    if (updates?.size) {
      const remaining = new Map(updates);
      for (let i = history.length - 1; i >= 0 && remaining.size; i--) {
        const entry = history[i];
        const message = entry.message;
        if (message.type !== "agent_update") continue;
        const live = remaining.get(message.agent.agentId);
        if (!live) continue;
        remaining.delete(live.agent.agentId);
        // A final report can appear only in the transcript. A later model
        // or usage patch must not make an old running status win over it.
        const newerTranscript = message.agent.status && entry.timestamp > live.statusAt;
        const agent = newerTranscript
          ? mergeAgentInfo(live.agent, message.agent)
          : mergeAgentInfo(message.agent, live.agent);
        history[i] = { ...entry, message: { ...message, agent } };
      }
      // Only the last 1000 entries survive the parse. An agent first seen
      // before that window lost its card with the trimmed turns; appending it
      // would stack long-finished agents at the bottom of the chat. Keep it
      // only while it is still working, since it has nowhere else to show.
      const windowStart = history[0]?.timestamp ?? 0;
      for (const { agent, firstAt } of remaining.values()) {
        const finished =
          agent.status === "completed" || agent.status === "failed" || agent.status === "stopped";
        if (firstAt < windowStart && finished) continue;
        history.push({
          timestamp: history.at(-1)?.timestamp ?? agent.startedAt ?? instance.info.createdAt,
          message: { type: "agent_update", agent },
        });
      }
    }
    const files = this.withDetectedFileChanges(
      id,
      this.withAgentFileChanges(
        instance,
        parsed.files,
        this.foldInstanceAgents(history, instance.process ? instance.agents : undefined),
      ),
    );

    // Reopening the chat reparses tool records, which lack the latest Git
    // verdict. Preserve it for known paths until the next stats pass.
    for (const file of files?.values() ?? []) {
      const known = instance.files?.get(file.path);
      if (known?.unchanged === undefined || known.editCount !== file.editCount) continue;
      file.unchanged = known.unchanged;
      file.additions = known.additions;
      file.deletions = known.deletions;
    }
    if (instance.hydrated) {
      instance.history = history;
      instance.tasks = parsed.tasks.size > 0 ? parsed.tasks : undefined;
      instance.files = files;
      this.rebuildInstanceAgents(instance, history);

      const parsedStats = hasSessionStats(parsed.stats) ? parsed.stats : undefined;
      if (parsedStats) {
        instance.info.stats = parsedStats;
        if (instance.watchState) instance.watchState.stats = { ...parsedStats };
      }

      const parsedLastMessage = extractLastMessage(parsed.history);
      if (parsedLastMessage) {
        instance.info.lastMessage = parsedLastMessage;
      }
      this.rebuildPendingInteractiveState(instance);
    }

    return this.buildHistoryView(history, files);
  }

  // ===========================================================================
  // Delegated agents
  // ===========================================================================

  /**
   * Fold the transcript's agents and overlay whatever the live map holds.
   * Live is the patch over history: the JSONL lags the SDK stream slightly,
   * so a live `running`/`completed` must win over the transcript's older state.
   */
  private foldInstanceAgents(
    history: HistoryEntry[],
    live: Map<string, AgentInfo> | undefined,
  ): Map<string, AgentInfo> {
    const agents = collectAgentsFromHistory(history);
    if (live) {
      for (const [key, info] of live) {
        agents.set(key, mergeAgentInfo(agents.get(key), info));
      }
    }
    return agents;
  }

  /** Replace the instance's agent map with history folded under the live map. */
  private rebuildInstanceAgents(instance: Instance, history: HistoryEntry[]): void {
    const agents = this.foldInstanceAgents(history, instance.process ? instance.agents : undefined);
    instance.agents = agents.size > 0 ? agents : undefined;
  }

  private mergeInstanceAgent(instance: Instance, patch: AgentInfo): void {
    if (!patch?.agentId) return;
    if (!instance.agents) instance.agents = new Map();
    instance.agents.set(patch.agentId, mergeAgentInfo(instance.agents.get(patch.agentId), patch));
  }

  /**
   * Delegated agents known for a chat, keyed by Relay agent key. Always folds
   * the (cached, passive) history and overlays the live map, so the result is
   * the same whether or not the chat has been hydrated. Grandchildren learned
   * from child transcripts are deliberately excluded.
   */
  getAgents(id: string): AgentInfo[] {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Instance ${id} not found`);
    const agents = this.foldInstanceAgents(this.getHistory(id), instance.agents);
    return Array.from(agents.values()).map((agent) => ({ ...agent }));
  }

  /**
   * Read a delegated agent's detailed transcript from disk. `agentId` is the
   * Relay key; the provider-native id is resolved from the agent state seen
   * for this chat. Never boots/resumes a session. Returns null when the chat
   * or agent is unknown or no transcript is available.
   */
  async readAgentHistory(id: string, agentId: string): Promise<HistoryEntry[] | null> {
    // A Relay-delegated child is a chat of its own: its history is the chat's.
    const relayTask = this.findDelegatedTaskForAgent(id, agentId);
    if (relayTask) {
      if (!this.instances.has(relayTask.childInstanceId)) return null;
      return this.getHistory(relayTask.childInstanceId);
    }
    const context = this.getAgentReadContext(id, agentId);
    if (!context) return null;
    const instance = this.instances.get(id)!;
    const history = await readAgentHistoryForProvider(instance.info.provider, context);
    if (!history) return null;
    // Grandchildren remain lookup-only, without polluting the chat's agent list.
    for (const entry of history) {
      if (entry.message.type !== "agent_update") continue;
      const patch = entry.message.agent;
      if (!patch?.agentId || instance.agents?.has(patch.agentId)) continue;
      if (!instance.nestedAgents) instance.nestedAgents = new Map();
      instance.nestedAgents.set(
        patch.agentId,
        mergeAgentInfo(instance.nestedAgents.get(patch.agentId), patch),
      );
    }
    return history;
  }

  /** Lightweight metadata for collapsed cards. No full child history is read. */
  readAgentModel(id: string, agentId: string): string | undefined {
    const context = this.getAgentReadContext(id, agentId);
    if (!context) return undefined;
    return readAgentModelForProvider(this.instances.get(id)!.info.provider, context);
  }

  /**
   * Fold files written by delegated agents into the chat's file set. Agents
   * write to their own transcripts (Claude `subagents/agent-*.jsonl`, Codex
   * child rollouts), so the parent transcript alone misses their edits and the
   * Files/Review sidecars never appear. Passive: reads files only, cached by
   * mtime/size.
   */
  private withAgentFileChanges(
    instance: Instance,
    files: Map<string, FileChange>,
    agents: Map<string, AgentInfo> | undefined,
  ): Map<string, FileChange> | undefined {
    if (agents && agents.size > 0) {
      const transcriptPath =
        instance.jsonlPath ??
        instance.providerBinding?.transcriptPath ??
        instance.externalState?.jsonlPath;
      const sessionId =
        instance.sessionId ??
        instance.info.sessionId ??
        instance.providerBinding?.providerSessionId;
      const providerDirs = this.providerDirsFor(instance);
      const workingDirectory = instance.actualCwd || instance.info.workingDirectory;
      for (const agent of agents.values()) {
        const childPath = resolveAgentTranscriptPathForProvider(instance.info.provider, {
          providerDirs,
          transcriptPath,
          sessionId,
          workingDirectory,
          agentId: agent.agentId,
          providerAgentId: agent.providerAgentId,
          parseClaudeTranscript: (path: string) => this.parseProviderTranscript("claude", path),
        });
        if (!childPath || childPath === transcriptPath) continue;
        for (const file of this.readAgentFileChanges(instance.info.provider, childPath)) {
          const existing = files.get(file.path);
          if (existing) {
            existing.editCount += file.editCount;
          } else {
            files.set(file.path, { ...file });
          }
        }
      }
    }
    return files.size > 0 ? files : undefined;
  }

  private readAgentFileChanges(provider: ProviderKind, filePath: string): FileChange[] {
    let stat: { mtimeMs: number; size: number };
    try {
      stat = statSync(filePath);
    } catch {
      return [];
    }
    const cached = this.agentFileChangeCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.files;
    }
    let files: FileChange[] = [];
    try {
      const parsed = parseTranscriptForProvider(provider, filePath, (path) =>
        this.parseJsonl(path),
      );
      files = Array.from(parsed.files.values()).map((f) => ({ ...f }));
    } catch {
      // Unreadable child transcript: contributes nothing.
    }
    this.agentFileChangeCache.delete(filePath);
    this.agentFileChangeCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, files });
    if (this.agentFileChangeCache.size > MAX_TRANSCRIPT_CACHE_ENTRIES * 5) {
      const oldest = this.agentFileChangeCache.keys().next().value;
      if (oldest) this.agentFileChangeCache.delete(oldest);
    }
    return files;
  }

  private getAgentReadContext(id: string, agentId: string) {
    const instance = this.instances.get(id);
    if (!instance) return null;

    let agent = instance.agents?.get(agentId) ?? instance.nestedAgents?.get(agentId);
    if (!agent) {
      const agents = this.foldInstanceAgents(this.getHistory(id), instance.agents);
      const key = agents.has(agentId) ? agentId : findAgentKeyByProviderId(agents, agentId);
      agent = key ? agents.get(key) : undefined;
    }

    const transcriptPath =
      instance.jsonlPath ??
      instance.providerBinding?.transcriptPath ??
      instance.externalState?.jsonlPath;
    const sessionId =
      instance.sessionId ?? instance.info.sessionId ?? instance.providerBinding?.providerSessionId;

    if (!agent) return null;
    return {
      providerDirs: this.providerDirsFor(instance),
      transcriptPath,
      sessionId,
      workingDirectory: instance.actualCwd || instance.info.workingDirectory,
      agentId,
      providerAgentId: agent?.providerAgentId,
      // Cached by (path, mtime, size): expanding the same card twice must not
      // re-parse the child transcript.
      parseClaudeTranscript: (path: string) => this.parseProviderTranscript("claude", path),
    };
  }

  /**
   * Return queued user messages that haven't been dispatched yet.
   * Used by the subscribe handler to re-emit them after a full replay,
   * so the client can display them even after a reconnect.
   */
  getPendingQueuedMessages(id: string): Array<import("#core/types.js").UserMessage> {
    const instance = this.instances.get(id);
    if (!instance?.pendingMessages?.length) return [];
    return instance.pendingMessages.map((m) => {
      let displayText = m.text;
      if (m.images && m.images.length > 0) {
        const markers = m.images.map((p) => `[Image: source: ${p}]`).join("\n");
        displayText = displayText ? `${displayText}\n${markers}` : markers;
      }
      if (m.attachments && m.attachments.length > 0) {
        const markers = m.attachments.map((p) => `[File: source: ${p}]`).join("\n");
        displayText = displayText ? `${displayText}\n${markers}` : markers;
      }
      return {
        type: "user" as const,
        text: displayText,
        images: m.images,
        attachments: m.attachments,
        instanceId: id,
        internal: m.internal,
        queued: true,
        queuedId: m.id,
        queuedSourceText: m.text,
      };
    });
  }

  /**
   * Remove a single queued (not yet dispatched) message. Throws if the queue
   * has already drained — the caller should surface "already sent" to the user.
   */
  async removeQueuedMessage(id: string, queuedId: string): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) => {
      const queue = instance.pendingMessages;
      const index = queue?.findIndex((m) => m.id === queuedId) ?? -1;
      if (!queue || index === -1) throw new Error("Message is no longer queued");
      queue.splice(index, 1);
      // Removing a queued task wake dismisses it: the results stay on the cards.
      this.forgetQueuedTaskWake(id, [queuedId], "dismissed");
      if (queue.length === 0) instance.pendingMessages = undefined;
      instance.info.queuedMessageCount = instance.pendingMessages?.length || undefined;
      this.emit("instance:queued_removed", id, {
        type: "queued_removed",
        instanceId: id,
        queuedId,
      });
      this.emitInstanceStatus(instance);
    });
  }

  /**
   * Reorder the queued (not yet dispatched) messages. Unknown ids are ignored
   * and queued ids the caller didn't list (queued after its snapshot) keep
   * their relative order at the end, so a stale client can't drop messages.
   */
  async reorderQueuedMessages(id: string, queuedIds: string[]): Promise<void> {
    await this.enqueueInstanceMutation(id, (instance) => {
      const queue = instance.pendingMessages;
      if (!queue?.length) throw new Error("No queued messages to reorder");
      const rank = new Map(queuedIds.map((queuedId, index) => [queuedId, index]));
      const next = queue
        .map((message, index) => ({ message, index }))
        .sort((a, b) => {
          const ra = rank.get(a.message.id) ?? queuedIds.length + a.index;
          const rb = rank.get(b.message.id) ?? queuedIds.length + b.index;
          return ra - rb;
        })
        .map(({ message }) => message);
      if (next.every((message, index) => message === queue[index])) return;
      instance.pendingMessages = next;
      this.emit("instance:queued_reordered", id, {
        type: "queued_reordered",
        instanceId: id,
        queuedIds: next.map((message) => message.id),
      });
    });
  }

  private getPersistedAllowedTools(sessionId: string | undefined): string[] {
    if (!sessionId) return [];
    const row = this.db.getBySessionId(sessionId);
    if (!row?.allowed_tools) return [];
    try {
      const parsed = JSON.parse(row.allowed_tools) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((tool): tool is string => typeof tool === "string")
        : [];
    } catch {
      return [];
    }
  }

  /**
   * Record whether a chat's transcript could be read. A chat that has a
   * provider session but no transcript lost its history (the provider's own
   * cleanup, usually); `transcriptMissing` lets the UI say so, where the empty
   * state would present it as a chat that never started. A running chat is
   * exempt: its first transcript may not be written yet.
   */
  private noteTranscriptPresence(instance: Instance, found: boolean): void {
    const ranBefore =
      instance.sessionId ??
      instance.providerBinding?.providerSessionId ??
      instance.externalState?.sessionId;
    const missing = !found && !!ranBefore && !instance.process;
    if (!!instance.info.transcriptMissing === missing) return;
    instance.info.transcriptMissing = missing || undefined;
    this.emitInstanceStatus(instance);
  }

  private hydrateInstance(id: string, instance: Instance): void {
    if (instance.hydrated) return;

    const transcriptPath =
      instance.jsonlPath ??
      instance.providerBinding?.transcriptPath ??
      instance.externalState?.jsonlPath;

    if (transcriptPath && existsSync(transcriptPath)) {
      const hydrateStartedAt = Date.now();
      const { parsed, cacheHit } = this.parseProviderTranscriptCached(
        instance.info.provider,
        transcriptPath,
      );
      this.baseConfig.logger.debug(
        `[InstanceManager] Hydrated ${id} from ${transcriptPath} in ${Date.now() - hydrateStartedAt}ms (${cacheHit ? "cache hit" : "cache miss"}, ${parsed.history.length} history entries)`,
      );

      instance.history = this.mergeSessionEvents(id, this.ownHistory(instance, parsed.history));
      instance.tasks = parsed.tasks.size > 0 ? parsed.tasks : undefined;
      this.rebuildInstanceAgents(instance, instance.history);
      instance.files = this.withDetectedFileChanges(
        id,
        this.withAgentFileChanges(instance, parsed.files, instance.agents),
      );
      instance.fileStateRevision += 1;

      const parsedStats = hasSessionStats(parsed.stats) ? parsed.stats : undefined;
      if (parsedStats) {
        instance.info.stats = parsedStats;
      }

      const parsedLastMessage = extractLastMessage(parsed.history);
      if (parsedLastMessage) {
        instance.info.lastMessage = parsedLastMessage;
      }
      this.rebuildPendingInteractiveState(instance);

      if (!instance.watchState) {
        try {
          instance.watchState = createWatchState(
            transcriptPath,
            statSync(transcriptPath).size,
            instance.info.stats,
          );
          this.startWatching(id, instance);
        } catch {
          // ignore — transcript may disappear between existsSync/statSync
        }
      }
    } else {
      instance.files = this.withDetectedFileChanges(id, instance.files);
      this.noteTranscriptPresence(instance, false);
    }

    instance.hydrated = true;
    this.dbSave(instance);
    this.emitInstanceStatus(instance);

    // Phase 2: Git enrichment — deferred so history is served immediately.
    // Runs async; emits a second instance:status when git data arrives.
    this.enrichGitDataAsync(id, instance).catch((err) => {
      this.baseConfig.logger.debug(`[InstanceManager] Git enrichment failed for ${id}: ${err}`);
    });
  }

  /**
   * Merge persisted Relay-level session events (e.g. model switches) into a
   * transcript-parsed history by timestamp. Provider transcripts never contain
   * these events, so without this merge they would vanish whenever history is
   * rebuilt from the JSONL (hydration, reconnect, server restart).
   */
  private mergeSessionEvents(instanceId: string, history: HistoryEntry[]): HistoryEntry[] {
    let rows: SessionEventRow[];
    try {
      rows = this.db.getSessionEvents(instanceId);
    } catch {
      rows = [];
    }
    const taskEntries = this.delegatedTaskHistoryEntries(instanceId, history);
    // Task wakes replay from the transcript as plain user text; restore their author.
    const replayed = history.some((entry) => isTaskWakeEntry(entry))
      ? history.map((entry) => (isTaskWakeEntry(entry) ? asTaskWakeNote(entry) : entry))
      : history;
    if (rows.length === 0 && taskEntries.length === 0) return replayed;

    const merged = [...replayed];
    for (const entry of taskEntries) insertByTimestamp(merged, entry);
    for (const row of rows) {
      // Bookkeeping rows (git-detected files) fold into file state, not history.
      if (row.event === FILES_DETECTED_EVENT) continue;
      let payload: Record<string, unknown> | undefined;
      if (row.payload_json) {
        try {
          payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        } catch {
          payload = undefined;
        }
      }
      const entry: HistoryEntry = {
        timestamp: row.timestamp,
        message: {
          type: "system_event",
          event: row.event as SystemEventType,
          instanceId,
          payload,
        },
      };
      // Insert after the last entry at or before the event's timestamp so the
      // divider lands between the turns it actually separates.
      let insertAt = merged.length;
      for (let i = merged.length - 1; i >= 0; i--) {
        if (merged[i].timestamp <= row.timestamp) {
          insertAt = i + 1;
          break;
        }
        insertAt = i;
      }
      merged.splice(insertAt, 0, entry);
    }
    return merged;
  }

  private buildHistoryView(
    history: HistoryEntry[],
    files?: Map<string, FileChange>,
  ): HistoryEntry[] {
    // If we have enriched file data on the instance, patch the last file_list
    // activity in history so the UI gets diff stats on initial load. When only
    // delegated agents wrote files, the chat's own transcript has no file_list
    // to patch, so one is appended.
    if (files && files.size > 0) {
      const enriched = Array.from(files.values()).map((f) => ({ ...f }));
      const view = [...history];
      for (let i = view.length - 1; i >= 0; i--) {
        const msg = view[i].message;
        if (
          msg.type === "activity" &&
          (msg as ActivityMessage).activity === "file_list" &&
          !(msg as ActivityMessage).agentId
        ) {
          view[i] = {
            ...view[i],
            message: { ...msg, files: enriched } as ActivityMessage,
          };
          return view;
        }
      }
      view.push({
        timestamp: view.at(-1)?.timestamp ?? Date.now(),
        message: {
          type: "activity",
          activity: "file_list",
          description: "Files changed",
          files: enriched,
        } as ActivityMessage,
      });
      return view;
    }

    return [...history];
  }

  private rebuildPendingInteractiveState(instance: Instance): void {
    instance.info.pendingTool = undefined;
    instance.info.pendingPermission = undefined;
    instance.info.pendingPlan = undefined;

    for (const entry of instance.history) {
      this.syncPendingInteractiveState(instance, entry.message);
    }
  }

  private pendingStateSignature(instance: Instance): string {
    return [
      instance.info.pendingTool ?? "",
      instance.info.pendingPermission?.kind ?? "",
      instance.info.pendingPermission?.requestId ?? "",
      instance.info.pendingPlan ? "plan" : "",
    ].join("|");
  }

  private emitPendingStateIfChanged(instance: Instance, before: string): void {
    if (this.pendingStateSignature(instance) !== before) {
      this.emitInstanceStatus(instance);
    }
  }

  /**
   * When the process goes idle while in plan mode but no pendingPlan is set,
   * re-read the last known plan file from disk and surface it for review.
   */
  private refreshPendingPlan(instance: Instance): void {
    // Always refresh planContent from disk when we have a plan file
    if (instance.planFilePath) {
      try {
        const content = readFileSync(instance.planFilePath, "utf-8");
        if (content.trim()) {
          instance.info.planContent = content;
          // Only set pendingPlan (composer review) if still in plan mode and not already set
          if (instance.info.runtimeMode === "plan" && !instance.info.pendingPlan) {
            this.baseConfig.logger.info(
              `[InstanceManager] refreshPendingPlan: setting pendingPlan from file (${instance.planFilePath})`,
            );
            instance.info.pendingPlan = content;
          }
          this.emitInstanceStatus(instance);
        }
      } catch {
        // Plan file may have been deleted — ignore
      }
    }
  }

  private syncPendingInteractiveState(instance: Instance, message: ServerMessage): void {
    if (message.type === "activity") {
      const activity = message as ActivityMessage;
      const promptRequest = extractUserInputRequest(activity);
      if (promptRequest) {
        instance.info.pendingTool = instance.info.external ? activity.tool : undefined;
        instance.info.pendingPermission = promptRequest;
        return;
      }

      if (
        activity.activity === "tool_use" &&
        activity.tool === "Bash" &&
        activity.description === "Terminal interaction required"
      ) {
        instance.info.pendingTool = "Bash";
        return;
      }

      if (activity.activity === "tool_use" && INTERACTIVE_TOOLS.has(activity.tool || "")) {
        // For managed sessions, plan mode tools are handled by the UI — only
        // set pendingTool for external/terminal sessions so the TerminalPermissionBar shows.
        const isPlanTool = activity.tool === "ExitPlanMode" || activity.tool === "EnterPlanMode";
        if (isPlanTool && !instance.info.external) {
          if (activity.tool === "ExitPlanMode") {
            const plan = (activity.input as Record<string, unknown> | undefined)?.plan as
              | string
              | undefined;
            if (plan) instance.info.planContent = plan;
            // Only surface the plan-review UI when in plan mode. After the first
            // approval/dismissal the session switches to "approval-required", so
            // subsequent ExitPlanMode calls route through the permission-banner
            // path instead of re-opening the plan review panel.
            if (instance.info.runtimeMode === "plan") {
              this.baseConfig.logger.info(
                `[InstanceManager] syncPending: ExitPlanMode — setting pendingPlan (${plan ? plan.length : 0} chars)`,
              );
              instance.info.pendingPlan = plan;
            }
          }
        } else {
          instance.info.pendingTool = activity.tool;
        }
        return;
      }

      if (activity.activity === "tool_result") {
        instance.info.pendingTool = undefined;
        instance.info.pendingPlan = undefined;
        // Clear a pending AskUserQuestion (user_input) when its result is replayed.
        // The transcript-parse path only sets `activity.tool` on permission denials,
        // so a normal answered/dismissed question arrives with `tool: undefined` but
        // a populated `resolution`. Matching on `tool` alone left pendingPermission
        // stranded on reload (panel reappeared). `resolution` is the reliable signal
        // for a resolved interactive result in both the live and replay paths.
        if (
          instance.info.pendingPermission?.kind === "user_input" &&
          (activity.tool === "AskUserQuestion" || !!activity.resolution)
        ) {
          instance.info.pendingPermission = undefined;
        }
        if (
          activity.tool === "Bash" &&
          instance.info.pendingPermission?.kind === "terminal_input"
        ) {
          instance.info.pendingPermission = undefined;
        }
      }
      return;
    }

    if (message.type === "user") {
      instance.info.pendingTool = undefined;
      instance.info.pendingPlan = undefined;
      if (
        instance.info.pendingPermission?.kind === "user_input" ||
        instance.info.pendingPermission?.kind === "terminal_input"
      ) {
        instance.info.pendingPermission = undefined;
      }
    }
  }

  /**
   * Async git enrichment — deferred from hydrateInstance so that history
   * delivery isn't blocked by synchronous git subprocess calls.
   */
  private async enrichGitDataAsync(id: string, instance: Instance): Promise<void> {
    // Diff stats go through the shared debounced pass (emits file_stats).
    if (instance.files && instance.files.size > 0) {
      this.fileStatsDebouncer.schedule(id, { immediate: true });
    }
    const needsGitInfo = !instance.info.gitInfo;
    const hasWorktree = Boolean(instance.worktreePath && instance.originalDirectory);

    const [gitInfo, hasChanges] = await Promise.all([
      needsGitInfo
        ? getGitInfoAsync(
            instance.info.external && instance.worktreePath
              ? instance.worktreePath
              : instance.info.workingDirectory,
          )
        : Promise.resolve(null),
      hasWorktree
        ? hasWorktreeChanges(instance.worktreePath!, instance.originalDirectory!)
        : Promise.resolve(null),
    ]);

    await this.enqueueInstanceMutation(id, (live) => {
      let changed = false;
      if (!live.info.gitInfo && gitInfo) {
        live.info.gitInfo = gitInfo;
        changed = true;
      }
      if (!live.info.originalGitBranch) {
        const fallbackOriginalBranch = live.gitBranch ?? live.info.gitBranch;
        if (fallbackOriginalBranch || live.info.gitInfo?.branch) {
          live.info.originalGitBranch = fallbackOriginalBranch ?? live.info.gitInfo?.branch;
          changed = true;
        }
      }
      if (hasChanges != null && live.worktreePath && live.originalDirectory) {
        live.info.hasChanges = hasChanges;
        changed = true;
      }
      if (changed) {
        this.dbSave(live);
        this.emitInstanceStatus(live);
      }
    }).catch((err) => {
      this.baseConfig.logger.debug(
        `[InstanceManager] Git enrichment apply failed for ${id}: ${err}`,
      );
    });

    // A persisted gitInfo is only as fresh as the chat's last live refresh;
    // the checkout may have switched branches while it was stopped.
    await this.refreshGitBranchStateAsync(id, instance).catch((err) => {
      this.baseConfig.logger.debug(`[InstanceManager] Git branch refresh failed for ${id}: ${err}`);
    });
  }

  /**
   * Where the session is working right now, read from its transcript. Fresher
   * than `gitInfo.directory`, which only updates on the branch refresh.
   */
  private resolveSessionGitDirectory(session: {
    cwd: string;
    provider: ProviderKind;
    external: boolean;
    jsonlPath?: string;
    sessionId?: string;
    configDir?: string;
  }): { gitDir: string; relocatedJsonlPath?: string } {
    // A managed transcript can move mid-session (Claude relocates it into
    // the worktree's project dir on EnterWorktree/ExitWorktree).
    let jsonlPath = session.jsonlPath;
    let relocatedJsonlPath: string | undefined;
    if (!session.external && session.sessionId && (!jsonlPath || !existsSync(jsonlPath))) {
      const resolved = this.resolveManagedTranscriptPath(session.provider, {
        sessionId: session.sessionId,
        transcriptPath: jsonlPath,
        workingDirectory: session.cwd,
        configDir: session.configDir,
      });
      if (resolved && resolved !== jsonlPath && existsSync(resolved)) {
        jsonlPath = resolved;
        relocatedJsonlPath = resolved;
      }
    }
    // The agent may have switched into a worktree without changing the cwd
    // Relay spawned it with — its branch is that worktree's, not the spawn cwd's.
    const sessionCwd = jsonlPath
      ? readSessionWorkingDirectoryForProvider(session.provider, jsonlPath)
      : null;
    return {
      gitDir: sessionCwd && existsSync(sessionCwd) ? sessionCwd : session.cwd,
      relocatedJsonlPath,
    };
  }

  /** `resolveSessionGitDirectory` for a chat. Filesystem reads only, safe in the mutation queue. */
  private currentGitDirectory(instance: Instance): string {
    return this.resolveSessionGitDirectory({
      cwd: this.runnableCwd(instance),
      provider: instance.info.provider,
      external: Boolean(instance.info.external),
      jsonlPath: instance.externalState?.jsonlPath ?? instance.jsonlPath,
      sessionId:
        instance.providerBinding?.providerSessionId ??
        instance.sessionId ??
        instance.info.sessionId,
      configDir: instance.info.configDir,
    }).gitDir;
  }

  private async refreshGitBranchStateAsync(id: string, _instance: Instance): Promise<void> {
    const prep = await this.enqueueInstanceMutation(id, (live) => {
      if (live.refreshingGitBranch) return null;
      const cwd = live.actualCwd || live.info.workingDirectory;
      if (!existsSync(cwd)) return null;
      live.refreshingGitBranch = true;
      return {
        cwd,
        currentIsWorktree: live.info.gitInfo?.isWorktree ?? Boolean(live.worktreePath),
        provider: live.info.provider,
        external: Boolean(live.info.external),
        jsonlPath: live.externalState?.jsonlPath ?? live.jsonlPath,
        sessionId: live.providerBinding?.providerSessionId ?? live.sessionId ?? live.info.sessionId,
        configDir: live.info.configDir,
      };
    }).catch(() => null);
    if (!prep) return;

    try {
      const { gitDir, relocatedJsonlPath } = this.resolveSessionGitDirectory(prep);
      // Filesystem-only HEAD read — this runs every watcher tick, so it must
      // never spawn git.
      const headInfo = readGitHeadInfo(gitDir);
      const currentBranch = headInfo?.branch ?? null;
      const agentMovedDir = gitDir !== prep.cwd;
      const currentIsWorktree = agentMovedDir
        ? (headInfo?.isWorktree ?? true)
        : prep.currentIsWorktree;
      await this.enqueueInstanceMutation(id, (live) => {
        let changed = false;
        if (relocatedJsonlPath && live.jsonlPath !== relocatedJsonlPath) {
          live.jsonlPath = relocatedJsonlPath;
          if (live.providerBinding) live.providerBinding.transcriptPath = relocatedJsonlPath;
          if (live.watchState) this.pointWatcherAt(id, live, relocatedJsonlPath);
          changed = true;
        }
        if (currentBranch) {
          const directory = agentMovedDir ? gitDir : undefined;
          if (
            !live.info.gitInfo ||
            live.info.gitInfo.branch !== currentBranch ||
            live.info.gitInfo.isWorktree !== currentIsWorktree ||
            live.info.gitInfo.directory !== directory
          ) {
            live.info.gitInfo = {
              branch: currentBranch,
              isWorktree: currentIsWorktree,
              ...(directory ? { directory } : {}),
            };
            changed = true;
          }

          if (!live.info.originalGitBranch) {
            live.info.originalGitBranch = live.gitBranch ?? live.info.gitBranch ?? currentBranch;
            changed = true;
          }

          // An agent that moved itself into a worktree changed branches on
          // purpose — the banner is for the checkout moving under the chat.
          if (!agentMovedDir && live.info.originalGitBranch !== currentBranch) {
            const nextBranchChanged = {
              originalBranch: live.info.originalGitBranch,
              currentBranch,
            };
            if (
              !live.info.branchChanged ||
              live.info.branchChanged.originalBranch !== nextBranchChanged.originalBranch ||
              live.info.branchChanged.currentBranch !== nextBranchChanged.currentBranch
            ) {
              live.info.branchChanged = nextBranchChanged;
              changed = true;
            }
          } else if (live.info.branchChanged) {
            live.info.branchChanged = undefined;
            changed = true;
          }
        }
        if (changed) {
          this.dbSave(live);
          this.emitInstanceStatus(live);
        }
      });
    } finally {
      await this.enqueueInstanceMutation(id, (live) => {
        live.refreshingGitBranch = false;
      }).catch(() => {});
    }
  }

  private bootManagedInstance(id: string, instance: Instance): void {
    if (instance.info.external || instance.process) return;
    this.assertChatWritable(instance);

    const binding = instance.providerBinding;
    const resumeSessionId =
      binding?.providerSessionId ??
      instance.sessionId ??
      instance.info.sessionId ??
      extractResumeSessionId(binding?.resumeCursor);
    if (!resumeSessionId) return;

    const cwd = instance.actualCwd || instance.info.workingDirectory;
    const instanceConfig: CoreConfig = {
      ...this.baseConfig,
      workingDirectory: cwd,
      defaultRuntimeMode: instance.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
    };
    const existingSessionContext = getSessionContextFromRuntimePayload(binding?.runtimePayload);
    if (existingSessionContext && !instance.info.sessionContext) {
      instance.info.sessionContext = existingSessionContext;
    }
    if (hasSessionBootstrapBlock(instance.info.sessionContext, TASK_CONTEXT_BLOCK_KIND)) {
      instance.taskContextInjected = true;
    }
    if (hasSessionBootstrapBlock(instance.info.sessionContext, CUSTOM_INSTRUCTIONS_BLOCK_KIND)) {
      instance.customInstructionsInjected = true;
    }

    const proc = this.createProviderSession(instanceConfig, {
      readOnly: !!instance.info.aside,
      provider: instance.info.provider,
      resumeSessionId,
      model: instance.info.preferredModel,
      runtimeMode: instance.info.runtimeMode,
      allowedTools: this.getPersistedAllowedTools(resumeSessionId),
      modelOptions: instance.info.modelOptions,
      configDir: instance.info.configDir,
      instanceId: instance.info.id,
    });

    instance.process = proc;
    const procBinding = proc.getRuntimeBinding();
    instance.providerBinding = {
      ...binding,
      ...procBinding,
      provider: instance.info.provider,
      providerSessionId: resumeSessionId,
      transcriptPath: binding?.transcriptPath ?? instance.jsonlPath,
      runtimePayload: {
        ...(binding?.runtimePayload ?? {}),
        ...(procBinding.runtimePayload ?? {}),
      },
    };
    instance.sessionId = resumeSessionId;
    instance.info.sessionId = resumeSessionId;

    this.wireProcessEvents(id, proc);

    if (instance.info.status === "stopped") {
      this.setStatus(instance, "idle");
    } else {
      this.emitInstanceStatus(instance);
    }
    this.dbSave(instance);
  }

  /**
   * Return registered project directories, sorted by most recent activity.
   */
  getKnownDirectories(): { path: string; lastUsed: number }[] {
    try {
      return this._projectManager
        .listProjects()
        .filter((p) => existsSync(p.directory))
        .map((p) => ({ path: p.directory, lastUsed: p.lastActivityAt ?? p.createdAt }))
        .sort((a, b) => b.lastUsed - a.lastUsed);
    } catch {
      return [];
    }
  }

  /**
   * Aggregate project artifacts (memory, plans, sessions, tasks) for a given
   * project ID (the encoded directory name under ~/.claude/projects/).
   */
  /**
   * Resolve a project slug to the full encoded directory name under ~/.claude/projects/.
   * Accepts either:
   *   - Full encoded path (e.g., "-Users-erichermanson-projects-claude-relay") — exact match
   *   - Basename slug (e.g., "claude-relay") — scans for dirs ending with "-{slug}"
   * Returns the directory name or null if not found.
   */
  resolveProjectId(slug: string): string | null {
    // Default root first: the first account root that has the dir wins.
    for (const root of this.getProviderRoots("claude")) {
      const resolved = this.resolveProjectIdInRoot(join(root, "projects"), slug);
      if (resolved) return resolved;
    }
    return null;
  }

  private resolveProjectIdInRoot(projectsDir: string, slug: string): string | null {
    // Exact match first
    const exact = join(projectsDir, slug);
    try {
      if (statSync(exact).isDirectory()) return slug;
    } catch {
      /* not found */
    }

    // Scan for directories ending with "-{slug}"
    const suffix = `-${slug}`;
    try {
      const dirs = readdirSync(projectsDir).filter((d) => {
        if (!d.endsWith(suffix)) return false;
        try {
          return statSync(join(projectsDir, d)).isDirectory();
        } catch {
          return false;
        }
      });
      if (dirs.length === 1) return dirs[0];
      if (dirs.length > 1) {
        // Prefer the directory whose decoded path basename exactly matches the slug
        // (e.g. slug "relay" should prefer "-Users-...-relay" over "-Users-...-claude-relay")
        const exactBasename = dirs.find((d) => {
          const decoded = decodeProjectDir(d);
          return decoded.split("/").pop() === slug;
        });
        if (exactBasename) return exactBasename;

        // Fallback: pick most recently modified (by newest JSONL mtime)
        let best = dirs[0];
        let bestMtime = 0;
        for (const d of dirs) {
          try {
            const files = readdirSync(join(projectsDir, d)).filter((f) => f.endsWith(".jsonl"));
            for (const f of files) {
              try {
                const mt = statSync(join(projectsDir, d, f)).mtimeMs;
                if (mt > bestMtime) {
                  bestMtime = mt;
                  best = d;
                }
              } catch {
                /* skip */
              }
            }
          } catch {
            /* skip */
          }
        }
        return best;
      }
    } catch {
      /* ignore */
    }

    return null;
  }

  getGlobalStats(): {
    sessionCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  } {
    return this.db.getGlobalStats();
  }

  /**
   * Project artifacts (memory, plans, skills, stats). `options.claudeRoots`
   * scopes the Claude-side reads (memory, plans, user skills): one account's
   * login root (the default account's server dir included), or `[]` for an
   * account with no Claude login. Absent = the union across every account
   * root, default first — the single-account/legacy read.
   */
  /**
   * Recently read Skills & Plugins catalogs, keyed by project + the login
   * dirs read (not the account id, so a replaced or removed login never
   * serves the previous login's skills).
   */
  private readonly skillCatalogCache = new Map<
    string,
    { at: number; ttl: number; settled: boolean; result: Promise<SkillCatalogResponse> }
  >();

  /**
   * The Skills & Plugins catalog for a project, as seen by each provider the
   * account has a login for. Cached for a minute (`refresh` bypasses it, but
   * joins a read already in flight) because reading it can spawn a
   * short-lived provider process per provider; a degraded answer (a provider
   * fell back or lost its plugin list) is kept only briefly. Null when the
   * project is unknown.
   */
  getSkillCatalog(
    projectId: string,
    accountId: string | undefined,
    options: { refresh?: boolean } = {},
  ): Promise<SkillCatalogResponse> | null {
    const project = this._projectManager.getProject(projectId);
    if (!project) return null;
    const targets = this.getAvailableProviders().flatMap(({ provider }) => {
      const login = this.accounts.resolveLogin(accountId, provider);
      return login.available ? [{ provider, configDir: login.configDir }] : [];
    });
    const key = [project.id, ...targets.map((t) => `${t.provider}=${t.configDir ?? ""}`)].join(
      "\u0000",
    );
    const now = Date.now();
    for (const [k, entry] of this.skillCatalogCache) {
      if (entry.settled && now - entry.at >= entry.ttl) this.skillCatalogCache.delete(k);
    }
    const cached = this.skillCatalogCache.get(key);
    if (cached && (!cached.settled || !options.refresh)) return cached.result;

    const logger = this.baseConfig.logger;
    const result = Promise.all(
      targets.map(({ provider, configDir }) =>
        listProviderSkillCatalog(provider, { cwd: project.directory, configDir, logger }),
      ),
    ).then((providers) => ({ providers, fetchedAt: Date.now() }));
    const entry = { at: now, ttl: SKILL_CATALOG_TTL_MS, settled: false, result };
    this.skillCatalogCache.set(key, entry);
    result.then(
      (catalog) => {
        entry.settled = true;
        entry.at = Date.now();
        if (catalog.providers.some((p) => p.error || p.warning)) {
          entry.ttl = SKILL_CATALOG_DEGRADED_TTL_MS;
        }
      },
      // A failed read must not be served from the cache.
      () => {
        if (this.skillCatalogCache.get(key) === entry) this.skillCatalogCache.delete(key);
      },
    );
    return result;
  }

  getProjectArtifacts(
    projectId: string,
    options: { claudeRoots?: string[]; codexRoots?: string[] } = {},
  ): ProjectArtifacts | null {
    const registeredProject = this._projectManager.getProject(projectId);
    const resolvedId = registeredProject ? null : this.resolveProjectId(projectId);
    const claudeRoots = options.claudeRoots ?? this.getProviderRoots("claude");

    // One Claude metadata dir per account root (`<root>/projects/<encoded>`),
    // default root first, keeping only the ones that exist. Empty for projects
    // whose sessions all come from other providers (e.g. Codex-only).
    const projectDirsByRoot: Array<{ root: string; projectDir: string }> = [];
    for (const root of claudeRoots) {
      const claudeProjectsDir = join(root, "projects");
      const candidate = registeredProject
        ? this.cwdToProjectDir(registeredProject.directory, claudeProjectsDir)
        : resolvedId
          ? join(claudeProjectsDir, resolvedId)
          : null;
      if (candidate && existsSync(candidate))
        projectDirsByRoot.push({ root, projectDir: candidate });
    }

    // Resolve real path — JSONL cwd is authoritative, with instance-based fallback.
    let directory = registeredProject?.directory ?? "";
    if (projectDirsByRoot.length > 0) {
      const jsonlFiles: Array<{ path: string; mtime: number }> = [];
      for (const { projectDir } of projectDirsByRoot) {
        try {
          for (const f of readdirSync(projectDir)) {
            if (!f.endsWith(".jsonl")) continue;
            const fullPath = join(projectDir, f);
            try {
              jsonlFiles.push({ path: fullPath, mtime: statSync(fullPath).mtimeMs });
            } catch {
              /* vanished */
            }
          }
        } catch {
          /* ignore */
        }
      }

      if (jsonlFiles.length > 0) {
        jsonlFiles.sort((a, b) => b.mtime - a.mtime);
        try {
          const head = readTranscriptFirstLine(jsonlFiles[0].path) ?? "";
          const parsed = JSON.parse(head);
          if (parsed.cwd && existsSync(parsed.cwd)) directory = parsed.cwd;
        } catch {
          /* fall back below */
        }
      }
    }

    // Fallback: check active instances whose encoded workingDirectory matches
    if (!directory && resolvedId) {
      for (const instance of this.instances.values()) {
        if (instance.info.workingDirectory.replace(/[^A-Za-z0-9_-]/g, "-") === resolvedId) {
          directory = instance.info.workingDirectory;
          break;
        }
      }
    }

    // Fallback: match instances by directory basename (for non-Claude providers like Codex)
    if (!directory) {
      for (const instance of this.instances.values()) {
        const basename = instance.info.workingDirectory.split("/").pop() || "";
        if (basename === projectId) {
          directory = instance.info.workingDirectory;
          break;
        }
      }
    }

    if (!directory && !resolvedId && !registeredProject) return null;

    // Last resort: filesystem-validated decode
    if (!directory && resolvedId) {
      directory = decodeProjectDir(resolvedId);
    }

    // Memory — the first account root (default first) that has one.
    let memory: string | null = null;
    for (const { projectDir } of projectDirsByRoot) {
      try {
        memory = readFileSync(join(projectDir, "memory", "MEMORY.md"), "utf-8");
        break;
      } catch {
        /* no memory file in this root */
      }
    }

    // CLAUDE.md from project root
    let claudeMd: string | null = null;
    if (directory) {
      try {
        claudeMd = readFileSync(join(directory, "CLAUDE.md"), "utf-8");
      } catch {
        /* no CLAUDE.md */
      }
    }

    // README.md from project root (last-resort fallback)
    let readmeMd: string | null = null;
    if (directory) {
      try {
        readmeMd = readFileSync(join(directory, "README.md"), "utf-8");
      } catch {
        /* no README.md */
      }
    }

    // Plans — Claude-specific: collect slugs from JSONL files, then check {claudeDir}/plans/.
    // Skipped entirely for non-Claude projects (projectDir is null).
    // Each account root has its own `plans/` dir; plans are unioned across
    // roots with the default first (a slug seen in one root isn't re-added).
    const plans: ProjectPlan[] = [];
    const seenSlugs = new Set<string>();
    for (const { root: claudeRoot, projectDir } of projectDirsByRoot)
      try {
        const jsonlFiles = readdirSync(projectDir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => join(projectDir, f));

        // Pass 1: slug-based discovery (fast — reads first 32KB of each JSONL)
        for (const jsonlPath of jsonlFiles) {
          const slug = this.extractSlugFromJsonl(jsonlPath);
          if (slug && !seenSlugs.has(slug)) {
            seenSlugs.add(slug);
            const planPath = join(claudeRoot, "plans", `${slug}.md`);
            try {
              const content = readFileSync(planPath, "utf-8");
              // Use the JSONL session mtime (when the plan was last used) rather than
              // the plan file mtime (when the plan was written — often a one-time event)
              let mtime: number;
              try {
                mtime = statSync(jsonlPath).mtimeMs;
              } catch {
                mtime = statSync(planPath).mtimeMs;
              }
              let title = slug;
              for (const line of content.split("\n")) {
                if (line.startsWith("# ")) {
                  title = line.slice(2).trim();
                  break;
                }
              }
              plans.push({ slug, title, modifiedAt: mtime, content });
            } catch {
              /* plan file missing */
            }
          }
        }

        // Pass 2: discover plans with custom filenames (not matching session slug).
        // Check plan files on disk that weren't found via slug, then search JSONL
        // content for references to them (Write/Edit tool calls to ~/.claude/plans/).
        const plansDir = join(claudeRoot, "plans");
        try {
          const undiscovered = readdirSync(plansDir)
            .filter((f) => f.endsWith(".md"))
            .map((f) => f.slice(0, -3))
            .filter((s) => !seenSlugs.has(s));

          if (undiscovered.length > 0) {
            for (const jsonlPath of jsonlFiles) {
              if (undiscovered.length === 0) break;
              try {
                let hasPlansDirectory = false;
                const referencedSlugs = new Set<string>();
                for (const line of readTranscriptLines(jsonlPath)) {
                  if (line.includes(`${claudeRoot}/plans/`)) hasPlansDirectory = true;
                  if (!line.includes("plans/")) continue;
                  for (const slug of undiscovered) {
                    if (line.includes(`plans/${slug}.md`)) referencedSlugs.add(slug);
                  }
                }
                if (!hasPlansDirectory) continue;
                for (let i = undiscovered.length - 1; i >= 0; i--) {
                  const planSlug = undiscovered[i];
                  if (referencedSlugs.has(planSlug)) {
                    seenSlugs.add(planSlug);
                    undiscovered.splice(i, 1);
                    const planPath = join(plansDir, `${planSlug}.md`);
                    try {
                      const content = readFileSync(planPath, "utf-8");
                      let mtime: number;
                      try {
                        mtime = statSync(jsonlPath).mtimeMs;
                      } catch {
                        mtime = statSync(planPath).mtimeMs;
                      }
                      let title = planSlug;
                      for (const line of content.split("\n")) {
                        if (line.startsWith("# ")) {
                          title = line.slice(2).trim();
                          break;
                        }
                      }
                      plans.push({
                        slug: planSlug,
                        title,
                        modifiedAt: mtime,
                        content,
                      });
                    } catch {
                      /* plan file missing */
                    }
                  }
                }
              } catch {
                /* read error */
              }
            }
          }
        } catch {
          /* plans dir missing */
        }

        plans.sort((a, b) => a.modifiedAt - b.modifiedAt);
      } catch {
        /* ignore */
      }

    // Backfill transcript-derived stats/model metadata for unopened historical sessions
    // in this project before aggregating usage.
    this.backfillProjectTranscriptStats(directory);

    // Aggregate token/cost stats from DB
    const baseStats = this.db.getProjectStats(directory);
    const modelUsage = this.db.getProjectModelStats(directory);
    const stats = { ...baseStats, modelUsage };

    // GitHub URL from git remote
    // Cached on the project row (refreshed asynchronously by ProjectManager).
    const githubUrl =
      registeredProject?.remoteUrl ??
      this._projectManager.getProjectByDirectory(directory)?.remoteUrl ??
      null;

    // Active task records are retained here for older clients. Task history is
    // loaded only by the scoped task routes. Corruption must not make the
    // otherwise unrelated Project overview fail to initialize.
    let tasks: ProjectArtifacts["tasks"] = null;
    try {
      tasks = hasTasks(directory) ? loadTasks(directory) : null;
    } catch (error) {
      this.baseConfig.logger.warn(
        `[InstanceManager] Could not load task files for Project artifacts in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Skills
    // User-level Claude skills come from the scoped login (the first root;
    // the default account's dir in the aggregate case) — none for an account
    // without a Claude login.
    // Same for Codex when an account was asked for: its CODEX_HOME, or none.
    const skills = discoverSkills(directory || undefined, {
      claudeDir: claudeRoots.length ? claudeRoots[0] : null,
      ...(options.codexRoots ? { codexDir: options.codexRoots[0] ?? null } : {}),
    });

    const resolvedProjectId =
      registeredProject?.id ??
      this._projectManager.getProjectByDirectory(directory)?.id ??
      resolvedId ??
      projectId;

    const projectSlug =
      registeredProject?.slug ??
      (directory ? this._projectManager.getProjectByDirectory(directory)?.slug : undefined);

    return {
      projectId: resolvedProjectId,
      projectSlug,
      directory,
      memory,
      claudeMd,
      readmeMd,
      plans,
      stats,
      githubUrl,
      isGitRepo: Boolean(directory) && isGitRepo(directory),
      tasks,
      skills,
    };
  }

  /**
   * Scan a project directory for an icon. Thin wrapper around the pure
   * `findProjectIcon` scanner — passes through the project name/slug so the
   * scanner can apply path-aware bias in monorepos (where multiple apps may
   * all have equally-scored icons).
   */
  private scanProjectIcon(dir: string): string | null {
    const project = this._projectManager.getProjectByDirectory(dir);
    const projectNames = project ? [project.name, project.slug] : [];
    return findProjectIcon(dir, { projectNames });
  }

  /**
   * Return a map of project directory → icon file path for all known projects.
   * Scans lazily (once per directory) and caches the result.
   */
  getProjectIcons(): Record<string, string> {
    const dirs = new Set<string>();
    for (const instance of this.instances.values()) {
      dirs.add(instance.info.workingDirectory);
    }
    const result: Record<string, string> = {};
    for (const dir of dirs) {
      if (!this.projectIconCache.has(dir)) {
        this.projectIconCache.set(dir, this.scanProjectIcon(dir));
      }
      const icon = this.projectIconCache.get(dir);
      if (icon) result[dir] = icon;
    }
    return result;
  }

  private extractSlugFromJsonl(filePath: string): string | null {
    let fd: number;
    try {
      fd = openSync(filePath, "r");
    } catch {
      return null;
    }
    try {
      const buf = Buffer.alloc(32768);
      const bytesRead = readSync(fd, buf, 0, 32768, 0);
      const head = buf.toString("utf-8", 0, bytesRead);
      for (const line of head.split("\n")) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.slug) return entry.slug;
        } catch {
          /* partial line at end of buffer */
        }
      }
    } finally {
      closeSync(fd);
    }
    return null;
  }

  get defaultWorkingDirectory(): string {
    return this.baseConfig.workingDirectory;
  }

  private get processingAtShutdownPath(): string {
    return join(this.baseConfig.dbPath, "..", "processing-at-shutdown.json");
  }

  async stopAllGracefully(): Promise<void> {
    this.stopDiscovery();
    this.fileStatsDebouncer.cancelAll();
    await this.flushInstanceMutations();
    this.shuttingDown = true;
    this.stopRateLimitPolling();
    this.clearDelegationTimers();

    const instances = [...this.instances.values()];
    const processingIds: string[] = [];

    for (const instance of instances) {
      const wasProcessing = instance.process?.isProcessing ?? false;
      if (
        wasProcessing &&
        !instance.info.external &&
        !this.recentlyAutoContinued.has(instance.info.id) &&
        !this.activeAutomationTurns.has(instance.info.id)
      ) {
        processingIds.push(instance.info.id);
      }
      if (wasProcessing) {
        try {
          instance.process?.interrupt();
        } catch {
          // best-effort
        }
      }
    }

    await Promise.all(
      instances.map(async (instance) => {
        try {
          if (instance.process) {
            await Promise.resolve(instance.process.close());
          }
          instance.info.status = "stopped";
          if (instance.sessionId) {
            this.db.updateLastActivity(instance.sessionId, instance.info.lastActivityAt);
          }
        } catch (err) {
          this.baseConfig.logger.warn(
            `[InstanceManager] Error closing instance ${instance.info.id} during shutdown: ${String(err)}`,
          );
        }
      }),
    );

    await this.flushInstanceMutations();

    try {
      if (processingIds.length > 0) {
        writeFileSync(this.processingAtShutdownPath, JSON.stringify(processingIds));
      } else if (existsSync(this.processingAtShutdownPath)) {
        unlinkSync(this.processingAtShutdownPath);
      }
    } catch {
      // best-effort
    }

    try {
      this.db.checkpointWal();
    } catch {
      // best-effort
    }

    this.instances.clear();
    this.instanceMutationChains.clear();
    this.staleCounts.clear();
    this.transcriptParseCache.clear();
    this.transcriptParseCacheBytes = 0;
    this.db.close();
  }

  stopAll(): void {
    this.shuttingDown = true;
    this.stopRateLimitPolling();
    this.clearDelegationTimers();
    this.fileStatsDebouncer.cancelAll();
    // Flush a pending (debounced) provider-state write now rather than
    // losing the last half-second of account/rate-limit state — or letting
    // the timer fire after the caller has torn the environment down.
    if (this._persistStateTimeout !== null) {
      clearTimeout(this._persistStateTimeout);
      this._persistStateTimeout = null;
      persistProviderState(
        this._providerStateFilePath,
        Array.from(this.providerGlobalState.values()),
      );
    }
    const processingIds: string[] = [];
    for (const instance of this.instances.values()) {
      const wasProcessing = instance.process?.isProcessing ?? false;
      if (instance.process) {
        void Promise.resolve(instance.process.close());
      }
      instance.info.status = "stopped";
      if (instance.sessionId) {
        this.db.updateLastActivity(instance.sessionId, instance.info.lastActivityAt);
      }
      if (
        wasProcessing &&
        !instance.info.external &&
        !this.recentlyAutoContinued.has(instance.info.id) &&
        !this.activeAutomationTurns.has(instance.info.id)
      ) {
        processingIds.push(instance.info.id);
      }
    }
    // Persist which instances were mid-turn so we can auto-continue after restart
    try {
      if (processingIds.length > 0) {
        writeFileSync(this.processingAtShutdownPath, JSON.stringify(processingIds));
      } else {
        if (existsSync(this.processingAtShutdownPath)) unlinkSync(this.processingAtShutdownPath);
      }
    } catch {
      // best-effort
    }
    this.instances.clear();
    this.instanceMutationChains.clear();
    this.staleCounts.clear();
    this.transcriptParseCache.clear();
    this.transcriptParseCacheBytes = 0;
    this.stopDiscovery();
    try {
      this.db.checkpointWal();
    } catch {
      // best-effort
    }
    this.db.close();
  }

  // ===========================================================================
  // External session discovery
  // ===========================================================================

  startDiscovery(): void {
    this.discoverExisting();
    this.discoveryInterval = setInterval(() => {
      this.discoverExisting();
    }, DISCOVERY_INTERVAL);
    this.startTaskWatcher();
    this.baseConfig.logger.debug("[InstanceManager] Session discovery started");
  }

  /** Refresh external sessions after wake without creating another poll timer. */
  reconcile(): Promise<void> {
    return this.discoverExisting();
  }

  getRuntimeStatus(): { activeCount: number; pendingCount: number } {
    let activeCount = 0;
    let pendingCount = 0;
    for (const instance of this.instances.values()) {
      if (instance.info.external) continue;
      if (instance.info.status === "processing" || instance.process?.isProcessing) activeCount++;
      if (
        instance.info.pendingPermission ||
        instance.info.pendingTool ||
        instance.info.pendingPlan ||
        instance.pendingMessages?.length
      )
        pendingCount++;
    }
    // Commands already admitted to a per-Chat queue must finish before an update.
    pendingCount += this.instanceMutationChains.size;
    // Admitted/in-flight automation runs (not capacity-waiting jobs) count too.
    pendingCount += this.automationPendingProvider?.() ?? 0;
    return { activeCount, pendingCount };
  }

  /** Synchronous gate: no new managed work can race an idle update decision. */
  quiesceIfIdle(): boolean {
    const { activeCount, pendingCount } = this.getRuntimeStatus();
    if (activeCount || pendingCount) return false;
    this.acceptingMessages = false;
    this.automationHoldHandler?.(true);
    return true;
  }

  stopDiscovery(): void {
    if (this.discoveryInterval) {
      clearInterval(this.discoveryInterval);
      this.discoveryInterval = null;
    }
    for (const interval of this.watchIntervals.values()) {
      clearInterval(interval);
    }
    this.watchIntervals.clear();
    if (this.taskWatchInterval) {
      clearInterval(this.taskWatchInterval);
      this.taskWatchInterval = null;
    }
    for (const watched of this.taskWatchers.values()) watched.watcher.close();
    this.taskWatchers.clear();
    for (const timeout of this.taskWatchDebounces.values()) clearTimeout(timeout);
    this.taskWatchDebounces.clear();
  }

  /** Broadcast a scoped invalidation after a server-side task mutation. */
  notifyTasksChanged(projectId: string): void {
    this.emit("tasks:changed", projectId);
  }

  private taskRelayIdentity(directory: string): string {
    try {
      const stat = statSync(join(directory, ".relay"));
      return `${stat.dev}:${stat.ino}`;
    } catch {
      return "missing";
    }
  }

  /** One task watcher per project, on its main checkout. */
  private currentTaskWatchScopes(): TaskWatchScope[] {
    return this._projectManager.listProjects().map((project) => ({
      key: project.id,
      projectId: project.id,
      directory: project.directory,
    }));
  }

  private isTaskWatchEvent(filename: string | Buffer | null, watchingRelay: boolean): boolean {
    if (filename === null) return true;
    const path = filename.toString().replaceAll("\\", "/");
    if (watchingRelay) {
      return (
        path === "tasks.json" ||
        path === "tasks" ||
        path.startsWith("tasks/") ||
        path === "task-discussion" ||
        path.startsWith("task-discussion/")
      );
    }
    return path === ".relay" || path.startsWith(".relay/");
  }

  private scheduleTaskInvalidation(scope: TaskWatchScope): void {
    const existing = this.taskWatchDebounces.get(scope.key);
    if (existing) clearTimeout(existing);
    const timeout = setTimeout(() => {
      this.taskWatchDebounces.delete(scope.key);
      this.emit("tasks:changed", scope.projectId);
    }, TASK_WATCH_DEBOUNCE_MS);
    this.taskWatchDebounces.set(scope.key, timeout);
  }

  private closeTaskWatcher(key: string): void {
    this.taskWatchers.get(key)?.watcher.close();
    this.taskWatchers.delete(key);
    const timeout = this.taskWatchDebounces.get(key);
    if (timeout) clearTimeout(timeout);
    this.taskWatchDebounces.delete(key);
  }

  private addTaskWatcher(scope: TaskWatchScope): void {
    const relayIdentity = this.taskRelayIdentity(scope.directory);
    const watchingRelay = relayIdentity !== "missing";
    const target = watchingRelay ? join(scope.directory, ".relay") : scope.directory;
    try {
      const watcher = watchFs(target, { recursive: watchingRelay }, (_event, filename) => {
        if (this.isTaskWatchEvent(filename, watchingRelay)) {
          this.scheduleTaskInvalidation(scope);
          // A newly created or wholesale-replaced `.relay` directory requires
          // rebinding the watcher to the new inode. Normal file replacement is
          // already covered by the recursive watcher.
          if (!watchingRelay || filename === null) {
            queueMicrotask(() => {
              if (!this.shuttingDown) this.reconcileTaskWatchers();
            });
          }
        }
      });
      watcher.on("error", (error) => {
        this.baseConfig.logger.warn(
          `[InstanceManager] Task watcher failed for ${scope.directory}: ${error.message}`,
        );
        if (this.taskWatchers.get(scope.key)?.watcher === watcher) {
          this.closeTaskWatcher(scope.key);
        }
      });
      this.taskWatchers.set(scope.key, { watcher, directory: scope.directory, relayIdentity });
    } catch (error) {
      this.baseConfig.logger.warn(
        `[InstanceManager] Could not watch task files in ${scope.directory}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private reconcileTaskWatchers(): void {
    if (this.shuttingDown || !this.taskWatchInterval) return;
    const activeKeys = new Set<string>();
    for (const scope of this.currentTaskWatchScopes()) {
      activeKeys.add(scope.key);
      const existing = this.taskWatchers.get(scope.key);
      const relayIdentity = this.taskRelayIdentity(scope.directory);
      if (
        existing &&
        existing.directory === scope.directory &&
        existing.relayIdentity === relayIdentity
      ) {
        continue;
      }
      if (existing) {
        this.closeTaskWatcher(scope.key);
        this.scheduleTaskInvalidation(scope);
      }
      this.addTaskWatcher(scope);
    }

    for (const key of this.taskWatchers.keys()) {
      if (!activeKeys.has(key)) this.closeTaskWatcher(key);
    }
  }

  private startTaskWatcher(): void {
    if (this.taskWatchInterval) return;
    this.taskWatchInterval = setInterval(
      () => this.reconcileTaskWatchers(),
      TASK_WATCH_RECONCILE_INTERVAL,
    );
    this.reconcileTaskWatchers();
  }

  private async discoverExisting(): Promise<void> {
    if (this.discovering) return; // Prevent overlapping discovery polls
    this.discovering = true;
    const t0 = performance.now();
    let discoverMs = 0;
    let gitRefreshMs = 0;
    let gitRefreshCount = 0;
    let stats: DiscoveryPollStats = emptyDiscoveryPollStats();
    try {
      const discoverStartedAt = performance.now();
      stats = await this.discoverExistingInner();
      discoverMs = performance.now() - discoverStartedAt;

      // Throttle git-branch refresh — no need to run every discovery cycle
      const now = Date.now();
      if (now - this.lastGitRefreshAt >= GIT_REFRESH_INTERVAL) {
        this.lastGitRefreshAt = now;
        const refreshTargets = Array.from(this.instances.entries()).filter(
          ([, instance]) => instance.externalState || instance.watchState || instance.process,
        );
        gitRefreshCount = refreshTargets.length;
        const gitRefreshStartedAt = performance.now();
        await Promise.all(
          refreshTargets.map(([instanceId, instance]) =>
            this.refreshGitBranchStateAsync(instanceId, instance).catch((err) => {
              this.baseConfig.logger.debug(
                `[Discover] Git branch refresh failed for ${instanceId}:`,
                err instanceof Error ? err.message : err,
              );
            }),
          ),
        );
        gitRefreshMs = performance.now() - gitRefreshStartedAt;
      }
    } catch (err) {
      this.baseConfig.logger.debug(
        "[Discovery] Error during discovery poll:",
        err instanceof Error ? err.message : err,
      );
    } finally {
      this.discovering = false;
      const totalMs = performance.now() - t0;
      if (totalMs > SLOW_DISCOVERY_WARN_MS) {
        this.baseConfig.logger.warn(
          formatSlowDiscoveryWarning({
            totalMs,
            discoverMs,
            stats,
            gitRefreshMs,
            gitRefreshCount,
          }),
        );
      }
    }
  }

  private async discoverExistingInner(): Promise<DiscoveryPollStats> {
    const discovery = normalizeDiscoveryResult(await this.discoverExternalSessions());
    const discoveredSessions = discovery.sessions;
    if (discoveredSessions.length === 0) {
      const stale = this.removeStaleExternals(new Set());
      return {
        externalSessionCount: 0,
        activeSessionCount: 0,
        staleCheckedCount: stale.staleCount,
        endedCount: stale.endedCount,
        providerTimings: discovery.timings,
      };
    }

    // Collect managed session identity keys for dedup (session IDs + transcript paths)
    const managedKeys = this.collectManagedSessionKeys();

    const activeSessions = collectActiveExternalSessions({
      sessions: discoveredSessions,
      managedProviderSessionIds: managedKeys.providerSessionIds,
      isRegisteredProject: (cwd) => !!this.getRegisteredProjectForDirectory(cwd),
    });

    // Track known JSONL paths (external + managed)
    const knownJsonls = buildKnownJsonlMap({
      instances: Array.from(this.instances.entries()).map(([instanceId, instance]) => ({
        id: instanceId,
        externalJsonlPath: instance.externalState?.jsonlPath,
        jsonlPath: instance.jsonlPath,
      })),
      managedTranscriptPaths: managedKeys.transcriptPaths,
    });

    // Eagerly reserve Claude JSONL paths for managed instances that haven't captured
    // their session yet. Without this, an external Claude process in the same CWD can
    // pick up the managed instance's JSONL (the most recently modified) and duplicate it.
    const reservedKnownJsonls = new Set(knownJsonls.keys());
    this.reservePendingManagedClaudeJsonls(reservedKnownJsonls);
    for (const reservedPath of reservedKnownJsonls) {
      if (!knownJsonls.has(reservedPath)) {
        knownJsonls.set(reservedPath, "__reserved_managed__");
      }
    }

    // Remove external instances that are no longer active
    const stale = this.removeStaleExternals(new Set(activeSessions.keys()));

    // Discover new sessions (and upgrade restored stopped externals)
    for (const [jsonlPath, active] of activeSessions) {
      // Skip JSONL paths from instances the user recently deleted — the
      // subprocess may still be alive for a few seconds after removal.
      if (this.isJsonlDismissed(jsonlPath)) continue;

      if (knownJsonls.has(jsonlPath)) {
        // Check if this is a restored stopped external that should be upgraded to active
        const existingId = knownJsonls.get(jsonlPath)!;
        const existing = this.instances.get(existingId);
        if (existing && existing.info.external && existing.info.status === "stopped") {
          this.upgradeRestoredExternal(existingId, existing, jsonlPath);
        }
        // Update PID on existing external instances (PIDs can change across restarts)
        if (existing?.externalState && active.pid !== undefined) {
          existing.externalState.pid = active.pid;
        }
        continue;
      }

      try {
        // Auto-unarchive: if this session is archived in DB, restore it
        const archivedRow = this.db.getByJsonlPath(jsonlPath);
        if (archivedRow?.archived) {
          this.db.unarchive(archivedRow.session_id);
        }

        // Check for plan-continuation parent (explicit reference in first message)
        const planParent = this.findPlanParent(jsonlPath);
        const parentSessionId = planParent?.sessionId || planParent?.info.sessionId;
        await this.addExternalInstance(
          active.provider,
          active.sessionId,
          jsonlPath,
          parentSessionId,
          active.pid,
        );
      } catch (err) {
        this.baseConfig.logger.debug(`[InstanceManager] Failed to add external session: ${err}`);
      }
    }

    return {
      externalSessionCount: discoveredSessions.length,
      activeSessionCount: activeSessions.size,
      staleCheckedCount: stale.staleCount,
      endedCount: stale.endedCount,
      providerTimings: discovery.timings,
    };
  }

  private async discoverExternalSessions() {
    const managedPids = new Set<number>();
    for (const [, instance] of this.instances) {
      const pid = instance.process?.pid;
      if (pid !== undefined) managedPids.add(pid);
    }
    return discoverLiveExternalSessions(this.getProviderContext(), managedPids, {
      // Same window removeStaleExternals trusts as "still active" evidence.
      transcriptActivityWindowMs: DISCOVERY_INTERVAL * STALE_THRESHOLD,
    });
  }

  private cwdToProjectDir(cwd: string, projectsDir: string): string | null {
    const encoded = cwd.replace(/[^A-Za-z0-9_-]/g, "-");
    const projectDir = join(projectsDir, encoded);
    return existsSync(projectDir) ? projectDir : null;
  }

  /** Return the N most recently modified JSONL files in a project dir */
  private findRecentJsonls(projectDir: string, count: number): string[] {
    try {
      const files = readdirSync(projectDir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => {
          const fullPath = join(projectDir, f);
          try {
            return { path: fullPath, mtime: statSync(fullPath).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((f): f is { path: string; mtime: number } => f !== null);

      files.sort((a, b) => b.mtime - a.mtime);
      return files.slice(0, count).map((f) => f.path);
    } catch {
      return [];
    }
  }

  private collectManagedSessionKeys(options?: { includePersisted?: boolean }): {
    providerSessionIds: Set<string>;
    transcriptPaths: Set<string>;
  } {
    return collectManagedSessionKeys({
      persistedRows:
        options?.includePersisted !== false ? this.db.getManagedSessionKeys() : undefined,
      liveInstances: Array.from(this.instances.values()).map((instance) =>
        this.toManagedShadowIdentity(instance),
      ),
    });
  }

  private collapseManagedDuplicates(preferredInstanceId?: string): void {
    const activeRows = this.db.getManagedDuplicateCandidates();
    const archived = new Set<string>();

    for (let i = 0; i < activeRows.length; i++) {
      const seed = activeRows[i];
      if (archived.has(seed.instance_id)) continue;

      const cluster = [seed];
      for (let j = i + 1; j < activeRows.length; j++) {
        const candidate = activeRows[j];
        if (archived.has(candidate.instance_id)) continue;
        if (cluster.some((row) => isSameManagedSessionIdentity(row, candidate))) {
          cluster.push(candidate);
        }
      }

      if (cluster.length < 2) continue;

      let canonical = cluster[0];
      for (const row of cluster.slice(1)) {
        if (compareManagedCanonicalRows(row, canonical, preferredInstanceId) > 0) {
          canonical = row;
        }
      }

      for (const row of cluster) {
        if (row.instance_id === canonical.instance_id) continue;
        archived.add(row.instance_id);
        this.db.archiveManaged(row.instance_id);
        this.db.archiveByInstanceId(row.instance_id);
        this.baseConfig.logger.warn(
          `[InstanceManager] Archived duplicate managed session ${row.instance_id} in favor of ${canonical.instance_id} (${canonical.provider_session_id ?? canonical.transcript_path ?? "unknown"})`,
        );
      }
    }
  }

  private reservePendingManagedClaudeJsonls(knownJsonls: Set<string>): void {
    const recentJsonlsByProjectDir = new Map<string, string[]>();
    for (const instance of this.instances.values()) {
      if (instance.info.external || instance.jsonlPath) continue;
      if (instance.info.provider !== "claude") continue;
      const cwd = instance.actualCwd || instance.info.workingDirectory;
      const encoded = cwd.replace(/[^A-Za-z0-9_-]/g, "-");
      // A bound chat's JSONL lands under its own account root.
      const projectDir = join(this.providerDirsFor(instance).claude, "projects", encoded);
      if (!existsSync(projectDir)) continue;
      let recentJsonls = recentJsonlsByProjectDir.get(projectDir);
      if (!recentJsonls) {
        recentJsonls = this.findRecentJsonls(projectDir, 5);
        recentJsonlsByProjectDir.set(projectDir, recentJsonls);
      }
      for (const candidate of recentJsonls) {
        if (!knownJsonls.has(candidate)) {
          knownJsonls.add(candidate);
          break;
        }
      }
    }
  }

  private removeStaleExternals(activeJsonlPaths: Set<string>): {
    staleCount: number;
    endedCount: number;
  } {
    let staleCount = 0;
    let endedCount = 0;

    for (const [instanceId, instance] of this.instances) {
      if (!instance.externalState) continue;

      if (activeJsonlPaths.has(instance.externalState.jsonlPath)) {
        // Found in active set — reset stale counter
        this.staleCounts.delete(instanceId);
        continue;
      }

      // Not found in ps/lsof — check JSONL mtime as secondary signal
      const jsonlPath = instance.externalState.jsonlPath;
      try {
        const mtime = statSync(jsonlPath).mtimeMs;
        const age = Date.now() - mtime;
        if (age < DISCOVERY_INTERVAL * STALE_THRESHOLD) {
          // JSONL was recently modified — session is likely still active
          this.staleCounts.delete(instanceId);
          continue;
        }
      } catch {
        // File gone — proceed to stale tracking
      }

      // Increment stale counter
      const count = (this.staleCounts.get(instanceId) || 0) + 1;
      this.staleCounts.set(instanceId, count);

      if (count < STALE_THRESHOLD) {
        staleCount++;
        continue;
      }

      // Grace period exceeded — mark as stopped
      this.staleCounts.delete(instanceId);
      instance.jsonlPath = instance.externalState.jsonlPath;
      instance.sessionId = instance.sessionId || instance.externalState.sessionId;
      delete instance.externalState;

      // Stop the JSONL watcher — session is no longer active
      const watchInterval = this.watchIntervals.get(instanceId);
      if (watchInterval) {
        clearInterval(watchInterval);
        this.watchIntervals.delete(instanceId);
      }

      this.setStatus(instance, "stopped");
      if (instance.sessionId) {
        this.db.updateLastActivity(instance.sessionId, instance.info.lastActivityAt);
      }
      endedCount++;
    }

    if (staleCount > 0) {
      this.baseConfig.logger.debug(
        `[InstanceManager] ${staleCount} external session(s) not found in ps`,
      );
    }
    if (endedCount > 0) {
      this.baseConfig.logger.info(`[InstanceManager] ${endedCount} external session(s) ended`);
    }

    return { staleCount, endedCount };
  }

  /**
   * Upgrade a restored stopped external session to active — called when
   * discovery finds a running claude process with a JSONL that matches
   * a stopped instance from the manifest.
   */
  private upgradeRestoredExternal(instanceId: string, instance: Instance, jsonlPath: string): void {
    const sessionId = instance.sessionId || jsonlPath.split("/").pop()?.replace(".jsonl", "") || "";

    let fileSize: number;
    try {
      fileSize = statSync(jsonlPath).size;
    } catch {
      return;
    }

    instance.externalState = {
      jsonlPath,
      sessionId,
      // PID will be populated by the next discovery cycle
    };

    instance.watchState = createWatchState(jsonlPath, fileSize, instance.info.stats);

    this.startWatching(instanceId, instance);
    this.setStatus(instance, "idle");
    this.dbSave(instance);

    this.baseConfig.logger.debug(
      `[InstanceManager] Upgraded restored session "${instance.info.name}" to active`,
    );
  }

  private async addExternalInstance(
    provider: ProviderKind,
    sessionId: string,
    jsonlPath: string,
    parentSessionId?: string,
    pid?: number,
  ): Promise<void> {
    const {
      cwd,
      createdAt: transcriptCreatedAt,
      history,
      tasks,
      files,
      stats,
    } = this.parseProviderTranscript(provider, jsonlPath);
    if (!cwd) return; // Can't determine working directory

    // Detect worktree paths (relay or external like .t3) and resolve to the
    // original project directory so sessions group under the parent project.
    let workingDirectory = cwd;
    let worktreePath: string | undefined;
    let gitBranch: string | undefined;
    let originalDirectory: string | undefined;

    if (isGitWorktree(cwd)) {
      const origin = isRelayWorktreePath(cwd)
        ? resolveWorktreeOrigin(cwd)
        : resolveAnyWorktreeOrigin(cwd);
      if (origin) {
        workingDirectory = origin;
        worktreePath = cwd;
        originalDirectory = origin;
      }
    }

    const id = randomUUID();
    const name =
      this.resolveSessionTitle(jsonlPath, history, provider) || defaultSessionTitle(provider);
    const now = Date.now();
    const lastActivity = history.length > 0 ? history[history.length - 1].timestamp : now;

    const lastMessage = extractLastMessage(history);

    // Use async git calls to avoid blocking the event loop during discovery
    const [gitInfo, worktreeGitInfo] = await Promise.all([
      getGitInfoAsync(workingDirectory),
      worktreePath ? getGitInfoAsync(cwd) : Promise.resolve(null),
    ]);
    if (worktreeGitInfo && worktreePath) gitBranch = worktreeGitInfo.branch;

    const project = this._projectManager.getProjectByDirectory(
      normalizeProjectDirectory(originalDirectory ?? workingDirectory),
    );
    const info: InstanceInfo = {
      id,
      provider,
      name,
      workingDirectory,
      status: "idle",
      // Prefer the transcript's own start time: a session discovered hours
      // after it began must not read as "created" at discovery time.
      createdAt: transcriptCreatedAt ?? lastActivity,
      lastActivityAt: lastActivity,
      external: true,
      lastMessage,
      sessionId,
      stats: hasSessionStats(stats) ? stats : undefined,
      gitInfo: (worktreePath ? worktreeGitInfo : gitInfo) ?? undefined,
      gitBranch,
      originalDirectory,
      parentSessionId,
      // Terminal chats under a non-default login root carry its account;
      // derived from the transcript path, never stored in `sessions`.
      ...this.accountBindingForTranscript(provider, jsonlPath),
      projectId: project?.id,
      projectSlug: project?.slug,
    };

    let fileSize: number;
    try {
      fileSize = statSync(jsonlPath).size;
    } catch {
      return;
    }

    const instance: Instance = {
      info,
      process: null,
      providerBinding: {
        provider,
        providerSessionId: sessionId,
        resumeCursor: { sessionId },
        runtimePayload: { cwd },
        transcriptPath: jsonlPath,
      },
      history,
      sessionId,
      jsonlPath,
      externalState: {
        jsonlPath,
        sessionId,
        pid,
      },
      watchState: createWatchState(jsonlPath, fileSize, info.stats),
      tasks: tasks.size > 0 ? tasks : undefined,
      files: files.size > 0 ? files : undefined,
      fileStateRevision: files.size > 0 ? 1 : 0,
      worktreePath,
      gitBranch,
      originalDirectory,
      actualCwd: worktreePath ? cwd : undefined,
      hydrated: true,
    };

    // Enrich files with git diff stats (async to avoid blocking event loop)
    if (instance.files && instance.files.size > 0) {
      const diffCwd = instance.actualCwd || workingDirectory;
      const origBranch = originalDirectory
        ? ((await getCurrentBranch(originalDirectory).catch(() => null)) ?? undefined)
        : undefined;
      await enrichDiffStats(diffCwd, instance.files, {
        originalBranch: origBranch,
        sessionCreatedAt: instance.info.createdAt,
      });
    }

    this.instances.set(id, instance);
    this.startWatching(id, instance);
    this.emit("instance:created", id, { ...info });
    this.dbSave(instance);

    this.baseConfig.logger.info(
      `[InstanceManager] Discovered external ${provider} session "${name}" in ${cwd}`,
    );
  }

  /**
   * Detect plan-continuation sessions: when Claude Code exits plan mode,
   * the user approves, and a new session is created to implement the plan.
   * The new session's first user message contains an explicit reference:
   *   "read the full transcript at: /path/to/<parent-session-id>.jsonl"
   * Returns the parent instance if found, null otherwise.
   */
  private findPlanParent(jsonlPath: string): Instance | null {
    try {
      // Read up to 32KB — enough to find the first user message even with
      // system events and metadata preceding it.
      const MAX_SCAN_BYTES = 32 * 1024;
      const fd = openSync(jsonlPath, "r");
      let content: string;
      try {
        const fileSize = statSync(jsonlPath).size;
        const readSize = Math.min(fileSize, MAX_SCAN_BYTES);
        const buf = Buffer.alloc(readSize);
        readSync(fd, buf, 0, readSize, 0);
        content = buf.toString("utf-8");
      } finally {
        closeSync(fd);
      }
      const lines = content.split("\n");

      // Scan until first user message is found (no arbitrary line limit).
      // The byte limit above provides the safety cap.
      for (const line of lines) {
        if (!line.trim()) continue;

        let entry: {
          type?: string;
          message?: { content?: string | Array<{ type: string; text?: string }> };
        };
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }

        if (entry.type !== "user" || !entry.message?.content) continue;

        // Extract text from content (string or array-of-blocks)
        let text = "";
        const content = entry.message.content;
        if (typeof content === "string") {
          text = content;
        } else if (Array.isArray(content)) {
          text = content
            .filter((b) => b.type === "text" && b.text)
            .map((b) => b.text!)
            .join("\n");
        }

        const match = text.match(PLAN_TRANSCRIPT_RE);
        if (!match) continue;

        const parentJsonlPath = match[1];

        // Look up parent instance by JSONL path
        for (const instance of this.instances.values()) {
          if (
            instance.jsonlPath === parentJsonlPath ||
            instance.externalState?.jsonlPath === parentJsonlPath
          ) {
            this.baseConfig.logger.info(
              `[InstanceManager] Plan-continuation detected: "${instance.info.name}" → ${jsonlPath.split("/").pop()}`,
            );
            return instance;
          }
        }

        // Parent JSONL path found in message but no matching instance
        return null;
      }
    } catch {
      // File read error — fall through
    }

    return null;
  }

  // ===========================================================================
  // JSONL parsing
  // ===========================================================================

  private parseJsonl(filePath: string): {
    cwd: string;
    history: HistoryEntry[];
    tasks: Map<string, TaskItem>;
    files: Map<string, FileChange>;
    stats: SessionStats;
  } {
    let cwd = "";
    const history = new TranscriptHistory<HistoryEntry>(MAX_HISTORY);
    const zeroStats: SessionStats = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };
    const ctx: {
      pendingTools: Map<string, string>;
      pendingAskInputs: Map<string, string[]>;
      pendingTaskCreates: Map<string, { subject: string; activeForm?: string }>;
      tasks: Map<string, TaskItem>;
      files: Map<string, FileChange>;
      stats: SessionStats;
      cwd?: string;
      transcriptPath: string;
      agents: Map<string, AgentInfo>;
      stopNoticeIds: Set<string>;
    } = {
      pendingTools: new Map<string, string>(),
      pendingAskInputs: new Map<string, string[]>(),
      pendingTaskCreates: new Map<string, { subject: string; activeForm?: string }>(),
      tasks: new Map<string, TaskItem>(),
      files: new Map<string, FileChange>(),
      stats: { ...zeroStats },
      transcriptPath: filePath,
      agents: new Map<string, AgentInfo>(),
      stopNoticeIds: new Set<string>(),
    };
    let reader: TranscriptReader | undefined;
    try {
      reader = new TranscriptReader(filePath);
      // Locate the last boundary without retaining the file or its line array.
      // Both passes share the same descriptor and initial length so appends do
      // not change which records receive lightweight versus full replay.
      let boundaryLineIdx = 0;
      let lineIdx = 0;
      for (const line of reader.lines()) {
        if (line.includes('"compact_boundary"')) {
          try {
            const entry = JSON.parse(line);
            if (entry.type === "system" && entry.subtype === "compact_boundary")
              boundaryLineIdx = lineIdx;
          } catch {
            // Skip malformed records, including an unfinished append.
          }
        }
        lineIdx++;
      }

      lineIdx = 0;
      for (const line of reader.lines()) {
        const lightweight = lineIdx++ < boundaryLineIdx;
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          if (!cwd && entry.cwd) {
            cwd = entry.cwd;
            ctx.cwd = cwd;
          }
          const converted = lightweight
            ? this.convertJsonlEntryLightweight(entry, ctx)
            : this.convertJsonlEntry(entry, ctx);
          // Agent state must fold across the entire transcript, even when an
          // older history entry falls outside the retained replay tail.
          for (const converted_ of converted) {
            if (converted_.message.type === "agent_update") {
              const patch = converted_.message.agent;
              ctx.agents.set(patch.agentId, mergeAgentInfo(ctx.agents.get(patch.agentId), patch));
            }
          }
          history.append(converted);
        } catch {
          // Skip malformed lines.
        }
      }
      return {
        cwd,
        history: history.toArray(),
        tasks: ctx.tasks,
        files: ctx.files,
        stats: ctx.stats,
      };
    } catch (err) {
      // A mid-read failure (e.g. an I/O error after a successful boundary
      // scan) must not masquerade as an empty transcript. Say why the read
      // stopped and keep whatever was parsed before it did. A missing file
      // is the normal "no transcript yet" read — no warning for that.
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        this.baseConfig?.logger?.warn(
          `[InstanceManager] Transcript parse aborted for ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return {
        cwd,
        history: history.toArray(),
        tasks: ctx.tasks,
        files: ctx.files,
        stats: ctx.stats,
      };
    } finally {
      reader?.close();
    }
  }

  private cloneParsedTranscript(parsed: TranscriptParseResult): TranscriptParseResult {
    return {
      cwd: parsed.cwd,
      createdAt: parsed.createdAt,
      history: parsed.history.map((entry) => ({
        ...entry,
        message: structuredClone(entry.message),
      })),
      tasks: new Map(Array.from(parsed.tasks.entries(), ([id, task]) => [id, { ...task }])),
      files: new Map(Array.from(parsed.files.entries(), ([path, file]) => [path, { ...file }])),
      stats: { ...parsed.stats },
    };
  }

  private buildTranscriptCacheKey(provider: ProviderKind, filePath: string): string | null {
    try {
      const stat = statSync(filePath);
      return `${provider}:${filePath}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  private parseProviderTranscriptCached(
    provider: ProviderKind,
    filePath: string,
  ): { parsed: TranscriptParseResult; cacheHit: boolean } {
    // One version per provider/path: changing an active transcript must not
    // retain every prior parse under a new mtime/size key.
    const identity = `${provider}:${filePath}`;
    const cacheKey = this.buildTranscriptCacheKey(provider, filePath);
    const cached = this.transcriptParseCache.get(identity);
    if (cached) {
      if (cacheKey && cached.cacheKey === cacheKey) {
        // Refresh insertion order so the oldest key is the least-recently-used one.
        this.transcriptParseCache.delete(identity);
        this.transcriptParseCache.set(identity, cached);
        return { parsed: this.cloneParsedTranscript(cached.parsed), cacheHit: true };
      }
      // Remove invalid/deleted versions before parsing, including parse errors.
      this.transcriptParseCache.delete(identity);
      this.transcriptParseCacheBytes -= cached.estimatedBytes;
    }

    const parsed = parseTranscriptForProvider(provider, filePath, (path) => this.parseJsonl(path));

    const estimatedBytes = cacheKey
      ? estimateRetainedBytes(parsed, MAX_TRANSCRIPT_CACHE_BYTES) +
        128 +
        (identity.length + cacheKey.length) * 2
      : 0;
    if (cacheKey && estimatedBytes <= MAX_TRANSCRIPT_CACHE_BYTES) {
      this.transcriptParseCache.set(identity, {
        cacheKey,
        parsed,
        estimatedBytes,
      });
      this.transcriptParseCacheBytes += estimatedBytes;

      while (
        this.transcriptParseCache.size > MAX_TRANSCRIPT_CACHE_ENTRIES ||
        this.transcriptParseCacheBytes > MAX_TRANSCRIPT_CACHE_BYTES
      ) {
        const oldestKey = this.transcriptParseCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.transcriptParseCache.get(oldestKey)!;
        this.transcriptParseCache.delete(oldestKey);
        this.transcriptParseCacheBytes -= oldest.estimatedBytes;
      }
      return { parsed: this.cloneParsedTranscript(parsed), cacheHit: false };
    }

    // Without a retained reference, this fresh parse belongs to the caller.
    // Avoid a second full history allocation for an oversized transcript.
    return { parsed, cacheHit: false };
  }

  getMemoryDiagnostics(): {
    transcriptCache: {
      entries: number;
      estimatedBytes: number;
      maxBytes: number;
      maxEntries: number;
    };
  } {
    return {
      transcriptCache: {
        entries: this.transcriptParseCache.size,
        estimatedBytes: this.transcriptParseCacheBytes,
        maxBytes: MAX_TRANSCRIPT_CACHE_BYTES,
        maxEntries: MAX_TRANSCRIPT_CACHE_ENTRIES,
      },
    };
  }

  private parseProviderTranscript(provider: ProviderKind, filePath: string): TranscriptParseResult {
    return this.parseProviderTranscriptCached(provider, filePath).parsed;
  }

  private resolveManagedTranscriptPath(
    provider: ProviderKind,
    options: {
      sessionId?: string;
      transcriptPath?: string;
      workingDirectory?: string;
      /** The chat's bound account; the transcript lives under its root, not the default. */
      configDir?: string;
    },
  ): string | undefined {
    const { configDir, ...rest } = options;
    return resolveManagedTranscriptPathForProvider(provider, {
      ...rest,
      providerDirs: this.providerDirsForLogin(provider, configDir),
    });
  }

  /**
   * Handle a tool_result content block from JSONL replay.
   * Shared between user-message and assistant-message tool_result handling.
   */
  private handleToolResultBlock(
    block: { tool_use_id?: string; is_error?: boolean; content?: string; resourceLinks?: unknown },
    timestamp: number,
    ctx: {
      pendingTools?: Map<string, string>;
      pendingAskInputs?: Map<string, string[]>;
      pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
      tasks?: Map<string, TaskItem>;
      transcriptPath?: string;
      lightweight?: boolean;
    },
    results: HistoryEntry[],
    toolResultMeta?: { nonExecutionKind?: string; userFeedback?: string },
    /** Structured `toolUseResult` from the JSONL entry (per-tool shape). */
    toolUseResult?: unknown,
  ): void {
    const toolName = ctx.pendingTools?.get(block.tool_use_id || "");
    const isTaskTool = TASK_TOOLS.has(toolName || "");
    const blockContent = extractToolResultText(block.content);

    // Delegation result: same agent_update as the live path, from the
    // transcript's structured toolUseResult. Child-history availability is
    // not stamped here — the child-history route's 404 is the signal.
    if (isAgentDelegationTool(toolName) && block.tool_use_id) {
      const agent = buildAgentResultInfo(block.tool_use_id, toolUseResult, {
        isError: block.is_error,
        contentText: blockContent,
        endedAt: timestamp,
      });
      results.push({
        timestamp,
        message: { type: "agent_update", agent } as AgentUpdateMessage,
      });
    }

    // Pre-boundary lightweight pass: agent lifecycle is preserved above, but
    // ordinary tool-detail activities and task-list rebuilds are elided.
    if (ctx.lightweight) return;

    if (isTaskTool) {
      if (toolName === "TaskCreate") {
        const idMatch = blockContent.match(/Task #(\d+)/);
        const pending = ctx.pendingTaskCreates?.get(block.tool_use_id || "");
        if (idMatch && pending && ctx.tasks) {
          const taskId = idMatch[1];
          ctx.tasks.set(taskId, {
            id: taskId,
            subject: pending.subject,
            status: "pending",
            activeForm: pending.activeForm,
          });
          ctx.pendingTaskCreates?.delete(block.tool_use_id || "");
          results.push({
            timestamp,
            message: {
              type: "activity",
              activity: "task_list",
              description: "Tasks",
              tasks: Array.from(ctx.tasks.values()).map((t) => ({ ...t })),
            } as ActivityMessage,
          });
        }
      }
      // Other task tool results — skip
    } else {
      const toolName = ctx.pendingTools?.get(block.tool_use_id || "");
      // The live answer path emits the user's AskUserQuestion answer as a visible
      // chat message (see resolveRequestLocked). That message is in-memory only —
      // it's never written to the JSONL — so rebuild it from the tool_result on
      // replay to keep the answer visible after reload. The tool_result activity is
      // still emitted below so pending-state clears (syncPendingInteractiveState).
      if (toolName === "AskUserQuestion" && !block.is_error) {
        const questions = ctx.pendingAskInputs?.get(block.tool_use_id || "") ?? [];
        const answerText = parseAskUserQuestionAnswerText(blockContent, questions);
        if (answerText) {
          results.push({
            timestamp,
            message: { type: "user", text: answerText } as UserMessage,
          });
        }
      }
      const resourceLinks = readToolResultResourceLinks(block, toolUseResult);
      results.push({
        timestamp,
        message: buildToolResultActivity(
          block.is_error,
          toolName,
          blockContent,
          toolResultMeta,
          block.tool_use_id,
          resourceLinks,
        ),
      });
    }
  }

  private convertJsonlEntry(
    entry: {
      type?: string;
      subtype?: string;
      cwd?: string;
      timestamp?: string;
      /** Set on SDKAssistantMessage when the turn was cut short by an interrupt. */
      aborted?: boolean;
      data?: Record<string, unknown>;
      /** Harness-injected user entry (peer report, task notification, reminder). */
      isMeta?: boolean;
      /** Provenance of a user-role entry (SDK `SDKMessageOrigin`). */
      origin?: UserMessageOrigin;
      /** Structured tool output for the tool_result in this user entry. */
      toolUseResult?: unknown;
      /** On `progress` entries: the spawning tool_use of the subagent that produced it. */
      parentToolUseID?: string;
      /** Queued-command attachments carry coordinator notes in child transcripts. */
      attachment?: Record<string, unknown>;
      /** On `system` `task_notification` entries (SDK task lifecycle). */
      status?: string;
      tool_use_id?: string;
      summary?: string;
      resource_links?: unknown[];
      message?: {
        role?: string;
        model?: string;
        stop_reason?: string | null;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
        content?:
          | string
          | Array<{
              type: string;
              text?: string;
              thinking?: string;
              name?: string;
              id?: string;
              input?: Record<string, unknown>;
              is_error?: boolean;
              content?: string;
              tool_use_id?: string;
            }>;
      };
    },
    ctx?: {
      pendingTools?: Map<string, string>;
      pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
      tasks?: Map<string, TaskItem>;
      files?: Map<string, FileChange>;
      stats?: SessionStats;
      cwd?: string;
      transcriptPath?: string;
      /** Agents seen so far (lookup-only): resolves task ids back to Relay keys. */
      agents?: ReadonlyMap<string, AgentInfo>;
      /** Message ids whose stop-reason notice was already shown. */
      stopNoticeIds?: Set<string>;
    },
  ): HistoryEntry[] {
    const rawTimestamp = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
    const timestamp = isNaN(rawTimestamp) ? Date.now() : rawTimestamp;

    if (entry.type === "attachment" && entry.attachment) {
      return this.convertAttachmentEntry(entry.attachment, timestamp);
    }
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      return [
        {
          timestamp,
          message: {
            type: "system_event",
            event: "compact_boundary",
            raw: entry,
          },
          raw: entry,
        },
      ];
    }
    if (entry.type === "system" && entry.subtype === "informational") {
      const raw = entry as Record<string, unknown>;
      const content = typeof raw.content === "string" ? raw.content : "";
      const level = raw.level as string | undefined;
      if (content && level !== "info") {
        return [
          {
            timestamp,
            message: {
              type: "system_event",
              event: "informational",
              payload: {
                content,
                level: level ?? "notice",
                ...(typeof raw.tool_use_id === "string" ? { toolUseId: raw.tool_use_id } : {}),
                ...(raw.prevent_continuation === true ? { preventContinuation: true } : {}),
              },
              raw: entry,
            },
            raw: entry,
          },
        ];
      }
      return [];
    }
    if (entry.type === "system" && entry.subtype === "init") {
      return [
        {
          timestamp,
          message: buildSessionInitEvent(entry),
          raw: entry,
        },
      ];
    }
    // mcp_task background task completion: emit a tool_result activity with
    // resource links so the UI can render them. Non-agent (agentKey would be
    // undefined for mcp_task), so we handle before the agent-task notification path.
    if (
      entry.type === "system" &&
      entry.subtype === "task_notification" &&
      entry.status === "completed" &&
      entry.tool_use_id &&
      Array.isArray(entry.resource_links) &&
      entry.resource_links.length > 0
    ) {
      const resourceLinks = readMcpResourceLinks(entry.resource_links);
      if (resourceLinks) {
        const toolName = ctx?.pendingTools?.get(entry.tool_use_id as string);
        const summary = typeof entry.summary === "string" ? entry.summary : "";
        return [
          {
            timestamp,
            message: buildToolResultActivity(
              false,
              toolName,
              summary,
              undefined,
              entry.tool_use_id as string,
              resourceLinks,
            ),
          },
        ];
      }
    }
    if (entry.type === "user" && entry.message?.content) {
      return this.convertUserEntry(entry, timestamp, ctx);
    }
    if (entry.type === "assistant" && entry.message?.content) {
      return this.convertAssistantEntry(entry.message, timestamp, ctx, entry.aborted);
    }
    if (entry.type === "progress" && entry.data) {
      return this.convertProgressEntry(entry.data, timestamp, entry.parentToolUseID);
    }
    return [];
  }

  /**
   * `attachment` entries appear in subagent transcripts; a `queued_command`
   * with a coordinator origin is the orchestrator's follow-up note to the child.
   */
  private convertAttachmentEntry(
    attachment: Record<string, unknown>,
    timestamp: number,
  ): HistoryEntry[] {
    if (attachment.type !== "queued_command" || typeof attachment.prompt !== "string") return [];
    const origin =
      attachment.origin && typeof attachment.origin === "object"
        ? (attachment.origin as UserMessageOrigin)
        : undefined;
    const classified = classifyUserEnvelope(attachment.prompt, origin);
    if (classified.kind !== "agent") return [];
    if (!classified.body) return [];
    return [
      {
        timestamp,
        message: {
          type: "user",
          text: classified.body,
          author: { kind: "agent", name: classified.name },
        } as UserMessage,
      },
    ];
  }

  /** Parse a user JSONL entry into history entries. */
  private convertUserEntry(
    entry: {
      isMeta?: boolean;
      origin?: UserMessageOrigin;
      toolUseResult?: unknown;
      message?: {
        content?:
          | string
          | Array<{
              type: string;
              text?: string;
              tool_use_id?: string;
              is_error?: boolean;
              content?: string;
            }>;
      };
    },
    timestamp: number,
    ctx?: {
      pendingTools?: Map<string, string>;
      pendingAskInputs?: Map<string, string[]>;
      pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
      tasks?: Map<string, TaskItem>;
      transcriptPath?: string;
      agents?: ReadonlyMap<string, AgentInfo>;
      /** Pre-boundary pass: preserve agent lifecycle, elide ordinary tool detail. */
      lightweight?: boolean;
    },
  ): HistoryEntry[] {
    const results: HistoryEntry[] = [];
    const content = entry.message?.content ?? "";
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (c.type === "text" && c.text) {
          parts.push(c.text);
        } else if (c.type === "image") {
          const source = (c as Record<string, unknown>).source as
            | { type?: string; file_path?: string; url?: string; data?: string }
            | undefined;
          if (source?.file_path) {
            parts.push(`[Image: source: ${source.file_path}]`);
          } else if (source?.url) {
            parts.push(`[Image: source: ${source.url}]`);
          }
          // Skip base64 data images — too large for history
        } else if (c.type === "tool_result" && ctx) {
          // In Claude API format, tool_result blocks are in user messages.
          const rawMeta = (c as Record<string, unknown>).tool_result_meta;
          const toolResultMeta =
            rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
              ? (() => {
                  const m = rawMeta as Record<string, unknown>;
                  const nonExecutionKind =
                    typeof m.non_execution_kind === "string" ? m.non_execution_kind : undefined;
                  const userFeedback =
                    typeof m.user_feedback === "string" ? m.user_feedback : undefined;
                  return nonExecutionKind !== undefined || userFeedback !== undefined
                    ? { nonExecutionKind, userFeedback }
                    : undefined;
                })()
              : undefined;
          this.handleToolResultBlock(
            c,
            timestamp,
            ctx,
            results,
            toolResultMeta,
            entry.toolUseResult,
          );
        }
      }
      text = parts.join("\n");
    }

    // Classify authorship BEFORE stripping internal tags: the task-notification
    // and agent-message envelopes are themselves "internal" XML, but they carry
    // agent lifecycle/report content Relay must keep.
    const classified = text.trim() ? classifyUserEnvelope(text, entry.origin) : null;
    if (classified?.kind === "task-notification") {
      // Not every background task is an agent — `local_bash` tasks emit the same
      // <task-notification> with a Bash tool-use id — so mirror the live SDK's
      // `resolveTaskAgentKey`: trust the tool-use id only when it names an
      // already-known agent, otherwise resolve the task id (recorded as the
      // async-launch's providerAgentId) against the agents folded so far. A task
      // that matches neither is not a delegated agent and is dropped.
      const agents = ctx?.agents ?? new Map();
      const agentKey =
        (classified.toolUseId && agents.has(classified.toolUseId)
          ? classified.toolUseId
          : undefined) ?? findAgentKeyByProviderId(agents, classified.taskId);
      if (agentKey) {
        results.push({
          timestamp,
          message: {
            type: "agent_update",
            agent: buildTaskNotificationInfo(agentKey, classified, { endedAt: timestamp }),
          } as AgentUpdateMessage,
        });
      }
      return results;
    }
    if (classified?.kind === "agent") {
      if (classified.body) {
        results.push({
          timestamp,
          message: {
            type: "user",
            text: classified.body,
            author: { kind: "agent", name: classified.name },
          } as UserMessage,
        });
      }
      return results;
    }
    if (classified?.kind === "internal") return results;
    // Harness-injected meta entries (image-resize notes after a Read, skill
    // bodies, command caveats) are user-role but never human-authored.
    if (entry.isMeta) return results;

    // Strip internal CLI tags; skip if nothing meaningful remains
    text = stripInternalTags(text);
    if (text && !text.startsWith("[Request interrupted")) {
      const transcriptMatch = TRANSCRIPT_AVAILABLE_RE.exec(text);
      if (transcriptMatch) {
        // Legacy background-agent hand-off ("Full transcript available at:
        // <path>"): surface it as an agent result. The key is the transcript
        // file's stem so replays produce a stable id; no delegation call is
        // known, so the card has no origin to anchor to.
        const transcript = extractTranscriptResult(transcriptMatch[1]);
        if (transcript) {
          const stem = basename(transcriptMatch[1]).replace(/\.[^.]+$/, "");
          const agent: AgentInfo = {
            agentId: `transcript:${stem}`,
            relation: "child",
            name: transcript.title,
            status: "completed",
            result: transcript.result,
            endedAt: timestamp,
          };
          results.push({
            timestamp,
            message: { type: "agent_update", agent } as AgentUpdateMessage,
          });
        }
      } else {
        text = stripInjectedWrapper(text);
        const internal = isInternalInjectedUserText(text) ? true : undefined;
        results.push({
          timestamp,
          message: { type: "user", text, internal } as UserMessage,
        });
      }
    }
    return results;
  }

  private convertJsonlEntryLightweight(
    entry: {
      type?: string;
      subtype?: string;
      cwd?: string;
      timestamp?: string;
      isMeta?: boolean;
      origin?: UserMessageOrigin;
      toolUseResult?: unknown;
      message?: {
        model?: string;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
        content?:
          | string
          | Array<{
              type: string;
              text?: string;
              name?: string;
              id?: string;
              input?: Record<string, unknown>;
            }>;
      };
    },
    ctx?: {
      stats?: SessionStats;
      pendingTools?: Map<string, string>;
      pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
      tasks?: Map<string, TaskItem>;
      files?: Map<string, FileChange>;
      cwd?: string;
      transcriptPath?: string;
      agents?: ReadonlyMap<string, AgentInfo>;
    },
  ): HistoryEntry[] {
    const rawTimestamp = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
    const timestamp = isNaN(rawTimestamp) ? Date.now() : rawTimestamp;

    if (entry.type === "system" && entry.subtype === "init") {
      return [
        {
          timestamp,
          message: buildSessionInitEvent(entry),
          raw: entry,
        },
      ];
    }
    if (entry.type === "user" && entry.message?.content) {
      // Pass ctx so delegation tool_results and <task-notification> envelopes
      // still resolve to agents across a compaction boundary — a synchronous
      // agent that ran entirely pre-boundary would otherwise vanish. The
      // `lightweight` flag keeps ordinary tool-detail rebuilds elided (the maps
      // are shared by reference, so folded state still reaches the full pass).
      return this.convertUserEntry(entry, timestamp, ctx ? { ...ctx, lightweight: true } : ctx);
    }
    if (entry.type === "assistant" && entry.message) {
      return this.convertAssistantConversationEntry(entry.message, timestamp, ctx);
    }
    return [];
  }

  /** Parse an assistant JSONL entry into history entries. */
  private convertAssistantEntry(
    message: {
      model?: string;
      /** API message id; shared by every per-block record of one message. */
      id?: string;
      /** ISO-8601 model-completion time from SDKAssistantMessage.timestamp */
      timestamp?: string;
      /** Repeated on every per-block record of the message. */
      stop_reason?: string | null;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
      content?:
        | string
        | Array<{
            type: string;
            text?: string;
            thinking?: string;
            name?: string;
            id?: string;
            input?: Record<string, unknown>;
            is_error?: boolean;
            content?: string;
            tool_use_id?: string;
          }>;
    },
    timestamp: number,
    ctx?: {
      pendingTools?: Map<string, string>;
      pendingAskInputs?: Map<string, string[]>;
      pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
      tasks?: Map<string, TaskItem>;
      files?: Map<string, FileChange>;
      stats?: SessionStats;
      cwd?: string;
      /** Message ids whose stop-reason notice was already replayed. */
      stopNoticeIds?: Set<string>;
    },
    aborted?: boolean,
  ): HistoryEntry[] {
    const results: HistoryEntry[] = [];
    const content = message.content;
    const modelTimestamp = message.timestamp ? new Date(message.timestamp).getTime() : undefined;
    if (Array.isArray(content)) {
      let textParts: string[] = [];

      for (const block of content) {
        if (block.type === "thinking" && block.thinking) {
          results.push({
            timestamp,
            message: {
              type: "activity",
              activity: "thinking",
              description: "Reasoning...",
              detail: capDetail(block.thinking),
            } as ActivityMessage,
          });
        } else if (block.type === "tool_use") {
          // Flush accumulated text before tool_use
          const flushed = stripInternalTags(textParts.join(""));
          if (flushed) {
            results.push({
              timestamp,
              message: { type: "output", text: flushed, isWaiting: false } as OutputMessage,
            });
          }
          textParts = [];
          if (block.id && block.name && ctx?.pendingTools) {
            ctx.pendingTools.set(block.id, block.name);
            if (block.name === "AskUserQuestion" && ctx.pendingAskInputs) {
              const askQuestions = extractAskQuestionTexts(block.input);
              if (askQuestions.length) ctx.pendingAskInputs.set(block.id, askQuestions);
            }
          }
          this.convertToolUseBlock(block, timestamp, ctx, results);
        } else if (block.type === "tool_result" && ctx) {
          this.handleToolResultBlock(block, timestamp, ctx, results);
        } else if (block.type === "text" && block.text) {
          textParts.push(block.text);
        }
      }

      // Flush remaining text
      const remaining = stripInternalTags(textParts.join(""));
      if (remaining) {
        results.push({
          timestamp,
          message: { type: "output", text: remaining, isWaiting: false } as OutputMessage,
        });
      }

      // Same notice the live session shows (handleResult). Every per-block
      // record repeats stop_reason, so show it once per message.
      const notice = claudeStopReasonNotice(message.stop_reason);
      if (notice) {
        const seen = ctx?.stopNoticeIds;
        if (!message.id || !seen?.has(message.id)) {
          if (message.id) seen?.add(message.id);
          results.push({
            timestamp,
            message: {
              type: "system_event",
              event: "informational",
              payload: { content: notice, level: "warning" },
            } as SystemEventMessage,
          });
        }
      }

      // Mark end of assistant turn; carry aborted flag when the turn was interrupted
      results.push({
        timestamp,
        message: {
          type: "output",
          text: "",
          isWaiting: true,
          modelTimestamp,
          aborted: aborted || undefined,
        } as OutputMessage,
      });
    }

    // Accumulate token usage
    if (ctx?.stats && message.usage && message.model) {
      const usage = message.usage;
      const u = {
        input_tokens: usage.input_tokens ?? 0,
        output_tokens: usage.output_tokens ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
      };
      addMessageUsage(ctx.stats, message.id, u);
      ctx.stats.model = message.model;
      ctx.stats.contextTokens =
        u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    }

    return results;
  }

  private convertAssistantConversationEntry(
    message: {
      model?: string;
      /** API message id; shared by every per-block record of one message. */
      id?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
      content?:
        | string
        | Array<{
            type: string;
            text?: string;
            name?: string;
            id?: string;
            input?: Record<string, unknown>;
          }>;
    },
    timestamp: number,
    ctx?: {
      stats?: SessionStats;
      pendingTools?: Map<string, string>;
      files?: Map<string, FileChange>;
      cwd?: string;
    },
  ): HistoryEntry[] {
    const results: HistoryEntry[] = [];
    const content = message.content;

    if (typeof content === "string") {
      const text = stripInternalTags(content);
      if (text) {
        results.push({
          timestamp,
          message: { type: "output", text, isWaiting: false } as OutputMessage,
        });
      }
      results.push({
        timestamp,
        message: { type: "output", text: "", isWaiting: true } as OutputMessage,
      });
    } else if (Array.isArray(content)) {
      const text = stripInternalTags(
        content
          .filter((block) => block.type === "text" && block.text)
          .map((block) => block.text)
          .join(""),
      );
      if (text) {
        results.push({
          timestamp,
          message: { type: "output", text, isWaiting: false } as OutputMessage,
        });
      }
      results.push({
        timestamp,
        message: { type: "output", text: "", isWaiting: true } as OutputMessage,
      });

      // Preserve delegation lifecycle across the compaction boundary: register
      // the spawning tool_use so its result resolves as an agent, and announce
      // the agent (same shape as the full parse). Other tool_uses stay elided,
      // but a file edited before compaction is still a file the chat changed.
      for (const block of content) {
        if (block.type !== "tool_use" || !block.id || !block.name) continue;
        if (ctx?.pendingTools) ctx.pendingTools.set(block.id, block.name);
        if (ctx) this.trackTranscriptFileEdit(block, ctx);
        if (isAgentDelegationTool(block.name)) {
          results.push({
            timestamp,
            message: {
              type: "agent_update",
              agent: buildAgentSpawnInfo(block.id, block.input, { startedAt: timestamp }),
            } as AgentUpdateMessage,
          });
        }
      }
    }

    if (ctx?.stats && message.usage && message.model) {
      const usage = message.usage;
      const u = {
        input_tokens: usage.input_tokens ?? 0,
        output_tokens: usage.output_tokens ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
      };
      addMessageUsage(ctx.stats, message.id, u);
      ctx.stats.model = message.model;
      ctx.stats.contextTokens =
        u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    }

    return results;
  }

  /** Handle a single tool_use block within an assistant entry. */
  /** Fold an Edit/Write/NotebookEdit tool_use into the parse's file set. */
  private trackTranscriptFileEdit(
    block: { name?: string; input?: unknown },
    ctx: { files?: Map<string, FileChange>; cwd?: string },
  ): boolean {
    if (!ctx.files || !block.name || !FILE_WRITE_TOOLS.has(block.name)) return false;
    const input = block.input as Record<string, unknown> | undefined;
    const filePath = (input?.file_path || input?.path || input?.notebook_path) as
      | string
      | undefined;
    if (!filePath || (ctx.cwd && !isPathWithinWorkspace(ctx.cwd, filePath))) return false;
    const existing = ctx.files.get(filePath);
    if (existing) {
      existing.editCount++;
    } else {
      ctx.files.set(filePath, {
        path: filePath,
        editCount: 1,
        type: block.name === "Write" ? "added" : "edited",
      });
    }
    return true;
  }

  private convertToolUseBlock(
    block: {
      name?: string;
      id?: string;
      input?: Record<string, unknown>;
    },
    timestamp: number,
    ctx:
      | {
          pendingTaskCreates?: Map<string, { subject: string; activeForm?: string }>;
          tasks?: Map<string, TaskItem>;
          files?: Map<string, FileChange>;
          cwd?: string;
        }
      | undefined,
    results: HistoryEntry[],
  ): void {
    const isTaskTool = TASK_TOOLS.has(block.name || "");
    if (isTaskTool && ctx) {
      const input = block.input as Record<string, unknown> | undefined;
      if (block.name === "TodoWrite" && input && ctx.tasks) {
        const todos = input.todos as
          | Array<{ content?: string; status?: string; activeForm?: string }>
          | undefined;
        if (Array.isArray(todos)) {
          ctx.tasks.clear();
          for (let i = 0; i < todos.length; i++) {
            const t = todos[i];
            if (!t.content) continue;
            const id = `todo-${i}`;
            ctx.tasks.set(id, {
              id,
              subject: t.content,
              status: (t.status as TaskItem["status"]) || "pending",
              activeForm: t.activeForm,
            });
          }
          results.push({
            timestamp,
            message: {
              type: "activity",
              activity: "task_list",
              description: "Tasks",
              tasks: Array.from(ctx.tasks.values()).map((t) => ({ ...t })),
            } as ActivityMessage,
          });
        }
      } else if (block.name === "TaskCreate" && input && block.id) {
        ctx.pendingTaskCreates?.set(block.id, {
          subject: (input.subject as string) || "Untitled task",
          activeForm: input.activeForm as string | undefined,
        });
      } else if (block.name === "TaskUpdate" && input) {
        const taskId = input.taskId as string;
        const status = input.status as string | undefined;
        if (taskId && status === "deleted") {
          ctx.tasks?.delete(taskId);
          results.push({
            timestamp,
            message: {
              type: "activity",
              activity: "task_list",
              description: "Tasks",
              tasks: Array.from(ctx.tasks?.values() ?? []).map((t) => ({ ...t })),
            } as ActivityMessage,
          });
        } else if (taskId && status && ctx.tasks?.has(taskId)) {
          const task = ctx.tasks.get(taskId)!;
          task.status = status as TaskItem["status"];
          if (input.subject) task.subject = input.subject as string;
          if (input.activeForm) task.activeForm = input.activeForm as string;
          results.push({
            timestamp,
            message: {
              type: "activity",
              activity: "task_list",
              description: "Tasks",
              tasks: Array.from(ctx.tasks.values()).map((t) => ({ ...t })),
            } as ActivityMessage,
          });
        }
      }
      // TaskList and TaskGet — skip entirely (no activity emitted)
    } else {
      if (ctx?.files && this.trackTranscriptFileEdit(block, ctx)) {
        results.push({
          timestamp,
          message: {
            type: "activity",
            activity: "file_list",
            description: "Files changed",
            files: Array.from(ctx.files.values()).map((f) => ({ ...f })),
          } as ActivityMessage,
        });
      }

      results.push({
        timestamp,
        message: {
          type: "activity",
          activity: "tool_use",
          tool: block.name,
          toolUseId: block.id,
          description: describeToolUse(block.name || "Unknown", block.input),
          detail: describeToolDetail(block.name || "Unknown", block.input),
          input: buildToolActivityInput(
            block.name,
            block.input as Record<string, unknown> | undefined,
            block.id,
          ),
          inputDescription: extractInputDescription(block.name || "Unknown", block.input),
        } as ActivityMessage,
      });

      // Delegation: announce the agent right after the tool_use it anchors to
      // (same shape as the live path).
      if (isAgentDelegationTool(block.name) && block.id) {
        results.push({
          timestamp,
          message: {
            type: "agent_update",
            agent: buildAgentSpawnInfo(block.id, block.input, { startedAt: timestamp }),
          } as AgentUpdateMessage,
        });
      }
    }
  }

  /** Parse a progress JSONL entry (bash_progress / agent_progress). */
  private convertProgressEntry(
    data: Record<string, unknown>,
    timestamp: number,
    /** Spawning tool_use id when the progress belongs to a subagent — becomes `agentId`. */
    parentToolUseId?: string,
  ): HistoryEntry[] {
    const dataType = data.type as string | undefined;
    if (dataType === "bash_progress") {
      const elapsed = data.elapsed_seconds as number | undefined;
      const output = data.output as string | undefined;
      if (elapsed != null) {
        const activity: ActivityMessage = {
          type: "activity",
          activity: "tool_use",
          tool: "Bash",
          description: `Running... ${Math.round(elapsed)}s`,
          detail: output ? (output.length > 300 ? output.slice(-300) : output) : undefined,
        };
        if (parentToolUseId) activity.agentId = parentToolUseId;
        return [{ timestamp, message: activity }];
      }
    } else if (dataType === "agent_progress") {
      return this.convertAgentProgress(data, timestamp, parentToolUseId);
    }
    // hook_progress: skip
    return [];
  }

  /** Extract tool_use activities from an agent_progress event. */
  private convertAgentProgress(
    data: Record<string, unknown>,
    timestamp: number,
    parentToolUseId?: string,
  ): HistoryEntry[] {
    const message = data.message as Record<string, unknown> | undefined;
    if (!message) return [];
    const innerMessage = message.message as Record<string, unknown> | undefined;
    if (!innerMessage) return [];
    const content = innerMessage.content as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(content)) return [];

    const entries: HistoryEntry[] = [];
    for (const block of content) {
      if (block.type === "tool_use") {
        const tool = (block.name as string) || "Unknown";
        const input = block.input as Record<string, unknown> | undefined;
        const activity: ActivityMessage = {
          type: "activity",
          activity: "tool_use",
          tool,
          description: describeToolUse(tool, input),
          detail: describeToolDetail(tool, input),
          input: buildToolActivityInput(tool, input, block.id as string | undefined),
          inputDescription: extractInputDescription(tool, input),
        };
        if (parentToolUseId) activity.agentId = parentToolUseId;
        entries.push({ timestamp, message: activity });
      }
    }
    return entries;
  }

  // ===========================================================================
  // JSONL file watching
  // ===========================================================================

  /** (Re)start the JSONL watcher on `jsonlPath`, from its current EOF. No-op if already there. */
  private pointWatcherAt(id: string, instance: Instance, jsonlPath: string): void {
    if (instance.watchState?.jsonlPath === jsonlPath) return;
    const oldInterval = this.watchIntervals.get(id);
    if (oldInterval) {
      clearInterval(oldInterval);
      this.watchIntervals.delete(id);
    }
    try {
      instance.watchState = createWatchState(
        jsonlPath,
        statSync(jsonlPath).size,
        instance.info.stats,
      );
      this.startWatching(id, instance);
    } catch {
      // ignore — file may have been removed between checks
    }
  }

  private startWatching(instanceId: string, instance: Instance): void {
    if (!instance.watchState) return;
    if (this.watchIntervals.has(instanceId)) return; // Already watching

    const interval = setInterval(() => {
      this.refreshGitBranchStateAsync(instanceId, instance).catch((err) => {
        this.baseConfig.logger.debug(
          `[Watcher] Git branch refresh failed for ${instanceId}:`,
          err instanceof Error ? err.message : err,
        );
      });

      try {
        if (!instance.watchState || !this.instances.has(instanceId)) return;
        const stat = statSync(instance.watchState.jsonlPath);
        const observedOffset = instance.watchState.fileOffset;
        const readOffset = observedOffset > stat.size ? 0 : observedOffset;
        if (stat.size <= readOffset) return;

        // Read new bytes
        const fd = openSync(instance.watchState.jsonlPath, "r");
        let newContent: string;
        try {
          const buf = Buffer.alloc(stat.size - readOffset);
          readSync(fd, buf, 0, buf.length, readOffset);
          newContent = buf.toString("utf-8");
        } finally {
          closeSync(fd);
        }

        void this.enqueueInstanceMutation(instanceId, (live) => {
          if (!live.watchState) return;
          if (live.watchState.fileOffset !== observedOffset) return;
          live.watchState.fileOffset = stat.size;
          const processing = !!live.process?.isProcessing;
          const isClaude = live.info.provider === "claude";
          for (const line of newContent.split("\n")) {
            if (!line.trim()) continue;
            // Mid-turn the process owns the stream, but Claude's title records
            // (no timestamp, never history) are applied right away so the AI
            // title lands seconds after the first prompt, not at turn end.
            if (processing && !(isClaude && mayBeClaudeTitleLine(line))) continue;
            try {
              const entry = JSON.parse(line);
              const recorded = isClaude ? extractClaudeTitleRecord(entry) : null;
              if (recorded) {
                if (!live.info.customTitle) this.applyGeneratedTitle(live, recorded.title);
                continue;
              }
              if (processing) continue;
              this.applyWatcherEntry(instanceId, live, entry);
            } catch {
              // skip malformed lines
            }
          }
        }).catch((err) => this.logQueuedMutationError("watcher mutation", instanceId, err));
      } catch (err) {
        this.baseConfig.logger.debug(
          `[Watcher] Read error for ${instanceId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }, WATCH_POLL_INTERVAL);

    this.watchIntervals.set(instanceId, interval);
  }

  private noteManagedProcessActivity(instance: Instance): void {
    instance.processHandledUntil = Math.max(
      instance.processHandledUntil ?? 0,
      Date.now() + WATCH_DEDUP_GRACE_MS,
    );
  }

  private shouldSkipWatcherEntry(
    instance: Instance,
    entry: { timestamp?: string; created_at?: string },
  ): boolean {
    // Antigravity steps carry `created_at`; the other providers `timestamp`.
    const stamp = entry.timestamp ?? entry.created_at;
    if (!instance.processHandledUntil || !stamp) return false;
    const entryTime = new Date(stamp).getTime();
    if (Number.isNaN(entryTime)) return false;
    return entryTime <= instance.processHandledUntil;
  }

  /**
   * Populate the codex watcher's agent-path / collab-dedup maps from the
   * transcript written before the watcher attached (it starts at EOF). Runs at
   * most once per watch session; output is discarded — only the map mutations
   * (agent_path → child thread id, seen collab call ids) are kept so a later
   * FINAL_ANSWER resolves its author and a call spanning EOF still dedupes.
   */
  private seedCodexWatcherMappings(instance: Instance): void {
    const ws = instance.watchState;
    if (!ws) return;
    ws.codexMappingsSeeded = true; // best-effort: never retry, even on failure
    try {
      const seedCtx = {
        pendingCalls: new Map<string, { name: string; arguments?: string }>(),
        commandIds: new Set<string>(),
        collabIds: (ws.codexCollabIds ??= new Set()),
        collabResultIds: (ws.codexCollabResultIds ??= new Set()),
        agentPaths: (ws.codexAgentPaths ??= new Map()),
        tasks: new Map<string, TaskItem>(),
        files: new Map<string, FileChange>(),
        stats: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
        cwd: instance.actualCwd || instance.info.workingDirectory,
      };
      for (const raw of readTranscriptLines(ws.jsonlPath)) {
        // Only collaboration/agent lines mutate the maps; skip the rest to avoid
        // JSON-parsing every line of a large rollout. "gent"/"ollab" match both
        // cases (SubAgentActivity, CollabAgentToolCall, agent_path, collaboration).
        if (!raw || (!raw.includes("gent") && !raw.includes("ollab") && !raw.includes("spawn"))) {
          continue;
        }
        try {
          convertCodexTranscriptEntry(JSON.parse(raw) as Record<string, unknown>, seedCtx);
        } catch {
          // skip malformed lines
        }
      }
    } catch (err) {
      this.baseConfig.logger.debug(
        `[Watcher] Failed to seed codex mappings for ${instance.info.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * The watcher's Antigravity replay state. Seeded once from the transcript
   * before the first watched step (watching starts at EOF, so a call or a
   * subagent launched before Relay attached must still resolve), and pointed
   * at the chat's current task/file/stat maps on every step: hydrate replaces
   * them, and a stale reference would freeze Files and token stats.
   */
  private antigravityWatcherContext(
    instance: Instance,
    step: AntigravityTranscriptStep,
  ): AntigravityReplayContext {
    const ws = instance.watchState!;
    const cwd = instance.actualCwd || instance.info.workingDirectory;
    const ctx = (ws.antigravityCtx ??= seedAntigravityReplayContext(ws.jsonlPath, step.step_index, {
      sessionId: antigravitySessionIdFromTranscriptPath(ws.jsonlPath),
      brainDir: antigravityBrainDirFromTranscriptPath(ws.jsonlPath),
      cwd,
    }));
    ctx.cwd = cwd;
    ctx.tasks = instance.tasks!;
    ctx.files = instance.files!;
    ctx.stats = ws.stats;
    return ctx;
  }

  private applyWatcherEntry(
    instanceId: string,
    instance: Instance,
    entry: {
      type?: string;
      timestamp?: string;
      message?: {
        role?: string;
        model?: string;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
        content?:
          | string
          | Array<{
              type: string;
              text?: string;
              thinking?: string;
              name?: string;
              id?: string;
              input?: Record<string, unknown>;
              is_error?: boolean;
              content?: string;
              tool_use_id?: string;
            }>;
      };
    },
  ): void {
    if (!instance.watchState) return;
    if (this.shouldSkipWatcherEntry(instance, entry)) return;

    if (!instance.tasks) instance.tasks = new Map();
    if (!instance.files) instance.files = new Map();

    // Watching starts at EOF, so an agent spawned before Relay attached left its
    // agent-path/collab mappings only in the pre-EOF transcript. Seed them once
    // (best-effort) or a later child report can't resolve its author.
    if (instance.info.provider === "codex" && !instance.watchState.codexMappingsSeeded) {
      this.seedCodexWatcherMappings(instance);
    }

    const prevStats = { ...instance.watchState.stats };
    const converted =
      instance.info.provider === "antigravity"
        ? convertAntigravityTranscriptEntry(
            entry as AntigravityTranscriptStep,
            this.antigravityWatcherContext(instance, entry as AntigravityTranscriptStep),
          )
        : instance.info.provider === "codex"
          ? convertCodexTranscriptEntry(entry as Record<string, unknown>, {
              pendingCalls: instance.watchState.pendingProviderCalls,
              commandIds: (instance.watchState.providerCommandIds ??= new Set()),
              // Persist collab dedup + agent-path state across watched entries;
              // spawn tool_use and its result (or a child report and the agent
              // path that resolves its author) arrive on separate JSONL lines.
              collabIds: (instance.watchState.codexCollabIds ??= new Set()),
              collabResultIds: (instance.watchState.codexCollabResultIds ??= new Set()),
              agentPaths: (instance.watchState.codexAgentPaths ??= new Map()),
              tasks: instance.tasks,
              files: instance.files,
              stats: instance.watchState.stats,
              cwd: instance.actualCwd || instance.info.workingDirectory,
            })
          : this.convertJsonlEntry(entry, {
              pendingTools: instance.watchState.pendingTools,
              pendingTaskCreates: instance.watchState.pendingTaskCreates,
              tasks: instance.tasks,
              files: instance.files,
              stats: instance.watchState.stats,
              cwd: instance.actualCwd || instance.info.workingDirectory,
              agents: instance.agents,
              stopNoticeIds: (instance.watchState.claudeStopNoticeIds ??= new Set()),
            });
    if (statsChanged(prevStats, instance.watchState.stats)) {
      instance.info.stats = { ...instance.watchState.stats };
      this.emitInstanceStatus(instance);
    }

    for (const histEntry of converted) {
      const msg = histEntry.message;
      const pendingStateBefore = this.pendingStateSignature(instance);

      this.pushHistory(instance, msg);
      instance.info.lastActivityAt = Date.now();

      // Child-attributed frames belong to the agent's nested transcript and
      // never drive the chat's own status/title/pending state.
      if (msg.type === "output" && msg.agentId) {
        this.emit("instance:output", instanceId, msg);
        continue;
      }
      if (msg.type === "activity" && msg.agentId) {
        this.emit("instance:activity", instanceId, msg);
        continue;
      }

      if (msg.type === "output") {
        const output = msg as OutputMessage;
        if (output.isWaiting) {
          this.checkWorktreeChanges(instance);
          // No reconcileTurnWorktree here: a watched (external/terminal) chat
          // has no observed turn start, so there is no baseline to diff
          // against — it keeps tool-tracked files only.
          this.onTurnEndGitRefresh(instance);
          this.setStatus(instance, "idle");
          this.doRefreshTitle(instance);
        } else {
          this.setStatus(instance, "processing");
        }
        this.emit("instance:output", instanceId, output);
      } else if (msg.type === "activity") {
        const activity = msg as ActivityMessage;
        this.syncPendingInteractiveState(instance, activity);
        this.emitPendingStateIfChanged(instance, pendingStateBefore);
        if (activity.activity === "file_list" && activity.files && instance.files) {
          instance.fileStateRevision += 1;
          // Emit with the stats known so far; the debounced pass refreshes
          // them and emits instance:file_stats.
          activity.files = Array.from(instance.files.values()).map((f) => ({ ...f }));
          this.fileStatsDebouncer.schedule(instanceId);
        }
        this.setStatus(instance, "processing");
        this.emit("instance:activity", instanceId, activity);
      } else if (msg.type === "agent_update") {
        const update = msg as AgentUpdateMessage;
        this.mergeInstanceAgent(instance, update.agent);
        // Managed sessions already emitted this from the live stream.
        if (!instance.process) {
          this.emit("instance:agent_update", instanceId, update);
        }
      } else if (msg.type === "user") {
        this.syncPendingInteractiveState(instance, msg);
        this.emitPendingStateIfChanged(instance, pendingStateBefore);
        // For managed instances, sendMessage() / pendingRetry already emitted
        // instance:user — skip the watcher emit to avoid duplicate messages.
        if (!instance.process) {
          this.emit("instance:user", instanceId, msg as UserMessage);
        }
      }
    }
  }

  // ===========================================================================
  // Instance persistence (SQLite)
  // ===========================================================================

  private shouldPersistManagedInstance(instance: Instance): boolean {
    const binding = instance.providerBinding ?? instance.process?.getRuntimeBinding();
    const resumeSessionId =
      binding?.providerSessionId ??
      instance.sessionId ??
      instance.info.sessionId ??
      extractResumeSessionId(binding?.resumeCursor);

    return !!(resumeSessionId || binding?.transcriptPath || instance.jsonlPath);
  }

  private reconcileInstancePersistenceIdentity(instance: Instance): void {
    const persistedProjectDirectory = getPersistenceRowProjectDirectory({
      original_directory: instance.originalDirectory ?? instance.info.originalDirectory,
      working_directory: instance.info.workingDirectory,
    });
    const project = this.getRegisteredProjectForDirectory(persistedProjectDirectory);
    const reconciliation = buildPersistenceOwnershipReconciliation({
      workingDirectory: instance.info.workingDirectory,
      originalDirectory: instance.originalDirectory,
      infoOriginalDirectory: instance.info.originalDirectory,
      infoProjectId: instance.info.projectId,
      projectId: project?.id,
    });

    if (reconciliation.nextInfoProjectId) {
      this.baseConfig.logger.warn(
        `[InstanceManager] Reconciled project ownership for ${instance.info.id} before persistence: ${instance.info.projectId ?? "null"} -> ${reconciliation.nextInfoProjectId}`,
      );
      instance.info.projectId = reconciliation.nextInfoProjectId;
      const reconciledProject = this._projectManager.getProject(reconciliation.nextInfoProjectId);
      instance.info.projectSlug = reconciledProject?.slug;
    }
  }

  private dbSave(instance: Instance): void {
    if (this.shuttingDown) return;
    try {
      this.reconcileInstancePersistenceIdentity(instance);
      const isManaged = !instance.info.external && this.shouldPersistManagedInstance(instance);
      if (isManaged) {
        instance.providerBinding = mergeProviderBinding(
          instance.providerBinding,
          instance.process?.getRuntimeBinding(),
        );
        this.db.upsertManaged(
          toManagedInstanceRow({
            info: instance.info,
            binding: instance.providerBinding,
            sessionId: instance.sessionId,
            jsonlPath: instance.jsonlPath,
            gitBranch: instance.gitBranch,
            worktreePath: instance.worktreePath,
            originalDirectory: instance.originalDirectory,
            defaultRuntimeMode: this.baseConfig.defaultRuntimeMode,
          }),
        );
        this.collapseManagedDuplicates(instance.info.id);
      }
      if (instance.sessionId && instance.jsonlPath) {
        this.db.upsert(
          toSessionRow({
            info: instance.info,
            sessionId: instance.sessionId,
            jsonlPath: instance.jsonlPath,
            gitBranch: instance.gitBranch,
            worktreePath: instance.worktreePath,
            originalDirectory: instance.originalDirectory,
          }),
        );
      }

      // Update searchable transcript text from the in-memory history
      if (instance.history.length > 0) {
        this.db.updateSearchContent(instance.info.id, extractSearchableText(instance.history));
      }

      // Index once per instance — prefer managed source when both exist
      if (isManaged) {
        this.db.indexSession(instance.info.id, "managed");
      } else if (instance.sessionId && instance.jsonlPath) {
        this.db.indexSession(instance.info.id, "session");
      }
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to persist session: ${err}`);
    }
  }

  private backfillSessionModel(sessionId: string, model: string): void {
    this.db.updateSessionModel(sessionId, model);
    for (const instance of this.instances.values()) {
      if (instance.sessionId !== sessionId && instance.info.sessionId !== sessionId) continue;
      const nextStats = instance.info.stats
        ? { ...instance.info.stats, model }
        : {
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            model,
          };
      instance.info.stats = nextStats;
      if (instance.watchState) {
        instance.watchState.stats = { ...instance.watchState.stats, model };
      }
    }
  }

  private backfillSessionStats(
    instanceId: string,
    sessionId: string | undefined,
    stats: SessionStats,
  ): void {
    for (const instance of this.instances.values()) {
      if (instance.info.id !== instanceId && instance.sessionId !== sessionId) continue;
      const nextStats = mergeBackfilledStats(instance.info.stats, stats);
      instance.info.stats = nextStats;
      if (instance.watchState) {
        instance.watchState.stats = { ...instance.watchState.stats, ...nextStats };
      }
      return;
    }
  }

  private readTranscriptStats(
    provider: ProviderKind,
    transcriptPath: string,
  ): SessionStats | undefined {
    if (!existsSync(transcriptPath)) return undefined;
    if (provider === "claude") return readClaudeStatsFromJsonl(transcriptPath);
    if (provider === "codex") return readCodexStatsFromJsonl(transcriptPath);
    if (provider === "antigravity") return parseAntigravityTranscript(transcriptPath).stats;
    return undefined;
  }

  private backfillProjectTranscriptStats(directory: string): void {
    // Rows stored before Claude usage was counted once per message hold
    // inflated totals; recompute this project's Claude rows from their
    // transcripts once, then only fill rows that have no usage yet.
    const recountClaude = this.db.getStatsRecountVersion(directory) < CLAUDE_USAGE_COUNT_VERSION;
    // A running session continues from the totals it started with, so a
    // recount underneath it would be undone; retry once nothing is running.
    let recountDeferred = false;
    const skip = (
      row: { instance_id: string; provider_name: string; model: string | null },
      hasUsage: boolean,
    ) => {
      if (!hasUsage || !row.model) return false;
      if (!recountClaude || row.provider_name !== "claude") return true;
      if (this.instances.get(row.instance_id)?.process) {
        recountDeferred = true;
        return true;
      }
      return false;
    };
    for (const row of this.db.getAllActive()) {
      if (row.working_directory !== directory) continue;
      if (skip(row, hasPersistedTokenUsage(row))) continue;
      const stats = this.readTranscriptStats(row.provider_name as ProviderKind, row.jsonl_path);
      if (!stats) continue;
      const nextRow = buildBackfilledSessionRow(row, stats);
      if (!nextRow) continue;
      this.db.upsert(nextRow);
      this.backfillSessionStats(row.instance_id, row.session_id, {
        ...stats,
        model: nextRow.model ?? undefined,
      });
    }

    for (const row of this.db.getAllManagedActive()) {
      if (row.working_directory !== directory) continue;
      if (skip(row, hasPersistedTokenUsage(row))) continue;

      let resumeCursor: unknown;
      try {
        resumeCursor = row.resume_cursor_json ? JSON.parse(row.resume_cursor_json) : undefined;
      } catch {
        resumeCursor = undefined;
      }
      const transcriptPath = this.resolveManagedTranscriptPath(row.provider_name as ProviderKind, {
        sessionId: row.provider_session_id ?? extractResumeSessionId(resumeCursor),
        transcriptPath: row.transcript_path ?? undefined,
        workingDirectory: row.working_directory,
        configDir: row.config_dir ?? undefined,
      });
      if (!transcriptPath) continue;

      const stats = this.readTranscriptStats(row.provider_name as ProviderKind, transcriptPath);
      if (!stats) continue;
      const nextRow = buildBackfilledManagedRow(row, stats, transcriptPath);
      if (!nextRow) continue;
      this.db.upsertManaged(nextRow);
      this.backfillSessionStats(row.instance_id, row.provider_session_id ?? undefined, {
        ...stats,
        model: nextRow.model ?? undefined,
      });
    }
    if (recountClaude && !recountDeferred) {
      this.db.setStatsRecountVersion(directory, CLAUDE_USAGE_COUNT_VERSION);
    }
  }

  /**
   * Scan JSONL files on disk for registered project directories.
   * Only scans directories that match an explicit project registration.
   */
  private scanAllSessions(): void {
    const scanStart = performance.now();
    // Every login root is scanned (default first); a chat whose transcript
    // lives under another account's dir is indexed exactly like a default-root one.
    const claudeProjectsDirs = this.getProviderRoots("claude").map((root) =>
      join(root, "projects"),
    );
    const existingProjectsDirs = claudeProjectsDirs.filter((dir) => existsSync(dir));

    const knownPaths = this.db.getJsonlPaths();
    const managedKeys = this.collectManagedSessionKeys();
    const reservedManagedJsonls = new Set(managedKeys.transcriptPaths);
    this.reservePendingManagedClaudeJsonls(reservedManagedJsonls);
    const diskPaths = new Set<string>();
    /** Project subdirs under ~/.claude/projects/ that were actually scanned */
    const scannedProjectDirs = new Set<string>();
    let discovered = 0;
    let archived = 0;

    // --- Scan Codex sessions (~/.codex/sessions/) ---
    this.scanCodexSessions(knownPaths, diskPaths, managedKeys);
    // --- Scan Antigravity conversations (~/.gemini/antigravity-cli/brain/) ---
    this.scanAntigravitySessions(knownPaths, diskPaths, managedKeys);

    if (existingProjectsDirs.length === 0) return;

    try {
      const projectDirs: Array<{ projectsDir: string; projDir: string }> = [];
      for (const projectsDir of existingProjectsDirs) {
        for (const name of readdirSync(projectsDir)) {
          if (this.shouldScanClaudeProjectDir(projectsDir, name)) {
            projectDirs.push({ projectsDir, projDir: name });
          }
        }
      }

      const rows: SessionRow[] = [];

      for (const { projectsDir, projDir } of projectDirs) {
        const fullProjDir = join(projectsDir, projDir);
        scannedProjectDirs.add(fullProjDir);
        let jsonlFiles: string[];
        try {
          jsonlFiles = readdirSync(fullProjDir).filter((f) => f.endsWith(".jsonl"));
        } catch {
          continue;
        }

        for (const jsonlFile of jsonlFiles) {
          const jsonlPath = join(fullProjDir, jsonlFile);
          diskPaths.add(jsonlPath);
          const sessionId = jsonlFile.replace(".jsonl", "");
          const matchesManagedSession =
            managedKeys.providerSessionIds.has(sessionId) || reservedManagedJsonls.has(jsonlPath);

          if (knownPaths.has(jsonlPath)) {
            // Already in DB — update last_activity_at and repair working_directory if needed
            try {
              const existing = this.db.getByJsonlPath(jsonlPath);
              if (matchesManagedSession && existing && !existing.archived) {
                this.db.archive(existing.session_id);
                archived++;
                continue;
              }
              const mtime = Math.floor(statSync(jsonlPath).mtimeMs);
              if (existing) {
                if (mtime > existing.last_activity_at) {
                  this.db.updateLastActivity(existing.session_id, mtime);
                }
                // Repair corrupted working_directory: re-read from JSONL and validate.
                // Skip repair for worktree instances — their working_directory was
                // intentionally set to the original project dir, not the worktree path
                // that Claude Code writes into the JSONL cwd field.
                if (!existing.original_directory) {
                  let correctCwd = readCwdFromJsonl(jsonlPath);
                  if (correctCwd && !existsSync(correctCwd)) {
                    // JSONL cwd is stale (project renamed?) — try filesystem decode
                    const decoded = decodeProjectDir(projDir);
                    if (existsSync(decoded)) correctCwd = decoded;
                  }
                  if (!correctCwd) {
                    // No JSONL cwd — try filesystem decode
                    const decoded = decodeProjectDir(projDir);
                    if (existsSync(decoded)) correctCwd = decoded;
                  }
                  if (correctCwd && correctCwd !== existing.working_directory) {
                    this.db.updateWorkingDirectory(existing.session_id, correctCwd);
                  }
                }
                if (!existing.model) {
                  const model = readModelFromJsonl(jsonlPath);
                  if (model) {
                    this.backfillSessionModel(existing.session_id, model);
                  }
                }
              }
            } catch {
              // ignore stat errors
            }
            continue;
          }

          if (matchesManagedSession) {
            const existing = this.db.getBySessionId(sessionId);
            if (existing && !existing.archived) {
              this.db.archive(existing.session_id);
              archived++;
            }
            continue;
          }

          // New file — discover session

          // Try to resolve CWD from JSONL, with filesystem-validated fallback
          let cwd = readCwdFromJsonl(jsonlPath) || "";
          let createdAt = 0;
          if (cwd && !existsSync(cwd)) {
            // JSONL cwd is stale (project renamed?) — try filesystem decode
            const decoded = decodeProjectDir(projDir);
            if (existsSync(decoded)) cwd = decoded;
          }
          if (!cwd) {
            // No JSONL cwd — use filesystem-validated decode
            cwd = decodeProjectDir(projDir);
          }

          // Detect worktree paths (relay or external like .t3) and resolve the
          // Detect worktree paths (relay or external like .t3) and resolve to
          // the original project directory so sessions group under the parent.
          let scanWorktreePath: string | null = null;
          let scanOriginalDir: string | null = null;
          let scanGitBranch: string | null = null;

          if (isGitWorktree(cwd)) {
            const origin = isRelayWorktreePath(cwd)
              ? resolveWorktreeOrigin(cwd)
              : resolveAnyWorktreeOrigin(cwd);
            if (origin) {
              scanWorktreePath = cwd;
              scanOriginalDir = origin;
              cwd = origin; // Use original dir as working_directory
              const gitInfo = getGitInfo(scanWorktreePath);
              if (gitInfo) scanGitBranch = gitInfo.branch;
            }
          }

          try {
            const head = readTranscriptFirstLine(jsonlPath) ?? "";
            const parsed = JSON.parse(head);
            if (parsed.timestamp) {
              const ts = new Date(parsed.timestamp).getTime();
              if (!isNaN(ts)) createdAt = ts;
            }
          } catch {
            // ignore
          }

          let lastActivityAt: number;
          try {
            lastActivityAt = Math.floor(statSync(jsonlPath).mtimeMs);
          } catch {
            lastActivityAt = Date.now();
          }

          if (!createdAt) createdAt = lastActivityAt;

          // Title: the CLI's own recorded title, else the first substantive prompt.
          const recordedTitle = readClaudeTranscriptTitle(jsonlPath);
          const firstMsg = recordedTitle ? null : readFirstUserMessage(jsonlPath);
          const name = recordedTitle
            ? sanitiseForTitle(recordedTitle.title) || recordedTitle.title
            : firstMsg
              ? generateTitle(firstMsg, "claude")
              : defaultSessionTitle("claude");
          const gitInfo = scanWorktreePath ? getGitInfo(scanWorktreePath) : getGitInfo(cwd);
          const lastMsg = readLastMessage(jsonlPath);
          const model = readModelFromJsonl(jsonlPath);

          rows.push({
            session_id: sessionId,
            instance_id: randomUUID(),
            provider_name: "claude",
            name,
            working_directory: cwd,
            jsonl_path: jsonlPath,
            created_at: createdAt,
            last_activity_at: lastActivityAt,
            type: "external",
            archived: 0,
            custom_title: 0,
            pinned: 0,
            done_at: null,
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,

            summary: recordedTitle?.title ?? null,
            first_prompt: null,
            git_branch: scanGitBranch,
            message_count: 0,
            allowed_tools: "[]",
            worktree_path: scanWorktreePath,
            original_directory: scanOriginalDir,
            parent_session_id: null,
            preferred_model: null,
            reasoning_budget: null,
            runtime_mode: null,
            last_message_text: lastMsg?.text ?? null,
            last_message_from: lastMsg?.from ?? null,
            last_message_at: lastMsg?.timestamp ?? null,
            git_info_branch: gitInfo?.branch ?? null,
            git_info_is_worktree:
              gitInfo?.isWorktree !== undefined ? (gitInfo.isWorktree ? 1 : 0) : null,
            project_id:
              this._projectManager.getProjectByDirectory(
                normalizeProjectDirectory(scanOriginalDir ?? cwd),
              )?.id ?? null,
            model,
          });
          discovered++;
        }
      }

      if (rows.length > 0) {
        this.db.upsertMany(rows);
      }
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Session scan failed: ${err}`);
    }

    // Archive sessions whose JSONL no longer exists on disk
    // Only consider paths under directories we actually scanned — don't archive
    // sessions from unregistered projects that were simply skipped.
    const codexSessionsDir = join(this.providerDirs.codex, "sessions");
    const antigravityBrainRoots = this.getProviderRoots("antigravity").map((home) =>
      join(antigravityDataDir(home), "brain"),
    );
    for (const knownPath of knownPaths) {
      if (antigravityBrainRoots.some((root) => knownPath.startsWith(`${root}/`))) {
        if (!diskPaths.has(knownPath)) {
          const row = this.db.getByJsonlPath(knownPath);
          if (row && !row.archived) {
            this.db.archive(row.session_id);
            archived++;
          }
        }
        continue;
      }
      // Codex sessions: always check
      if (knownPath.startsWith(codexSessionsDir)) {
        if (!diskPaths.has(knownPath)) {
          const row = this.db.getByJsonlPath(knownPath);
          if (row && !row.archived) {
            this.db.archive(row.session_id);
            archived++;
          }
        }
        continue;
      }
      // Claude sessions: only archive if the parent project dir was scanned
      if (!claudeProjectsDirs.some((dir) => knownPath.startsWith(dir))) continue;
      const parentDir = knownPath.substring(0, knownPath.lastIndexOf("/"));
      if (!scannedProjectDirs.has(parentDir)) continue;
      if (!diskPaths.has(knownPath)) {
        const row = this.db.getByJsonlPath(knownPath);
        if (row && !row.archived) {
          this.db.archive(row.session_id);
          archived++;
        }
      }
    }

    // Archive sessions from deleted or temp directories
    for (const row of this.db.getAllActive()) {
      if (!row.working_directory) continue;
      const isTempDir = /^(\/private)?\/tmp(\/|$)/.test(row.working_directory);
      if (isTempDir) {
        // Only sweep genuinely orphaned scratch sessions. A session tied to a
        // registered project (or a still-present worktree origin) is not
        // ephemeral clutter and must survive. This guard also fixes an
        // OS-dependent inconsistency: on Linux the temp root is /tmp, so
        // legitimate sessions under a temp-rooted project would otherwise be
        // archived here — macOS never tripped it because its temp lives under
        // /var/folders, not /tmp.
        if (row.project_id) continue;
        if (row.original_directory && existsSync(row.original_directory)) continue;
        this.db.archive(row.session_id);
        archived++;
      } else if (!existsSync(row.working_directory)) {
        // Don't archive worktree instances if the original directory still exists —
        // the worktree path may have been cleaned up but the session is still valid.
        if (row.original_directory && existsSync(row.original_directory)) {
          continue;
        }
        this.db.archive(row.session_id);
        archived++;
      }
    }

    const scanMs = (performance.now() - scanStart).toFixed(0);
    this.baseConfig.logger.info(
      `[ScanAll] ${scanMs}ms — ${discovered} discovered, ${archived} archived, ${diskPaths.size} on disk, ${knownPaths.size} in DB`,
    );
  }

  /** Scan every Codex login root (`<CODEX_HOME>/sessions`, default first) for transcripts. */
  private scanCodexSessions(
    knownPaths: Set<string>,
    diskPaths: Set<string>,
    managedKeys: { providerSessionIds: Set<string>; transcriptPaths: Set<string> },
  ): void {
    for (const root of this.getProviderRoots("codex")) {
      this.scanCodexSessionsDir(join(root, "sessions"), knownPaths, diskPaths, managedKeys);
    }
  }

  /** Recursively scan one `sessions/` dir for Codex JSONL transcripts. */
  private scanCodexSessionsDir(
    sessionsDir: string,
    knownPaths: Set<string>,
    diskPaths: Set<string>,
    managedKeys: { providerSessionIds: Set<string>; transcriptPaths: Set<string> },
  ): void {
    if (!existsSync(sessionsDir)) return;

    const rows: SessionRow[] = [];
    let archivedShadows = 0;

    const walk = (dir: string) => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = join(dir, entry);
        try {
          const stat = statSync(fullPath);
          if (stat.isDirectory()) {
            walk(fullPath);
          } else if (entry.endsWith(".jsonl")) {
            diskPaths.add(fullPath);
            if (knownPaths.has(fullPath)) {
              const existing = this.db.getByJsonlPath(fullPath);
              if (existing) {
                // Archive external shadow rows that belong to managed sessions
                const matchesManaged =
                  managedKeys.providerSessionIds.has(existing.session_id) ||
                  managedKeys.transcriptPaths.has(fullPath);
                if (matchesManaged && existing.type === "external" && !existing.archived) {
                  this.db.archive(existing.session_id);
                  archivedShadows++;
                  continue;
                }
                // Backfill what earlier scans couldn't read: the model, and a
                // real title for rows still carrying the placeholder (a parser
                // that didn't understand the file's format leaves those behind).
                const needsTitle = !existing.custom_title && isDefaultSessionTitle(existing.name);
                if (!existing.model || needsTitle) {
                  const meta = this.readCodexSessionMeta(fullPath);
                  if (!existing.model && meta?.model) {
                    this.backfillSessionModel(existing.session_id, meta.model);
                  }
                  if (needsTitle && meta?.firstUserMessage) {
                    this.db.updateName(
                      existing.session_id,
                      generateTitle(meta.firstUserMessage, "codex"),
                      false,
                    );
                  }
                }
              }
              continue;
            }

            // Read session_meta from first line
            const meta = this.readCodexSessionMeta(fullPath);
            if (!meta) continue;
            // Sub-agent rollouts belong to their parent thread, not the sidebar.
            if (meta.subagent) continue;

            // Skip JSONL files that belong to managed sessions
            if (
              managedKeys.providerSessionIds.has(meta.id) ||
              managedKeys.transcriptPaths.has(fullPath)
            ) {
              continue;
            }

            const cwd = meta.cwd;
            if (!cwd || !existsSync(cwd)) continue;

            const lastMsg = readLastMessage(fullPath, "codex");
            const projectDirectory = normalizeProjectDirectory(cwd);

            rows.push({
              session_id: meta.id,
              instance_id: randomUUID(),
              provider_name: "codex",
              name: meta.firstUserMessage
                ? generateTitle(meta.firstUserMessage, "codex")
                : defaultSessionTitle("codex"),
              working_directory: cwd,
              jsonl_path: fullPath,
              created_at: meta.createdAt,
              last_activity_at: Math.floor(stat.mtimeMs),
              type: "external",
              archived: 0,
              custom_title: 0,
              pinned: 0,
              done_at: null,
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_tokens: 0,
              cache_read_tokens: 0,

              summary: null,
              first_prompt: null,
              git_branch: null,
              message_count: 0,
              allowed_tools: "[]",
              worktree_path: null,
              original_directory: null,
              parent_session_id: null,
              preferred_model: null,
              reasoning_budget: null,
              runtime_mode: null,
              last_message_text: lastMsg?.text ?? null,
              last_message_from: lastMsg?.from ?? null,
              last_message_at: lastMsg?.timestamp ?? null,
              git_info_branch: null,
              git_info_is_worktree: null,
              project_id: this._projectManager.getProjectByDirectory(projectDirectory)?.id ?? null,
              model: meta.model,
            });
          }
        } catch {
          // skip unreadable entries
        }
      }
    };

    walk(sessionsDir);

    if (rows.length > 0 || archivedShadows > 0) {
      if (rows.length > 0) this.db.upsertMany(rows);
      this.baseConfig.logger.info(
        `[InstanceManager] Codex scan: discovered ${rows.length} session(s)` +
          (archivedShadows > 0 ? `, archived ${archivedShadows} managed shadow(s)` : ""),
      );
    }
  }

  /**
   * Index Antigravity conversations: each `brain/<id>` folder with a
   * transcript is one chat. Subagent conversations belong to their parent and
   * are skipped. The workspace comes from agy's metadata cache or, when that
   * doesn't list the conversation, its own database.
   */
  private scanAntigravitySessions(
    knownPaths: Set<string>,
    diskPaths: Set<string>,
    managedKeys: { providerSessionIds: Set<string>; transcriptPaths: Set<string> },
  ): void {
    for (const home of this.getProviderRoots("antigravity")) {
      const dataDir = antigravityDataDir(home);
      const brainDir = join(dataDir, "brain");
      if (!existsSync(brainDir)) continue;
      let ids: string[];
      try {
        ids = readdirSync(brainDir);
      } catch {
        continue;
      }
      const metadata = readAntigravityConversationMetadata(dataDir);
      const children = listAntigravityChildConversationIds(dataDir);
      const rows: SessionRow[] = [];
      let archivedShadows = 0;
      for (const sessionId of ids) {
        const fullPath = antigravityTranscriptPath(home, sessionId);
        let stat;
        try {
          stat = statSync(fullPath);
        } catch {
          continue;
        }
        diskPaths.add(fullPath);
        const meta = metadata.get(sessionId);
        if (children.has(sessionId) || meta?.internal) continue;
        const managed =
          managedKeys.providerSessionIds.has(sessionId) ||
          managedKeys.transcriptPaths.has(fullPath);
        if (knownPaths.has(fullPath)) {
          const existing = this.db.getByJsonlPath(fullPath);
          if (managed && existing?.type === "external" && !existing.archived) {
            this.db.archive(existing.session_id);
            archivedShadows++;
          } else if (
            existing &&
            meta?.title &&
            !existing.custom_title &&
            existing.name !== meta.title
          ) {
            // agy's recorded title is authoritative, like Claude's ai-title.
            this.db.updateName(existing.session_id, meta.title, false);
          }
          continue;
        }
        if (managed) continue;
        const cwd =
          meta?.workspaces[0] ?? readAntigravityConversationWorkspaces(dataDir, sessionId)[0];
        if (!cwd || !existsSync(cwd)) continue;
        const firstUserMessage = meta?.title
          ? undefined
          : readFirstAntigravityUserMessage(fullPath);
        const lastMsg = readLastMessage(fullPath, "antigravity");
        const projectDirectory = normalizeProjectDirectory(cwd);
        rows.push({
          session_id: sessionId,
          instance_id: randomUUID(),
          provider_name: "antigravity",
          name:
            meta?.title ??
            (firstUserMessage
              ? generateTitle(firstUserMessage, "antigravity")
              : defaultSessionTitle("antigravity")),
          working_directory: cwd,
          jsonl_path: fullPath,
          created_at: Math.floor(stat.birthtimeMs || stat.mtimeMs),
          last_activity_at: Math.floor(meta?.updatedAt ?? stat.mtimeMs),
          type: "external",
          archived: 0,
          custom_title: 0,
          pinned: 0,
          done_at: null,
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          summary: meta?.title ?? null,
          first_prompt: null,
          git_branch: null,
          message_count: 0,
          allowed_tools: "[]",
          worktree_path: null,
          original_directory: null,
          parent_session_id: null,
          preferred_model: null,
          reasoning_budget: null,
          runtime_mode: null,
          last_message_text: lastMsg?.text ?? null,
          last_message_from: lastMsg?.from ?? null,
          last_message_at: lastMsg?.timestamp ?? null,
          git_info_branch: null,
          git_info_is_worktree: null,
          project_id: this._projectManager.getProjectByDirectory(projectDirectory)?.id ?? null,
          model: readAgentModelFromTranscript(fullPath, "antigravity") ?? null,
        });
      }
      if (rows.length > 0) this.db.upsertMany(rows);
      if (rows.length > 0 || archivedShadows > 0) {
        this.baseConfig.logger.info(
          `[InstanceManager] Antigravity scan: discovered ${rows.length} session(s)` +
            (archivedShadows > 0 ? `, archived ${archivedShadows} managed shadow(s)` : ""),
        );
      }
    }
  }

  /**
   * Read session_meta + first user message from a Codex JSONL file.
   *
   * Reads the head in chunks rather than a fixed 64KB slice: a 0.153+ rollout
   * front-loads ~90KB of system prompt, `<app-context>` developer text and a
   * `<recommended_plugins>` injection before the first real user turn, so a
   * small fixed window never reaches the title-worthy message.
   */
  private readCodexSessionMeta(jsonlPath: string): {
    id: string;
    cwd: string;
    subagent: boolean;
    createdAt: number;
    firstUserMessage: string | null;
    model: string | null;
  } | null {
    const CHUNK_BYTES = 65536;
    const MAX_HEAD_BYTES = 1024 * 1024;
    try {
      const fd = openSync(jsonlPath, "r");
      try {
        let id: string | null = null;
        let cwd: string | null = null;
        let subagent = false;
        let createdAt = 0;
        let firstUserMessage: string | null = null;
        let model: string | null = null;

        const consume = (line: string): boolean => {
          if (!line.trim()) return false;
          try {
            const parsed = JSON.parse(line);
            if (parsed.type === "session_meta" && parsed.payload) {
              id = parsed.payload.id;
              cwd = parsed.payload.cwd;
              subagent = isSubagentSessionMeta(parsed.payload);
              const ts = new Date(parsed.payload.timestamp || parsed.timestamp).getTime();
              createdAt = isNaN(ts) ? Date.now() : ts;
            } else if (!firstUserMessage) {
              const turn = extractCodexConversationMessage(parsed);
              if (turn?.role === "user") {
                const msg = turn.text.trim();
                if (msg && !isTrivialMessage(msg)) {
                  firstUserMessage = msg;
                }
              }
            }
            if (
              !model &&
              parsed.type === "turn_context" &&
              typeof parsed.payload?.model === "string" &&
              parsed.payload.model.trim()
            ) {
              model = parsed.payload.model;
            }
          } catch {
            // malformed line
          }
          // Stop once we have all metadata we care about.
          return Boolean(id && firstUserMessage && model);
        };

        // Carry the trailing partial line as bytes, not text: decoding a chunk
        // that ends mid-codepoint would corrupt the character on the boundary.
        const buf = Buffer.alloc(CHUNK_BYTES);
        let pending = Buffer.alloc(0);
        let offset = 0;
        let done = false;
        while (!done && offset < MAX_HEAD_BYTES) {
          const bytesRead = readSync(fd, buf, 0, CHUNK_BYTES, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
          pending = Buffer.concat([pending, buf.subarray(0, bytesRead)]);
          const lastNewline = pending.lastIndexOf(0x0a);
          if (lastNewline === -1) continue;
          const lines = pending.subarray(0, lastNewline).toString("utf-8").split("\n");
          pending = Buffer.from(pending.subarray(lastNewline + 1));
          for (const line of lines) {
            if (consume(line)) {
              done = true;
              break;
            }
          }
        }
        if (!done && pending.length > 0) consume(pending.toString("utf-8"));

        if (!id || !cwd) return null;
        return { id, cwd, subagent, createdAt, firstUserMessage, model };
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  /**
   * Restore a single external session row from the DB into an in-memory Instance.
   * Returns true if the instance was created, false if skipped.
   */
  private restoreExternalFromRow(entry: SessionRow): boolean {
    if (entry.type !== "external") return false;
    if (this.instances.has(entry.instance_id)) return false;
    if (!existsSync(entry.jsonl_path)) {
      this.db.archive(entry.session_id);
      return false;
    }

    const extOriginalDir = entry.original_directory ?? undefined;
    const extGitBranch = entry.git_branch ?? undefined;
    const restoredPaths = resolveExternalRestorePaths(entry);
    const restoreWorkingDirectory = restoredPaths.workingDirectory;
    const extWorktreePath = restoredPaths.worktreePath;
    if (entry.worktree_path && !isUsableStoredWorktreePath(entry.worktree_path)) {
      this.warnMissingWorktree(entry.worktree_path);
    }

    // Detect provider from JSONL path if mismatched (legacy migration fix)
    let provider = (entry.provider_name as ProviderKind) || "claude";
    if (provider === "claude" && entry.jsonl_path?.includes("/.codex/")) {
      provider = "codex";
      this.db.updateProvider(entry.session_id, "codex");
    }
    if (provider === "claude" && entry.jsonl_path?.includes("/antigravity-cli/brain/")) {
      provider = "antigravity";
      this.db.updateProvider(entry.session_id, "antigravity");
    }

    const restoredState = buildExternalRestoreState({
      entry,
      provider,
      workingDirectory: restoreWorkingDirectory,
      worktreePath: extWorktreePath,
      originalDirectory: extOriginalDir,
      gitBranch: extGitBranch,
      defaultRuntimeMode: this.baseConfig.defaultRuntimeMode,
    });
    if (restoredState.info.projectId) {
      restoredState.info.projectSlug = this._projectManager.getProject(
        restoredState.info.projectId,
      )?.slug;
    }
    this.applyTranscriptAccount(restoredState.info, entry.jsonl_path);

    const instance: Instance = {
      info: restoredState.info,
      process: null,
      providerBinding: restoredState.providerBinding,
      history: [], // deferred until hydration
      sessionId: entry.session_id,
      jsonlPath: entry.jsonl_path,
      // tasks and files deferred until hydration
      fileStateRevision: 0,
      worktreePath: extWorktreePath,
      gitBranch: extGitBranch,
      originalDirectory: extOriginalDir,
      actualCwd: restoredState.actualCwd,
      hydrated: false,
    };

    this.instances.set(entry.instance_id, instance);
    this.emit("instance:created", entry.instance_id, { ...restoredState.info });
    return true;
  }

  /**
   * Restore a single managed session row from the DB into an in-memory Instance.
   * Returns true if the instance was created, false if skipped.
   */
  private restoreManagedFromRow(entry: ManagedInstanceRow): boolean {
    if (this.instances.has(entry.instance_id)) return false;

    const restoredPaths = resolveManagedRestorePaths(entry);
    const restoreActualCwd = restoredPaths.workingDirectory;
    const restoreWorktreePath = restoredPaths.worktreePath;
    const restoreGitBranch = restoredPaths.gitBranch;
    const restoreOriginalDirectory = restoredPaths.originalDirectory;
    if (entry.worktree_path && !isUsableStoredWorktreePath(entry.worktree_path)) {
      this.warnMissingWorktree(entry.worktree_path);
    }

    const restoredState = parseManagedRestoreState(entry);
    const { resumeCursor, runtimePayload } = restoredState;
    const explicitReview = restoredState.review;

    const resumeSessionId = entry.provider_session_id ?? extractResumeSessionId(resumeCursor);
    const provider = entry.provider_name as ProviderKind;
    const transcriptPath = this.resolveManagedTranscriptPath(provider, {
      sessionId: resumeSessionId,
      transcriptPath: entry.transcript_path ?? undefined,
      workingDirectory: restoreActualCwd,
      // The row's bound account: its transcript lives under that root.
      configDir: entry.config_dir ?? undefined,
    });
    if (!resumeSessionId && !transcriptPath) {
      this.db.archiveManaged(entry.instance_id);
      this.baseConfig.logger.info(
        `[InstanceManager] Archived incomplete managed session "${entry.name}" (${entry.instance_id}) with no resumable binding`,
      );
      return false;
    }

    const builtRestore = buildManagedRestoreState({
      entry,
      workingDirectory: restoreActualCwd,
      worktreePath: restoreWorktreePath,
      originalDirectory: restoreOriginalDirectory,
      gitBranch: restoreGitBranch,
      resumeCursor,
      runtimePayload,
      resumeSessionId,
      transcriptPath,
      modelOptions: restoredState.modelOptions,
      review: explicitReview,
    });
    if (builtRestore.info.projectId) {
      builtRestore.info.projectSlug = this._projectManager.getProject(
        builtRestore.info.projectId,
      )?.slug;
    }
    builtRestore.info.delegation = this.withDelegatedTaskState(
      getDelegationFromRuntimePayload(runtimePayload),
    );
    builtRestore.info.automation = this.withAutomationState(
      getAutomationFromRuntimePayload(runtimePayload),
      builtRestore.info.createdAt,
    );
    // Rows written before accounts carried an id: the bound login names it.
    // The derived id is persisted below (the normal save path) so summaries
    // and search read it directly on the next run instead of re-deriving.
    let backfilledAccountId = false;
    if (builtRestore.info.configDir && !builtRestore.info.accountId) {
      builtRestore.info.accountId = this.accountBindingForLogin(
        provider,
        builtRestore.info.configDir,
      ).accountId;
      backfilledAccountId = !!builtRestore.info.accountId;
    }

    const instance: Instance = {
      info: builtRestore.info,
      process: null,
      providerBinding: builtRestore.providerBinding,
      history: [], // deferred until hydration
      sessionId: resumeSessionId,
      jsonlPath: transcriptPath,
      // watchState, tasks, and files deferred until hydration
      fileStateRevision: 0,
      worktreePath: restoreWorktreePath,
      gitBranch: restoreGitBranch,
      originalDirectory: restoreOriginalDirectory,
      actualCwd: builtRestore.actualCwd,
      hydrated: false,
      taskContextInjected: builtRestore.taskContextInjected,
      customInstructionsInjected: builtRestore.customInstructionsInjected,
    };

    this.instances.set(entry.instance_id, instance);
    if (transcriptPath !== (entry.transcript_path ?? undefined) || backfilledAccountId) {
      this.dbSave(instance);
    }
    this.removeLiveExternalShadow(entry.instance_id, resumeSessionId ?? undefined, transcriptPath);
    this.emit("instance:created", entry.instance_id, { ...builtRestore.info });
    return true;
  }

  /**
   * Seed the module-level gitInfoCache from DB metadata so the first discovery
   * poll doesn't re-run git rev-parse on every known directory.
   */
  private preloadGitInfoCache(): void {
    const seeded = new Set<string>();
    const seed = (dir: string, branch: string | null, isWorktree: number | null) => {
      if (!dir || seeded.has(dir) || branch === null) return;
      seeded.add(dir);
      gitInfoCache.set(dir, {
        info: { branch, isWorktree: isWorktree === 1 },
        cachedAt: Date.now(),
      });
    };
    for (const row of this.db.getAllActive()) {
      seed(row.working_directory, row.git_info_branch, row.git_info_is_worktree);
    }
    for (const row of this.db.getAllManagedActive()) {
      seed(row.working_directory, row.git_info_branch, row.git_info_is_worktree);
    }
    if (seeded.size > 0) {
      this.baseConfig.logger.debug(
        `[InstanceManager] Seeded git info cache for ${seeded.size} directories`,
      );
    }
  }

  private restorePersistedRowsFromDb(): number {
    return restorePersistedRows({
      externalRows: this.db.getAllActive(),
      managedRows: this.db.getAllManagedActive(),
      managedKeys: this.collectManagedSessionKeys(),
      isManagedShadowSessionRow,
      restoreExternalRow: (entry) => this.restoreExternalFromRow(entry),
      restoreManagedRow: (entry) => this.restoreManagedFromRow(entry),
    });
  }

  /**
   * Fast restore from DB cache only — no filesystem scan.
   * Gets instances into the sidebar immediately from cached metadata.
   */
  restoreInstances(): void {
    this.preloadGitInfoCache();
    this.collapseManagedDuplicates();

    if (this.db.needsRebuild) {
      this.baseConfig.logger.info("[InstanceManager] DB was rebuilt from JSONL scan");
    }

    const restored = this.restorePersistedRowsFromDb();

    this.pruneLiveManagedShadows(this.collectManagedSessionKeys());

    if (restored > 0) {
      this.baseConfig.logger.info(
        `[InstanceManager] Restored ${restored} instance(s) from database`,
      );
    }

    // Defer plan-parent linking to after server.listen()
    queueMicrotask(() => this.linkPlanSessions());

    // Refresh titles: adopt the CLI-recorded title, or upgrade a default/trivial name.
    for (const inst of this.instances.values()) {
      if (!inst.info.customTitle) this.doRefreshTitle(inst);
    }

    // Before auto-continue: a resumed turn keeps the baseline it started with.
    this.restoreTurnBaselines();

    // Auto-continue instances that were mid-turn when the server shut down
    this.autoContinueAfterRestart();

    // Results that ended but never reached their parent are re-offered.
    this.taskRecoveryTimer = setTimeout(() => {
      this.taskRecoveryTimer = null;
      if (this.shuttingDown) return;
      this.recoverTurnBaselines();
      try {
        this.recoverDelegatedTasks();
      } catch (err) {
        this.baseConfig.logger.warn(`[InstanceManager] Delegated-task recovery failed: ${err}`);
      }
    }, 1500);
    this.taskRecoveryTimer.unref?.();

    // Rebuild the FTS search index on startup for freshness.
    // Populate search_content with transcript text for all instances —
    // most are unhydrated (history: []) so we parse their transcript from disk.
    try {
      let indexed = 0;
      for (const inst of this.instances.values()) {
        try {
          let history = inst.history;
          let sourceKey: string | undefined;
          if (history.length === 0 && inst.jsonlPath) {
            // Instance not yet hydrated — parse transcript from disk, unless
            // the stored text already came from this exact file state.
            const stat = statSync(inst.jsonlPath);
            sourceKey = `${SEARCH_CONTENT_VERSION}:${inst.jsonlPath}:${stat.mtimeMs}:${stat.size}`;
            if (this.db.hasSearchContentForSource(inst.info.id, sourceKey)) {
              indexed++;
              continue;
            }
            const parsed = this.parseProviderTranscript(inst.info.provider, inst.jsonlPath);
            history = parsed.history;
          }
          if (history.length > 0) {
            this.db.updateSearchContent(inst.info.id, extractSearchableText(history), sourceKey);
            indexed++;
          }
        } catch {
          // Skip instances whose transcript can't be parsed (corrupt, missing, etc.)
        }
      }
      this.db.rebuildSearchIndex();
      this.baseConfig.logger.info(
        `[InstanceManager] Search index rebuilt (${indexed} transcripts indexed)`,
      );
    } catch (err) {
      this.baseConfig.logger.warn("[InstanceManager] Search index rebuild failed", err);
    }
  }

  /**
   * Run the filesystem scan and restore any newly-discovered sessions.
   * Returns the number of new instances created.
   */
  private scanAndRestoreNew(): number {
    this.scanAllSessions();
    this._projectManager.recoverProjectsFromSessionDirectories();

    const discovered = this.restorePersistedRowsFromDb();

    this.pruneLiveManagedShadows(this.collectManagedSessionKeys());

    if (discovered > 0) {
      this.baseConfig.logger.info(
        `[InstanceManager] Scan discovered ${discovered} new instance(s)`,
      );
    }

    // Re-link plan sessions for any newly discovered instances
    this.linkPlanSessions();

    this.scanComplete = true;
    this.emit("scan:complete");

    return discovered;
  }

  /**
   * Full synchronous restore: DB cache + filesystem scan.
   * Used by tests and any path that needs everything ready immediately.
   */
  restoreAndScan(): void {
    this.restoreInstances();
    this.scanAndRestoreNew();
  }

  /**
   * Re-run the filesystem scan to discover sessions for newly registered projects.
   * Not scoped — rescans all registered project directories.
   */
  rescanAll(): void {
    this.scanAndRestoreNew();
  }

  /**
   * Background filesystem scan — discovers new sessions, archives stale ones,
   * creates Instance objects for any newly found DB rows. Emits scan:complete when done.
   * Call this after server.listen() so the UI is already available.
   */
  async scanInBackground(): Promise<void> {
    // Yield to the event loop so server.listen() callback and pending WS connections
    // get processed before the sync filesystem scan blocks.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    this.scanAndRestoreNew();
    this.backfillLastMessages();
  }

  /** Backfill lastMessage for restored instances that have a JSONL path but no preview. */
  private backfillLastMessages(): void {
    let count = 0;
    for (const instance of this.instances.values()) {
      if (instance.info.lastMessage) continue;
      const jsonlPath =
        instance.watchState?.jsonlPath || instance.externalState?.jsonlPath || instance.jsonlPath;
      if (!jsonlPath) continue;
      const lastMsg = readLastMessage(jsonlPath, instance.info.provider);
      if (lastMsg) {
        instance.info.lastMessage = lastMsg;
        this.emitInstanceStatus(instance);
        this.dbSave(instance);
        count++;
      }
    }
    if (count > 0) {
      this.baseConfig.logger.info(
        `[InstanceManager] Backfilled last-message previews for ${count} session(s)`,
      );
    }
  }

  private autoContinueAfterRestart(): void {
    let processingIds: string[];
    try {
      if (!existsSync(this.processingAtShutdownPath)) return;
      processingIds = JSON.parse(readFileSync(this.processingAtShutdownPath, "utf-8"));
      unlinkSync(this.processingAtShutdownPath);
    } catch {
      return;
    }

    if (!processingIds.length) return;
    // Delegated-task recovery treats these children as still finishing.
    this.restartContinuedIds = new Set(processingIds);

    // Delay briefly to let the server finish starting up
    setTimeout(() => {
      for (const id of processingIds) {
        const instance = this.instances.get(id);
        if (!instance || instance.info.external) continue;
        // At-most-once automatic dispatch: never auto-continue an automation-owned turn.
        if (instance.info.automation) continue;
        try {
          const run = this.db.getAutomationRunByInstanceId(id);
          if (run && (run.status === "running" || run.status === "interrupted")) continue;
        } catch {
          // ignore
        }

        this.baseConfig.logger.info(
          `[InstanceManager] Auto-continuing instance "${instance.info.name}" (${id}) — was mid-turn at shutdown`,
        );

        try {
          this.bootManagedInstance(id, instance);
          if (instance.process) {
            const userMessage: UserMessage = {
              type: "user",
              text: AUTO_CONTINUE_MSG,
              instanceId: id,
              internal: true,
            };
            this.noteManagedProcessActivity(instance);
            this.pushHistory(instance, userMessage);
            instance.process.send(AUTO_CONTINUE_MSG);
            this.setStatus(instance, "processing");

            // Track this ID so that if the server restarts again quickly (e.g. a build
            // triggered by the auto-continued Claude), we don't re-save it to
            // processing-at-shutdown.json and create an endless restart loop.
            this.recentlyAutoContinued.add(id);
            setTimeout(() => this.recentlyAutoContinued.delete(id), 120_000);
          }
        } catch (err) {
          this.baseConfig.logger.warn(`[InstanceManager] Auto-continue failed for ${id}: ${err}`);
        }
      }
    }, 1000);
  }

  /**
   * Set `parentSessionId` on restored instances that are plan-continuations.
   * UI-only metadata — no history merging or state mutation.
   */
  private linkPlanSessions(): void {
    let linked = 0;

    for (const instance of this.instances.values()) {
      if (instance.info.parentSessionId) continue; // already linked (from DB)

      const jsonlPath = instance.jsonlPath || instance.externalState?.jsonlPath;
      if (!jsonlPath) continue;

      const parent = this.findPlanParent(jsonlPath);
      if (!parent || parent.info.id === instance.info.id) continue;

      const parentSid = parent.sessionId || parent.info.sessionId;
      if (!parentSid) continue;

      instance.info.parentSessionId = parentSid;
      this.dbSave(instance);
      linked++;
    }

    if (linked > 0) {
      this.baseConfig.logger.info(
        `[InstanceManager] Linked ${linked} plan-continuation session(s) to parents`,
      );
    }
  }

  // ===========================================================================
  // Event wiring
  // ===========================================================================

  private wireProcessEvents(id: string, proc: ProviderSession): void {
    proc.on("output", (message) => {
      void this.enqueueInstanceMutation(id, async (live) => {
        if (this.shuttingDown || live.process !== proc) return;
        this.noteManagedProcessActivity(live);
        live.providerBinding = mergeProviderBinding(live.providerBinding, proc.getRuntimeBinding());
        this.pushHistory(live, message);
        live.info.lastActivityAt = Date.now();

        // A child agent's output belongs to its nested transcript: record and
        // broadcast it, but never let it drive the chat's turn state. A
        // background child keeps streaming after the root turn goes idle —
        // flipping to `processing` here would leave the chat stuck there.
        if (message.agentId) {
          this.dbSave(live);
          this.emit("instance:output", id, message);
          return;
        }

        if (message.isWaiting) {
          if (live.watchState) {
            try {
              live.watchState.fileOffset = statSync(live.watchState.jsonlPath).size;
            } catch {
              // ignore — file may not exist yet
            }
          }

          this.deferQueuedTaskWake(id, live);
          if (live.pendingRetry) {
            const retryText = live.pendingRetry;
            live.pendingRetry = undefined;
            const userMessage: UserMessage = {
              type: "user",
              text: retryText,
              instanceId: id,
              internal: true,
            };
            this.noteManagedProcessActivity(live);
            this.pushHistory(live, userMessage);
            this.emit("instance:user", id, userMessage);
            live.info.lastActivityAt = Date.now();
            this.setStatus(live, "processing");
            live.process?.send(retryText);
          } else if (live.pendingMessages?.length) {
            // Settle any automation-owned turn BEFORE draining queued user turns.
            this.completeActiveAutomationTurn(live, { aborted: message.aborted });
            // The finished turn's end snapshot doubles as the next turn's
            // baseline, so reconcile inline before dispatching.
            await this.reconcileTurnWorktreeLocked(id, live);
            // Drain queued user messages as the next turn
            const next = this.takeQueuedForDispatch(live);
            this.emitInstanceStatus(live);
            await this.dispatchUserMessageLocked(
              id,
              live,
              next.text,
              next.images,
              next.internal,
              next.attachments,
              next.dequeuedIds,
            );
          } else {
            this.checkWorktreeChanges(live);
            this.onTurnEndGitRefresh(live);
            void this.reconcileTurnWorktree(live);
            this.refreshPendingPlan(live);
            this.setStatus(live, "idle");
            this.doRefreshTitle(live);
            this.completeActiveAutomationTurn(live, { aborted: message.aborted });
            this.onDelegatedChildTurnEnd(live, { aborted: message.aborted });
            this.offerOwedTaskWakes(id);
          }
        } else {
          await this.trackSelfStartedTurn(live);
          this.setStatus(live, "processing");
        }

        this.dbSave(live);
        this.emit("instance:output", id, message);
      }).catch((err) => this.logQueuedMutationError("output handler", id, err));
    });

    proc.on("activity", (message) => {
      void this.enqueueInstanceMutation(id, async (live) => {
        if (this.shuttingDown || live.process !== proc) return;
        this.noteManagedProcessActivity(live);
        live.providerBinding = mergeProviderBinding(live.providerBinding, proc.getRuntimeBinding());
        // Child-attributed activity: same rule as output — history + broadcast
        // only. No status flip, plan-file capture, permission state, or
        // pending-interaction sync (child permissions arrive via
        // permissionRequest with relayAgentId).
        if (message.agentId) {
          // A delegated agent's file change: the list is the whole workspace
          // set, so it updates the chat's files (Files/Review sidecars) — but
          // as file_stats, which never marks the chat as processing.
          if (message.activity === "file_list") {
            if (message.files) this.applyAgentFileList(id, live, message.files);
            return;
          }
          this.pushHistory(live, message);
          live.info.lastActivityAt = Date.now();
          this.dbSave(live);
          this.emit("instance:activity", id, message);
          return;
        }
        const pendingStateBefore = this.pendingStateSignature(live);
        if (message.activity === "task_list" && message.tasks) {
          if (!live.tasks) live.tasks = new Map();
          live.tasks.clear();
          for (const task of message.tasks) {
            live.tasks.set(task.id, { ...task });
          }
        }
        if (message.activity === "file_list" && message.files) {
          // Emit now with last-known stats; the debounced pass refreshes them.
          const previous = live.files;
          live.files = new Map();
          live.fileStateRevision += 1;
          for (const file of message.files) {
            const known = previous?.get(file.path);
            live.files.set(file.path, {
              ...file,
              unchanged:
                file.unchanged ??
                (known?.editCount === file.editCount ? known?.unchanged : undefined),
              additions: file.additions ?? known?.additions,
              deletions: file.deletions ?? known?.deletions,
            });
          }
          // The provider's list only knows tool edits; keep git-detected ones.
          if (previous) {
            for (const [path, file] of previous) {
              if (file.origin === "worktree" && !live.files.has(path)) live.files.set(path, file);
            }
          }
          message.files = Array.from(live.files.values()).map((file) => ({ ...file }));
          this.fileStatsDebouncer.schedule(id);
        }
        if (
          live.info.runtimeMode === "plan" &&
          message.activity === "tool_use" &&
          (message.tool === "Edit" || message.tool === "Write") &&
          message.input &&
          // An agent's own scratch artifact (a todo list, notes) is not the plan.
          (message.input as Record<string, unknown>).artifact !== true
        ) {
          const filePath = (message.input as Record<string, unknown>).file_path as
            | string
            | undefined;
          if (filePath) {
            live.planFilePath = filePath;
          }
        }
        if (message.permissionDenied) {
          live.info.pendingPermission = {
            requestId: message.permissionDenied,
            kind: "approval",
            tool: message.permissionDenied,
            description: message.description,
          };
          this.emitInstanceStatus(live);
        }
        this.syncPendingInteractiveState(live, message);
        this.emitPendingStateIfChanged(live, pendingStateBefore);
        this.pushHistory(live, message);
        live.info.lastActivityAt = Date.now();
        await this.trackSelfStartedTurn(live);
        this.setStatus(live, "processing");
        this.dbSave(live);
        this.emit("instance:activity", id, message);
      }).catch((err) => this.logQueuedMutationError("activity handler", id, err));
    });

    proc.on(
      "systemEvent" as keyof import("./provider.js").ProviderSessionEvents,
      ((message: SystemEventMessage) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc) return;
          if (message.event === "session_init") {
            const payload = message.payload ?? {};
            const slashCommands: ProviderSlashCommand[] = Array.isArray(payload.slashCommands)
              ? payload.slashCommands.flatMap((value) => {
                  if (typeof value === "string" && value.trim()) return [{ name: value.trim() }];
                  if (!value || typeof value !== "object") return [];
                  const record = value as Record<string, unknown>;
                  if (typeof record.name !== "string" || !record.name.trim()) return [];
                  const input =
                    record.input && typeof record.input === "object"
                      ? (record.input as Record<string, unknown>)
                      : null;
                  return [
                    {
                      name: record.name.trim(),
                      description:
                        typeof record.description === "string" && record.description.trim()
                          ? record.description.trim()
                          : undefined,
                      input:
                        input && typeof input.hint === "string" && input.hint.trim()
                          ? { hint: input.hint.trim() }
                          : undefined,
                    },
                  ];
                })
              : [];
            const skills: ProviderSkill[] = Array.isArray(payload.skills)
              ? payload.skills.reduce<ProviderSkill[]>((acc, value) => {
                  if (typeof value === "string" && value.trim()) {
                    acc.push({ name: value.trim(), enabled: true, invocationPrefix: "$" });
                    return acc;
                  }
                  if (!value || typeof value !== "object") return acc;
                  const record = value as Record<string, unknown>;
                  if (typeof record.name !== "string" || !record.name.trim()) return acc;
                  acc.push({
                    name: record.name.trim(),
                    displayName:
                      typeof record.displayName === "string" && record.displayName.trim()
                        ? record.displayName.trim()
                        : undefined,
                    description:
                      typeof record.description === "string" && record.description.trim()
                        ? record.description.trim()
                        : undefined,
                    shortDescription:
                      typeof record.shortDescription === "string" && record.shortDescription.trim()
                        ? record.shortDescription.trim()
                        : undefined,
                    path:
                      typeof record.path === "string" && record.path.trim()
                        ? record.path.trim()
                        : undefined,
                    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
                    invocationPrefix:
                      record.invocationPrefix === "/" || record.invocationPrefix === "$"
                        ? record.invocationPrefix
                        : "$",
                  });
                  return acc;
                }, [])
              : [];
            const mcpServers = Array.isArray(payload.mcpServers)
              ? payload.mcpServers.flatMap((server) => {
                  if (!server || typeof server !== "object") return [];
                  const record = server as Record<string, unknown>;
                  return typeof record.id === "string" &&
                    typeof record.name === "string" &&
                    record.provider === live.info.provider
                    ? [{ ...record } as unknown as import("./types.js").ProviderMcpServerStatus]
                    : [];
                })
              : undefined;
            // Each session init reports the full set, so it replaces the last
            // one: an error fixed since the previous start must disappear.
            const pluginErrors = Array.isArray(payload.pluginErrors)
              ? payload.pluginErrors.filter((p): p is string => typeof p === "string")
              : [];
            const hadPluginErrors = Boolean(live.info.providerStatus?.pluginErrors?.length);
            if (
              slashCommands.length ||
              skills.length ||
              mcpServers !== undefined ||
              pluginErrors.length ||
              hadPluginErrors
            ) {
              live.info.providerStatus = {
                ...live.info.providerStatus,
                slashCommands: slashCommands.length
                  ? slashCommands
                  : live.info.providerStatus?.slashCommands,
                skills: skills.length ? skills : live.info.providerStatus?.skills,
                ...(mcpServers !== undefined ? { mcpServers } : {}),
                pluginErrors: pluginErrors.length ? pluginErrors : undefined,
              };
              this.emitInstanceStatus(live);
            }
          } else if (message.event === "provider_status") {
            const payload = message.payload ?? {};
            const globalPatch: Partial<import("./types.js").ProviderGlobalState> = {};
            if (Array.isArray(payload.mcpServers)) {
              globalPatch.mcpServers = payload.mcpServers.map((server) => ({ ...server }));
            }
            if (payload.account && typeof payload.account === "object") {
              globalPatch.account = {
                ...(payload.account as Record<string, unknown>),
                rateLimits: Array.isArray((payload.account as Record<string, unknown>).rateLimits)
                  ? (
                      (payload.account as Record<string, unknown>).rateLimits as Array<
                        Record<string, unknown>
                      >
                    ).map((limit) => ({ ...limit }))
                  : undefined,
              };
            }
            if (Array.isArray(payload.apps)) {
              globalPatch.apps = payload.apps.filter(
                (app): app is string => typeof app === "string",
              );
            }
            if (globalPatch.account || globalPatch.mcpServers || globalPatch.apps) {
              // Account/rate-limit/MCP state belongs to the login this chat
              // runs under, never to the default account by assumption.
              this.updateProviderGlobalState(live.info.provider, globalPatch, live.info.configDir);
            }
            live.info.providerStatus = {
              ...live.info.providerStatus,
              threadStatus:
                typeof payload.threadStatus === "string"
                  ? payload.threadStatus
                  : live.info.providerStatus?.threadStatus,
              turnStatus:
                typeof payload.turnStatus === "string"
                  ? payload.turnStatus
                  : live.info.providerStatus?.turnStatus,
              slashCommands: Array.isArray(payload.slashCommands)
                ? payload.slashCommands.flatMap((command) => {
                    if (!command || typeof command !== "object") return [];
                    const record = command as Record<string, unknown>;
                    if (typeof record.name !== "string" || !record.name.trim()) return [];
                    const input =
                      record.input && typeof record.input === "object"
                        ? (record.input as Record<string, unknown>)
                        : null;
                    return [
                      {
                        name: record.name.trim(),
                        description:
                          typeof record.description === "string" && record.description.trim()
                            ? record.description.trim()
                            : undefined,
                        input:
                          input && typeof input.hint === "string" && input.hint.trim()
                            ? { hint: input.hint.trim() }
                            : undefined,
                      },
                    ];
                  })
                : live.info.providerStatus?.slashCommands,
              skills: Array.isArray(payload.skills)
                ? payload.skills.flatMap((skill) => {
                    if (!skill || typeof skill !== "object") return [];
                    const record = skill as Record<string, unknown>;
                    if (typeof record.name !== "string" || !record.name.trim()) return [];
                    const invocationPrefix =
                      record.invocationPrefix === "/" || record.invocationPrefix === "$"
                        ? record.invocationPrefix
                        : undefined;
                    return [
                      {
                        name: record.name.trim(),
                        displayName:
                          typeof record.displayName === "string" && record.displayName.trim()
                            ? record.displayName.trim()
                            : undefined,
                        description:
                          typeof record.description === "string" && record.description.trim()
                            ? record.description.trim()
                            : undefined,
                        shortDescription:
                          typeof record.shortDescription === "string" &&
                          record.shortDescription.trim()
                            ? record.shortDescription.trim()
                            : undefined,
                        enabled: typeof record.enabled === "boolean" ? record.enabled : undefined,
                        scope:
                          typeof record.scope === "string" && record.scope.trim()
                            ? record.scope.trim()
                            : undefined,
                        path:
                          typeof record.path === "string" && record.path.trim()
                            ? record.path.trim()
                            : undefined,
                        source:
                          record.source === "project" ||
                          record.source === "user" ||
                          record.source === "system"
                            ? record.source
                            : undefined,
                        invocationPrefix,
                        pluginId:
                          typeof record.pluginId === "string" && record.pluginId.trim()
                            ? record.pluginId.trim()
                            : undefined,
                      },
                    ];
                  })
                : live.info.providerStatus?.skills,
              mcpServers: Array.isArray(payload.mcpServers)
                ? payload.mcpServers.map((server) => ({ ...server }))
                : live.info.providerStatus?.mcpServers,
              diff:
                payload.diff && typeof payload.diff === "object"
                  ? { ...(payload.diff as Record<string, unknown>) }
                  : live.info.providerStatus?.diff,
              // string sets, explicit null clears, absent keeps the prior value
              fastModeDisabledReason:
                typeof payload.fastModeDisabledReason === "string"
                  ? payload.fastModeDisabledReason
                  : payload.fastModeDisabledReason === null
                    ? undefined
                    : live.info.providerStatus?.fastModeDisabledReason,
            };
            if (
              typeof payload.turnStatus === "string" &&
              payload.turnStatus !== "inProgress" &&
              live.info.pendingPermission?.kind === "terminal_input"
            ) {
              live.info.pendingPermission = undefined;
              live.info.pendingTool = undefined;
            }
            this.emitInstanceStatus(live);
          } else if (message.event === "model_rerouted") {
            const payload = message.payload ?? {};
            live.info.providerStatus = {
              ...live.info.providerStatus,
              requestedModel:
                typeof payload.requestedModel === "string"
                  ? payload.requestedModel
                  : live.info.providerStatus?.requestedModel,
              effectiveModel:
                typeof payload.effectiveModel === "string"
                  ? payload.effectiveModel
                  : live.info.providerStatus?.effectiveModel,
              reroutedFromModel:
                typeof payload.reroutedFromModel === "string"
                  ? payload.reroutedFromModel
                  : live.info.providerStatus?.reroutedFromModel,
            };
            this.emitInstanceStatus(live);
          } else if (message.event === "provider_notice") {
            const payload = message.payload ?? {};
            if (typeof payload.message === "string" && payload.message.trim()) {
              const notice = {
                level: payload.level === "info" ? "info" : "warning",
                scope:
                  payload.scope === "global" ||
                  payload.scope === "project" ||
                  payload.scope === "instance"
                    ? payload.scope
                    : undefined,
                source: typeof payload.source === "string" ? payload.source : undefined,
                code: typeof payload.code === "string" ? payload.code : undefined,
                message: payload.message,
                detail: typeof payload.detail === "string" ? payload.detail : undefined,
              } satisfies import("./types.js").ProviderNotice;

              if (notice.scope === "global") {
                const existing = this.providerGlobalState.get(
                  providerStateKey(
                    live.info.provider,
                    this.scopeConfigDir(live.info.provider, live.info.configDir),
                  ),
                );
                const notices = existing?.notices ? [...existing.notices] : [];
                notices.push(notice);
                this.updateProviderGlobalState(
                  live.info.provider,
                  { notices: notices.slice(-5) },
                  live.info.configDir,
                );
              } else {
                const notices = live.info.providerStatus?.notices
                  ? [...live.info.providerStatus.notices]
                  : [];
                notices.push(notice);
                live.info.providerStatus = {
                  ...live.info.providerStatus,
                  notices: notices.slice(-5),
                };
                this.emitInstanceStatus(live);
              }
            }
          }
          this.pushHistory(live, message);
          this.dbSave(live);
          this.emit("instance:system_event", id, message);
        }).catch((err) => this.logQueuedMutationError("systemEvent handler", id, err));
      }) as (...args: unknown[]) => void,
    );

    proc.on("stats", (stats) => {
      void this.enqueueInstanceMutation(id, (live) => {
        if (this.shuttingDown || live.process !== proc) return;
        live.info.stats = {
          ...stats,
          // Preserve context fields from prior refreshContextUsage() when this
          // stats event (e.g. a usage event) doesn't include them yet.
          contextTokens: stats.contextTokens ?? live.info.stats?.contextTokens,
          contextWindow: stats.contextWindow ?? live.info.stats?.contextWindow,
          contextCategories: stats.contextCategories ?? live.info.stats?.contextCategories,
        };
        live.providerBinding = mergeProviderBinding(live.providerBinding, proc.getRuntimeBinding());
        this.dbSave(live);
        this.emitInstanceStatus(live);
      }).catch((err) => this.logQueuedMutationError("stats handler", id, err));
    });

    proc.on("exit", (message) => {
      void this.enqueueInstanceMutation(id, async (live) => {
        if (this.shuttingDown || live.process !== proc) return;
        live.providerBinding = mergeProviderBinding(live.providerBinding, proc.getRuntimeBinding());
        const wasCancelledByUser = live.cancelledByUser;
        const wasInterruptedToSend = live.interruptedToSend;
        live.cancelledByUser = false;
        live.interruptedToSend = false;

        // If user interrupted specifically to deliver queued messages, dispatch them now
        // (this restarts the process via dispatchUserMessageLocked)
        if (wasInterruptedToSend && live.pendingMessages?.length) {
          this.completeActiveAutomationTurn(live, { aborted: true });
          const next = this.takeQueuedForDispatch(live);
          this.setStatus(live, "stopped");
          this.emitInstanceStatus(live);
          this.dbSave(live);
          await this.dispatchUserMessageLocked(
            id,
            live,
            next.text,
            next.images,
            next.internal,
            next.attachments,
            next.dequeuedIds,
          );
          return;
        }

        if (message.code !== 0 && !wasCancelledByUser) {
          this.pushHistory(live, message);
          this.setStatus(live, "error");
        } else {
          this.setStatus(live, "stopped");
        }
        this.completeActiveAutomationTurn(live, {
          aborted: wasCancelledByUser,
          error:
            message.code !== 0 && !wasCancelledByUser
              ? `the chat exited with code ${message.code}`
              : undefined,
        });
        this.onDelegatedChildTurnEnd(live, {
          aborted: wasCancelledByUser,
          exitError:
            message.code !== 0 && !wasCancelledByUser
              ? `the child chat exited with code ${message.code}`
              : undefined,
        });
        // A turn cut short by an exit still changed whatever it changed.
        void this.reconcileTurnWorktree(live);
        // Clear any orphaned queue on non-interrupt exits and broadcast the update
        live.sendNowQueuedId = undefined;
        if (live.pendingMessages?.length) {
          this.forgetQueuedTaskWake(
            id,
            live.pendingMessages.map((m) => m.id),
            "reoffer",
          );
          live.pendingMessages = undefined;
          live.info.queuedMessageCount = undefined;
          this.emitInstanceStatus(live);
        }
        this.dbSave(live);
        if (!wasCancelledByUser && !wasInterruptedToSend) {
          this.emit("instance:exit", id, message);
        }
      }).catch((err) => this.logQueuedMutationError("exit handler", id, err));
    });

    // Provider-level errors (e.g. auth failures) — surface to the UI
    proc.on(
      "providerError" as keyof import("./provider.js").ProviderSessionEvents,
      ((errorMsg: string) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc) return;
          const errorMessage: import("./types.js").ErrorMessage = {
            type: "error",
            message: errorMsg,
          };
          const activeTurn = this.activeAutomationTurns.get(id);
          if (activeTurn) {
            activeTurn.lastProviderError = errorMsg;
          }
          this.pushHistory(live, errorMessage);
          this.dbSave(live);
          this.emit("instance:error", id, errorMsg);
        }).catch((err) => this.logQueuedMutationError("providerError handler", id, err));
      }) as (...args: unknown[]) => void,
    );

    // SDK permission requests — set pending state without creating a chat activity
    proc.on(
      "permissionRequest" as keyof import("#core/provider.js").ProviderSessionEvents,
      ((request: ProviderRequest) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc) return;
          // The driver maps provider agent ids it has seen; fall back to the
          // instance's merged agent state (which also holds replayed agents).
          if (!request.relayAgentId && request.agentId && live.agents) {
            const relayAgentId = findAgentKeyByProviderId(live.agents, request.agentId);
            if (relayAgentId) request = { ...request, relayAgentId };
          }
          live.info.pendingPermission = request;
          this.emitInstanceStatus(live);
        }).catch((err) => this.logQueuedMutationError("permissionRequest handler", id, err));
      }) as (...args: unknown[]) => void,
    );

    // Delegated-agent lifecycle: sparse upserts, replayable like activity.
    proc.on(
      "agentUpdate" as keyof import("#core/provider.js").ProviderSessionEvents,
      ((message: AgentUpdateMessage) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc) return;
          this.noteManagedProcessActivity(live);
          this.mergeInstanceAgent(live, message.agent);
          let updates = this.liveAgentUpdates.get(proc);
          if (!updates) this.liveAgentUpdates.set(proc, (updates = new Map()));
          const patch = message.agent;
          const prior = updates.get(patch.agentId);
          updates.set(patch.agentId, {
            agent: mergeAgentInfo(prior?.agent, patch),
            statusAt: patch.status ? Date.now() : (prior?.statusAt ?? 0),
            firstAt: prior?.firstAt ?? Date.now(),
          });
          this.pushHistory(live, message);
          live.info.lastActivityAt = Date.now();
          this.dbSave(live);
          this.emit("instance:agent_update", id, message);
        }).catch((err) => this.logQueuedMutationError("agentUpdate handler", id, err));
      }) as (...args: unknown[]) => void,
    );

    // Provider-surfaced user-role messages Relay did not send: agent-to-agent
    // notes (author.kind === "agent") and child agents' own frames (agentId).
    proc.on(
      "userMessage" as keyof import("#core/provider.js").ProviderSessionEvents,
      ((message: UserMessage) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc) return;
          // Guard: never let a provider frame masquerade as the human.
          if (!message.agentId && message.author?.kind !== "agent") return;
          this.noteManagedProcessActivity(live);
          const stamped: UserMessage = { ...message, instanceId: id };
          this.pushHistory(live, stamped);
          live.info.lastActivityAt = Date.now();
          this.dbSave(live);
          this.emit("instance:user", id, stamped);
        }).catch((err) => this.logQueuedMutationError("userMessage handler", id, err));
      }) as (...args: unknown[]) => void,
    );

    // Provider-generated title (e.g. Codex thread/name/updated)
    proc.on(
      "titleUpdate" as keyof import("#core/provider.js").ProviderSessionEvents,
      ((name: string) => {
        void this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown || live.process !== proc || live.info.customTitle) return;
          this.applyGeneratedTitle(live, name);
        }).catch((err) => this.logQueuedMutationError("titleUpdate handler", id, err));
      }) as (...args: unknown[]) => void,
    );
  }

  private captureSessionId(id: string, instance: Instance, proc: ProviderSession): void {
    const isSdk = this.isSdkSession(proc);

    const onOutput = (message: OutputMessage) => {
      if (!message.isWaiting) return;

      // One-shot: remove this listener after first capture
      proc.off("output", onOutput);

      try {
        const binding = proc.getRuntimeBinding();
        const captured = captureManagedSessionForProvider(instance.info.provider, {
          proc,
          binding,
          fallbackSessionId:
            (isSdk && (proc as ClaudeSdkSession).sessionId) ||
            binding.providerSessionId ||
            instance.providerBinding?.providerSessionId ||
            instance.sessionId,
          workingDirectory: instance.actualCwd || instance.info.workingDirectory,
          providerDirs: this.providerDirsFor(instance),
        });
        if (!captured?.sessionId) return;

        this.finalizeSessionCapture(
          id,
          instance,
          proc,
          captured.sessionId,
          captured.transcriptPath,
        );
      } catch (err) {
        this.baseConfig.logger.debug(
          `[InstanceManager] Failed to capture ${instance.info.provider} session ID for "${instance.info.name}": ${err}`,
        );
      }
    };

    proc.on("output", onOutput);
  }

  private finalizeSessionCapture(
    id: string,
    instance: Instance,
    proc: ProviderSession,
    sessionId: string,
    capturedJsonlPath?: string,
  ): void {
    // Capture derives the path from the spawn cwd; a session that entered a
    // worktree (Claude EnterWorktree) has its transcript somewhere else.
    let jsonlPath = capturedJsonlPath;
    if (jsonlPath && !existsSync(jsonlPath)) {
      const resolved = this.resolveManagedTranscriptPath(instance.info.provider, {
        sessionId,
        transcriptPath: jsonlPath,
        workingDirectory: instance.actualCwd || instance.info.workingDirectory,
        configDir: instance.info.configDir,
      });
      if (resolved && existsSync(resolved)) jsonlPath = resolved;
    }
    instance.sessionId = sessionId;
    instance.jsonlPath = jsonlPath;
    instance.info.sessionId = sessionId;
    instance.providerBinding = {
      ...(instance.providerBinding ?? proc.getRuntimeBinding()),
      provider: instance.info.provider,
      providerSessionId: sessionId,
      resumeCursor: { sessionId },
      transcriptPath: jsonlPath,
      runtimePayload: {
        ...((instance.providerBinding ?? proc.getRuntimeBinding()).runtimePayload ?? {}),
        sessionContext: instance.info.sessionContext,
      },
      runtimeMode: instance.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
    };

    // Feed session ID back to the CLI process so subsequent sends use
    // --resume <id> instead of --continue (which can pick up the wrong session).
    proc.setSessionId?.(sessionId);

    // Start JSONL watching so terminal-side changes are picked up.
    if (jsonlPath) this.pointWatcherAt(id, instance, jsonlPath);

    this.removeLiveExternalShadow(
      id,
      sessionId,
      jsonlPath ?? instance.providerBinding?.transcriptPath ?? instance.jsonlPath,
    );

    this.dbSave(instance);

    this.baseConfig.logger.debug(
      `[InstanceManager] Captured session ID "${sessionId}" for instance "${instance.info.name}"`,
    );
  }

  private removeLiveExternalShadow(
    managedInstanceId: string,
    providerSessionId?: string,
    transcriptPath?: string,
  ): void {
    if (!providerSessionId && !transcriptPath) {
      return;
    }

    for (const [instanceId, candidate] of this.instances) {
      if (instanceId === managedInstanceId || !candidate.info.external) {
        continue;
      }

      const candidateBinding = candidate.providerBinding ?? candidate.process?.getRuntimeBinding();
      const candidateSessionId =
        candidateBinding?.providerSessionId ?? candidate.sessionId ?? candidate.info.sessionId;
      const candidateTranscriptPath =
        candidateBinding?.transcriptPath ??
        candidate.externalState?.jsonlPath ??
        candidate.jsonlPath;
      const sessionMatch = providerSessionId && candidateSessionId === providerSessionId;
      const transcriptMatch = transcriptPath && candidateTranscriptPath === transcriptPath;

      if (!sessionMatch && !transcriptMatch) {
        continue;
      }

      const watchInterval = this.watchIntervals.get(instanceId);
      if (watchInterval) {
        clearInterval(watchInterval);
        this.watchIntervals.delete(instanceId);
      }
      this.staleCounts.delete(instanceId);
      this.instances.delete(instanceId);

      if (candidate.sessionId) {
        this.db.archive(candidate.sessionId);
      }

      this.emit("instance:removed", instanceId);
      this.baseConfig.logger.info(
        `[InstanceManager] Removed live external shadow ${instanceId} for managed instance ${managedInstanceId}`,
      );
    }
  }

  // ===========================================================================
  // Internal helpers
  // ===========================================================================

  /**
   * Try to find a good title for an external session:
   * 1. Check sessions-index.json for a summary
   * 2. Fall back to first user message
   */
  private resolveSessionTitle(
    jsonlPath: string,
    history: HistoryEntry[],
    provider?: ProviderKind,
  ): string | null {
    const recorded = provider === "claude" ? readClaudeTranscriptTitle(jsonlPath) : null;
    if (recorded) return sanitiseForTitle(recorded.title) || recorded.title;

    const firstText = firstSubstantiveUserText(history);
    return firstText ? generateTitle(firstText, provider) : null;
  }

  /** The title Claude Code recorded in this instance's transcript, if any. */
  private readInstanceTranscriptTitle(instance: Instance): { title: string } | null {
    const provider = instance.info.provider;
    if (provider !== "claude" && provider !== "antigravity") return null;
    const sessionId = instance.sessionId || instance.info.sessionId;
    const path =
      instance.jsonlPath ||
      instance.providerBinding?.transcriptPath ||
      (sessionId
        ? this.resolveManagedTranscriptPath(provider, {
            sessionId,
            workingDirectory: instance.info.workingDirectory,
            configDir: instance.info.configDir,
          })
        : undefined);
    return path ? readRecordedTranscriptTitle(provider, path) : null;
  }

  /**
   * Adopt a generated (non-custom) title: in memory, on the wire, and in both
   * session tables. Returns false when the title is empty or unchanged.
   */
  private applyGeneratedTitle(instance: Instance, rawTitle: string): boolean {
    // An aside is named after its own first question at dispatch; a forked
    // transcript's recorded titles belong to the source conversation.
    if (instance.info.aside) return false;
    const title = sanitiseForTitle(rawTitle) || rawTitle.trim();
    if (!title || title === instance.info.name) return false;
    instance.info.name = title;
    this.emitInstanceStatus(instance);
    this.dbSave(instance);
    const sid = instance.sessionId || instance.info.sessionId;
    if (sid) this.db.updateName(sid, title, false);
    return true;
  }

  async renameInstance(id: string, name: string): Promise<boolean> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      const trimmed = name.trim();
      if (!trimmed) return false;

      instance.info.name = trimmed;
      instance.info.customTitle = true;
      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      const sid = instance.sessionId || instance.info.sessionId;
      if (sid) this.db.updateName(sid, trimmed, true);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  /**
   * Pin or unpin a chat so it sorts to the top of its project's chat lists.
   * Works for chats without a live in-memory instance (stopped/historical
   * sessions that only exist as DB rows) — the pin is written straight to the
   * session tables, and the live instance info is updated when present.
   */
  async setInstancePinned(id: string, pinned: boolean): Promise<boolean> {
    const persisted = this.db.setPinned(id, pinned);
    const updatedLive = await this.enqueueInstanceMutation(id, async (instance) => {
      instance.info.pinned = pinned;
      this.emitInstanceStatus(instance);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
    if (pinned) this.emit("automation:chat_pinned", id);
    return persisted || updatedLive;
  }

  /**
   * Mark a chat done (or clear the marker). Like pinning, this works for chats
   * with no live instance, so the write goes straight to the session tables.
   *
   * `doneAt` is a timestamp, not a flag: consumers treat a chat as done only
   * while its recency is at or below the marker, so any later activity revives
   * it without the server having to detect and clear anything.
   *
   * Marking done also releases the chat's process slot (see
   * {@link stopIdleProcessForDone}) — a done chat holding a live process is
   * exactly what makes the user hit the concurrent-process cap. Clearing the
   * marker never boots anything; the next message revives it lazily.
   */
  async setInstanceDone(id: string, done: boolean): Promise<boolean> {
    const doneAt = done ? Date.now() : null;
    const persisted = this.db.setDone(id, doneAt);
    const updatedLive = await this.enqueueInstanceMutation(id, async (instance) => {
      instance.info.doneAt = doneAt ?? undefined;
      // Putting a chat away cancels what it delegated and drops owed wakes,
      // so a late completion can't revive it out of Done.
      if (done) this.cascadeDelegatedTasks(id, "the delegating chat was marked done");
      // stopInstance broadcasts the "stopped" status itself, carrying doneAt.
      if (done && this.stopIdleProcessForDone(instance)) return true;
      // Its own delegates were just cancelled: a child left waiting on them settles.
      if (done) this.settleDelegatedChild(id);
      this.emitInstanceStatus(instance);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
    return persisted || updatedLive;
  }

  /**
   * Bulk variant of {@link setInstanceDone} for sweeping a backlog of stale
   * chats in one go. Returns how many chats were updated.
   *
   * All of them get the *same* `doneAt` — the sweep's timestamp, never each
   * chat's own last activity: a chat reads as done only while its recency is at
   * or below the marker, and recency can come from a transcript message that is
   * newer than the row's `last_activity_at`, so stamping anything older than
   * "now" would leave some of the swept chats still showing as not done.
   *
   * Emits one `instances:changed` rather than a status message per chat — a
   * sweep touches hundreds of rows, and that many broadcasts would stall the UI.
   * (Stopping a live process does emit its own status, but that is bounded by
   * the process cap, not by the sweep size.)
   */
  setInstancesDone(ids: readonly string[], done: boolean): number {
    const doneAt = done ? Date.now() : null;
    const unique = [...new Set(ids)];
    const updated = new Set(this.db.setDoneBulk(unique, doneAt));

    // Live instances win over the DB summaries in the UI's merge, so they have
    // to be updated in memory too or swept chats would come back on refresh.
    for (const id of unique) {
      const instance = this.instances.get(id);
      if (!instance) continue;
      instance.info.doneAt = doneAt ?? undefined;
      if (done) {
        this.cascadeDelegatedTasks(id, "the delegating chat was marked done");
        if (!this.stopIdleProcessForDone(instance)) this.settleDelegatedChild(id);
      }
      updated.add(id);
    }
    if (updated.size > 0) this.emit("instances:changed");
    return updated.size;
  }

  /**
   * Release a done chat's process slot. Marking a chat done says "I'm not
   * coming back to this for now", so keeping its process alive only burns a
   * slot against the concurrent-process cap — the user then has to pause the
   * same chats by hand to start anything new.
   *
   * Never interrupts a `processing` chat (that would abort in-flight work; its
   * next activity revives it out of Done anyway), and defers to
   * {@link stopInstance}'s own guards for external / already-stopped /
   * non-resumable sessions. Returns true when a process was actually stopped.
   */
  private stopIdleProcessForDone(instance: Instance): boolean {
    if (!instance.process || instance.info.external) return false;
    if (instance.info.status === "processing") return false;
    return this.stopInstance(instance.info.id);
  }

  /**
   * Set the preferred model for a managed instance.
   * The model is applied on the next message send via --model <id>.
   * Pass null to clear the preference (reverts to Claude's default).
   */
  async setModel(id: string, model: string | null): Promise<boolean> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (instance.info.external) return false;

      instance.info.preferredModel = model ?? undefined;
      // When clearing to "Default", resolve the catalog default so the SDK
      // doesn't silently fall back to its own internal default (e.g. Sonnet).
      const effectiveModel = this.resolveEffectiveModel(instance);
      instance.process?.setModel(effectiveModel);
      // NB: the model_switched divider is intentionally NOT recorded here.
      // Switching in the UI without sending a message has no effect on the
      // conversation, so the divider is emitted at message-dispatch time
      // (recordModelSwitchOnDispatch) only when the model actually differs
      // from the previous turn's — pre-send toggling produces no noise.
      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      const sid = instance.sessionId || instance.info.sessionId;
      if (sid) this.db.updatePreferredModel(sid, model);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  /**
   * Resolve the effective model id for an instance — the explicit preference,
   * or the provider's catalog default when cleared to "Default" (so we compare
   * against a concrete id rather than undefined).
   */
  private resolveEffectiveModel(instance: Instance): string | null {
    return (
      instance.info.preferredModel ??
      BUILTIN_PROVIDER_MODELS[instance.info.provider].find((x) => x.isDefault)?.id ??
      null
    );
  }

  /**
   * At user-message dispatch, emit a `model_switched` divider iff the resolved
   * model differs from the one the previous turn ran under. This is the only
   * place the divider is recorded: switching in the UI is a no-op until a
   * message is actually sent, and switching back and forth before sending nets
   * to nothing. The first turn establishes the baseline without a divider.
   *
   * The event is a Relay-level system event — provider transcripts never
   * contain it, so it is persisted to session_events and re-merged into history
   * by mergeSessionEvents() on every hydrate. Must be called BEFORE the user
   * message is pushed to history so the divider sits above the turn it labels.
   */
  private recordModelSwitchOnDispatch(instance: Instance): void {
    const current = this.resolveEffectiveModel(instance);
    const previous = instance.lastTurnModel;
    instance.lastTurnModel = current ?? undefined;

    // No baseline yet (first turn), unresolved model, or unchanged → nothing.
    if (!previous || !current || previous === current) return;

    const labelFor = (m: string) =>
      BUILTIN_PROVIDER_MODELS[instance.info.provider].find((x) => x.id === m)?.label;
    const message: SystemEventMessage = {
      type: "system_event",
      event: "model_switched",
      instanceId: instance.info.id,
      payload: {
        fromModel: previous,
        toModel: current,
        fromModelLabel: labelFor(previous),
        toModelLabel: labelFor(current),
      },
    };
    this.pushHistory(instance, message);
    this.db.insertSessionEvent(
      instance.info.id,
      Date.now(),
      "model_switched",
      JSON.stringify(message.payload),
    );
    this.emit("instance:system_event", instance.info.id, message);
  }

  /**
   * Sparse-merge model options on a managed instance.
   * Omitted keys are left unchanged; null clears/resets a field.
   */
  async setModelOptions(
    id: string,
    patch: {
      reasoningEffort?: string | null;
      fastMode?: boolean | null;
    },
  ): Promise<boolean> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (instance.info.external) return false;

      const current = instance.info.modelOptions ?? {};
      const next: ProviderModelOptions = { ...current };

      if ("reasoningEffort" in patch) {
        next.reasoningEffort = patch.reasoningEffort ?? undefined;
      }
      if ("fastMode" in patch) {
        next.fastMode = patch.fastMode ?? undefined;
      }

      const isEmpty = next.reasoningEffort == null && next.fastMode == null;
      instance.info.modelOptions = isEmpty ? undefined : next;

      if (instance.process?.setModelOptions) {
        instance.process.setModelOptions(isEmpty ? {} : next);
      }

      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  async setRuntimeMode(id: string, mode: ProviderRuntimeMode): Promise<boolean> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (instance.info.external || !instance.process) return false;
      if (!getProviderCapabilities(instance.info.provider).runtimeModes?.[mode]) return false;

      instance.info.runtimeMode = mode;
      instance.process.setRuntimeMode(mode);

      // When switching to full-access while a permission prompt is pending,
      // the prompt becomes irrelevant — the provider auto-approves now.
      if (mode === "full-access" && instance.info.pendingPermission) {
        instance.info.pendingPermission = undefined;
      }

      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  /**
   * Switch the provider on an instance that has not yet sent a message.
   * Tears down the current process and creates a new one for the target provider.
   * Returns false if the instance already has a session (message was sent).
   */
  async setProvider(id: string, provider: ProviderKind): Promise<boolean> {
    return this.enqueueInstanceMutation(id, async (instance) => {
      if (instance.info.external) return false;
      if (!this.isProviderAvailable(provider)) return false;
      if (instance.sessionId || instance.info.sessionId) return false;
      if (instance.info.provider === provider) return true;
      // The chat stays in its account: the new provider runs under that
      // account's login for it, and is refused when the account has none.
      let login: { accountId?: string; configDir?: string };
      try {
        login = this.resolveCreateLogin(provider, instance.info.accountId);
      } catch (err) {
        if (err instanceof ProviderUnavailableInAccountError) return false;
        throw err;
      }

      const globalSettings = this.db.getGlobalSettings();
      let providerDefaults: Record<
        string,
        {
          model?: string;
          reasoningEffort?: string;
          fastMode?: boolean;
        }
      > = {};
      if (globalSettings.provider_defaults_json) {
        try {
          providerDefaults = JSON.parse(globalSettings.provider_defaults_json);
        } catch {}
      }
      const perProvider = providerDefaults[provider];
      const preferredModel = perProvider?.model;
      let modelOptions: ProviderModelOptions | undefined = perProvider?.reasoningEffort
        ? { reasoningEffort: perProvider.reasoningEffort as ReasoningEffort }
        : undefined;
      if (perProvider?.fastMode != null) {
        modelOptions = { ...modelOptions, fastMode: perProvider.fastMode };
      }

      const previousProcess = instance.process;
      instance.process = null;
      if (previousProcess) {
        await Promise.resolve(previousProcess.close());
      }

      instance.info.preferredModel = preferredModel;
      instance.info.modelOptions = modelOptions;
      instance.info.provider = provider;
      instance.info.accountId = login.accountId;
      instance.info.configDir = login.configDir;

      const instanceConfig: CoreConfig = {
        ...this.baseConfig,
        workingDirectory: instance.actualCwd || instance.info.workingDirectory,
        defaultRuntimeMode: instance.info.runtimeMode ?? this.baseConfig.defaultRuntimeMode,
      };

      const proc = this.createProviderSession(instanceConfig, {
        readOnly: !!instance.info.aside,
        provider,
        runtimeMode: instance.info.runtimeMode,
        configDir: instance.info.configDir,
        model:
          preferredModel ??
          (provider === "claude" && getSdkDiscoveredModels()?.length
            ? undefined
            : resolveProviderDefaultModelOption(
                provider,
                this.cachedDiscoveredModels(provider, login.configDir),
              )?.id),
        modelOptions,
        instanceId: id,
      });
      instance.process = proc;
      instance.providerBinding = mergeProviderBinding(
        instance.providerBinding,
        proc.getRuntimeBinding(),
      );

      this.wireProcessEvents(id, proc);
      this.captureSessionId(id, instance, proc);

      this.emitInstanceStatus(instance);
      this.dbSave(instance);
      this.baseConfig.logger.info(
        `[InstanceManager] Switched instance ${id} to provider "${provider}"`,
      );
      return true;
    }).catch((err) => {
      if (this.isInstanceNotFoundError(err)) return false;
      throw err;
    });
  }

  private doRefreshTitle(instance: Instance): boolean {
    if (instance.info.customTitle) return false;

    const sessionId = instance.sessionId || instance.info.sessionId;
    if (!sessionId) return false;

    // Best source: the title Claude Code itself recorded in the transcript.
    // It is authoritative — the fallback below must never replace it (a short
    // one like "Fix CI" would read as trivial and the two would churn).
    const recorded = this.readInstanceTranscriptTitle(instance);
    if (recorded) return this.applyGeneratedTitle(instance, recorded.title);

    // Fallback: the first substantive user message — and only to upgrade a
    // default or trivial name. A real title is never overwritten by a later
    // message, which used to retitle chats to whatever was said last
    // ("ok, commit and push", "ci failed").
    if (!isDefaultSessionTitle(instance.info.name) && !isTrivialMessage(instance.info.name)) {
      return false;
    }
    const firstText = firstSubstantiveUserText(instance.history);
    if (!firstText) return false;
    return this.applyGeneratedTitle(instance, generateTitle(firstText, instance.info.provider));
  }

  /**
   * Debounced diff-stat pass (see `fileStatsDebouncer`). Computes stats on a
   * snapshot outside the per-chat mutation queue, so the chat's events are
   * never delayed by git; applies them in the queue and emits
   * `instance:file_stats` only when a count actually changed.
   */
  private async refreshFileStats(id: string): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance?.files || instance.files.size === 0 || this.shuttingDown) return;
    const diffCwd = this.currentGitDirectory(instance);
    const snapshot = new Map<string, FileChange>();
    for (const [path, file] of instance.files) snapshot.set(path, { ...file });
    const origBranch = instance.originalDirectory
      ? ((await getCurrentBranch(instance.originalDirectory).catch(() => null)) ?? undefined)
      : undefined;
    await enrichDiffStats(diffCwd, snapshot, {
      originalBranch: origBranch,
      sessionCreatedAt: instance.info.createdAt,
    });
    await this.enqueueInstanceMutation(id, (live) => {
      if (this.shuttingDown || !live.files) return;
      let changed = false;
      // Paths are still current even if a newer file_list replaced the map;
      // a newer list also scheduled its own trailing pass.
      for (const [path, stats] of snapshot) {
        const file = live.files.get(path);
        if (!file || file.editCount !== stats.editCount) continue;
        if (
          file.unchanged !== stats.unchanged ||
          file.additions !== stats.additions ||
          file.deletions !== stats.deletions
        ) {
          file.unchanged = stats.unchanged;
          file.additions = stats.additions;
          file.deletions = stats.deletions;
          changed = true;
        }
      }
      if (!changed) return;
      this.emit("instance:file_stats", id, {
        type: "file_stats",
        files: Array.from(live.files.values()).map((file) => ({ ...file })),
      } satisfies FileStatsMessage);
    });
    invalidateRepoStatus(diffCwd);
  }

  private applyAgentFileList(id: string, live: Instance, files: FileChange[]): void {
    const previous = live.files;
    const next = new Map(previous);
    for (const file of files) {
      const known = previous?.get(file.path);
      next.set(file.path, {
        ...file,
        unchanged:
          file.unchanged ?? (known?.editCount === file.editCount ? known?.unchanged : undefined),
        additions: file.additions ?? known?.additions,
        deletions: file.deletions ?? known?.deletions,
      });
    }
    live.files = next;
    live.fileStateRevision += 1;
    this.emit("instance:file_stats", id, {
      type: "file_stats",
      files: Array.from(next.values()).map((file) => ({ ...file })),
    } satisfies FileStatsMessage);
    this.fileStatsDebouncer.schedule(id);
  }

  /** Turn end: force a diff-stat pass and a repo-status refresh for the chat's worktree. */
  private onTurnEndGitRefresh(instance: Instance): void {
    if (instance.files && instance.files.size > 0) {
      this.fileStatsDebouncer.schedule(instance.info.id, { immediate: true });
    }
    invalidateRepoStatus(instance.actualCwd || instance.info.workingDirectory);
    // agy sends no live limit events; a finished turn is the moment its
    // limits moved, so re-read them (still subject to the poll interval).
    if (instance.info.provider === "antigravity" && this.rateLimitPollRefs > 0) {
      void this.refreshRateLimits("antigravity", instance.info.configDir);
    }
  }

  /**
   * Turn start: snapshot where the chat is working. Stored as well as held, so
   * a server restart mid-turn can still reconcile (`recoverTurnBaselines`).
   */
  private async captureTurnBaseline(instance: Instance): Promise<void> {
    const snapshot = await captureWorktreeSnapshot(this.currentGitDirectory(instance), {
      timeoutMs: TURN_BASELINE_TIMEOUT_MS,
      onFailure: (reason) =>
        this.baseConfig.logger.warn(
          `[InstanceManager] No worktree baseline for ${instance.info.id}; git attribution skipped this turn: ${reason}`,
        ),
    });
    instance.turnWorktreeBaseline = snapshot;
    try {
      if (snapshot) {
        this.db.saveTurnBaseline(instance.info.id, serializeWorktreeSnapshot(snapshot));
      } else {
        this.db.deleteTurnBaseline(instance.info.id);
      }
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to persist turn baseline: ${err}`);
    }
  }

  /** Take the running turn's baseline for reconciling; it no longer needs recovering. */
  private takeTurnBaseline(instance: Instance): WorktreeSnapshot | null | undefined {
    const baseline = instance.turnWorktreeBaseline;
    instance.turnWorktreeBaseline = undefined;
    try {
      this.db.deleteTurnBaseline(instance.info.id);
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to clear turn baseline: ${err}`);
    }
    return baseline;
  }

  /**
   * A provider can start a turn on its own (Claude wakes itself when a
   * background task finishes), so no dispatch took a baseline for it.
   */
  private async trackSelfStartedTurn(live: Instance): Promise<void> {
    if (live.info.status !== "idle") return;
    // A delegated child that starts a turn on its own (its subagent reported
    // back) isn't finished: the reply its task published was only "waiting".
    this.reopenDelegatedTask(live);
    if (live.turnWorktreeBaseline !== undefined || live.info.aside) return;
    await this.captureTurnBaseline(live);
  }

  /** Load baselines of turns a previous server left unfinished, before anything can dispatch. */
  private restoreTurnBaselines(): void {
    let rows: Array<{ instance_id: string; snapshot_json: string }>;
    try {
      rows = this.db.getTurnBaselines();
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to read turn baselines: ${err}`);
      return;
    }
    for (const row of rows) {
      const instance = this.instances.get(row.instance_id);
      const baseline = parseWorktreeSnapshot(row.snapshot_json);
      if (instance && baseline) {
        instance.turnWorktreeBaseline = baseline;
      } else {
        this.db.deleteTurnBaseline(row.instance_id);
      }
    }
  }

  /** Reconcile restored turns that nothing resumed; a resumed one ends the normal way. */
  private recoverTurnBaselines(): void {
    for (const instance of this.instances.values()) {
      if (instance.turnWorktreeBaseline && !instance.process) {
        void this.reconcileTurnWorktree(instance);
      }
    }
  }

  /**
   * What the turn changed: the checkout it started in, plus the worktree the
   * chat moved into mid-turn if it did. Moving back to the spawn checkout adds
   * nothing, because no baseline separates its existing dirt from the turn's.
   * `end` is the start checkout's snapshot while the chat is still there.
   */
  private async detectTurnFileChanges(
    instance: Instance,
    baseline: WorktreeSnapshot,
    opts?: { timeoutMs?: number },
  ): Promise<{ detected: DetectedFileChange[]; end: WorktreeSnapshot | null }> {
    const detected: DetectedFileChange[] = [];
    const after = await captureWorktreeSnapshot(baseline.root, opts);
    if (after) {
      detected.push(...(await detectTurnWorktreeChanges(baseline.root, baseline, after)));
    }
    const dir = this.currentGitDirectory(instance);
    const root = getRepoRoot(dir);
    if (root === baseline.root) return { detected, end: after };
    if (root && root !== getRepoRoot(this.runnableCwd(instance))) {
      const entered = await captureWorktreeSnapshot(dir, opts);
      if (entered) detected.push(...(await detectEnteredWorktreeChanges(dir, baseline, entered)));
    }
    return { detected, end: null };
  }

  /**
   * Turn end: attribute files the turn changed per git (Bash edits, scripts,
   * formatters, commits — anything the edit-tool tracking can't see). Diffs
   * the turn-start baseline against a fresh snapshot outside the mutation
   * queue, then applies inside it. Chained per chat so reconciles never
   * overlap. Managed chats only: external chats never get a baseline. Left
   * alone during shutdown, so the stored baseline is reconciled on restart.
   */
  private reconcileTurnWorktree(instance: Instance): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    const baseline = this.takeTurnBaseline(instance);
    if (!baseline) return Promise.resolve();
    const id = instance.info.id;
    const run = (instance.worktreeReconcile ?? Promise.resolve())
      .then(async () => {
        if (this.shuttingDown) return;
        const { detected } = await this.detectTurnFileChanges(instance, baseline);
        if (detected.length === 0 || this.shuttingDown) return;
        await this.enqueueInstanceMutation(id, (live) => {
          if (this.shuttingDown) return;
          this.applyDetectedFileChanges(id, live, detected);
        });
      })
      .catch((err) => this.logQueuedMutationError("worktree reconcile", id, err))
      .finally(() => {
        if (instance.worktreeReconcile === run) instance.worktreeReconcile = undefined;
      });
    instance.worktreeReconcile = run;
    return run;
  }

  /**
   * Queue-drain variant, run inside the mutation queue: the finished turn's
   * end snapshot becomes the next turn's baseline (one git status, not two).
   */
  private async reconcileTurnWorktreeLocked(id: string, live: Instance): Promise<void> {
    if (this.shuttingDown) return;
    const baseline = this.takeTurnBaseline(live);
    if (!baseline) return;
    const { detected, end } = await this.detectTurnFileChanges(live, baseline, {
      timeoutMs: TURN_BASELINE_TIMEOUT_MS,
    });
    if (detected.length > 0 && !this.shuttingDown) {
      this.applyDetectedFileChanges(id, live, detected);
    }
    if (end) {
      live.turnWorktreeBaseline = end;
      try {
        this.db.saveTurnBaseline(id, serializeWorktreeSnapshot(end));
      } catch (err) {
        this.baseConfig.logger.warn(`[InstanceManager] Failed to persist turn baseline: ${err}`);
      }
    }
    // Otherwise the next dispatch takes its own baseline.
  }

  /**
   * Test helper: resolves once `id`'s mutation queue (which runs the inline
   * queue-drain reconcile) and any detached worktree reconcile have settled.
   */
  async worktreeReconcileIdle(id: string): Promise<void> {
    for (;;) {
      const chain = this.instanceMutationChains.get(id);
      const pending = this.instances.get(id)?.worktreeReconcile;
      if (!chain && !pending) return;
      await chain;
      await pending;
    }
  }

  /**
   * Add git-detected files the chat doesn't already list (a tool entry always
   * wins), as `file_stats` — never a `file_list` activity, which would mark the
   * chat processing — and persist them for replay.
   */
  private applyDetectedFileChanges(
    id: string,
    live: Instance,
    detected: DetectedFileChange[],
  ): void {
    const added: FileChange[] = [];
    const next = new Map(live.files);
    for (const { path, type } of detected) {
      if (next.has(path)) continue;
      const file: FileChange = { path, editCount: 1, type, origin: "worktree" };
      next.set(path, file);
      added.push({ ...file });
    }
    if (added.length === 0) return;
    live.files = next;
    live.fileStateRevision += 1;
    try {
      this.db.insertSessionEvent(
        id,
        Date.now(),
        FILES_DETECTED_EVENT,
        JSON.stringify({ files: added }),
      );
    } catch (err) {
      this.baseConfig.logger.warn(`[InstanceManager] Failed to persist detected files: ${err}`);
    }
    this.emit("instance:file_stats", id, {
      type: "file_stats",
      files: Array.from(next.values()).map((file) => ({ ...file })),
    } satisfies FileStatsMessage);
    this.fileStatsDebouncer.schedule(id, { immediate: true });
    invalidateRepoStatus(live.actualCwd || live.info.workingDirectory);
  }

  /** Replay: fold persisted `files_detected` rows into a chat's file set (tool entries win). */
  private withDetectedFileChanges(
    id: string,
    files: Map<string, FileChange> | undefined,
  ): Map<string, FileChange> | undefined {
    let rows: SessionEventRow[];
    try {
      rows = this.db.getSessionEvents(id);
    } catch {
      return files;
    }
    let result = files;
    for (const row of rows) {
      if (row.event !== FILES_DETECTED_EVENT || !row.payload_json) continue;
      let list: unknown;
      try {
        list = (JSON.parse(row.payload_json) as { files?: unknown }).files;
      } catch {
        continue;
      }
      if (!Array.isArray(list)) continue;
      for (const entry of list as Array<Partial<FileChange>>) {
        if (typeof entry?.path !== "string" || result?.has(entry.path)) continue;
        if (result === files) result = new Map(files);
        result!.set(entry.path, {
          path: entry.path,
          editCount: typeof entry.editCount === "number" ? entry.editCount : 1,
          type: entry.type === "added" ? "added" : "edited",
          origin: "worktree",
        });
      }
    }
    return result;
  }

  /** Refresh `hasChanges` for a worktree chat in the background; emits status on change. */
  private checkWorktreeChanges(instance: Instance): void {
    if (!instance.worktreePath || !instance.originalDirectory) return;
    const id = instance.info.id;
    void hasWorktreeChanges(instance.worktreePath, instance.originalDirectory).then(
      (hasChanges) => {
        const live = this.instances.get(id);
        if (!live || live.info.hasChanges === hasChanges) return;
        live.info.hasChanges = hasChanges;
        this.emitInstanceStatus(live);
      },
    );
  }

  private setStatus(instance: Instance, status: InstanceStatus): void {
    if (instance.info.status === status) return;
    instance.info.status = status;
    this.emitInstanceStatus(instance);
  }

  private pushHistory(instance: Instance, message: ServerMessage): void {
    const now = Date.now();
    // Preserve raw on the HistoryEntry for debug/context display.
    // We keep raw on the message too so it flows to clients over WS.
    const msgAny = message as unknown as Record<string, unknown>;
    const raw = msgAny.raw;

    // Coalesce consecutive streaming output deltas that share the same provider
    // itemId into a single history entry. Without this, Codex (which emits one
    // OutputMessage per delta chunk) would fill MAX_HISTORY with fragments of a
    // single assistant turn and evict earlier turns from memory.
    if (
      message.type === "output" &&
      !(message as OutputMessage).isWaiting &&
      !(message as OutputMessage).thinking &&
      raw !== null &&
      typeof raw === "object"
    ) {
      const itemId = (raw as Record<string, unknown>).itemId;
      if (typeof itemId === "string") {
        const last = instance.history[instance.history.length - 1];
        if (
          last &&
          last.message.type === "output" &&
          last.message.agentId === message.agentId &&
          last.raw !== null &&
          typeof last.raw === "object" &&
          (last.raw as Record<string, unknown>).itemId === itemId
        ) {
          // Append delta text to existing entry in-place.
          const lastOut = last.message as OutputMessage;
          lastOut.text = (lastOut.text ?? "") + ((message as OutputMessage).text ?? "");
          last.timestamp = now;
          if (!message.agentId && lastOut.text.trim()) {
            message.replyTimestamp = now;
            instance.info.lastMessage = { text: lastOut.text, from: "assistant", timestamp: now };
          }
          return;
        }
      }
    }

    const entry: HistoryEntry = { timestamp: now, message };
    if (raw !== undefined) entry.raw = raw;
    instance.history.push(entry);
    if (instance.history.length > MAX_HISTORY) {
      instance.history = instance.history.slice(-MAX_HISTORY);
    }

    // Track last meaningful message for dashboard preview (skip agent updates,
    // internal messages, and anything attributed to a child agent)
    if (message.type === "agent_update") return;
    if (
      message.type === "user" &&
      (message as UserMessage).text &&
      !(message as UserMessage).internal &&
      !(message as UserMessage).agentId &&
      (message as UserMessage).author?.kind !== "agent"
    ) {
      instance.info.lastMessage = {
        text: (message as UserMessage).text,
        from: "user",
        timestamp: now,
      };
    } else if (message.type === "output") {
      const output = message as OutputMessage;
      if (
        output.text &&
        output.text.trim() &&
        !output.isWaiting &&
        !output.agentId &&
        !output.thinking
      ) {
        output.replyTimestamp = now;
        instance.info.lastMessage = {
          text: output.text,
          from: "assistant",
          timestamp: now,
        };
      }
    }
  }
}

/** The id of a root `delegate_task` call to Relay's own server, if `entry` is one. */
function delegationToolUseId(entry: HistoryEntry): string | undefined {
  const message = entry.message;
  if (message.type !== "activity" || message.activity !== "tool_use" || message.agentId) {
    return undefined;
  }
  const isDelegation =
    message.tool === `${RELAY_MCP_CLAUDE_TOOL_PREFIX}delegate_task` ||
    (message.mcp?.serverName === RELAY_MCP_SERVER_NAME && message.mcp.toolName === "delegate_task");
  return isDelegation ? message.toolUseId : undefined;
}
