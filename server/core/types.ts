/**
 * Shared type definitions for Relay
 *
 * Pure type definitions with zero runtime imports.
 * Used by both server code and the React UI.
 */

// =============================================================================
// Terminal Types
// =============================================================================

export type TerminalScope = { type: "instance"; instanceId: string };

export interface TerminalInfo {
  id: string;
  scope: TerminalScope;
  cwd: string;
  cols: number;
  rows: number;
  createdAt: number;
  exited: boolean;
  exitCode?: number;
}

// =============================================================================
// Suggestion Types
// =============================================================================

/**
 * String enum of allowed Lucide icon names for suggestions.
 * Mapped to actual Lucide components at render time in the UI.
 */
export type SuggestionIcon =
  | "Eye"
  | "FlaskConical"
  | "Play"
  | "ScrollText"
  | "Sparkles"
  | "Bug"
  | "Code"
  | "FileText"
  | "GitBranch"
  | "Lightbulb"
  | "ListChecks"
  | "MessageSquare"
  | "Pencil"
  | "Rocket"
  | "Search"
  | "Settings"
  | "Shield"
  | "Trash2"
  | "Wrench"
  | "Zap";

/** Patch applied to a built-in suggestion. `prompt` reserved for Phase 3 editing. */
export interface SuggestionPatch {
  prompt?: string;
  disabled?: boolean;
}

/** User-defined custom suggestion. */
export interface CustomSuggestion {
  id: string;
  label: string;
  description: string;
  icon: SuggestionIcon;
  prompt: string;
  disabled?: boolean;
}

/** Layered config: patches target built-in IDs, custom adds new suggestions. */
export interface SuggestionsConfig {
  patches: Record<string, SuggestionPatch>;
  custom: CustomSuggestion[];
}

/**
 * Conditions that control when a suggestion is visible.
 * - `"has-changes"` — only show when the working tree has uncommitted changes (client-evaluated)
 * - `"has-reviewable-diff"` — uncommitted changes OR commits ahead of the repo's default
 *   branch (client-evaluated)
 * - `"has-tasks"` — only show when the project has open tasks (server-evaluated, filtered before sending)
 */
export type SuggestionCondition = "has-changes" | "has-reviewable-diff" | "has-tasks";

/** Built-in suggestion definition (immutable base set). */
export interface BuiltInSuggestion {
  id: string;
  label: string;
  description: string;
  icon: SuggestionIcon;
  prompt: string;
  /** Client-evaluated visibility conditions. All must be satisfied. */
  conditions?: SuggestionCondition[];
}

/** Fully resolved suggestion ready for rendering. */
export interface ResolvedSuggestion {
  id: string;
  label: string;
  description: string;
  icon: SuggestionIcon;
  prompt: string;
  builtIn: boolean;
  /** Client-evaluated visibility conditions. All must be satisfied. */
  conditions?: SuggestionCondition[];
}

// =============================================================================
// Instance Types
// =============================================================================

export type InstanceStatus = "idle" | "processing" | "error" | "stopped";
export type ProviderKind = "claude" | "codex" | "antigravity";
export type ProviderRuntimeMode =
  | "approval-required"
  | "full-access"
  | "plan"
  | "auto"
  | "writes-only";

/**
 * Canonical cross-provider reasoning effort level.
 * `max` is the Relay-canonical way to request the highest available effort.
 * Provider-native values (e.g. Codex `xhigh`) may appear via passthrough/restore.
 */
export type ReasoningEffort = "low" | "medium" | "high" | "max" | (string & {});

/**
 * Canonical provider-agnostic model options.
 * Provider drivers map these to provider-specific session args.
 */
export interface ProviderModelOptions {
  reasoningEffort?: ReasoningEffort;
  fastMode?: boolean;
}

export interface UserInputOption {
  label: string;
  description: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options?: UserInputOption[] | null;
  // When true the user may pick more than one option for this question (Claude's
  // AskUserQuestion `multiSelect`). The answer is always a `string[]`, so this only
  // affects how many entries it may hold and how the picker behaves.
  multiSelect?: boolean;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface UserInputAnswer {
  answers: string[];
}

export type ProviderRequestKind = "approval" | "user_input" | "terminal_input";
export type ProviderRequestCategory = "command" | "file_change" | "generic";
export type ProviderRequestSource = "agent" | "command" | "mcp" | "provider";

export interface ProviderNotice {
  level: "info" | "warning";
  scope?: "global" | "project" | "instance";
  source?: string;
  code?: string;
  message: string;
  detail?: string;
}

export type ProviderMcpScope = "global" | "project" | "chat" | "unknown";
export type ProviderMcpSource = "provider" | "relay";
export type ProviderMcpConnectionState =
  | "connected"
  | "connecting"
  | "needs_auth"
  | "failed"
  | "disabled"
  | "unknown";

export interface ProviderMcpTool {
  name: string;
  description?: string;
}

export interface ProviderMcpServerStatus {
  /** Stable within a Provider. Falls back to the Provider-reported name. */
  id: string;
  name: string;
  provider: ProviderKind;
  scope: ProviderMcpScope;
  source: ProviderMcpSource;
  /** Whether the Provider reports the server in configuration. */
  configured?: boolean;
  /** Whether the Provider reports the server loaded for the current scope/Chat. */
  available?: boolean;
  connectionState: ProviderMcpConnectionState;
  authentication?: {
    method: "oauth" | "bearer_token" | "none" | "unknown";
    login: boolean;
    logout: boolean;
  };
  tools?: ProviderMcpTool[];
  /** Raw Provider fields retained for diagnostics, never used for UI branching. */
  status?: string;
  authStatus?: string;
  connected?: boolean;
  toolCount?: number;
  detail?: string;
}

export interface ProviderRateLimitWindow {
  label?: string;
  limit?: number;
  remaining?: number;
  usedPercent?: number;
  windowMinutes?: number;
  resetAt?: string;
  /** "allowed" | "allowed_warning" | "rejected" — from Claude rate_limit_event */
  status?: string;
}

export interface ProviderRateLimitStatus {
  name?: string;
  scope?: string;
  plan?: string;
  windows?: ProviderRateLimitWindow[];
}

/** Extra-usage (overage) spend for the billing period, from Claude's extra_usage budget. */
export interface SpendLimit {
  /** Spend so far this billing period, in minor currency units (cents for USD). */
  usedCents: number;
  /** Monthly cap in minor currency units, or null when no hard cap is configured. */
  limitCents: number | null;
  /** 0–100 utilization percentage, or null when no limit is configured. */
  utilization: number | null;
  /** ISO 4217 currency code (e.g. "USD"). */
  currency: string;
  /** False while extra usage cannot cover sends (e.g. the cap is reached or billing is off). */
  enabled: boolean;
}

export interface ProviderAccountStatus {
  plan?: string;
  label?: string;
  email?: string;
  status?: string;
  rateLimits?: ProviderRateLimitStatus[];
  /**
   * When `rateLimits` was last read as a complete snapshot (epoch ms). On a
   * patch, its presence marks the windows as complete — they replace the
   * account's windows instead of merging over them (live events are partial).
   */
  rateLimitsFetchedAt?: number;
  spendLimit?: SpendLimit | null;
}

export type ProviderSkillInvocationPrefix = "/" | "$";

export interface ProviderSlashCommand {
  name: string;
  description?: string;
  input?: {
    hint?: string;
  };
}

export interface ProviderSkill {
  name: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  enabled?: boolean;
  scope?: string;
  path?: string;
  source?: SkillInfo["source"];
  invocationPrefix?: ProviderSkillInvocationPrefix;
  /** Plugin that ships this skill (provider-native id, e.g. Codex `name@marketplace`). */
  pluginId?: string;
}

export interface ProviderGlobalState {
  provider: ProviderKind;
  /**
   * Config dir this state describes (account/rate limits/MCP are per login).
   * Absent = the server's default account. Keyed together with `provider`.
   */
  configDir?: string;
  account?: ProviderAccountStatus;
  mcpServers?: ProviderMcpServerStatus[];
  apps?: string[];
  notices?: ProviderNotice[];
  updatedAt: number;
}

// Reserved for future provider state that is shared across chats in the same
// project/workspace but not necessarily global across the whole provider.
export interface ProviderProjectState {
  provider: ProviderKind;
  projectId: string;
}

export interface ProviderDiffStatus {
  status?: string;
  changedFiles?: number;
  summary?: string;
}

export interface ProviderStatusSummary {
  threadStatus?: string;
  turnStatus?: string;
  requestedModel?: string;
  effectiveModel?: string;
  reroutedFromModel?: string;
  slashCommands?: ProviderSlashCommand[];
  skills?: ProviderSkill[];
  mcpServers?: ProviderMcpServerStatus[];
  account?: ProviderAccountStatus;
  diff?: ProviderDiffStatus;
  apps?: string[];
  notices?: ProviderNotice[];
  /** SDK-reported reason fast mode is unavailable (SDK >= 0.3.219). */
  fastModeDisabledReason?: string;
  /** Plugin dirs that failed to load at session start (SDK >= 0.3.283). */
  pluginErrors?: string[];
}

export interface ProviderRequest {
  requestId: string;
  kind: ProviderRequestKind;
  category?: ProviderRequestCategory;
  source?: ProviderRequestSource;
  tool?: string;
  description?: string;
  questions?: UserInputQuestion[];
  prompt?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  files?: string[];
  server?: string;
  raw?: Record<string, unknown>;
  /** Provider-native agent id of the requesting agent (Claude `agentID`), when the request came from a subagent. */
  agentId?: string;
  /**
   * Relay agent key (`AgentInfo.agentId`) of the requesting agent when the
   * provider-native id could be mapped to a known agent of this chat. The UI
   * badges the matching agent card with the pending request; absent means the
   * request belongs to the chat's main agent or the mapping is unknown.
   */
  relayAgentId?: string;
}

export interface ProviderRequestResponse {
  answers?: Record<string, UserInputAnswer>;
  text?: string;
}

export interface ProviderContextBlock {
  key: string;
  kind: string;
  title: string;
  text: string;
  source?: string;
}

export interface ProviderSessionBootstrap {
  blocks: ProviderContextBlock[];
  baseInstructions?: string;
  developerInstructions?: string;
}

/**
 * Relay's MCP endpoint as handed to one provider session: the URL plus the
 * bearer token issued for that chat. The token is a secret — drivers must pass
 * it through headers or env, never argv or logs.
 */
export interface RelayMcpEndpoint {
  url: string;
  token: string;
}

export interface ProviderSessionContext {
  bootstrap?: ProviderSessionBootstrap;
}

export interface ProviderRuntimeBinding {
  provider: ProviderKind;
  providerSessionId?: string;
  resumeCursor?: unknown;
  runtimePayload?: Record<string, unknown>;
  transcriptPath?: string;
  runtimeMode?: ProviderRuntimeMode;
}

export interface ControlOption {
  label: string;
  description: string;
}

export interface ProviderCapabilities {
  supportsResume: boolean;
  supportsTranscriptReplay: boolean;
  supportsApprovals: boolean;
  supportsUserInputRequests: boolean;
  supportsReasoningEffort: boolean;
  supportsFastMode: boolean;
  supportsModelSelection: boolean;
  supportsTitleUpdates: boolean;
  /** MCP discovery is read-only; configuration capabilities are intentionally separate. */
  mcp?: {
    discovery: "global" | "chat" | "global-and-chat";
    toolEnumeration: boolean;
    management?: {
      scopes: Array<"global" | "project">;
      bearerTokenEnvVar: boolean;
      transports: Array<"http" | "sse" | "stdio">;
    };
  };
  /** Labels/descriptions for reasoning effort levels, rendered by the UI as-is */
  reasoningEffortLevels?: {
    effort: ReasoningEffort;
    label: string;
    description: string;
    isDefault?: boolean;
  }[];
  /**
   * Runtime modes this provider exposes, with labels/descriptions for the UI.
   * Omitted modes are not selectable. Providers that omit this field render no
   * runtime-mode picker. The default mode is `"approval-required"`.
   */
  runtimeModes?: Partial<Record<ProviderRuntimeMode, ControlOption>>;
  /** Labels/descriptions for the fast mode toggle */
  fastModes?: { off: ControlOption; on: ControlOption };
  /**
   * When true, the session's stop/cancel path passes cancel_queued:true to the
   * SDK interrupt call so that queued messages are cancelled alongside the running
   * turn. Advertised by the CLI's interrupt_cancel_queued_v1 capability; set by
   * the Claude driver once the installed CLI version is confirmed to support it.
   */
  interruptCancelQueued?: boolean;
  /**
   * Advisory describing whether the provider's installed CLI is current with
   * the latest published version. Populated asynchronously by the version
   * probe; absent or `status: "unknown"` means the probe hasn't completed
   * (or failed). UI uses this to surface a launch toast + settings card.
   */
  versionAdvisory?: ProviderVersionAdvisory;
  /**
   * Hint text shown under the chat composer describing the input affordances
   * (@ mentions, / commands, $ skills) this provider supports. Rendered by the
   * UI verbatim — the UI must NOT branch on provider name to derive it.
   */
  composerHints?: { helpText: string };
  /**
   * How this provider's skills are listed and invoked. `invocationPrefix` is
   * what the user types before a skill name (`/` Claude, `$` Codex); absent =
   * skills are only picked automatically. `plugins` = the provider reports
   * installed plugins for the Skills & Plugins catalog.
   */
  skillCatalog?: { invocationPrefix?: "/" | "$"; plugins?: boolean };
  /**
   * The provider reports delegated agent work (subagents / teammates) through
   * Relay's shared agent contract: `agent_update` messages plus `agentId`
   * attribution on output/activity messages. When true the UI renders in-chat
   * agent cards and the Agents sidecar; when false/absent neither appears.
   */
  supportsAgentActivity?: boolean;
  /**
   * The provider supports stopping an individual delegated agent task while
   * leaving other background agents running. Claude SDK: `query.stopTask(id)`,
   * set via `perTaskStopAffordance: true` at session init. When true the UI
   * renders a Stop button on each active agent card / Agents sidecar row, and
   * the main interrupt spares background agents (stops only the foreground task).
   */
  perTaskStop?: boolean;
  /**
   * The driver injects Relay's own MCP server (`/mcp`, see
   * `server/core/orchestration/`) into its sessions, so the agent can use
   * Relay's cross-chat orchestration tools. Without this no endpoint or
   * credential is issued for the provider's chats.
   */
  supportsRelayOrchestration?: boolean;
  /**
   * The provider can fork a session into a read-only side thread (Claude:
   * resume + `forkSession`; Codex: `thread/fork`), which powers aside ("btw")
   * chats. When false/absent the UI offers no aside entry point.
   */
  supportsAside?: boolean;
  /**
   * The provider's login lives in a config dir Relay can point the CLI at
   * (Claude: `CLAUDE_CONFIG_DIR`, Codex: `CODEX_HOME`), so an `Account` other
   * than the default can carry a login for it. Without this a provider belongs
   * to the default account only.
   */
  supportsAccountLogins?: boolean;
  /** How to sign this provider in under a separate config dir — rendered as-is by Settings. */
  accountLoginHowTo?: AccountLoginHowTo;
}

/** Lifecycle of a Workstream. `done` hides it from the sidebar; nothing else changes. */
export type WorkstreamStatus = "active" | "paused" | "done";

/**
 * A long-lived, account-scoped grouping of chats: a folder in the sidebar and
 * a chip on each member chat. Spans projects and has no git semantics. See
 * `plans/workstreams.md`.
 */
export interface Workstream {
  id: string;
  /** Owning account (`DEFAULT_ACCOUNT_ID` for the default account). */
  accountId: string;
  name: string;
  status: WorkstreamStatus;
  /**
   * The effort's own directory, when one is linked: member chats are told
   * about it and given access. It belongs to the user; Relay never writes to it.
   */
  folderPath?: string;
  createdAt: number;
  updatedAt: number;
}

/** `GET /api/workstreams`: the account's workstreams plus chat membership. */
export interface WorkstreamsSnapshot {
  workstreams: Workstream[];
  /** Chat (instance) id → workstream id. A chat belongs to at most one. */
  members: Record<string, string>;
}

/** Id of the implicit account backed by the server's own provider dirs. */
export const DEFAULT_ACCOUNT_ID = "default";

/** One provider login inside an account: the config dir the CLI runs against. */
export interface AccountLogin {
  /** Absolute config dir (Claude: `CLAUDE_CONFIG_DIR`, Codex: `CODEX_HOME`). */
  configDir: string;
}

/**
 * A Relay account — the highest layer of the UI ("Work", "Personal"): a named
 * context owning **one login per provider it uses**. A provider with no login
 * in an account is unavailable there; it never falls back to another account's
 * login. The default account (`DEFAULT_ACCOUNT_ID`) is implicit: its logins are
 * the server's own resolved dirs for every installed provider, and only its
 * label can be stored.
 */
export interface Account {
  id: string;
  /** User-facing name. */
  label: string;
  logins: Partial<Record<ProviderKind, AccountLogin>>;
}

/** A login plus what the provider reports about it. Identity is probed, never typed. */
export interface AccountLoginStatus extends AccountLogin {
  probeState: "unknown" | "probing" | "ok" | "error";
  identity?: ProviderAccountStatus;
  probeError?: string;
  probedAt?: number;
}

/** `GET /api/accounts` row: an account with each login's probed identity. */
export interface AccountStatus {
  id: string;
  label: string;
  /** True for the implicit default account (never removable; logins not editable). */
  isDefault: boolean;
  logins: Partial<Record<ProviderKind, AccountLoginStatus>>;
}

/** Copy for the "add a login" form: where a second login lives and how to create it. */
export interface AccountLoginHowTo {
  /** Example config dir for a second login (also the field placeholder). */
  exampleDir: string;
  /** Shell command that signs in under that dir. */
  command: string;
  /** What to do once the CLI is running, when signing in is a second step. */
  followUp?: string;
}

export type ProviderInstallMethod = "npm" | "brew" | "bun" | "pnpm" | "native" | "manual";
export type ProviderVersionStatus = "unknown" | "current" | "behind_latest";

export interface ProviderVersionAdvisory {
  status: ProviderVersionStatus;
  currentVersion: string | null;
  latestVersion: string | null;
  /** Latest release in the detected install channel; null when its lookup failed. */
  availableVersion?: string | null;
  /** npm package name (or equivalent), e.g. "@anthropic-ai/claude-code" */
  packageName: string | null;
  /** Human-readable update command, e.g. "npm install -g @anthropic-ai/claude-code@latest" */
  updateCommand: string | null;
  /** How the binary was installed, used to pick the update command and label it in UI */
  installMethod: ProviderInstallMethod | null;
  /** ISO timestamp of last successful probe; null if the probe has never completed */
  checkedAt: string | null;
}

export interface ProviderDescriptor {
  provider: ProviderKind;
  label: string;
  capabilities: ProviderCapabilities;
}

export interface ProviderUpdateResult {
  status: "updated" | "unchanged" | "unverified" | "failed" | "no_update";
  command: string | null;
  output: string;
  message: string;
}

export interface ProviderUpdateResponse {
  result: ProviderUpdateResult;
  providers: ProviderDescriptor[];
}

export interface ProviderModelOption {
  provider: ProviderKind;
  id: string;
  label: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  availabilityNote?: string;
  upgradeTo?: string;
  /**
   * Per-model capability overrides. Merged on top of the provider's default
   * capabilities by `mergeCapabilities()` — present fields win, omitted fields
   * inherit from the provider. Use for model-specific deltas (e.g. latest Opus
   * exposes a higher reasoning-effort tier than other Claude models).
   *
   * Populated programmatically when the provider exposes per-model metadata
   * (Claude SDK's `supportedModels()` reports `supportedEffortLevels` etc.),
   * or hardcoded in the builtin catalog otherwise.
   */
  capabilities?: Partial<ProviderCapabilities>;
  /** Provider-default capabilities with per-model overrides already applied. */
  resolvedCapabilities?: ProviderCapabilities;
}

export interface ProviderModelsResponse {
  provider: ProviderKind;
  models: ProviderModelOption[];
  capabilities: ProviderCapabilities;
  defaultModel?: ProviderModelOption;
}

export interface ProviderDefaults {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  runtimeMode?: ProviderRuntimeMode;
  fastMode?: boolean;
}

export interface GlobalSettings {
  theme: "dark" | "light" | "system";
  defaultOpenTarget: string | null;
  defaultProvider: string | null;
  defaultModel: string | null;
  providerDefaults: Record<string, ProviderDefaults>;
  /**
   * Stored accounts: every non-default account, plus an optional
   * `{ id: "default", label }` entry that only renames the default one.
   */
  accounts: Account[];
  customInstructions: string | null;
  projectOrder: string[] | null;
  suggestions: SuggestionsConfig | null;
  /**
   * Max concurrent managed sessions. `null` falls back to the server default
   * (MAX_PROCESSES env or 15). Applied live — no restart required.
   */
  maxProcesses: number | null;
  /**
   * Sidebar presentation. `"inbox"` (the default) is one flat recency-sorted
   * list across every project; `"projects"` groups chats under collapsible
   * project headers.
   */
  sidebarLayout: SidebarLayout;
}

export type SidebarLayout = "projects" | "inbox";

export interface SessionStats {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** Model identifier from the most recent API response (e.g. "claude-opus-4-6") */
  model?: string;
  /**
   * Most recent context footprint reported by the provider for the current thread/request.
   * Represents current context window utilization — NOT a cumulative session total.
   * When available, this should include cached input that still occupies context.
   */
  contextTokens?: number;
  /** Provider-reported context window size when available. */
  contextWindow?: number;
  /** Per-category context token breakdown from SDK getContextUsage() when available. */
  contextCategories?: {
    name: string;
    tokens: number;
    color: string;
    isDeferred?: boolean;
    kind?: "used" | "free" | "buffer" | "deferred";
  }[];
  /** Reasoning/thinking output tokens (Codex/OpenAI models and Claude extended thinking). */
  reasoningTokens?: number;
  /**
   * Which price table the most recent request was priced at: 'list' (Claude Code's
   * built-in public rates), 'managed' (org-configured custom rates), or 'unknown'
   * (no matching pricing row). The most consequential basis across models wins (unknown > managed > list).
   * Absent until the first priced request completes; treat absent/'list' the same.
   */
  costBasis?: "list" | "managed" | "unknown";
}

export interface LastMessagePreview {
  text: string;
  from: "user" | "assistant";
  timestamp: number;
}

export interface ReviewSessionInfo {
  sourceInstanceId?: string;
  sourceSessionId?: string;
  sourceName: string;
  scope: "session-files" | "branch";
  filePaths?: string[];
}

/**
 * An aside ("btw") chat: a read-only fork of another chat's provider session,
 * so a side question sees the whole conversation without adding to it.
 * Rendered only in its source chat's Aside sidecar — never in navigation.
 */
export interface AsideSessionInfo {
  sourceInstanceId: string;
  sourceSessionId?: string;
  sourceName: string;
  /**
   * When the fork was taken (ms). History entries before it were inherited
   * from the source and are hidden in the aside; only its own turns show.
   */
  forkedAt: number;
}

export interface InstanceInfo {
  id: string;
  provider: ProviderKind;
  name: string;
  workingDirectory: string;
  status: InstanceStatus;
  createdAt: number;
  lastActivityAt: number;
  external?: boolean;
  lastMessage?: LastMessagePreview;
  /** Tool name when an external/terminal session has a pending tool_use awaiting approval */
  pendingTool?: string;
  /** Pending managed-provider request awaiting user action */
  pendingPermission?: ProviderRequest;
  /** Provider-native live status/details that do not belong in transcript history */
  providerStatus?: ProviderStatusSummary;
  sessionId?: string;
  /** True when the user has manually set the title (prevents auto-refresh) */
  customTitle?: boolean;
  /** True when the user pinned this chat to the top of its project's chat lists */
  pinned?: boolean;
  /**
   * Timestamp the user marked this chat done. The chat only reads as done
   * while its recency is at or below this value, so later activity revives it.
   */
  doneAt?: number;
  /**
   * The chat ran before, but its provider transcript is no longer on disk
   * (providers delete old transcripts by themselves). Set when the chat is
   * opened; its history can't be shown. Never persisted.
   */
  transcriptMissing?: boolean;
  /** Running token/cost stats for this session */
  stats?: SessionStats;
  /** Git branch name when instance runs in a worktree (e.g. "relay/a1b2c3d4") */
  gitBranch?: string;
  /** True when the worktree has uncommitted changes or commits ahead of the original branch */
  hasChanges?: boolean;
  /** Original project directory before worktree substitution */
  originalDirectory?: string;
  /** Git metadata for the working directory (directory-level, independent of worktrees) */
  gitInfo?: {
    branch: string;
    isWorktree: boolean;
    /**
     * The worktree the agent moved itself into (Claude `EnterWorktree`), when
     * it differs from the spawn directory. Git status, diff and actions for
     * the chat run here, so they match the branch shown.
     */
    directory?: string;
  };
  /** Git branch at session creation time — used to detect mid-chat branch switches */
  originalGitBranch?: string;
  /** Set when the current branch differs from the branch this chat started on */
  branchChanged?: { originalBranch: string; currentBranch: string };
  /** Claude session ID of the plan-mode parent (UI-only link, no state merging) */
  parentSessionId?: string;
  /** Preferred model override for this instance (e.g. "claude-opus-4-6") */
  preferredModel?: string;
  /** Canonical provider-agnostic model options */
  modelOptions?: ProviderModelOptions;
  /**
   * Provider config dir this chat is bound to (Claude: the dir its transcript
   * lives in, pinned via CLAUDE_CONFIG_DIR on every spawn/resume). Absent =
   * the server's resolved default. Fixed at creation, like the provider.
   */
  configDir?: string;
  /**
   * `Account.id` this chat belongs to. Absent = the default account. Fixed at
   * creation; `configDir` is the login that account had for this provider.
   */
  accountId?: string;
  /** Active provider runtime mode for this instance (defaults to "approval-required") */
  runtimeMode?: ProviderRuntimeMode;
  /** Pending plan markdown from ExitPlanMode, awaiting user approval/feedback */
  pendingPlan?: string;
  /** Latest plan document content for sidecar display (persists after approval) */
  planContent?: string;
  /** Project ID this instance belongs to */
  projectId?: string;
  /** Stable, URL-safe slug of the project this instance belongs to. Mirrors `Project.slug`. */
  projectSlug?: string;
  /** Number of user messages queued while the agent is processing */
  queuedMessageCount?: number;
  /** Internal bootstrap/runtime context Relay supplied to the provider. */
  sessionContext?: ProviderSessionContext;
  /**
   * A legacy review chat (created before reviews were delegated tasks, which
   * carry `delegation.role: "review"` instead). Read for old rows only.
   */
  review?: ReviewSessionInfo;
  /** Aside metadata when this chat is a read-only side-question fork of another chat. */
  aside?: AsideSessionInfo;
  /**
   * Set when another chat delegated this one through Relay's `delegate_task`.
   * Delegated children never get their own inbox/sidebar row; they are
   * reached through the parent's agent card and Agents sidecar.
   */
  delegation?: ChatDelegation;
  /**
   * Set when this chat was created by an Automation run. Unsurfaced runs
   * (`!surfacedAt`) stay out of the main Inbox until they report attention,
   * fail, need user input, or a user sends a message in them.
   */
  automation?: ChatAutomation;
}

/** Lineage of a chat created by an Automation run (see `InstanceInfo.automation`). */
export interface ChatAutomation {
  automationId: string;
  runId: string;
  /** Hydrated from `automations.name`; absent when the automation was deleted. */
  automationName?: string;
  /** Hydrated from `automation_runs.status`. */
  runStatus?: AutomationRunStatus;
  /** Hydrated from `automation_runs.outcome`. */
  outcome?: AutomationRunOutcome | null;
  /** Hydrated from `automation_runs.headline`. */
  headline?: string;
  /**
   * When this run became visible in the Inbox. Absent while the run is quiet
   * (`run_only`); once stamped, the chat behaves like an ordinary Inbox chat.
   */
  surfacedAt?: number;
  /** True once a human has sent a message in this run chat (persists across restarts). */
  humanInteracted?: boolean;
}

/** Lineage of a delegated child chat (see `InstanceInfo.delegation`). */
export interface ChatDelegation {
  parentInstanceId: string;
  /** `delegated_tasks.id`; the parent's agent key is `relay-task:<taskId>`. */
  taskId: string;
  role?: string;
  /**
   * The task's state (`delegated_tasks.status`), filled from the table on
   * create, restore, summaries and every task transition — never persisted
   * with the chat. Absent when the row is gone.
   */
  taskStatus?: DelegatedTaskStatus;
  /** When the task last ended; absent while it runs. */
  taskEndedAt?: number;
}

/** Lifecycle of a Relay-delegated task (`delegated_tasks.status`). */
export type DelegatedTaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface DelegatedTaskInfo {
  id: string;
  parentInstanceId: string;
  childInstanceId: string;
  status: DelegatedTaskStatus;
  title: string;
  task: string;
  role?: string;
  /** Child's last assistant reply when its delegated turn ended. */
  result?: string;
  resultIsError?: boolean;
  /** Why a cancelled/failed task ended (e.g. "parent marked done"). */
  statusDetail?: string;
  createdAt: number;
  endedAt?: number;
  /**
   * Started by the user (e.g. a Code Review), not by the parent's agent: the
   * result is held for the user, never sent to the parent on its own, and the
   * parent's stop, interrupt and done leave the task running.
   */
  heldForUser?: boolean;
  /** When the user last sent a held result to the parent ("Send to chat"). */
  releasedAt?: number;
}

export interface HistoryEntry {
  timestamp: number;
  message: ServerMessage;
  /** Raw SDK/provider message object for debug display. */
  raw?: unknown;
}

// =============================================================================
// Client -> Server Messages
// =============================================================================

export interface MessagePayload {
  type: "message";
  text: string;
}

export interface CancelPayload {
  type: "cancel";
}

export interface ListInstancesPayload {
  type: "list_instances";
}

export interface CreateInstancePayload {
  type: "create_instance";
  provider?: ProviderKind;
  name?: string;
  workingDirectory?: string;
  /** Resume an existing Claude Code session by ID */
  resumeSessionId?: string;
  /** Model ID to use (e.g. "claude-opus-4-6") */
  model?: string;
  /** Canonical model options (reasoning budget, effort, fast mode) */
  modelOptions?: ProviderModelOptions;
  /** Initial runtime mode (defaults to "approval-required") */
  runtimeMode?: ProviderRuntimeMode;
  /** Parent session ID for child chats like reviews or plan continuations */
  parentSessionId?: string;
  /** Review-session metadata */
  review?: ReviewSessionInfo;
  /** Account the chat is created in (`Account.id`); absent = the default account. */
  accountId?: string;
  /** Start the chat inside this Workstream. Ignored when it doesn't exist. */
  workstreamId?: string;
}

export interface RemoveInstancePayload {
  type: "remove_instance";
  instanceId: string;
}

export interface PurgeInstancePayload {
  type: "purge_instance";
  instanceId: string;
}

export interface StopInstancePayload {
  type: "stop_instance";
  instanceId: string;
}

export interface SubscribePayload {
  type: "subscribe";
  instanceId: string;
  lastSeenSequence?: number;
  replayEpoch?: number;
}

export interface UnsubscribePayload {
  type: "unsubscribe";
  instanceId: string;
}

export interface InstanceMessagePayload {
  type: "instance_message";
  instanceId: string;
  text: string;
  /** Paths to image attachments — render inline as <img> in the transcript. */
  images?: string[];
  /** Paths to non-image file attachments — render as a clickable chip. */
  attachments?: string[];
  internal?: boolean;
}

export interface InstanceCancelPayload {
  type: "instance_cancel";
  instanceId: string;
}

export interface InstanceInterruptAndSendPayload {
  type: "instance_interrupt_and_send";
  instanceId: string;
  /** Deliver only this queued message (the rest stay queued). Absent = the whole queue. */
  queuedId?: string;
}

export interface RemoveQueuedMessagePayload {
  type: "remove_queued_message";
  instanceId: string;
  queuedId: string;
}

export interface ReorderQueuedMessagesPayload {
  type: "reorder_queued_messages";
  instanceId: string;
  /** Desired order of queued ids. Ids omitted (queued since) keep their relative order at the end. */
  queuedIds: string[];
}

export interface InstanceTakeoverPayload {
  type: "instance_takeover";
  instanceId: string;
}

export interface StopAgentTaskPayload {
  type: "instance_stop_agent_task";
  instanceId: string;
  /** Provider-native agent id passed to `query.stopTask()`. */
  providerAgentId: string;
}

export interface RespondToRequestPayload {
  type: "respond_to_request";
  instanceId: string;
  requestId: string;
  decision: "accept" | "decline";
  answers?: Record<string, UserInputAnswer>;
  text?: string;
}

export interface RenameInstancePayload {
  type: "rename_instance";
  instanceId: string;
  name: string;
}

export interface MergeInstancePayload {
  type: "merge_instance";
  instanceId: string;
}

export interface SetModelPayload {
  type: "set_model";
  instanceId: string;
  /** Model ID to use (e.g. "claude-opus-4-6"), or null to clear the preference */
  model: string | null;
}

export interface SetRuntimeModePayload {
  type: "set_runtime_mode";
  instanceId: string;
  mode: ProviderRuntimeMode;
}

export interface SetModelOptionsPayload {
  type: "set_model_options";
  instanceId: string;
  /** Sparse merge: omitted key = leave unchanged, null = clear/reset to default */
  modelOptions: {
    reasoningEffort?: ReasoningEffort | null;
    fastMode?: boolean | null;
  };
}

export interface SetProviderPayload {
  type: "set_provider";
  instanceId: string;
  /** Target provider to switch to */
  provider: ProviderKind;
}

// ── Terminal client messages ──────────────────────────────────────────

export interface TerminalCreatePayload {
  type: "terminal_create";
  scope: TerminalScope;
  cwd?: string;
  cols?: number;
  rows?: number;
  /** When true, the server will only create a terminal if none exist for this scope. */
  ifEmpty?: boolean;
}

export interface TerminalInputPayload {
  type: "terminal_input";
  terminalId: string;
  data: string;
}

export interface TerminalResizePayload {
  type: "terminal_resize";
  terminalId: string;
  cols: number;
  rows: number;
}

export interface TerminalClosePayload {
  type: "terminal_close";
  terminalId: string;
}

export interface TerminalSubscribePayload {
  type: "terminal_subscribe";
  terminalId: string;
}

export interface TerminalUnsubscribePayload {
  type: "terminal_unsubscribe";
  terminalId: string;
}

export interface TerminalListPayload {
  type: "terminal_list";
  scope: TerminalScope;
}

export interface ChatReadsMessage {
  type: "chat_reads";
  reads: Record<string, number>;
}

export type ClientMessage =
  | ChatReadsMessage
  | MessagePayload
  | CancelPayload
  | ListInstancesPayload
  | CreateInstancePayload
  | RemoveInstancePayload
  | PurgeInstancePayload
  | StopInstancePayload
  | SubscribePayload
  | UnsubscribePayload
  | InstanceMessagePayload
  | InstanceCancelPayload
  | InstanceInterruptAndSendPayload
  | RemoveQueuedMessagePayload
  | ReorderQueuedMessagesPayload
  | InstanceTakeoverPayload
  | StopAgentTaskPayload
  | RespondToRequestPayload
  | RenameInstancePayload
  | MergeInstancePayload
  | SetModelPayload
  | SetRuntimeModePayload
  | SetModelOptionsPayload
  | SetProviderPayload
  | TerminalCreatePayload
  | TerminalInputPayload
  | TerminalResizePayload
  | TerminalClosePayload
  | TerminalSubscribePayload
  | TerminalUnsubscribePayload
  | TerminalListPayload
  | RepoStatusSubscribePayload
  | RepoStatusUnsubscribePayload;

// =============================================================================
// Server -> Client Messages
// =============================================================================

export interface ConnectedMessage {
  type: "connected";
}

export interface OutputMessage {
  type: "output";
  text: string;
  isWaiting: boolean;
  thinking?: string;
  instanceId?: string;
  eventSequence?: number;
  /** Server timestamp of the chat preview updated by this text delta. */
  replyTimestamp?: number;
  /** Unix ms timestamp from the SDK's model-completion event — more accurate than server receive time. */
  modelTimestamp?: number;
  /** True when this turn was cut short by a user interrupt before completion. */
  aborted?: boolean;
  /**
   * Delegated-agent attribution. When set, this text was produced by the
   * child agent with this Relay agent key (see `AgentInfo.agentId`) and must be
   * rendered inside that agent's nested transcript, never in the main stream.
   */
  agentId?: string;
  /** Raw SDK/provider message for debug display. */
  raw?: unknown;
}

/**
 * Who authored a user-role message. Provider transports deliver agent-to-agent
 * reports (peer/teammate messages, task notifications) inside user envelopes,
 * so the transport role alone must never decide displayed authorship. Absent
 * `author` means human (legacy/compat).
 */
export interface MessageAuthor {
  kind: "human" | "agent";
  /** Relay agent key when the sender is a known agent of this chat (see AgentInfo.agentId). */
  agentId?: string;
  /** Sender display name as reported by the provider (reported speech, not authority). */
  name?: string;
}

export interface UserMessage {
  type: "user";
  text: string;
  images?: string[];
  attachments?: string[];
  instanceId?: string;
  eventSequence?: number;
  /** If true, this message was injected programmatically (e.g. auto-continue after restart) and should be hidden from the chat UI. */
  internal?: boolean;
  /**
   * Authorship. `kind: "agent"` marks an inbound agent-to-agent message (a
   * peer or child reporting to the orchestrator); the UI renders it as an
   * agent note, never as a human bubble. `text` carries only the meaningful
   * body — provider instruction wrappers are stripped server-side.
   */
  author?: MessageAuthor;
  /** Delegated-agent attribution: this user-role message belongs to the child agent's own transcript (e.g. its assignment prompt). */
  agentId?: string;
  /** True when this message was queued while the agent was processing and hasn't been delivered yet. */
  queued?: boolean;
  /** Stable id for a queued message so it can be removed/edited before dispatch. */
  queuedId?: string;
  /** Raw text as typed (no attachment markers) — used to restore into the composer on edit. */
  queuedSourceText?: string;
  /**
   * Queued ids this dispatch delivered — the client drops exactly those
   * placeholders. Absent on older servers: treat as "the whole queue".
   */
  dequeuedIds?: string[];
}

/** A queued (not yet dispatched) user message was removed before delivery. */
export interface QueuedRemovedMessage {
  type: "queued_removed";
  instanceId: string;
  queuedId: string;
  eventSequence?: number;
}

/** The queued (not yet dispatched) messages were reordered; `queuedIds` is the full new order. */
export interface QueuedReorderedMessage {
  type: "queued_reordered";
  instanceId: string;
  queuedIds: string[];
  eventSequence?: number;
}

export interface ExitMessage {
  type: "exit";
  code: number;
  signal?: string;
  stderr?: string;
  instanceId?: string;
  eventSequence?: number;
}

export interface ErrorMessage {
  type: "error";
  message: string;
  instanceId?: string;
  /** Machine-readable error discriminator (e.g. "max_processes"). */
  code?: string;
  /** Resolved concurrent-process cap when `code === "max_processes"`. */
  limit?: number;
  /**
   * Echo of the create request that failed, so the client can retry it after
   * the user frees capacity. Present on `code === "max_processes"` errors from
   * the `create_instance` WS path.
   */
  createRequest?: Omit<CreateInstancePayload, "type">;
}

export interface NotificationMessage {
  type: "notification";
  message: string;
  instanceId?: string;
}

export type SystemEventType =
  | "compact_boundary"
  | "session_init"
  | "provider_status"
  | "provider_notice"
  | "model_rerouted"
  | "model_switched"
  /** A page an agent showed with `html_render`; payload is an `HtmlRenderReference`. */
  | "html_render"
  | "ui_render"
  /** An artifact version a chat wrote; payload is an `ArtifactEventReference`. */
  | "artifact"
  /** An automation or scheduled follow-up created from this chat; payload is `AutomationEventReference`. */
  | "automation_created"
  /** Full-disk or storage-quota error prevented saving the transcript or ~/.claude.json. */
  | "session_writes_lost"
  /** SDK `system/informational` notice (notice/suggestion/warning levels). */
  | "informational";

export interface SystemEventMessage {
  type: "system_event";
  event: SystemEventType;
  instanceId?: string;
  eventSequence?: number;
  payload?: Record<string, unknown>;
  /** Raw SDK/provider message for debug display. */
  raw?: unknown;
}

export interface TaskItem {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export interface FileChange {
  path: string;
  editCount: number;
  /** "added" when first operation was Write, "edited" for Edit/NotebookEdit */
  type: "added" | "edited";
  /** True only when a completed Git check found no net change against the chat baseline. */
  unchanged?: boolean;
  /** Lines added (from git diff --numstat) */
  additions?: number;
  /** Lines deleted (from git diff --numstat) */
  deletions?: number;
  /**
   * How Relay learned about the change. Absent = a tracked edit tool
   * (Edit/Write/NotebookEdit, Codex fileChange). `"worktree"` = git showed
   * the file changed in the chat's checkout during one of its turns (edits
   * made via Bash, scripts, formatters, codegen, …).
   */
  origin?: "worktree";
}

/**
 * Normalized Edit tool input — provider-agnostic shape emitted by both
 * Claude and Codex. Always contains a patch diff string; both providers
 * convert to this format server-side.
 * One activity per file; counts are pre-computed.
 */
export interface EditToolInput {
  file_path: string;
  /** File extension without the dot (e.g. "ts", "tsx"). */
  extension?: string;
  /** Patch diff string (the `@@` / `+` / `-` format). */
  diff?: string;
  /** Server-computed line counts so the UI can display +/- without recomputing. */
  additions?: number;
  deletions?: number;
  /** File change kind: "add", "update", "delete". */
  kind?: string;
  /** Destination path when a file is moved/renamed. */
  movePath?: string;
}

/** A structured resource reference from an MCP tool result (SDK >= 0.3.257). */
export interface McpResourceLink {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface ActivityMessage {
  type: "activity";
  activity: "tool_use" | "tool_result" | "thinking" | "task_list" | "file_list";
  /** Provider call identity, shared by tool use and result. */
  toolUseId?: string;
  tool?: string;
  description: string;
  detail?: string;
  input?: Record<string, unknown>;
  instanceId?: string;
  eventSequence?: number;
  permissionDenied?: string;
  /** Resolution of an interactive tool (ExitPlanMode, AskUserQuestion) from the terminal. */
  resolution?: "approved" | "dismissed" | "feedback";
  tasks?: TaskItem[];
  files?: FileChange[];
  inputDescription?: string;
  mcp?: {
    serverId: string;
    serverName: string;
    toolName: string;
    callId?: string;
    durationMs?: number;
  };
  /** SDK-reported reason a tool was not executed (SDK >= 0.3.216). */
  toolResultMeta?: {
    nonExecutionKind?: string;
    userFeedback?: string;
  };
  /**
   * Delegated-agent attribution. When set, this activity was performed by the
   * child agent with this Relay agent key and belongs in its nested transcript.
   */
  agentId?: string;
  /**
   * Structured resource references from an MCP tool result (SDK >= 0.3.257).
   * Present on tool_result activities when the MCP server included resource links.
   */
  resourceLinks?: McpResourceLink[];
  /** Raw SDK/provider message for debug display. */
  raw?: unknown;
}

// =============================================================================
// Delegated agent work (shared across providers)
// =============================================================================

/**
 * Lifecycle of a delegated agent as far as the provider has told us.
 * `unknown` is legitimate — never guess a terminal state from silence.
 */
export type AgentLifecycle =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "unknown";

/**
 * How this agent relates to the chat's main agent. `child` = spawned by (a
 * descendant of) this chat's agent; `teammate` = a provider-declared team
 * member; `peer` = another session that messaged this one. Only set from
 * provider-exposed relationships — never inferred from names.
 */
export type AgentRelation = "child" | "teammate" | "peer";

/**
 * Shared representation of one delegated agent. Emitted via `agent_update`
 * as a sparse upsert: every field except `agentId` is optional and omitted
 * fields leave the previous value untouched. Unknown metadata stays absent.
 */
export interface AgentInfo {
  /**
   * Relay-stable key, opaque to the UI. Attributed messages reference it via
   * `agentId`. Claude: the spawning tool_use id; Codex: the child thread id.
   */
  agentId: string;
  /**
   * Who runs the agent. `provider` (or absent): a native subagent inside the
   * chat's own session, read-only. `relay`: a Relay-delegated child chat
   * (`childInstanceId`), fully interactive, independent of the parent's
   * provider capabilities.
   */
  origin?: "provider" | "relay";
  /** Relay child chat backing this agent (`origin: "relay"` only). */
  childInstanceId?: string;
  /** Provider of a Relay child chat, for its logo (`origin: "relay"` only). */
  childProvider?: ProviderKind;
  /** Provider-native agent identity (Claude agentId, Codex thread id) when known; used for history lookups and request matching. */
  providerAgentId?: string;
  /** Relay key of the agent that spawned this one when it is itself a child (nested delegation). Absent = direct child of the chat's agent. */
  parentAgentId?: string;
  /** toolUseId of the delegation call in the parent transcript; the in-chat card anchors here. */
  originToolUseId?: string;
  relation?: AgentRelation;
  /** Assignment/name given by the orchestrator (Claude `name`, Codex `agentNickname`). */
  name?: string;
  /** Provider role/type (Claude `subagent_type`, Codex `agentRole`). */
  role?: string;
  /** Short human description of the assignment (Claude `description`). */
  description?: string;
  /** Full assignment prompt when available. */
  assignment?: string;
  /** Model the child is running when the provider reports it. */
  model?: string;
  reasoningEffort?: string;
  status?: AgentLifecycle;
  /** Free-text status detail, e.g. a failure reason or "interrupted". */
  statusDetail?: string;
  startedAt?: number;
  endedAt?: number;
  /** Brief latest-activity summary (last tool / progress line). */
  lastActivity?: string;
  /** Final report text returned to the orchestrator, when known. */
  result?: string;
  resultIsError?: boolean;
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
  /** Whether the agent is running in the background (non-blocking). A resumed subagent is always backgrounded. */
  isBackgrounded?: boolean;
  /** Nesting depth of the spawned agent: 1 for a top-level spawn, N+1 when spawned inside a depth-N agent. */
  spawnDepth?: number;
}

/** Sparse upsert of one delegated agent. Replayable (part of history). */
export interface AgentUpdateMessage {
  type: "agent_update";
  agent: AgentInfo;
  instanceId?: string;
  eventSequence?: number;
  /** Raw provider message for debug display. */
  raw?: unknown;
}

export interface InstanceListMessage {
  type: "instance_list";
  /** Full read snapshot on connection, including chats outside the live list. */
  reads?: Record<string, number>;
  instances: InstanceInfo[];
}

export interface InstanceCreatedMessage {
  type: "instance_created";
  instanceId: string;
  instance: InstanceInfo;
}

export interface InstanceRemovedMessage {
  type: "instance_removed";
  instanceId: string;
}

export interface InstanceStatusMessage {
  type: "instance_status";
  instanceId: string;
  instance: InstanceInfo;
}

export interface ProviderGlobalStateListMessage {
  type: "provider_global_state_list";
  states: ProviderGlobalState[];
}

export interface ProviderGlobalStateMessage {
  type: "provider_global_state";
  provider: ProviderKind;
  state: ProviderGlobalState;
}

export interface InstanceHistoryMessage {
  type: "instance_history";
  instanceId: string;
  history: HistoryEntry[];
  replayMode?: "full" | "delta";
  latestSequence?: number;
  replayEpoch?: number;
}

export interface ScanCompleteMessage {
  type: "scan_complete";
}

export interface ProjectsChangedMessage {
  type: "projects_changed";
  projects: Project[];
}

export interface TasksChangedMessage {
  type: "tasks_changed";
  projectId: string;
}

/** An artifact was written or moved; refetch artifact queries. */
export interface ArtifactsChangedMessage {
  type: "artifacts_changed";
  artifactId: string;
}

export interface AutomationsChangedMessage {
  type: "automations_changed";
  automationId?: string;
  runId?: string;
}

// ── Terminal server messages ──────────────────────────────────────────

export interface TerminalCreatedMessage {
  type: "terminal_created";
  terminal: TerminalInfo;
}

export interface TerminalOutputMessage {
  type: "terminal_output";
  terminalId: string;
  data: string;
}

export interface TerminalExitMessage {
  type: "terminal_exit";
  terminalId: string;
  code: number;
  signal?: string;
}

export interface TerminalRemovedMessage {
  type: "terminal_removed";
  terminalId: string;
}

export interface TerminalScrollbackMessage {
  type: "terminal_scrollback";
  terminalId: string;
  data: string;
}

export interface TerminalListResponse {
  type: "terminal_list_response";
  scope: TerminalScope;
  terminals: TerminalInfo[];
}

/** Live-terminal count for a single scope (one chat). */
export interface TerminalScopeSummary {
  scope: TerminalScope;
  /** Number of live (non-exited) terminals in this scope. */
  count: number;
}

/**
 * Global snapshot of which scopes currently have live terminals.
 * Broadcast to all clients on every terminal lifecycle change so the
 * sidebar can flag chats with running terminals without having
 * to open each scope first.
 */
export interface TerminalScopesMessage {
  type: "terminal_scopes";
  scopes: TerminalScopeSummary[];
}

// =============================================================================
// Update Types
// =============================================================================

export type UpdateStatus =
  | "unavailable"
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "updating"
  | "restart_pending"
  | "error";

/**
 * Sub-stage of the "updating" status, so the UI can surface finer-grained
 * progress (pull → install deps → build → restart). `null` when not installing.
 */
export type UpdateStage =
  | "pulling"
  | "installing"
  | "building"
  | "downloading"
  | "waiting"
  | "restarting";

export interface UpdateCommit {
  commit: string;
  subject: string;
}

export interface UpdateSnapshot {
  /** Desktop releases replace the application; source installs rebuild the checkout. */
  distribution?: "desktop" | "source";
  latestVersion?: string | null;
  downloadPercent?: number | null;
  enabled: boolean;
  installAction: "restart";
  status: UpdateStatus;
  stage: UpdateStage | null;
  currentVersion: string;
  currentCommit: string | null;
  latestCommit: string | null;
  /**
   * Commits between `currentCommit` and `latestCommit`, newest first, capped at
   * `MAX_INCOMING_COMMITS`. Empty when up to date or when the log can't be read.
   */
  incomingCommits: UpdateCommit[];
  /** Total commits behind — may exceed `incomingCommits.length`. */
  incomingCommitCount: number;
  updateAvailable: boolean;
  checkedAt: number | null;
  error: string | null;
}

export interface UpdateInstallResult {
  ok: boolean;
  action: "restart";
  error?: string;
}

export interface SpinOffCreatedMessage {
  type: "spin_off_created";
  spinOff: SpinOffInfo;
}

export interface SpinOffSentMessage {
  type: "spin_off_sent";
  spinOff: SpinOffInfo;
}

// ─── Repo status (push-based git status; see server/core/repo-status-service.ts) ───

/** What a repo-status subscription is about; the server resolves it to a worktree dir. */
export type RepoStatusTarget =
  | { kind: "instance"; instanceId: string }
  | { kind: "project"; projectId: string };

/** Porcelain-v2 status summary (mirrors `GitStatusSummary` in core/git.ts). */
export interface RepoStatusSummary {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  changeCount: number;
  dirty: boolean;
}

/** Uncommitted change totals vs HEAD (untracked files count toward `files` only). */
export interface RepoDiffStat {
  files: number;
  additions: number;
  deletions: number;
  truncated?: boolean;
}

export interface RepoStatusSnapshot {
  /** Canonical (realpath) worktree directory. */
  directory: string;
  /** Changes whenever HEAD, branch/upstream tracking, index, or working-tree diff changes. */
  fingerprint: string;
  status: RepoStatusSummary | null;
  diffStat: RepoDiffStat | null;
  /** Status could not be computed (e.g. not a repository). */
  error: string | null;
  refreshedAt: number;
  /** Last successful background fetch (informational; failures never surface as errors). */
  lastFetchedAt: number | null;
  lastFetchError: string | null;
}

export interface RepoStatusSubscribePayload {
  type: "repo_status_subscribe";
  target: RepoStatusTarget;
}

export interface RepoStatusUnsubscribePayload {
  type: "repo_status_unsubscribe";
  target: RepoStatusTarget;
}

/** Snapshot on subscribe, then on every fingerprint change. `status: null` + `error` when the target can't be resolved. */
export interface RepoStatusMessage {
  type: "repo_status";
  target: RepoStatusTarget;
  status: RepoStatusSnapshot | null;
  error?: string;
}

/**
 * Debounced diff-stat refresh for a chat's changed files (per-file
 * additions/deletions). Merged into the current file list; never implies the
 * chat is processing.
 */
export interface FileStatsMessage {
  type: "file_stats";
  instanceId?: string;
  eventSequence?: number;
  files: FileChange[];
}

export interface HeartbeatMessage {
  type: "heartbeat";
}

export type ServerMessage =
  | ChatReadsMessage
  | ConnectedMessage
  | OutputMessage
  | UserMessage
  | QueuedRemovedMessage
  | QueuedReorderedMessage
  | ExitMessage
  | ErrorMessage
  | NotificationMessage
  | SystemEventMessage
  | ActivityMessage
  | InstanceListMessage
  | InstanceCreatedMessage
  | InstanceRemovedMessage
  | InstanceStatusMessage
  | ProviderGlobalStateListMessage
  | ProviderGlobalStateMessage
  | InstanceHistoryMessage
  | AgentUpdateMessage
  | ScanCompleteMessage
  | ProjectsChangedMessage
  | TasksChangedMessage
  | ArtifactsChangedMessage
  | AutomationsChangedMessage
  | TerminalCreatedMessage
  | TerminalOutputMessage
  | TerminalExitMessage
  | TerminalRemovedMessage
  | TerminalScrollbackMessage
  | TerminalListResponse
  | TerminalScopesMessage
  | SpinOffCreatedMessage
  | SpinOffSentMessage
  | HeartbeatMessage
  | RepoStatusMessage
  | FileStatsMessage;

// =============================================================================
// Session Types
// =============================================================================

export interface Session {
  id: string;
  createdAt: number;
  expiresAt: number;
}

// =============================================================================
// Project Artifact Types
// =============================================================================

export interface Project {
  id: string;
  name: string;
  /**
   * Stable, URL-safe identifier derived from the project's directory basename at
   * registration time. Sticky: not recomputed when `name` is edited. Unique across
   * registered projects (collisions are suffixed with `-2`, `-3`, …).
   */
  slug: string;
  directory: string;
  repoRoot: string | null;
  remoteUrl: string | null;
  targetBranch: string | null;
  customInstructions: string | null;
  defaultProvider: string | null;
  defaultModel: string | null;
  /**
   * Accounts (`Account.id`) this project belongs to. A project
   * shows only under its accounts; the same directory may belong to several.
   * Rows with no membership recorded belong to the default account. With a
   * single account registered the UI ignores membership entirely.
   */
  accountIds: string[];
  createdAt: number;
  lastActivityAt: number | null;
  suggestions: SuggestionsConfig | null;
}

export interface ProjectPlan {
  slug: string;
  title: string;
  modifiedAt: number;
  content: string;
}

export interface ModelUsageStats {
  model: string;
  providerName: string;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface ProjectStats {
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelUsage: ModelUsageStats[];
}

export type NativeOpenTargetKind = "default" | "app" | "finder" | "file-manager" | "terminal";

export interface NativeOpenTarget {
  id: string;
  label: string;
  kind: NativeOpenTargetKind;
  description?: string;
}

export interface NativeOpenTargetsResponse {
  path: string;
  preferredTargetId: string | null;
  targets: NativeOpenTarget[];
}

export interface NativeOpenRequest {
  path: string;
  line?: number;
  column?: number;
  targetId?: string;
  rememberForProject?: boolean;
}

export type TaskStatus = "open" | "in_progress" | "blocked" | "done" | "cancelled";
export type TaskType = "epic" | "task" | "bug";

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: number;
  type: TaskType;
  tags: string[];
  parent: string | null;
  blockedBy: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Content hash used for optimistic concurrency checks. */
  revision: string;
  /** Whether the canonical file lives under `.relay/tasks/archive/`. */
  archived: boolean;
}

export interface TaskComment {
  id: string;
  taskId: string;
  body: string;
  author: string | null;
  replyTo: string | null;
  createdAt: string;
}

export interface SkillInfo {
  /** Skill name from SKILL.md frontmatter (or directory name fallback) */
  name: string;
  /** Description / trigger text from SKILL.md frontmatter */
  description: string;
  /** Where the skill was discovered (highest-priority location wins) */
  source: "project" | "user" | "system";
  /** Absolute path to the skill directory (highest-priority location) */
  path: string;
  /** Which providers can use this skill (based on which directories it was found in) */
  providers: ProviderKind[];
}

// =============================================================================
// Spin-off Types
// =============================================================================

export type SpinOffStatus = "draft" | "sent";

/**
 * Structured spin-off packet — minimal context for starting a focused follow-up
 * chat. Empty/null sections should be omitted entirely in the rendered output.
 */
export interface SpinOffPacket {
  currentState?: string;
  touchedFiles?: string;
}

/**
 * Standalone spin-off object with bidirectional provenance links.
 * Persisted in SQLite; the packet payload is stored as JSON.
 */
export interface SpinOffInfo {
  id: string;
  sourceChatId: string;
  sourceChatName: string | null;
  targetChatId: string | null;
  targetChatName: string | null;
  sourceAnchorMessageIndex: number | null;
  packet: SpinOffPacket;
  status: SpinOffStatus;
  createdAt: number;
  sentAt: number | null;
}

export interface ProjectArtifacts {
  projectId: string;
  /** Sticky human-readable identifier used in URLs. Undefined for unregistered projects. */
  projectSlug?: string;
  directory: string;
  memory: string | null;
  /** Contents of CLAUDE.md from the project root */
  claudeMd: string | null;
  /** Contents of README.md from the project root (last-resort fallback) */
  readmeMd: string | null;
  plans: ProjectPlan[];
  /** Aggregated token/cost stats across all sessions in this project */
  stats: ProjectStats;
  /** GitHub/GitLab repository URL for this project (from git remote) */
  githubUrl: string | null;
  /**
   * Whether the project directory is a git repository. False for a plain
   * folder registered as a project; absent (older payloads) means git.
   */
  isGitRepo?: boolean;
  /** Current task records from the Project's main checkout, when tracking is initialized. */
  tasks: Task[] | null;
  /** Installed skills discovered from .claude/skills/, ~/.claude/skills/, etc. */
  skills: SkillInfo[];
}

// =============================================================================
// Automation Types
// =============================================================================

export type AutomationKind = "project" | "followup";
export type AutomationScheduleKind = "cron" | "interval" | "once";
export type AutomationPushPolicy = "attention" | "always" | "off";
export type AutomationRunTrigger = "schedule" | "manual" | "catch_up";
export type AutomationRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "skipped"
  | "cancelled";
export type AutomationRunOutcome = "quiet" | "attention" | "error";

export type AutomationSchedulePreset =
  | { kind: "interval"; everyMinutes: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekdays"; hour: number; minute: number }
  | { kind: "weekly"; daysOfWeek: number[]; hour: number; minute: number }
  | { kind: "once"; runAt: number }
  | { kind: "cron"; expr: string };

export interface AutomationScheduleSpec {
  scheduleKind: AutomationScheduleKind;
  cronExpr?: string | null;
  intervalMs?: number | null;
  runAt?: number | null;
  timezone: string;
  preset?: AutomationSchedulePreset | null;
}

export interface Automation {
  id: string;
  accountId: string;
  projectId: string;
  workstreamId?: string | null;
  kind: AutomationKind;
  name: string;
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  schedulePreset?: AutomationSchedulePreset | null;
  cronExpr?: string | null;
  intervalMs?: number | null;
  runAt?: number | null;
  timezone: string;
  nextRunAt: number | null;
  provider?: ProviderKind | null;
  model?: string | null;
  modelOptions?: ProviderModelOptions | null;
  runtimeMode: ProviderRuntimeMode;
  authorizedModeCeiling: ProviderRuntimeMode;
  checkoutPath?: string | null;
  targetInstanceId?: string | null;
  timeoutMs: number;
  pushPolicy: AutomationPushPolicy;
  enabled: boolean;
  pausedReason?: string | null;
  consecutiveFailures: number;
  revision: number;
  createdByInstanceId?: string | null;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number | null;
  archivedAt?: number | null;
}

export interface AutomationRunConfigSnapshot {
  provider?: ProviderKind | null;
  model?: string | null;
  modelOptions?: ProviderModelOptions | null;
  runtimeMode: ProviderRuntimeMode;
  checkoutPath?: string | null;
  workstreamId?: string | null;
  timeoutMs: number;
  pushPolicy: AutomationPushPolicy;
  prompt?: string;
}

export interface AutomationRun {
  id: string;
  automationId: string;
  instanceId?: string | null;
  trigger: AutomationRunTrigger;
  status: AutomationRunStatus;
  outcome?: AutomationRunOutcome | null;
  headline?: string | null;
  artifactId?: string | null;
  surfacedAt?: number | null;
  configSnapshot?: AutomationRunConfigSnapshot | null;
  scheduledFor: number;
  startedAt?: number | null;
  endedAt?: number | null;
  error?: string | null;
  createdAt: number;
}

export interface AutomationSummary extends Automation {
  projectName?: string;
  projectSlug?: string;
  latestRun?: AutomationRun | null;
  activeRunCount: number;
}

/** Payload of a `system_event` with `event: "automation_created"`. */
export interface AutomationEventReference {
  automationId: string;
  name: string;
  kind: AutomationKind;
  scheduleSummary: string;
  nextRunAt: number | null;
  runtimeMode: ProviderRuntimeMode;
  checkoutPath?: string | null;
}

export interface AutomationDailyBudgetStatus {
  used: number;
  limit: number;
  exhausted: boolean;
  resetsAt: number;
}
