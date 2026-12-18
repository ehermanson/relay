/**
 * SessionDB — SQLite-backed session persistence for Relay
 *
 * Wraps node:sqlite with prepared statements for fast, synchronous access.
 * Handles schema migrations, corruption recovery, and index management.
 */

import { mkdirSync, renameSync, unlinkSync } from "fs";
import { dirname } from "path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Logger } from "#core/logger.js";
import {
  loginRootForTranscriptPath,
  normalizeConfigDir,
  type DefaultLogins,
} from "#core/accounts.js";
import {
  isArtifactKind,
  type ArtifactKind,
  type ArtifactSummary,
  type ArtifactVersionInfo,
} from "#core/artifacts.js";
import {
  DEFAULT_ACCOUNT_ID,
  type Account,
  type Automation,
  type AutomationKind,
  type AutomationPushPolicy,
  type AutomationRun,
  type AutomationRunConfigSnapshot,
  type AutomationRunOutcome,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationScheduleKind,
  type AutomationSchedulePreset,
  type DelegatedTaskInfo,
  type DelegatedTaskStatus,
  type ProviderKind,
  type ProviderModelOptions,
  type ProviderRuntimeMode,
  type Workstream,
  type WorkstreamStatus,
} from "#core/types.js";

const CURRENT_SCHEMA_VERSION = 26;
type SQLiteBindValue = string | number | bigint | null | NodeJS.ArrayBufferView;
type SQLiteBindParams = Record<string, SQLiteBindValue>;

function rowToWorkstream(row: Record<string, unknown>): Workstream {
  const status = row.status;
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    name: String(row.name),
    status: status === "paused" || status === "done" ? status : "active",
    ...(typeof row.folder_path === "string" && row.folder_path
      ? { folderPath: row.folder_path }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToArtifact(row: Record<string, unknown>): ArtifactSummary {
  const kind: ArtifactKind = isArtifactKind(row.kind) ? row.kind : "markdown";
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    ...(typeof row.workstream_id === "string" && row.workstream_id
      ? { workstreamId: row.workstream_id }
      : {}),
    instanceId: String(row.instance_id),
    title: String(row.title),
    kind,
    ...(typeof row.description === "string" && row.description
      ? { description: row.description }
      : {}),
    latestVersion: Number(row.latest_version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(typeof row.updated_by === "string" && row.updated_by ? { updatedBy: row.updated_by } : {}),
  };
}

function rowToArtifactVersion(row: Record<string, unknown>): ArtifactVersionInfo {
  const text = (key: string) =>
    typeof row[key] === "string" && row[key] ? { [key]: row[key] as string } : {};
  return {
    n: Number(row.n),
    instanceId: String(row.instance_id),
    ...text("provider"),
    ...text("model"),
    ...text("note"),
    ...(typeof row.source_path === "string" && row.source_path
      ? { sourcePath: row.source_path }
      : {}),
    bytes: Number(row.bytes),
    createdAt: Number(row.created_at),
  };
}

/** Artifact columns plus who wrote the latest version. */
const ARTIFACT_SELECT = `SELECT a.*, (
    SELECT v.instance_id FROM artifact_versions v
    WHERE v.artifact_id = a.id AND v.n = a.latest_version
  ) AS updated_by FROM artifacts a`;

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function rowToAutomation(row: Record<string, unknown>): Automation {
  const kind: AutomationKind = row.kind === "followup" ? "followup" : "project";
  const scheduleKind: AutomationScheduleKind =
    row.schedule_kind === "interval" || row.schedule_kind === "once" ? row.schedule_kind : "cron";
  const pushPolicy: AutomationPushPolicy =
    row.push_policy === "always" || row.push_policy === "off" ? row.push_policy : "attention";
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    projectId: String(row.project_id),
    workstreamId:
      typeof row.workstream_id === "string" && row.workstream_id ? row.workstream_id : null,
    kind,
    name: String(row.name),
    prompt: String(row.prompt),
    scheduleKind,
    schedulePreset: parseJsonOrNull<AutomationSchedulePreset>(row.schedule_preset_json),
    cronExpr: typeof row.cron_expr === "string" && row.cron_expr ? row.cron_expr : null,
    intervalMs: typeof row.interval_ms === "number" ? row.interval_ms : null,
    runAt: typeof row.run_at === "number" ? row.run_at : null,
    timezone: String(row.timezone),
    nextRunAt: typeof row.next_run_at === "number" ? row.next_run_at : null,
    provider:
      row.provider === "claude" || row.provider === "codex" || row.provider === "antigravity"
        ? (row.provider as ProviderKind)
        : null,
    model: typeof row.model === "string" && row.model ? row.model : null,
    modelOptions: parseJsonOrNull<ProviderModelOptions>(row.model_options_json),
    runtimeMode: String(row.runtime_mode) as ProviderRuntimeMode,
    authorizedModeCeiling: String(row.authorized_mode_ceiling) as ProviderRuntimeMode,
    checkoutPath:
      typeof row.checkout_path === "string" && row.checkout_path ? row.checkout_path : null,
    targetInstanceId:
      typeof row.target_instance_id === "string" && row.target_instance_id
        ? row.target_instance_id
        : null,
    timeoutMs: Number(row.timeout_ms),
    pushPolicy,
    enabled: Boolean(row.enabled),
    pausedReason:
      typeof row.paused_reason === "string" && row.paused_reason ? row.paused_reason : null,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    revision: Number(row.revision ?? 1),
    createdByInstanceId:
      typeof row.created_by_instance_id === "string" && row.created_by_instance_id
        ? row.created_by_instance_id
        : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastRunAt: typeof row.last_run_at === "number" ? row.last_run_at : null,
    archivedAt: typeof row.archived_at === "number" ? row.archived_at : null,
  };
}

function rowToAutomationRun(row: Record<string, unknown>): AutomationRun {
  const trigger: AutomationRunTrigger =
    row.trigger === "manual" || row.trigger === "catch_up" ? row.trigger : "schedule";
  const status: AutomationRunStatus =
    row.status === "running" ||
    row.status === "completed" ||
    row.status === "failed" ||
    row.status === "interrupted" ||
    row.status === "skipped" ||
    row.status === "cancelled"
      ? row.status
      : "queued";
  const outcome: AutomationRunOutcome | null =
    row.outcome === "quiet" || row.outcome === "attention" || row.outcome === "error"
      ? row.outcome
      : null;
  return {
    id: String(row.id),
    automationId: String(row.automation_id),
    instanceId: typeof row.instance_id === "string" && row.instance_id ? row.instance_id : null,
    trigger,
    status,
    outcome,
    headline: typeof row.headline === "string" && row.headline ? row.headline : null,
    artifactId: typeof row.artifact_id === "string" && row.artifact_id ? row.artifact_id : null,
    surfacedAt: typeof row.surfaced_at === "number" ? row.surfaced_at : null,
    configSnapshot: parseJsonOrNull<AutomationRunConfigSnapshot>(row.config_snapshot_json),
    scheduledFor: Number(row.scheduled_for),
    startedAt: typeof row.started_at === "number" ? row.started_at : null,
    endedAt: typeof row.ended_at === "number" ? row.ended_at : null,
    error: typeof row.error === "string" && row.error ? row.error : null,
    createdAt: Number(row.created_at),
  };
}

function asBindParams<T extends object>(value: T): SQLiteBindParams {
  return value as unknown as SQLiteBindParams;
}

function asRow<T>(value: Record<string, unknown> | undefined): T | undefined {
  return value as T | undefined;
}

function asRows<T>(value: Record<string, unknown>[]): T[] {
  return value as unknown as T[];
}

export interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  directory: string;
  repo_root: string | null;
  remote_url: string | null;
  target_branch: string | null;
  custom_instructions: string | null;
  default_provider: string | null;
  default_model: string | null;
  /** JSON string[] of `Account.id`s; null/empty = default account only. */
  account_ids_json?: string | null;
  created_at: number;
  last_activity_at: number | null;
  suggestions_json: string | null;
}

export interface GlobalSettingsRow {
  id: number;
  theme: string;
  default_open_target: string | null;
  default_provider: string | null;
  default_model: string | null;
  provider_defaults_json: string | null;
  custom_instructions: string | null;
  project_order_json: string | null;
  suggestions_json: string | null;
  max_processes: number | null;
  sidebar_layout: string | null;
  /** @deprecated Legacy per-provider profile list; read once by `AccountStore` as a migration. */
  provider_profiles_json?: string | null;
  /** JSON `Account[]` — stored accounts (see `GlobalSettings.accounts`). */
  accounts_json?: string | null;
}

export interface SessionRow {
  session_id: string;
  instance_id: string;
  provider_name: string;
  name: string;
  working_directory: string;
  jsonl_path: string;
  created_at: number;
  last_activity_at: number;
  type: string;
  archived: number;
  custom_title: number;
  pinned: number;
  done_at: number | null;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  summary: string | null;
  first_prompt: string | null;
  git_branch: string | null;
  message_count: number;
  allowed_tools: string;
  worktree_path: string | null;
  original_directory: string | null;
  parent_session_id: string | null;
  preferred_model: string | null;
  reasoning_budget: number | null;
  runtime_mode: string | null;
  last_message_text: string | null;
  last_message_from: string | null;
  last_message_at: number | null;
  git_info_branch: string | null;
  git_info_is_worktree: number | null;
  project_id: string | null;
  model: string | null;
}

export interface ManagedInstanceRow {
  instance_id: string;
  provider_name: string;
  provider_session_id: string | null;
  name: string;
  working_directory: string;
  created_at: number;
  last_activity_at: number;
  archived: number;
  custom_title: number;
  pinned: number;
  done_at: number | null;
  input_tokens: number;
  output_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  git_branch: string | null;
  worktree_path: string | null;
  original_directory: string | null;
  parent_session_id: string | null;
  preferred_model: string | null;
  reasoning_budget: number | null;
  runtime_mode: string;
  resume_cursor_json: string | null;
  runtime_payload_json: string | null;
  transcript_path: string | null;
  last_message_text: string | null;
  last_message_from: string | null;
  last_message_at: number | null;
  git_info_branch: string | null;
  git_info_is_worktree: number | null;
  project_id: string | null;
  model: string | null;
  model_options_json: string | null;
  original_git_branch: string | null;
  /** Provider config dir the chat is bound to (null = server default). */
  config_dir?: string | null;
  /** `Account.id` the chat belongs to (null = default account). */
  account_id?: string | null;
}

/**
 * Relay-level session event (e.g. a user-initiated model switch). These never
 * appear in the provider's transcript JSONL, so they are persisted here and
 * merged into history at hydrate time by timestamp.
 */
/** A `delegated_tasks` row: the public task plus delivery bookkeeping. */
export interface DelegatedTaskRecord extends DelegatedTaskInfo {
  clientRequestId?: string;
  /** Parent-stream tool_use the agent card anchors to. */
  originToolUseId?: string;
  /** When the result was delivered to the parent, or deliberately dropped. */
  deliveredAt?: number;
  /** When the task first ended. Set on a running row = reopened by a new turn in the child. */
  firstEndedAt?: number;
}

interface DelegatedTaskRow {
  first_ended_at?: number | null;
  id: string;
  parent_instance_id: string;
  child_instance_id: string;
  client_request_id: string | null;
  title: string;
  task: string;
  role: string | null;
  status: DelegatedTaskStatus;
  result: string | null;
  result_is_error: number;
  status_detail: string | null;
  origin_tool_use_id: string | null;
  created_at: number;
  ended_at: number | null;
  delivered_at: number | null;
  held_for_user?: number | null;
  released_at?: number | null;
}

function toDelegatedTask(row: DelegatedTaskRow): DelegatedTaskRecord {
  return {
    id: row.id,
    parentInstanceId: row.parent_instance_id,
    childInstanceId: row.child_instance_id,
    status: row.status,
    title: row.title,
    task: row.task,
    ...(row.role ? { role: row.role } : {}),
    ...(row.result != null ? { result: row.result } : {}),
    ...(row.result_is_error ? { resultIsError: true } : {}),
    ...(row.status_detail ? { statusDetail: row.status_detail } : {}),
    createdAt: row.created_at,
    ...(row.ended_at != null ? { endedAt: row.ended_at } : {}),
    ...(row.client_request_id ? { clientRequestId: row.client_request_id } : {}),
    ...(row.origin_tool_use_id ? { originToolUseId: row.origin_tool_use_id } : {}),
    ...(row.delivered_at != null ? { deliveredAt: row.delivered_at } : {}),
    ...(row.first_ended_at != null ? { firstEndedAt: row.first_ended_at } : {}),
    ...(row.held_for_user ? { heldForUser: true } : {}),
    ...(row.released_at != null ? { releasedAt: row.released_at } : {}),
  };
}

export interface SessionEventRow {
  id: number;
  instance_id: string;
  timestamp: number;
  event: string;
  payload_json: string | null;
}

export interface SpinOffRow {
  id: string;
  source_chat_id: string;
  source_chat_name: string | null;
  target_chat_id: string | null;
  target_chat_name: string | null;
  source_anchor_message_index: number | null;
  packet_json: string;
  status: string;
  created_at: number;
  sent_at: number | null;
}

function normalizeSessionRow(row: SessionRow): SessionRow {
  const normalized = { ...row };
  normalized.pinned ??= 0;
  normalized.done_at ??= null;
  normalized.summary ??= null;
  normalized.first_prompt ??= null;
  normalized.git_branch ??= null;
  normalized.allowed_tools ??= "[]";
  normalized.worktree_path ??= null;
  normalized.original_directory ??= null;
  normalized.parent_session_id ??= null;
  normalized.preferred_model ??= null;
  normalized.reasoning_budget ??= null;
  normalized.runtime_mode ??= null;
  normalized.last_message_text ??= null;
  normalized.last_message_from ??= null;
  normalized.last_message_at ??= null;
  normalized.git_info_branch ??= null;
  normalized.git_info_is_worktree ??= null;
  normalized.project_id ??= null;
  normalized.model ??= null;
  return normalized;
}

function normalizeManagedInstanceRow(row: ManagedInstanceRow): ManagedInstanceRow {
  const normalized = { ...row };
  normalized.pinned ??= 0;
  normalized.done_at ??= null;
  normalized.git_branch ??= null;
  normalized.worktree_path ??= null;
  normalized.original_directory ??= null;
  normalized.parent_session_id ??= null;
  normalized.preferred_model ??= null;
  normalized.reasoning_budget ??= null;
  normalized.resume_cursor_json ??= null;
  normalized.runtime_payload_json ??= null;
  normalized.transcript_path ??= null;
  normalized.last_message_text ??= null;
  normalized.last_message_from ??= null;
  normalized.last_message_at ??= null;
  normalized.git_info_branch ??= null;
  normalized.git_info_is_worktree ??= null;
  normalized.project_id ??= null;
  normalized.model ??= null;
  normalized.model_options_json ??= null;
  normalized.original_git_branch ??= null;
  normalized.config_dir ??= null;
  normalized.account_id ??= null;
  return normalized;
}

function normalizeProjectRow(row: ProjectRow): ProjectRow {
  const normalized = { ...row };
  // Slug is required at the application layer (it's how URLs are built), but
  // callers that build rows directly (tests, low-level migrations) may omit it.
  // Derive a structural default from directory basename; uniqueness is still
  // enforced by the partial UNIQUE INDEX on the column.
  if (typeof normalized.slug !== "string" || normalized.slug.length === 0) {
    const base = (normalized.directory.split("/").pop() || normalized.id)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    normalized.slug = base.length > 0 ? base : "project";
  }
  normalized.repo_root ??= null;
  normalized.remote_url ??= null;
  normalized.target_branch ??= null;
  normalized.custom_instructions ??= null;
  normalized.default_provider ??= null;
  normalized.default_model ??= null;
  normalized.last_activity_at ??= null;
  normalized.suggestions_json ??= null;
  // Deprecated columns (kept on old databases, never written): rows read back
  // with `SELECT *` carry them, and an unbound named parameter would throw.
  const legacy = normalized as {
    default_profile_id?: unknown;
    default_space_branch?: unknown;
    space_branch_source?: unknown;
  };
  delete legacy.default_profile_id;
  delete legacy.default_space_branch;
  delete legacy.space_branch_source;
  return normalized;
}

interface SearchResultRow {
  instance_id: string;
  source: string;
  project_id: string;
  last_activity_at: string;
  last_message_at: string;
  created_at: string;
  archived: string;
  pinned: string;
  provider: string;
  login_root: string;
  title: string;
  summary: string;
  first_prompt: string;
  last_message_text: string;
  git_branch: string;
  transcript_content: string;
  title_snippet: string | null;
  summary_snippet: string | null;
  prompt_snippet: string | null;
  message_snippet: string | null;
  transcript_snippet: string | null;
  rank: number;
  combined_rank: number;
}

// `weight` is the bm25 per-column weight: a title hit should outrank a hit
// buried in a huge transcript, so title ≫ summary/branch > prompts/messages > transcript.
//
// `provider` + `login_root` let the account filter run inside the SQL (before
// `LIMIT`): managed rows store their bound `config_dir` (the server's own dir
// when unbound), external rows the root their transcript lives under. Adding
// a column here is self-migrating — `ensureSearchIndex()` drops a table
// missing a declared column and startup rebuilds it.
const SEARCH_INDEX_COLUMNS = [
  { name: "instance_id", unindexed: true },
  { name: "source", unindexed: true },
  { name: "project_id", unindexed: true },
  { name: "last_activity_at", unindexed: true },
  { name: "last_message_at", unindexed: true },
  { name: "created_at", unindexed: true },
  { name: "archived", unindexed: true },
  { name: "pinned", unindexed: true },
  { name: "provider", unindexed: true },
  { name: "login_root", unindexed: true },
  { name: "title", weight: 8.0 },
  { name: "summary", weight: 4.0 },
  { name: "first_prompt", weight: 3.0 },
  { name: "last_message_text", weight: 3.0 },
  { name: "git_branch", weight: 4.0 },
  { name: "transcript_content", weight: 1.0 },
] as const;

const SEARCH_SNIPPET_COLUMNS = [
  { name: "title", alias: "title_snippet", maxTokens: 40 },
  { name: "summary", alias: "summary_snippet", maxTokens: 60 },
  { name: "first_prompt", alias: "prompt_snippet", maxTokens: 60 },
  { name: "last_message_text", alias: "message_snippet", maxTokens: 60 },
  { name: "transcript_content", alias: "transcript_snippet", maxTokens: 60 },
] as const;

type SearchIndexColumnName = (typeof SEARCH_INDEX_COLUMNS)[number]["name"];

const SEARCH_INDEX_COLUMN_NUMBER = new Map<SearchIndexColumnName, number>(
  SEARCH_INDEX_COLUMNS.map((column, index) => [column.name, index]),
);

function getSearchIndexColumnNumber(name: SearchIndexColumnName): number {
  const columnNumber = SEARCH_INDEX_COLUMN_NUMBER.get(name);
  if (columnNumber == null) {
    throw new Error(`Unknown search index column: ${name}`);
  }
  return columnNumber;
}

function buildSearchIndexSchemaSql(): string {
  return SEARCH_INDEX_COLUMNS.map((column) =>
    "unindexed" in column && column.unindexed
      ? `        ${column.name} UNINDEXED`
      : `        ${column.name}`,
  ).join(",\n");
}

function buildSnippetSelectSql(): string {
  return SEARCH_SNIPPET_COLUMNS.map(
    (column) =>
      `snippet(search_index, ${getSearchIndexColumnNumber(column.name)}, '<mark>', '</mark>', '…', ${column.maxTokens}) AS ${column.alias}`,
  ).join(",\n        ");
}

// Chat recency = max(last_message_at, last_activity_at), matching the inbox's
// getChatRecencyTimestamp — either can lead (tool-only activity bumps
// last_activity_at without a message).
const RECENCY_SQL =
  "MAX(COALESCE(CAST(NULLIF(s.last_message_at, '') AS REAL), 0.0), CAST(s.last_activity_at AS REAL))";

/** Weighted bm25 expression (one weight per column; unindexed columns get 0) */
function buildBm25Sql(): string {
  const weights = SEARCH_INDEX_COLUMNS.map((column) =>
    "weight" in column ? column.weight.toFixed(1) : "0.0",
  );
  return `bm25(search_index, ${weights.join(", ")})`;
}

function buildSearchStatementSql(
  whereClause: string,
  options: { projectBoost?: boolean } = {},
): string {
  // Project boost: results in the boost project rank 2× better (bm25 is negative,
  // so multiplying makes it more negative). The `!= ''` guard keeps an empty boost
  // id from boosting projectless rows.
  const boostSql = options.projectBoost
    ? " * (CASE WHEN s.project_id = ? AND s.project_id != '' THEN 2.0 ELSE 1.0 END)"
    : "";
  return `
      SELECT *,
        ${buildSnippetSelectSql()},
        ${buildBm25Sql()} * (1.0 / (1.0 + (CAST(? AS REAL) - ${RECENCY_SQL}) / 1000.0 / 86400.0 / 30.0))${boostSql} AS combined_rank
      FROM search_index s
      WHERE ${whereClause}
      ORDER BY combined_rank
      LIMIT ?
    `;
}

// Pinned-first, then recency — matching compareChatListOrder in the UI
const RECENT_CHATS_ORDER_SQL = `ORDER BY CAST(s.pinned AS INTEGER) DESC, ${RECENCY_SQL} DESC`;

function buildRecentChatsStatementSql(whereClause: string): string {
  return `
      SELECT * FROM search_index s
      WHERE ${whereClause}
      ${RECENT_CHATS_ORDER_SQL}
      LIMIT ?
    `;
}

/** The slice of `AccountStore` search needs to resolve an external chat's account. */
export interface SearchAccountLookup {
  findForLogin(provider: ProviderKind, configDir: string | null | undefined): Account | undefined;
}

/** One login: a provider and the config dir its chats live under. */
export interface SearchLoginRoot {
  provider: ProviderKind;
  root: string;
}

/**
 * Account scoping for `search()` / `recentChats()`, applied inside the SQL
 * before `LIMIT` — filtering the top-N afterwards let N recent chats of one
 * account hide every chat of another.
 *
 * - `include`: only chats under one of `roots` (a non-default account's logins).
 * - `exclude`: every chat **not** under any of `roots` (the default account:
 *   the server's own dirs plus roots no account registers — the same
 *   "unknown owner is the default account" rule the UI applies).
 */
export interface SearchLoginRootFilter {
  mode: "include" | "exclude";
  roots: SearchLoginRoot[];
}

/**
 * The login-root filter that scopes search to `accountId`. Absent or unknown
 * ids mean no filter (undefined); the default account excludes every other
 * account's logins; any other account includes only its own.
 */
export function accountLoginRootFilter(
  accounts: readonly Account[],
  accountId: string | null | undefined,
): SearchLoginRootFilter | undefined {
  if (!accountId) return undefined;
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return undefined;
  const rootsOf = (entries: readonly Account[]): SearchLoginRoot[] => {
    const roots: SearchLoginRoot[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      for (const [provider, login] of Object.entries(entry.logins)) {
        if (!login?.configDir) continue;
        const root = normalizeConfigDir(login.configDir);
        const key = `${provider}:${root}`;
        if (seen.has(key)) continue;
        seen.add(key);
        roots.push({ provider: provider as ProviderKind, root });
      }
    }
    return roots;
  };
  if (account.id === DEFAULT_ACCOUNT_ID) {
    return { mode: "exclude", roots: rootsOf(accounts.filter((a) => a.id !== DEFAULT_ACCOUNT_ID)) };
  }
  return { mode: "include", roots: rootsOf([account]) };
}

/**
 * `(provider, login_root)` matching as a parameterized clause plus its bind
 * values, or `null` when the filter is a no-op (`exclude` with nothing to
 * exclude). An `include` with no roots matches nothing.
 */
function buildLoginRootFilterSql(
  filter: SearchLoginRootFilter | undefined,
): { sql: string; params: string[] } | null {
  if (!filter) return null;
  if (filter.roots.length === 0) {
    return filter.mode === "include" ? { sql: "0", params: [] } : null;
  }
  const pairs = filter.roots.map(() => "(s.provider = ? AND s.login_root = ?)").join(" OR ");
  const params = filter.roots.flatMap((r) => [r.provider, normalizeConfigDir(r.root)]);
  return { sql: filter.mode === "include" ? `(${pairs})` : `NOT (${pairs})`, params };
}

export interface SearchResult {
  instanceId: string;
  source: "session" | "managed";
  projectId: string | null;
  lastActivityAt: number;
  lastMessageAt: number | null;
  createdAt: number;
  title: string;
  summary: string | null;
  gitBranch: string | null;
  snippet: string | null;
  matchField: string | null;
  rank: number;
  /** True when the result came from the OR fallback (not all terms matched) */
  partial?: boolean;
  /**
   * `Account.id` the chat belongs to: managed rows from
   * `managed_sessions.account_id`, external rows resolved from the login root
   * their transcript lives under. Absent = the default account.
   */
  accountId?: string;
}

/** Strip all HTML tags except <mark> and </mark> from FTS5 snippet output */
export function sanitizeSnippet(html: string | null): string | null {
  if (!html) return null;
  // First, temporarily replace allowed <mark> tags with placeholders
  let s = html.replace(/<mark>/g, "\x00MARK_OPEN\x00").replace(/<\/mark>/g, "\x00MARK_CLOSE\x00");
  let stripped = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "<") {
      const closeIdx = s.indexOf(">", i + 1);
      const tagBody = closeIdx === -1 ? "" : s.slice(i + 1, closeIdx);
      if (closeIdx !== -1 && /^\/?[A-Za-z][^>]*$/.test(tagBody)) {
        i = closeIdx;
        continue;
      }
      stripped += "\x00LT\x00";
      continue;
    }
    if (ch === ">") {
      stripped += "\x00GT\x00";
      continue;
    }
    stripped += ch;
  }
  s = stripped;
  // Escape remaining HTML entities in the text content
  s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  s = s.replace(/\x00LT\x00/g, "&lt;").replace(/\x00GT\x00/g, "&gt;");
  // Restore allowed <mark> tags
  s = s.replace(/\x00MARK_OPEN\x00/g, "<mark>").replace(/\x00MARK_CLOSE\x00/g, "</mark>");
  return s;
}

/** A managed row persisted for an aside chat (`runtimePayload.aside`). */
function isAsideManagedRow(row: ManagedInstanceRow): boolean {
  const json = row.runtime_payload_json;
  if (!json || !json.includes('"aside"')) return false;
  try {
    const payload = JSON.parse(json) as { aside?: unknown };
    return !!payload.aside && typeof payload.aside === "object";
  } catch {
    return false;
  }
}

export class SessionDB {
  private db: DatabaseSync;
  private transactionDepth = 0;

  /** Set to true if the DB was corrupt and had to be recreated */
  needsRebuild = false;

  // Prepared statements
  private stmtUpsert!: StatementSync;
  private stmtGetBySessionId!: StatementSync;
  private stmtGetByInstanceId!: StatementSync;
  private stmtGetByJsonlPath!: StatementSync;
  private stmtGetAllActive!: StatementSync;
  private stmtGetAll!: StatementSync;
  private stmtGetAllIncludeArchived!: StatementSync;
  private stmtUpsertManaged!: StatementSync;
  private stmtGetManagedByInstanceId!: StatementSync;
  private stmtManagedConflict!: StatementSync;
  private stmtManagedDuplicateCandidates!: StatementSync;
  private checkManagedDuplicates = true;
  private stmtManagedKeys!: StatementSync;
  private stmtGetAllManagedActive!: StatementSync;
  private stmtGetByProjectId!: StatementSync;
  private stmtGetManagedByProjectId!: StatementSync;
  private stmtArchiveManaged!: StatementSync;
  private stmtArchive!: StatementSync;
  private stmtArchiveByInstanceId!: StatementSync;
  private stmtUnarchive!: StatementSync;
  private stmtUpdateStats!: StatementSync;
  private stmtUpdateLastActivity!: StatementSync;
  private stmtUpdateName!: StatementSync;
  private stmtSetPinned!: StatementSync;
  private stmtSetManagedPinned!: StatementSync;
  private stmtSetDone!: StatementSync;
  private stmtSetManagedDone!: StatementSync;
  private stmtGetJsonlPaths!: StatementSync;
  private stmtDeleteBySessionId!: StatementSync;
  private stmtDeleteByInstanceId!: StatementSync;
  private stmtDeleteManagedByInstanceId!: StatementSync;
  private stmtInsertSessionEvent!: StatementSync;
  private stmtGetSessionEvents!: StatementSync;
  private stmtDeleteSessionEvents!: StatementSync;
  private stmtUpdateSessionEventPayload!: StatementSync;
  private stmtUpdateAllowedTools!: StatementSync;
  private stmtUpdateWorkingDirectory!: StatementSync;
  private stmtUpdateSessionModel!: StatementSync;
  private stmtUpdatePreferredModel!: StatementSync;
  private stmtGetProjectStats!: StatementSync;
  private stmtGetGlobalStats!: StatementSync;
  private stmtUpsertProject!: StatementSync;
  private stmtGetProject!: StatementSync;
  private stmtGetProjectBySlug!: StatementSync;
  private stmtGetProjectByDir!: StatementSync;
  private stmtGetAllProjects!: StatementSync;
  private stmtDeleteProject!: StatementSync;
  private stmtAddRemovedProjectDir!: StatementSync;
  private stmtClearRemovedProjectDir!: StatementSync;
  private stmtGetRemovedProjectDirs!: StatementSync;
  private stmtUpdateProjectActivity!: StatementSync;
  private stmtUpdateSessionProjectId!: StatementSync;
  private stmtUpdateManagedSessionProjectId!: StatementSync;
  private stmtClearSessionProjectId!: StatementSync;
  private stmtClearManagedSessionProjectId!: StatementSync;
  private stmtGetDistinctSessionDirs!: StatementSync;
  private stmtGetProjectModelStats!: StatementSync;
  private stmtGetGlobalSettings!: StatementSync;
  private stmtUpdateGlobalSettings!: StatementSync;
  private stmtSearchProject!: StatementSync;
  private stmtSearchGlobal!: StatementSync;
  private stmtRecentChatsProject!: StatementSync;
  private stmtRecentChatsGlobal!: StatementSync;
  private stmtDeleteSearchDoc!: StatementSync;
  private stmtGetSearchDocRowids!: StatementSync;
  private stmtDeleteSearchDocRowids!: StatementSync;
  private stmtInsertSearchDocRowid!: StatementSync;
  private stmtInsertSearchDoc!: StatementSync;
  private stmtUpsertSearchContent!: StatementSync;
  private stmtGetSearchContent!: StatementSync;
  private stmtGetSearchContentSourceKey!: StatementSync;
  private stmtDeleteSearchContent!: StatementSync;
  private stmtInsertSpinOff!: StatementSync;
  private stmtGetSpinOff!: StatementSync;
  private stmtGetSpinOffsBySourceChat!: StatementSync;
  private stmtGetSpinOffsByTargetChat!: StatementSync;
  private stmtUpdateSpinOffStatus!: StatementSync;
  /** Account-filtered search/recent statements, prepared on first use per filter shape. */
  private filteredSearchStatements = new Map<string, StatementSync>();
  /**
   * The server's own dir per provider — the default account's logins — used
   * as the `login_root` of docs whose row carries no binding (a managed row
   * with null `config_dir`, or a transcript path the root can't be read from).
   */
  private defaultLoginRoots: DefaultLogins;

  constructor(dbPath: string, logger: Logger, options: { defaultLoginRoots?: DefaultLogins } = {}) {
    this.defaultLoginRoots = options.defaultLoginRoots ?? {};
    // Ensure the directory exists
    mkdirSync(dirname(dbPath), { recursive: true });

    try {
      this.db = this.openDatabase(dbPath);
    } catch {
      // Corrupted file — rename (with WAL/SHM cleanup) and retry
      logger.warn(`[SessionDB] Database corrupted, recreating: ${dbPath}`);
      try {
        this.relocateDatabase(dbPath, `${dbPath}.corrupt.${Date.now()}`);
      } catch {
        // ignore rename errors
      }
      this.db = this.openDatabase(dbPath);
      this.needsRebuild = true;
    }

    this.migrate();
    this.ensureIndexes();
    this.prepareStatements();
    this.markClosedSpaceChatsDone(logger);
  }

  /**
   * One-time data migration for the removed Spaces feature. Chats of a
   * completed/archived Space were "done" only through their Space's status;
   * stamp `done_at` on them so they don't reappear as active. Databases from
   * before the removal keep the `spaces` table and `space_id` columns dormant;
   * this is the only reader. Runs once: afterwards the closed statuses are
   * renamed (`migrated-completed` / `migrated-archived`), so a chat the user
   * later un-dones is never stamped again. A no-op on fresh databases (no
   * `spaces` table); never fails startup.
   */
  private markClosedSpaceChatsDone(logger: Logger): void {
    try {
      const hasColumn = (table: string, column: string) =>
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).some(
          (c) => c.name === column,
        );
      if (!hasColumn("spaces", "status")) return;
      const ids = new Set<string>();
      for (const table of ["sessions", "managed_sessions"]) {
        if (!hasColumn(table, "space_id")) continue;
        const rows = this.db
          .prepare(
            `SELECT instance_id FROM ${table} WHERE done_at IS NULL AND space_id IN ` +
              `(SELECT id FROM spaces WHERE status IN ('completed', 'archived'))`,
          )
          .all() as Array<{ instance_id: string }>;
        for (const row of rows) ids.add(row.instance_id);
      }
      if (ids.size > 0) {
        const updated = this.setDoneBulk([...ids], Date.now());
        logger.info(`[SessionDB] Marked ${updated.length} chat(s) of closed Spaces done`);
      }
      // The run-once marker: closed statuses no longer match the query above.
      this.db
        .prepare(
          "UPDATE spaces SET status = 'migrated-' || status WHERE status IN ('completed', 'archived')",
        )
        .run();
    } catch (err) {
      logger.warn(`[SessionDB] Closed-Space done migration skipped: ${err}`);
    }
  }

  /** Rename the DB file and remove its orphaned WAL/SHM sidecar files. */
  private relocateDatabase(fromPath: string, toPath: string): void {
    renameSync(fromPath, toPath);
    for (const suffix of ["-wal", "-shm"]) {
      try {
        unlinkSync(fromPath + suffix);
      } catch {
        // sidecar may not exist
      }
    }
  }

  private openDatabase(path: string): DatabaseSync {
    const db = new DatabaseSync(path, {
      timeout: 3000,
      readBigInts: false,
      allowBareNamedParameters: true,
      allowUnknownNamedParameters: true,
    });
    db.exec("PRAGMA journal_mode = WAL");
    return db;
  }

  private withTransaction<T>(fn: () => T): T {
    const savepoint = `relay_tx_${this.transactionDepth++}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore rollback failures so the original error wins.
      }
      try {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore cleanup failures so the original error wins.
      }
      throw error;
    } finally {
      this.transactionDepth = Math.max(0, this.transactionDepth - 1);
    }
  }

  private configureStatement(stmt: StatementSync): StatementSync {
    stmt.setAllowBareNamedParameters(true);
    stmt.setAllowUnknownNamedParameters(true);
    return stmt;
  }

  private ensureIndexes(): void {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_managed_sessions_provider_session_id ON managed_sessions(provider_session_id);
      CREATE INDEX IF NOT EXISTS idx_managed_sessions_transcript_path ON managed_sessions(transcript_path);

      CREATE TABLE IF NOT EXISTS chat_reads (
        instance_id TEXT PRIMARY KEY,
        message_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_receipts (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved', 'accepted')),
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureSearchIndex();

    // Spin-off records stored in legacy `handoffs` table (added post-v20, uses
    // CREATE IF NOT EXISTS to avoid destructive schema-version bump).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        source_chat_id TEXT NOT NULL,
        source_chat_name TEXT,
        target_chat_id TEXT,
        target_chat_name TEXT,
        source_anchor_message_index INTEGER,
        packet_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_handoffs_source_chat_id ON handoffs(source_chat_id);
      CREATE INDEX IF NOT EXISTS idx_handoffs_target_chat_id ON handoffs(target_chat_id);
    `);

    // Relay-delegated tasks: source of truth for task state and wake delivery
    // (added without a schema-version bump, which would rebuild the DB).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS delegated_tasks (
        id TEXT PRIMARY KEY,
        parent_instance_id TEXT NOT NULL,
        child_instance_id TEXT NOT NULL,
        client_request_id TEXT,
        title TEXT NOT NULL,
        task TEXT NOT NULL,
        role TEXT,
        status TEXT NOT NULL,
        result TEXT,
        result_is_error INTEGER NOT NULL DEFAULT 0,
        status_detail TEXT,
        origin_tool_use_id TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER,
        delivered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS turn_baselines (
        instance_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stats_recounts (
        directory TEXT PRIMARY KEY,
        version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent ON delegated_tasks(parent_instance_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_child ON delegated_tasks(child_instance_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_tasks_request
        ON delegated_tasks(parent_instance_id, client_request_id)
        WHERE client_request_id IS NOT NULL;
    `);
    // When a task first ended; a running row that has one was reopened.
    const taskColumns = this.db.prepare("PRAGMA table_info(delegated_tasks)").all() as Array<{
      name?: string;
    }>;
    if (!taskColumns.some((column) => column.name === "first_ended_at")) {
      this.db.exec("ALTER TABLE delegated_tasks ADD COLUMN first_ended_at INTEGER");
    }
    // User-started tasks whose result is held for the user (Code Review).
    if (!taskColumns.some((column) => column.name === "held_for_user")) {
      this.db.exec(
        "ALTER TABLE delegated_tasks ADD COLUMN held_for_user INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!taskColumns.some((column) => column.name === "released_at")) {
      this.db.exec("ALTER TABLE delegated_tasks ADD COLUMN released_at INTEGER");
    }

    // Workstreams: long-lived chat groupings (added without a schema-version
    // bump). Membership is its own table so a chat could belong to several
    // later; one-per-chat is enforced in `setChatWorkstream`, not here.
    // Membership rows are never cascaded from the session tables: `sessions`
    // is a rebuildable index, and a rebuild must not drop a chat's workstream.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workstreams (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        folder_path TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstream_members (
        workstream_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        joined_at INTEGER NOT NULL,
        removed_at INTEGER,
        PRIMARY KEY (workstream_id, instance_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workstream_members_instance
        ON workstream_members(instance_id);
    `);

    // Artifacts: named, versioned documents Relay owns (added without a
    // schema-version bump). Every version is kept; the files live next to the
    // DB under artifacts/<id>/. Never cascaded from the session tables.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        workstream_id TEXT,
        instance_id TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        description TEXT,
        latest_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS artifact_versions (
        artifact_id TEXT NOT NULL,
        n INTEGER NOT NULL,
        instance_id TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        note TEXT,
        source_path TEXT,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (artifact_id, n)
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_account ON artifacts(account_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_instance ON artifacts(instance_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_workstream ON artifacts(workstream_id);
    `);

    // Automations & runs: scheduled workflows and one-shot follow-ups (added
    // without a schema-version bump). Never cascaded from the rebuildable
    // `sessions` table.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workstream_id TEXT,
        kind TEXT NOT NULL DEFAULT 'project',
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        schedule_preset_json TEXT,
        cron_expr TEXT,
        interval_ms INTEGER,
        run_at INTEGER,
        timezone TEXT NOT NULL,
        next_run_at INTEGER,
        provider TEXT,
        model TEXT,
        model_options_json TEXT,
        runtime_mode TEXT NOT NULL,
        authorized_mode_ceiling TEXT NOT NULL,
        checkout_path TEXT,
        target_instance_id TEXT,
        timeout_ms INTEGER NOT NULL,
        push_policy TEXT NOT NULL DEFAULT 'attention',
        enabled INTEGER NOT NULL DEFAULT 1,
        paused_reason TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        created_by_instance_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_run_at INTEGER,
        archived_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_automations_due
        ON automations(enabled, archived_at, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_automations_account
        ON automations(account_id, archived_at);
      CREATE INDEX IF NOT EXISTS idx_automations_project
        ON automations(project_id, archived_at);
      CREATE INDEX IF NOT EXISTS idx_automations_target_instance
        ON automations(target_instance_id);

      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        instance_id TEXT,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT,
        headline TEXT,
        artifact_id TEXT,
        surfaced_at INTEGER,
        config_snapshot_json TEXT,
        scheduled_for INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_scheduled_unique
        ON automation_runs(automation_id, scheduled_for)
        WHERE trigger != 'manual';
      CREATE INDEX IF NOT EXISTS idx_automation_runs_history
        ON automation_runs(automation_id, created_at DESC, id ASC);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_status
        ON automation_runs(status);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_instance
        ON automation_runs(instance_id);
    `);
  }

  // =========================================================================
  // Automations
  // =========================================================================

  insertAutomation(automation: Automation): void {
    this.db
      .prepare(
        `INSERT INTO automations (
          id, account_id, project_id, workstream_id, kind, name, prompt,
          schedule_kind, schedule_preset_json, cron_expr, interval_ms, run_at,
          timezone, next_run_at, provider, model, model_options_json,
          runtime_mode, authorized_mode_ceiling, checkout_path, target_instance_id,
          timeout_ms, push_policy, enabled, paused_reason, consecutive_failures,
          revision, created_by_instance_id, created_at, updated_at, last_run_at, archived_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )`,
      )
      .run(
        automation.id,
        automation.accountId,
        automation.projectId,
        automation.workstreamId ?? null,
        automation.kind,
        automation.name,
        automation.prompt,
        automation.scheduleKind,
        automation.schedulePreset ? JSON.stringify(automation.schedulePreset) : null,
        automation.cronExpr ?? null,
        automation.intervalMs ?? null,
        automation.runAt ?? null,
        automation.timezone,
        automation.nextRunAt ?? null,
        automation.provider ?? null,
        automation.model ?? null,
        automation.modelOptions ? JSON.stringify(automation.modelOptions) : null,
        automation.runtimeMode,
        automation.authorizedModeCeiling,
        automation.checkoutPath ?? null,
        automation.targetInstanceId ?? null,
        automation.timeoutMs,
        automation.pushPolicy,
        automation.enabled ? 1 : 0,
        automation.pausedReason ?? null,
        automation.consecutiveFailures,
        automation.revision,
        automation.createdByInstanceId ?? null,
        automation.createdAt,
        automation.updatedAt,
        automation.lastRunAt ?? null,
        automation.archivedAt ?? null,
      );
  }

  getAutomation(id: string, options?: { includeArchived?: boolean }): Automation | null {
    const where = options?.includeArchived ? "id = ?" : "id = ? AND archived_at IS NULL";
    const row = this.db.prepare(`SELECT * FROM automations WHERE ${where}`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToAutomation(row) : null;
  }

  listAutomations(filter?: {
    accountId?: string;
    projectId?: string;
    kind?: AutomationKind;
    includeArchived?: boolean;
  }): Automation[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (!filter?.includeArchived) {
      clauses.push("archived_at IS NULL");
    }
    if (filter?.accountId) {
      clauses.push("account_id = ?");
      params.push(filter.accountId);
    }
    if (filter?.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM automations ${where} ORDER BY enabled DESC, updated_at DESC, id ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToAutomation);
  }

  countActiveAutomations(accountId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM automations
         WHERE account_id = ? AND archived_at IS NULL AND enabled = 1`,
      )
      .get(accountId) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  countAgentCreatedAutomationsSince(instanceId: string, sinceMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM automations
         WHERE created_by_instance_id = ? AND created_at >= ?`,
      )
      .get(instanceId, sinceMs) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  listDueAutomations(nowMs: number): Automation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM automations
         WHERE enabled = 1 AND archived_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map(rowToAutomation);
  }

  updateAutomation(
    id: string,
    patch: {
      name?: string;
      prompt?: string;
      workstreamId?: string | null;
      scheduleKind?: AutomationScheduleKind;
      schedulePreset?: AutomationSchedulePreset | null;
      cronExpr?: string | null;
      intervalMs?: number | null;
      runAt?: number | null;
      timezone?: string;
      nextRunAt?: number | null;
      provider?: ProviderKind | null;
      model?: string | null;
      modelOptions?: ProviderModelOptions | null;
      runtimeMode?: ProviderRuntimeMode;
      authorizedModeCeiling?: ProviderRuntimeMode;
      checkoutPath?: string | null;
      timeoutMs?: number;
      pushPolicy?: AutomationPushPolicy;
      enabled?: boolean;
      pausedReason?: string | null;
      consecutiveFailures?: number;
      lastRunAt?: number | null;
      archivedAt?: number | null;
    },
    nowMs: number,
  ): Automation | null {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    const set = (col: string, val: SQLInputValue) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };
    if (patch.name !== undefined) set("name", patch.name);
    if (patch.prompt !== undefined) set("prompt", patch.prompt);
    if (patch.workstreamId !== undefined) set("workstream_id", patch.workstreamId);
    if (patch.scheduleKind !== undefined) set("schedule_kind", patch.scheduleKind);
    if (patch.schedulePreset !== undefined) {
      set(
        "schedule_preset_json",
        patch.schedulePreset ? JSON.stringify(patch.schedulePreset) : null,
      );
    }
    if (patch.cronExpr !== undefined) set("cron_expr", patch.cronExpr);
    if (patch.intervalMs !== undefined) set("interval_ms", patch.intervalMs);
    if (patch.runAt !== undefined) set("run_at", patch.runAt);
    if (patch.timezone !== undefined) set("timezone", patch.timezone);
    if (patch.nextRunAt !== undefined) set("next_run_at", patch.nextRunAt);
    if (patch.provider !== undefined) set("provider", patch.provider);
    if (patch.model !== undefined) set("model", patch.model);
    if (patch.modelOptions !== undefined) {
      set("model_options_json", patch.modelOptions ? JSON.stringify(patch.modelOptions) : null);
    }
    if (patch.runtimeMode !== undefined) set("runtime_mode", patch.runtimeMode);
    if (patch.authorizedModeCeiling !== undefined) {
      set("authorized_mode_ceiling", patch.authorizedModeCeiling);
    }
    if (patch.checkoutPath !== undefined) set("checkout_path", patch.checkoutPath);
    if (patch.timeoutMs !== undefined) set("timeout_ms", patch.timeoutMs);
    if (patch.pushPolicy !== undefined) set("push_policy", patch.pushPolicy);
    if (patch.enabled !== undefined) set("enabled", patch.enabled ? 1 : 0);
    if (patch.pausedReason !== undefined) set("paused_reason", patch.pausedReason);
    if (patch.consecutiveFailures !== undefined) {
      set("consecutive_failures", patch.consecutiveFailures);
    }
    if (patch.lastRunAt !== undefined) set("last_run_at", patch.lastRunAt);
    if (patch.archivedAt !== undefined) set("archived_at", patch.archivedAt);
    if (sets.length === 0) return this.getAutomation(id, { includeArchived: true });
    sets.push("revision = revision + 1", "updated_at = ?");
    params.push(nowMs, id);
    const info = this.db
      .prepare(`UPDATE automations SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    if (info.changes === 0) return null;
    return this.getAutomation(id, { includeArchived: true });
  }

  archiveAutomation(id: string, nowMs: number): boolean {
    const info = this.db
      .prepare(
        `UPDATE automations
         SET archived_at = ?, enabled = 0, next_run_at = NULL, revision = revision + 1, updated_at = ?
         WHERE id = ? AND archived_at IS NULL`,
      )
      .run(nowMs, nowMs, id);
    return info.changes > 0;
  }

  pauseAutomationsForProject(projectId: string, reason: string, nowMs: number): number {
    const info = this.db
      .prepare(
        `UPDATE automations
         SET enabled = 0, paused_reason = ?, next_run_at = NULL, revision = revision + 1, updated_at = ?
         WHERE project_id = ? AND archived_at IS NULL AND enabled = 1`,
      )
      .run(reason, nowMs, projectId);
    return Number(info.changes);
  }

  pauseAutomationsForTargetInstance(instanceId: string, reason: string, nowMs: number): number {
    const info = this.db
      .prepare(
        `UPDATE automations
         SET enabled = 0, paused_reason = ?, next_run_at = NULL, revision = revision + 1, updated_at = ?
         WHERE target_instance_id = ? AND archived_at IS NULL AND enabled = 1`,
      )
      .run(reason, nowMs, instanceId);
    return Number(info.changes);
  }

  /**
   * Cancel queued, never-dispatched scheduled runs for an automation (called
   * when an automation is explicitly paused so queued capacity-waiting work
   * cannot fire afterward). Manual runs are unaffected.
   */
  cancelQueuedScheduledRunsForAutomation(
    automationId: string,
    nowMs: number,
    reason: string,
  ): number {
    const info = this.db
      .prepare(
        `UPDATE automation_runs
         SET status = 'cancelled', ended_at = ?, error = ?
         WHERE automation_id = ?
           AND status = 'queued'
           AND instance_id IS NULL
           AND trigger != 'manual'`,
      )
      .run(nowMs, reason, automationId);
    return Number(info.changes);
  }

  /**
   * Atomically claim a queued, never-dispatched run for execution.
   * Returns true only when this caller transitioned the row from `queued` to `running`.
   */
  claimQueuedRunForDispatch(
    runId: string,
    params: { startedAt: number; instanceId?: string | null; surfacedAt?: number | null },
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE automation_runs
         SET status = 'running',
             started_at = ?,
             instance_id = COALESCE(?, instance_id),
             surfaced_at = COALESCE(?, surfaced_at)
         WHERE id = ? AND status = 'queued' AND instance_id IS NULL`,
      )
      .run(params.startedAt, params.instanceId ?? null, params.surfacedAt ?? null, runId);
    return Number(info.changes) === 1;
  }

  /**
   * Atomically claim a scheduled occurrence and advance `next_run_at` in one
   * transaction. Returns false if the automation is no longer due or the
   * `(automation_id, scheduled_for)` occurrence was already claimed.
   */
  claimScheduledAutomationRun(params: {
    automationId: string;
    expectedNextRunAt: number;
    nextRunAt: number | null;
    disableAfterClaim?: boolean;
    run: AutomationRun;
    nowMs: number;
  }): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare(`SELECT enabled, archived_at, next_run_at FROM automations WHERE id = ?`)
        .get(params.automationId) as
        | { enabled: number; archived_at: number | null; next_run_at: number | null }
        | undefined;
      if (
        !current ||
        !current.enabled ||
        current.archived_at !== null ||
        current.next_run_at !== params.expectedNextRunAt
      ) {
        this.db.exec("ROLLBACK");
        return false;
      }

      const insertInfo = this.db
        .prepare(
          `INSERT OR IGNORE INTO automation_runs (
            id, automation_id, instance_id, trigger, status, outcome, headline,
            artifact_id, surfaced_at, config_snapshot_json, scheduled_for,
            started_at, ended_at, error, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.run.id,
          params.run.automationId,
          params.run.instanceId ?? null,
          params.run.trigger,
          params.run.status,
          params.run.outcome ?? null,
          params.run.headline ?? null,
          params.run.artifactId ?? null,
          params.run.surfacedAt ?? null,
          params.run.configSnapshot ? JSON.stringify(params.run.configSnapshot) : null,
          params.run.scheduledFor,
          params.run.startedAt ?? null,
          params.run.endedAt ?? null,
          params.run.error ?? null,
          params.run.createdAt,
        );

      if (insertInfo.changes === 0) {
        // Occurrence already claimed; still advance next_run_at so the loop doesn't spin.
        this.db
          .prepare(
            `UPDATE automations
             SET next_run_at = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            params.nextRunAt,
            params.disableAfterClaim ? 1 : 0,
            params.nowMs,
            params.automationId,
          );
        this.db.exec("COMMIT");
        return false;
      }

      this.db
        .prepare(
          `UPDATE automations
           SET next_run_at = ?,
               enabled = CASE WHEN ? THEN 0 ELSE enabled END,
               last_run_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.nextRunAt,
          params.disableAfterClaim ? 1 : 0,
          params.nowMs,
          params.nowMs,
          params.automationId,
        );

      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  insertAutomationRun(run: AutomationRun): void {
    this.db
      .prepare(
        `INSERT INTO automation_runs (
          id, automation_id, instance_id, trigger, status, outcome, headline,
          artifact_id, surfaced_at, config_snapshot_json, scheduled_for,
          started_at, ended_at, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.automationId,
        run.instanceId ?? null,
        run.trigger,
        run.status,
        run.outcome ?? null,
        run.headline ?? null,
        run.artifactId ?? null,
        run.surfacedAt ?? null,
        run.configSnapshot ? JSON.stringify(run.configSnapshot) : null,
        run.scheduledFor,
        run.startedAt ?? null,
        run.endedAt ?? null,
        run.error ?? null,
        run.createdAt,
      );
  }

  getAutomationRun(id: string): AutomationRun | null {
    const row = this.db.prepare(`SELECT * FROM automation_runs WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToAutomationRun(row) : null;
  }

  getAutomationRunByInstanceId(instanceId: string): AutomationRun | null {
    const row = this.db
      .prepare(
        `SELECT * FROM automation_runs
         WHERE instance_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(instanceId) as Record<string, unknown> | undefined;
    return row ? rowToAutomationRun(row) : null;
  }

  listAutomationRunsByInstanceIds(
    instanceIds: string[],
  ): Map<string, { run: AutomationRun; automationName?: string }> {
    const result = new Map<string, { run: AutomationRun; automationName?: string }>();
    if (instanceIds.length === 0) return result;
    const placeholders = instanceIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT r.*, a.name AS automation_name
         FROM automation_runs r
         LEFT JOIN automations a ON a.id = r.automation_id
         WHERE r.instance_id IN (${placeholders})
         ORDER BY r.created_at DESC`,
      )
      .all(...instanceIds) as Record<string, unknown>[];
    for (const row of rows) {
      const instanceId = typeof row.instance_id === "string" ? row.instance_id : null;
      if (!instanceId || result.has(instanceId)) continue;
      const run = rowToAutomationRun(row);
      const automationName =
        typeof row.automation_name === "string" && row.automation_name
          ? row.automation_name
          : undefined;
      result.set(instanceId, { run, automationName });
    }
    return result;
  }

  listAutomationRuns(
    automationId: string,
    options?: { limit?: number; offset?: number },
  ): { runs: AutomationRun[]; total: number } {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const offset = Math.max(0, options?.offset ?? 0);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM automation_runs WHERE automation_id = ?`)
      .get(automationId) as { count?: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_runs
         WHERE automation_id = ?
         ORDER BY created_at DESC, id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(automationId, limit, offset) as Record<string, unknown>[];
    return {
      runs: rows.map(rowToAutomationRun),
      total: Number(totalRow?.count ?? 0),
    };
  }

  listLatestAutomationRuns(automationIds: string[]): Map<string, AutomationRun> {
    const result = new Map<string, AutomationRun>();
    if (automationIds.length === 0) return result;
    const placeholders = automationIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT r.* FROM automation_runs r
         INNER JOIN (
           SELECT automation_id, MAX(created_at) AS max_created
           FROM automation_runs
           WHERE automation_id IN (${placeholders})
           GROUP BY automation_id
         ) latest ON latest.automation_id = r.automation_id AND latest.max_created = r.created_at
         ORDER BY r.id ASC`,
      )
      .all(...automationIds) as Record<string, unknown>[];
    for (const row of rows) {
      const run = rowToAutomationRun(row);
      if (!result.has(run.automationId)) result.set(run.automationId, run);
    }
    return result;
  }

  listActiveAutomationRuns(): AutomationRun[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_runs
         WHERE status IN ('queued', 'running')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map(rowToAutomationRun);
  }

  countScheduledRunsSince(accountId: string, sinceMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM automation_runs r
         INNER JOIN automations a ON a.id = r.automation_id
         WHERE a.account_id = ?
           AND a.kind = 'project'
           AND r.trigger != 'manual'
           AND r.status != 'skipped'
           AND r.created_at >= ?`,
      )
      .get(accountId, sinceMs) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  updateAutomationRun(
    id: string,
    patch: {
      instanceId?: string | null;
      status?: AutomationRunStatus;
      outcome?: AutomationRunOutcome | null;
      headline?: string | null;
      artifactId?: string | null;
      surfacedAt?: number | null;
      startedAt?: number | null;
      endedAt?: number | null;
      error?: string | null;
    },
  ): AutomationRun | null {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    const set = (col: string, val: SQLInputValue) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };
    if (patch.instanceId !== undefined) set("instance_id", patch.instanceId);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.outcome !== undefined) set("outcome", patch.outcome);
    if (patch.headline !== undefined) set("headline", patch.headline);
    if (patch.artifactId !== undefined) set("artifact_id", patch.artifactId);
    if (patch.surfacedAt !== undefined) set("surfaced_at", patch.surfacedAt);
    if (patch.startedAt !== undefined) set("started_at", patch.startedAt);
    if (patch.endedAt !== undefined) set("ended_at", patch.endedAt);
    if (patch.error !== undefined) set("error", patch.error);
    if (sets.length === 0) return this.getAutomationRun(id);
    params.push(id);
    const info = this.db
      .prepare(`UPDATE automation_runs SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    if (info.changes === 0) return null;
    return this.getAutomationRun(id);
  }

  /**
   * Conditional transition: updates the run row ONLY if its current status is in
   * `allowedStatuses`. Prevents late catch/cleanup handlers from overwriting an
   * already-finalized terminal status (such as `cancelled`).
   */
  updateAutomationRunIfStatus(
    id: string,
    allowedStatuses: AutomationRunStatus[],
    patch: {
      instanceId?: string | null;
      status?: AutomationRunStatus;
      outcome?: AutomationRunOutcome | null;
      headline?: string | null;
      artifactId?: string | null;
      surfacedAt?: number | null;
      startedAt?: number | null;
      endedAt?: number | null;
      error?: string | null;
    },
  ): boolean {
    if (allowedStatuses.length === 0) return false;
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    const set = (col: string, val: SQLInputValue) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };
    if (patch.instanceId !== undefined) set("instance_id", patch.instanceId);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.outcome !== undefined) set("outcome", patch.outcome);
    if (patch.headline !== undefined) set("headline", patch.headline);
    if (patch.artifactId !== undefined) set("artifact_id", patch.artifactId);
    if (patch.surfacedAt !== undefined) set("surfaced_at", patch.surfacedAt);
    if (patch.startedAt !== undefined) set("started_at", patch.startedAt);
    if (patch.endedAt !== undefined) set("ended_at", patch.endedAt);
    if (patch.error !== undefined) set("error", patch.error);
    if (sets.length === 0) return false;
    const placeholders = allowedStatuses.map(() => "?").join(", ");
    params.push(id, ...allowedStatuses);
    const info = this.db
      .prepare(
        `UPDATE automation_runs SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(...params);
    return Number(info.changes) > 0;
  }

  nullAutomationRunInstanceId(instanceId: string): number {
    const info = this.db
      .prepare(`UPDATE automation_runs SET instance_id = NULL WHERE instance_id = ?`)
      .run(instanceId);
    return Number(info.changes);
  }

  /**
   * Quiet, unsurfaced completed runs whose Chats are eligible for retention
   * purge (older than `cutoffMs` OR beyond the latest `keepPerAutomation` per
   * automation). Callers must still skip chats with artifacts, pins, active
   * status, or human messages.
   */
  listPurgeableQuietRunChats(params: {
    cutoffMs: number;
    keepPerAutomation: number;
  }): Array<{ runId: string; automationId: string; instanceId: string }> {
    const rows = this.db
      .prepare(
        `WITH ranked AS (
           SELECT id, automation_id, instance_id, created_at,
                  ROW_NUMBER() OVER (PARTITION BY automation_id ORDER BY created_at DESC, id ASC) AS rn
           FROM automation_runs
           WHERE instance_id IS NOT NULL
             AND surfaced_at IS NULL
             AND status = 'completed'
             AND outcome = 'quiet'
             AND artifact_id IS NULL
         )
         SELECT id, automation_id, instance_id
         FROM ranked
         WHERE created_at < ? OR rn > ?
         ORDER BY created_at ASC`,
      )
      .all(params.cutoffMs, params.keepPerAutomation) as Array<{
      id: string;
      automation_id: string;
      instance_id: string;
    }>;
    return rows.map((row) => ({
      runId: row.id,
      automationId: row.automation_id,
      instanceId: row.instance_id,
    }));
  }

  pruneOldAutomationRuns(cutoffMs: number): number {
    const info = this.db
      .prepare(
        `DELETE FROM automation_runs
         WHERE created_at < ? AND status NOT IN ('queued', 'running')`,
      )
      .run(cutoffMs);
    return Number(info.changes);
  }

  // =========================================================================
  // Artifacts
  // =========================================================================

  getArtifact(id: string): ArtifactSummary | null {
    const row = this.db
      .prepare(`${ARTIFACT_SELECT} WHERE a.id = ? AND a.archived_at IS NULL`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToArtifact(row) : null;
  }

  /** Every artifact of an account, most recently updated first. */
  listArtifacts(accountId: string): ArtifactSummary[] {
    const rows = this.db
      .prepare(
        `${ARTIFACT_SELECT} WHERE a.account_id = ? AND a.archived_at IS NULL
         ORDER BY a.updated_at DESC, a.id ASC`,
      )
      .all(accountId) as Record<string, unknown>[];
    return rows.map(rowToArtifact);
  }

  /** Artifacts whose creating chat is one of `instanceIds` (any account). */
  listArtifactsByInstances(instanceIds: string[]): ArtifactSummary[] {
    if (instanceIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `${ARTIFACT_SELECT} WHERE a.instance_id IN (${instanceIds.map(() => "?").join(", ")})
         AND a.archived_at IS NULL ORDER BY a.updated_at DESC, a.id ASC`,
      )
      .all(...instanceIds) as Record<string, unknown>[];
    return rows.map(rowToArtifact);
  }

  listArtifactVersions(artifactId: string): ArtifactVersionInfo[] {
    const rows = this.db
      .prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY n ASC")
      .all(artifactId) as Record<string, unknown>[];
    return rows.map(rowToArtifactVersion);
  }

  /**
   * Record a new version, creating the artifact on version 1. Fails when
   * `version` isn't the next one (a concurrent writer got there first).
   */
  insertArtifactVersion(
    artifact: Omit<ArtifactSummary, "latestVersion" | "updatedBy">,
    version: ArtifactVersionInfo,
  ): void {
    this.withTransaction(() => {
      const current = this.db
        .prepare("SELECT latest_version FROM artifacts WHERE id = ?")
        .get(artifact.id) as { latest_version?: number } | undefined;
      const expected = (current?.latest_version ?? 0) + 1;
      if (version.n !== expected) {
        throw new Error(`Artifact ${artifact.id} is at version ${expected - 1}`);
      }
      if (!current) {
        this.db
          .prepare(
            `INSERT INTO artifacts (id, account_id, workstream_id, instance_id, title, kind,
               description, latest_version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            artifact.id,
            artifact.accountId,
            artifact.workstreamId ?? null,
            artifact.instanceId,
            artifact.title,
            artifact.kind,
            artifact.description ?? null,
            version.n,
            artifact.createdAt,
            artifact.updatedAt,
          );
      } else {
        this.db
          .prepare(
            `UPDATE artifacts SET title = ?, description = ?, latest_version = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            artifact.title,
            artifact.description ?? null,
            version.n,
            artifact.updatedAt,
            artifact.id,
          );
      }
      this.db
        .prepare(
          `INSERT INTO artifact_versions (artifact_id, n, instance_id, provider, model, note,
             source_path, bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifact.id,
          version.n,
          version.instanceId,
          version.provider ?? null,
          version.model ?? null,
          version.note ?? null,
          version.sourcePath ?? null,
          version.bytes,
          version.createdAt,
        );
    });
  }

  /** Move an artifact into a Workstream (or back to its chat with `null`). */
  setArtifactWorkstream(id: string, workstreamId: string | null): boolean {
    const result = this.db
      .prepare("UPDATE artifacts SET workstream_id = ? WHERE id = ?")
      .run(workstreamId, id);
    return Number(result.changes) > 0;
  }

  /** A chat joined a Workstream: its chat-scoped artifacts follow it there. */
  moveChatArtifactsToWorkstream(instanceIds: string[], workstreamId: string): number {
    if (instanceIds.length === 0) return 0;
    const result = this.db
      .prepare(
        `UPDATE artifacts SET workstream_id = ?
         WHERE workstream_id IS NULL AND instance_id IN (${instanceIds.map(() => "?").join(", ")})`,
      )
      .run(workstreamId, ...instanceIds);
    return Number(result.changes);
  }

  /** Delete artifacts and all their versions. */
  deleteArtifacts(ids: string[]): void {
    if (ids.length === 0) return;
    this.withTransaction(() => {
      const placeholders = ids.map(() => "?").join(", ");
      this.db
        .prepare(`DELETE FROM artifact_versions WHERE artifact_id IN (${placeholders})`)
        .run(...ids);
      this.db.prepare(`DELETE FROM artifacts WHERE id IN (${placeholders})`).run(...ids);
    });
  }

  listWorkstreams(accountId: string): Workstream[] {
    const rows = this.db
      .prepare("SELECT * FROM workstreams WHERE account_id = ? ORDER BY created_at ASC, id ASC")
      .all(accountId) as Record<string, unknown>[];
    return rows.map(rowToWorkstream);
  }

  getWorkstream(id: string): Workstream | null {
    const row = this.db.prepare("SELECT * FROM workstreams WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToWorkstream(row) : null;
  }

  insertWorkstream(workstream: Workstream): void {
    this.db
      .prepare(
        `INSERT INTO workstreams (id, account_id, name, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workstream.id,
        workstream.accountId,
        workstream.name,
        workstream.status,
        workstream.createdAt,
        workstream.updatedAt,
      );
  }

  updateWorkstream(
    id: string,
    patch: { name?: string; status?: WorkstreamStatus; folderPath?: string | null },
    now: number,
  ): Workstream | null {
    const current = this.getWorkstream(id);
    if (!current) return null;
    // `folderPath: null` unlinks; leaving it out keeps the current link.
    const folderPath =
      patch.folderPath === undefined ? (current.folderPath ?? null) : patch.folderPath;
    this.db
      .prepare(
        "UPDATE workstreams SET name = ?, status = ?, folder_path = ?, updated_at = ? WHERE id = ?",
      )
      .run(patch.name ?? current.name, patch.status ?? current.status, folderPath, now, id);
    return this.getWorkstream(id);
  }

  /** The Workstream a chat currently belongs to, if any. */
  getChatWorkstream(instanceId: string): Workstream | null {
    const row = this.db
      .prepare(
        `SELECT w.* FROM workstream_members m JOIN workstreams w ON w.id = m.workstream_id
         WHERE m.instance_id = ? AND m.removed_at IS NULL`,
      )
      .get(instanceId) as Record<string, unknown> | undefined;
    return row ? rowToWorkstream(row) : null;
  }

  /** Delete a workstream and its membership rows. Chats themselves are untouched. */
  deleteWorkstream(id: string): boolean {
    return this.withTransaction(() => {
      this.db.prepare("DELETE FROM workstream_members WHERE workstream_id = ?").run(id);
      const result = this.db.prepare("DELETE FROM workstreams WHERE id = ?").run(id);
      return Number(result.changes) > 0;
    });
  }

  /**
   * Put a chat in one workstream, or in none with `null`. A chat belongs to at
   * most one: its other memberships are marked removed (kept, so a later
   * automatic source never re-links a chat the user took out).
   */
  setChatWorkstream(
    instanceId: string,
    workstreamId: string | null,
    source: string,
    now: number,
  ): void {
    this.withTransaction(() => {
      this.db
        .prepare(
          `UPDATE workstream_members SET removed_at = ?
           WHERE instance_id = ? AND removed_at IS NULL AND workstream_id IS NOT ?`,
        )
        .run(now, instanceId, workstreamId);
      if (!workstreamId) return;
      this.db
        .prepare(
          `INSERT INTO workstream_members (workstream_id, instance_id, source, joined_at, removed_at)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(workstream_id, instance_id)
           DO UPDATE SET source = excluded.source, joined_at = excluded.joined_at, removed_at = NULL`,
        )
        .run(workstreamId, instanceId, source, now);
    });
  }

  /** Chat id → workstream id for every current member of the account's workstreams. */
  listWorkstreamMembers(accountId: string): Record<string, string> {
    const rows = this.db
      .prepare(
        `SELECT m.instance_id AS instance_id, m.workstream_id AS workstream_id
         FROM workstream_members m JOIN workstreams w ON w.id = m.workstream_id
         WHERE w.account_id = ? AND m.removed_at IS NULL`,
      )
      .all(accountId) as Array<{ instance_id: string; workstream_id: string }>;
    const members: Record<string, string> = {};
    for (const row of rows) members[row.instance_id] = row.workstream_id;
    return members;
  }

  insertDelegatedTask(task: DelegatedTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO delegated_tasks (id, parent_instance_id, child_instance_id, client_request_id,
           title, task, role, status, result, result_is_error, status_detail, origin_tool_use_id,
           created_at, ended_at, delivered_at, held_for_user)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.parentInstanceId,
        task.childInstanceId,
        task.clientRequestId ?? null,
        task.title,
        task.task,
        task.role ?? null,
        task.status,
        task.result ?? null,
        task.resultIsError ? 1 : 0,
        task.statusDetail ?? null,
        task.originToolUseId ?? null,
        task.createdAt,
        task.endedAt ?? null,
        task.deliveredAt ?? null,
        task.heldForUser ? 1 : 0,
      );
  }

  /** Record that the user sent a held result to the parent. */
  markDelegatedTaskReleased(id: string, releasedAt: number): boolean {
    const result = this.db
      .prepare("UPDATE delegated_tasks SET released_at = ? WHERE id = ?")
      .run(releasedAt, id);
    return Number(result.changes) > 0;
  }

  getDelegatedTask(id: string): DelegatedTaskRecord | null {
    const row = this.db.prepare("SELECT * FROM delegated_tasks WHERE id = ?").get(id);
    return row ? toDelegatedTask(row as unknown as DelegatedTaskRow) : null;
  }

  findDelegatedTaskByRequest(
    parentInstanceId: string,
    clientRequestId: string,
  ): DelegatedTaskRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM delegated_tasks WHERE parent_instance_id = ? AND client_request_id = ?",
      )
      .get(parentInstanceId, clientRequestId);
    return row ? toDelegatedTask(row as unknown as DelegatedTaskRow) : null;
  }

  findDelegatedTaskByChild(childInstanceId: string): DelegatedTaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM delegated_tasks WHERE child_instance_id = ?")
      .get(childInstanceId);
    return row ? toDelegatedTask(row as unknown as DelegatedTaskRow) : null;
  }

  listDelegatedTasksForParent(parentInstanceId: string): DelegatedTaskRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM delegated_tasks WHERE parent_instance_id = ? ORDER BY created_at ASC, id ASC",
        )
        .all(parentInstanceId) as unknown as DelegatedTaskRow[]
    ).map(toDelegatedTask);
  }

  /** Terminal tasks whose result has not been delivered (or dropped) yet. */
  listUndeliveredDelegatedTasks(): DelegatedTaskRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM delegated_tasks WHERE status != 'running' AND delivered_at IS NULL ORDER BY ended_at ASC",
        )
        .all() as unknown as DelegatedTaskRow[]
    ).map(toDelegatedTask);
  }

  listRunningDelegatedTasks(): DelegatedTaskRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM delegated_tasks WHERE status = 'running'")
        .all() as unknown as DelegatedTaskRow[]
    ).map(toDelegatedTask);
  }

  /** Move a running task to a terminal state. Returns false if it already ended. */
  finishDelegatedTask(
    id: string,
    patch: {
      status: Exclude<DelegatedTaskStatus, "running">;
      result?: string;
      resultIsError?: boolean;
      statusDetail?: string;
      endedAt: number;
      deliveredAt?: number;
    },
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE delegated_tasks SET status = ?, result = ?, result_is_error = ?, status_detail = ?,
             ended_at = ?, delivered_at = ?, first_ended_at = COALESCE(first_ended_at, ?)
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          patch.status,
          patch.result ?? null,
          patch.resultIsError ? 1 : 0,
          patch.statusDetail ?? null,
          patch.endedAt,
          patch.deliveredAt ?? null,
          patch.endedAt,
          id,
        ).changes > 0
    );
  }

  /**
   * Move a completed/failed task back to running (its child took a new turn).
   * The previous result stays until the next end replaces it. Cancelled tasks
   * never reopen, except held (user-started) ones: the user can stop a review
   * and continue it, and its result must follow. Returns false if nothing
   * changed.
   */
  reopenDelegatedTask(id: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE delegated_tasks SET status = 'running', result_is_error = 0, status_detail = NULL,
             ended_at = NULL, delivered_at = NULL
           WHERE id = ? AND (status IN ('completed', 'failed')
             OR (status = 'cancelled' AND held_for_user = 1))`,
        )
        .run(id).changes > 0
    );
  }

  /** Progress note on a running task (e.g. "Waiting for 2 delegated tasks"). */
  setDelegatedTaskDetail(id: string, detail: string | null): boolean {
    return (
      this.db
        .prepare(
          `UPDATE delegated_tasks SET status_detail = ?
           WHERE id = ? AND status = 'running' AND status_detail IS NOT ?`,
        )
        .run(detail, id, detail).changes > 0
    );
  }

  /** A running task (possibly reopened) is never delivered: its result isn't final. */
  markDelegatedTasksDelivered(ids: readonly string[], at: number): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE delegated_tasks SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL AND status != 'running'",
    );
    for (const id of ids) stmt.run(at, id);
  }

  /**
   * Mark specific ends delivered: `(id, endedAt)` as captured when a wake was
   * built. A task that reopened (and maybe ended again) since has another
   * `ended_at`, so its fresh result stays owed.
   */
  markDelegatedTaskEndsDelivered(
    ends: ReadonlyArray<{ id: string; endedAt?: number }>,
    at: number,
  ): void {
    const stmt = this.db.prepare(
      "UPDATE delegated_tasks SET delivered_at = ? WHERE id = ? AND ended_at = ? AND delivered_at IS NULL",
    );
    for (const end of ends) {
      if (end.endedAt !== undefined) stmt.run(at, end.id, end.endedAt);
    }
  }

  setDelegatedTaskOrigin(id: string, originToolUseId: string): void {
    this.db
      .prepare("UPDATE delegated_tasks SET origin_tool_use_id = ? WHERE id = ?")
      .run(originToolUseId, id);
  }

  /** Drop the tasks a deleted chat delegated (its children are deleted with it). */
  deleteDelegatedTasksForParent(parentInstanceId: string): void {
    this.db
      .prepare("DELETE FROM delegated_tasks WHERE parent_instance_id = ?")
      .run(parentInstanceId);
  }

  listChatReads(): Record<string, number> {
    const rows = this.db.prepare("SELECT instance_id, message_at FROM chat_reads").all();
    return Object.fromEntries(rows.map((row) => [row.instance_id, row.message_at]));
  }

  /** A reconnect can replay an older browser's entire read history. */
  advanceChatReads(reads: Record<string, number>): Record<string, number> {
    const upsert = this.db.prepare(`
      INSERT INTO chat_reads (instance_id, message_at) VALUES (?, ?)
      ON CONFLICT(instance_id) DO UPDATE SET message_at = excluded.message_at
      WHERE excluded.message_at > chat_reads.message_at
    `);
    return this.withTransaction(() => {
      const changed: Record<string, number> = {};
      for (const [id, at] of Object.entries(reads)) {
        if (upsert.run(id, at).changes) changed[id] = at;
      }
      return changed;
    });
  }

  /** Reserve before handing a message to a provider. A stale reservation means
   * delivery is uncertain, so clients must not retry it automatically. */
  reserveOutboxReceipt(id: string, instanceId: string): "new" | "reserved" | "accepted" {
    const inserted =
      this.db
        .prepare(
          "INSERT OR IGNORE INTO outbox_receipts (id, instance_id, state, created_at) VALUES (?, ?, 'reserved', ?)",
        )
        .run(id, instanceId, Date.now()).changes > 0;
    const row = this.db
      .prepare("SELECT instance_id, state FROM outbox_receipts WHERE id = ?")
      .get(id) as { instance_id: string; state: "reserved" | "accepted" };
    if (row.instance_id !== instanceId) throw new Error("Send ID belongs to another chat");
    return inserted ? "new" : row.state;
  }

  getOutboxReceipt(id: string): { instanceId: string; state: "reserved" | "accepted" } | null {
    const row = this.db
      .prepare("SELECT instance_id, state FROM outbox_receipts WHERE id = ?")
      .get(id) as { instance_id: string; state: "reserved" | "accepted" } | undefined;
    return row ? { instanceId: row.instance_id, state: row.state } : null;
  }

  acceptOutboxReceipt(id: string): void {
    this.db.prepare("UPDATE outbox_receipts SET state = 'accepted' WHERE id = ?").run(id);
  }

  releaseOutboxReceipt(id: string): void {
    this.db.prepare("DELETE FROM outbox_receipts WHERE id = ? AND state = 'reserved'").run(id);
  }

  private ensureSearchIndex(): void {
    // Drop the search_index if it's a legacy contentless table or is missing
    // the transcript_content column. The index is rebuilt on every startup,
    // so dropping it is safe.
    const info = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='search_index'")
      .get() as { sql: string } | undefined;
    // Any other column list (a missing column, or a removed one such as
    // space_id) would misalign the positional bm25 weights and snippet indexes.
    const missingSearchColumn = info && !info.sql.includes(buildSearchIndexSchemaSql());
    if (
      info?.sql?.includes("content=''") ||
      info?.sql?.includes('content=""') ||
      missingSearchColumn
    ) {
      this.db.exec("DROP TABLE IF EXISTS search_index");
      this.db.exec("DROP TABLE IF EXISTS search_index_docs");
    }
    const hasDocRowids = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_index_docs'")
      .get();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_content (
        instance_id TEXT PRIMARY KEY,
        transcript_text TEXT NOT NULL DEFAULT ''
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
${buildSearchIndexSchemaSql()},
        tokenize='unicode61'
      );

      -- instance → FTS rowid, so per-chat index updates delete by rowid
      CREATE TABLE IF NOT EXISTS search_index_docs (
        instance_id TEXT NOT NULL,
        source TEXT NOT NULL,
        doc_rowid INTEGER NOT NULL,
        PRIMARY KEY (instance_id, source)
      );
    `);
    const contentColumns = this.db.prepare("PRAGMA table_info(search_content)").all() as Array<{
      name?: string;
    }>;
    if (!contentColumns.some((column) => column.name === "source_key")) {
      this.db.exec("ALTER TABLE search_content ADD COLUMN source_key TEXT");
    }
    // Docs written before the rowid map existed could never be removed by
    // rowid; drop them (startup rebuilds the index anyway).
    if (!hasDocRowids) {
      this.db.exec("DELETE FROM search_index");
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER NOT NULL
      )
    `);

    const versionRow = this.db.prepare("SELECT version FROM schema_version LIMIT 1").get() as
      | { version: number }
      | undefined;

    const currentVersion = versionRow?.version ?? 0;

    if (currentVersion === 0) {
      // Fresh database — create everything
      this.createSchema();
      this.ensureGlobalSettingsColumns();
      this.ensureSuggestionsColumns();
      this.ensureRuntimeModeColumns();
      this.ensureProjectSlugColumn();
      this.ensureChatFlagColumns();
      this.ensureAccountProfileColumns();
      this.db.exec(`INSERT INTO schema_version (version) VALUES (${CURRENT_SCHEMA_VERSION})`);
      return;
    }

    if (currentVersion >= CURRENT_SCHEMA_VERSION) {
      // Current or newer can still have schema drift (e.g. interrupted/manual
      // migrations, branch switches, older dev checkouts). Keep lightweight
      // shape repairs idempotent and independent of schema_version.
      this.createSchema();
      this.ensureGlobalSettingsColumns();
      this.ensureSuggestionsColumns();
      this.ensureRuntimeModeColumns();
      this.ensureProjectSlugColumn();
      this.ensureChatFlagColumns();
      this.ensureAccountProfileColumns();
      return;
    }

    // Older version — run idempotent schema creation to add any new
    // tables/indexes, then bump the version. Data is preserved.
    this.createSchema();
    this.ensureGlobalSettingsColumns();
    this.ensureSuggestionsColumns();
    this.ensureRuntimeModeColumns();
    this.ensureChatFlagColumns();
    this.ensureAccountProfileColumns();
    this.db.exec(`UPDATE schema_version SET version = ${CURRENT_SCHEMA_VERSION}`);
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL UNIQUE,
        provider_name TEXT NOT NULL DEFAULT 'claude',
        name TEXT NOT NULL,
        working_directory TEXT NOT NULL,
        jsonl_path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        type TEXT NOT NULL DEFAULT 'external',
        archived INTEGER NOT NULL DEFAULT 0,
        custom_title INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        first_prompt TEXT,
        git_branch TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        allowed_tools TEXT NOT NULL DEFAULT '[]',
        worktree_path TEXT,
        original_directory TEXT,
        parent_session_id TEXT,
        preferred_model TEXT,
        reasoning_budget INTEGER,
        runtime_mode TEXT,
        last_message_text TEXT,
        last_message_from TEXT,
        last_message_at INTEGER,
        git_info_branch TEXT,
        git_info_is_worktree INTEGER,
        project_id TEXT,
        model TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_working_directory ON sessions(working_directory);
      CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived);
      CREATE INDEX IF NOT EXISTS idx_sessions_last_activity_at ON sessions(last_activity_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_jsonl_path ON sessions(jsonl_path);
      CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);

      CREATE TABLE IF NOT EXISTS managed_sessions (
        instance_id TEXT PRIMARY KEY,
        provider_name TEXT NOT NULL,
        provider_session_id TEXT,
        name TEXT NOT NULL,
        working_directory TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        custom_title INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        git_branch TEXT,
        worktree_path TEXT,
        original_directory TEXT,
        parent_session_id TEXT,
        preferred_model TEXT,
        reasoning_budget INTEGER,
        runtime_mode TEXT NOT NULL DEFAULT 'approval-required',
        resume_cursor_json TEXT,
        runtime_payload_json TEXT,
        transcript_path TEXT,
        last_message_text TEXT,
        last_message_from TEXT,
        last_message_at INTEGER,
        git_info_branch TEXT,
        git_info_is_worktree INTEGER,
        project_id TEXT,
        model TEXT,
        model_options_json TEXT,
        original_git_branch TEXT,
        config_dir TEXT,
        account_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_managed_sessions_provider ON managed_sessions(provider_name);
      CREATE INDEX IF NOT EXISTS idx_managed_sessions_archived ON managed_sessions(archived);
      CREATE INDEX IF NOT EXISTS idx_managed_sessions_working_directory ON managed_sessions(working_directory);
      CREATE INDEX IF NOT EXISTS idx_managed_sessions_project_id ON managed_sessions(project_id);

      CREATE TABLE IF NOT EXISTS session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        event TEXT NOT NULL,
        payload_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_session_events_instance_id ON session_events(instance_id);

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT,
        directory TEXT NOT NULL UNIQUE,
        repo_root TEXT,
        remote_url TEXT,
        target_branch TEXT,
        custom_instructions TEXT,
        default_provider TEXT,
        default_model TEXT,
        default_profile_id TEXT,
        account_ids_json TEXT,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER,
        suggestions_json TEXT
      );

      CREATE TABLE IF NOT EXISTS removed_projects (
        directory TEXT PRIMARY KEY,
        removed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS global_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        theme TEXT DEFAULT 'dark',
        default_open_target TEXT,
        default_provider TEXT,
        default_model TEXT,
        provider_defaults_json TEXT,
        custom_instructions TEXT,
        project_order_json TEXT,
        suggestions_json TEXT,
        max_processes INTEGER,
        sidebar_layout TEXT
      );

      INSERT OR IGNORE INTO global_settings (id) VALUES (1);
    `);
  }

  private ensureGlobalSettingsColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(global_settings)").all() as Array<{
      name?: string;
    }>;
    const columnNames = new Set(
      columns.map((column) => (typeof column.name === "string" ? column.name : "")).filter(Boolean),
    );

    if (!columnNames.has("project_order_json")) {
      this.db.exec("ALTER TABLE global_settings ADD COLUMN project_order_json TEXT");
    }
    if (!columnNames.has("max_processes")) {
      this.db.exec("ALTER TABLE global_settings ADD COLUMN max_processes INTEGER");
    }
    if (!columnNames.has("sidebar_layout")) {
      this.db.exec("ALTER TABLE global_settings ADD COLUMN sidebar_layout TEXT");
    }
    if (!columnNames.has("provider_profiles_json")) {
      this.db.exec("ALTER TABLE global_settings ADD COLUMN provider_profiles_json TEXT");
    }
    if (!columnNames.has("accounts_json")) {
      this.db.exec("ALTER TABLE global_settings ADD COLUMN accounts_json TEXT");
    }
  }

  /**
   * Account-profile columns: `projects.default_profile_id` and
   * `managed_sessions.config_dir`. Idempotent ALTERs, no schema-version bump.
   */
  private ensureAccountProfileColumns(): void {
    const has = (table: string, column: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).some(
        (c) => c.name === column,
      );
    if (!has("projects", "default_profile_id")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN default_profile_id TEXT");
    }
    if (!has("projects", "account_ids_json")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN account_ids_json TEXT");
    }
    if (!has("managed_sessions", "config_dir")) {
      this.db.exec("ALTER TABLE managed_sessions ADD COLUMN config_dir TEXT");
    }
    if (!has("managed_sessions", "account_id")) {
      this.db.exec("ALTER TABLE managed_sessions ADD COLUMN account_id TEXT");
    }
  }

  /**
   * Migration for schema v24: collapse `skip_permissions` (and any legacy plan-mode
   * signal stored on managed_sessions.runtime_mode) into a single `runtime_mode`
   * column on both sessions and managed_sessions. Idempotent — safe to run on
   * fresh and migrated databases alike.
   */
  private ensureRuntimeModeColumns(): void {
    const tableHasColumn = (table: string, column: string): boolean => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name?: string;
      }>;
      return columns.some((c) => c.name === column);
    };

    // sessions: add runtime_mode if missing, backfill from skip_permissions, drop skip_permissions
    if (!tableHasColumn("sessions", "runtime_mode")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN runtime_mode TEXT");
    }
    if (tableHasColumn("sessions", "skip_permissions")) {
      this.db.exec(
        "UPDATE sessions SET runtime_mode = 'full-access' WHERE runtime_mode IS NULL AND skip_permissions = 1",
      );
      this.db.exec("ALTER TABLE sessions DROP COLUMN skip_permissions");
    }

    // managed_sessions: runtime_mode already exists from v23, but the column was
    // populated alongside skip_permissions. Backfill any rows where runtime_mode
    // is empty/default but skip_permissions indicates full-access, then drop the
    // legacy column.
    if (!tableHasColumn("managed_sessions", "runtime_mode")) {
      this.db.exec(
        "ALTER TABLE managed_sessions ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'approval-required'",
      );
    }
    if (tableHasColumn("managed_sessions", "skip_permissions")) {
      // Where runtime_mode wasn't explicitly set (still at default) but
      // skip_permissions was on, prefer the user-meaningful full-access value.
      this.db.exec(
        "UPDATE managed_sessions SET runtime_mode = 'full-access' WHERE runtime_mode = 'approval-required' AND skip_permissions = 1",
      );
      this.db.exec("ALTER TABLE managed_sessions DROP COLUMN skip_permissions");
    }
  }

  /**
   * Migration for schema v25: add `slug` column to projects for human-readable URLs.
   * Backfill happens later in ProjectManager once it can compute basenames + handle collisions.
   * Idempotent.
   */
  private ensureProjectSlugColumn(): void {
    const columns = this.db.prepare("PRAGMA table_info(projects)").all() as Array<{
      name?: string;
    }>;
    const has = columns.some((c) => c.name === "slug");
    if (!has) {
      this.db.exec("ALTER TABLE projects ADD COLUMN slug TEXT");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_slug ON projects(slug) WHERE slug IS NOT NULL",
    );
  }

  /**
   * Add the per-chat user flags (`pinned`, `done_at`) to both session tables.
   * Idempotent — safe to run on fresh and migrated databases alike.
   */
  private ensureChatFlagColumns(): void {
    const ensureFor = (table: "sessions" | "managed_sessions") => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name?: string;
      }>;
      const names = new Set(columns.map((c) => c.name));
      if (!names.has("pinned")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
      }
      if (!names.has("done_at")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN done_at INTEGER`);
      }
    };
    ensureFor("sessions");
    ensureFor("managed_sessions");
  }

  private ensureSuggestionsColumns(): void {
    const ensureFor = (table: "global_settings" | "projects") => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name?: string;
      }>;
      const names = new Set(
        columns
          .map((column) => (typeof column.name === "string" ? column.name : ""))
          .filter(Boolean),
      );
      // Legacy (pre-release) column rename: space_actions_json -> suggestions_json.
      if (names.has("space_actions_json") && !names.has("suggestions_json")) {
        this.db.exec(`ALTER TABLE ${table} RENAME COLUMN space_actions_json TO suggestions_json`);
        return;
      }
      if (!names.has("suggestions_json")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN suggestions_json TEXT`);
      }
    };
    ensureFor("global_settings");
    ensureFor("projects");
  }

  private prepareStatements(): void {
    this.stmtUpsert = this.configureStatement(
      this.db.prepare(`
      INSERT INTO sessions (
        session_id, instance_id, provider_name, name, working_directory, jsonl_path,
        created_at, last_activity_at, type, archived, custom_title, pinned, done_at,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        summary, first_prompt, git_branch, message_count, allowed_tools,
        worktree_path, original_directory, parent_session_id, preferred_model, reasoning_budget, runtime_mode,
        last_message_text, last_message_from, last_message_at,
        git_info_branch, git_info_is_worktree, project_id, model
      ) VALUES (
        @session_id, @instance_id, @provider_name, @name, @working_directory, @jsonl_path,
        @created_at, @last_activity_at, @type, @archived, @custom_title, @pinned, @done_at,
        @input_tokens, @output_tokens, @cache_creation_tokens, @cache_read_tokens,
        @summary, @first_prompt, @git_branch, @message_count, @allowed_tools,
        @worktree_path, @original_directory, @parent_session_id, @preferred_model, @reasoning_budget, @runtime_mode,
        @last_message_text, @last_message_from, @last_message_at,
        @git_info_branch, @git_info_is_worktree, @project_id, @model
      )
      ON CONFLICT(session_id) DO UPDATE SET
        instance_id = excluded.instance_id,
        provider_name = excluded.provider_name,
        name = excluded.name,
        working_directory = excluded.working_directory,
        jsonl_path = excluded.jsonl_path,
        last_activity_at = excluded.last_activity_at,
        type = excluded.type,
        archived = excluded.archived,
        custom_title = excluded.custom_title,
        -- pinned / done_at intentionally omitted: only setPinned() and
        -- setDone() mutate them, so upserts from stale info snapshots
        -- can't clobber a pin or a done marker
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        summary = excluded.summary,
        first_prompt = excluded.first_prompt,
        git_branch = excluded.git_branch,
        message_count = excluded.message_count,
        allowed_tools = excluded.allowed_tools,
        worktree_path = excluded.worktree_path,
        original_directory = excluded.original_directory,
        parent_session_id = excluded.parent_session_id,
        preferred_model = excluded.preferred_model,
        reasoning_budget = excluded.reasoning_budget,
        runtime_mode = excluded.runtime_mode,
        last_message_text = excluded.last_message_text,
        last_message_from = excluded.last_message_from,
        last_message_at = excluded.last_message_at,
        git_info_branch = excluded.git_info_branch,
        git_info_is_worktree = excluded.git_info_is_worktree,
        project_id = excluded.project_id,
        model = excluded.model
    `),
    );

    this.stmtUpsertManaged = this.configureStatement(
      this.db.prepare(`
      INSERT INTO managed_sessions (
        instance_id, provider_name, provider_session_id, name, working_directory,
        created_at, last_activity_at, archived, custom_title, pinned, done_at,
        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
        git_branch, worktree_path, original_directory, parent_session_id,
        preferred_model, reasoning_budget, runtime_mode,
        resume_cursor_json, runtime_payload_json, transcript_path,
        last_message_text, last_message_from, last_message_at,
        git_info_branch, git_info_is_worktree, project_id, model,
        model_options_json, original_git_branch, config_dir, account_id
      ) VALUES (
        @instance_id, @provider_name, @provider_session_id, @name, @working_directory,
        @created_at, @last_activity_at, @archived, @custom_title, @pinned, @done_at,
        @input_tokens, @output_tokens, @cache_creation_tokens, @cache_read_tokens,
        @git_branch, @worktree_path, @original_directory, @parent_session_id,
        @preferred_model, @reasoning_budget, @runtime_mode,
        @resume_cursor_json, @runtime_payload_json, @transcript_path,
        @last_message_text, @last_message_from, @last_message_at,
        @git_info_branch, @git_info_is_worktree, @project_id, @model,
        @model_options_json, @original_git_branch, @config_dir, @account_id
      )
      ON CONFLICT(instance_id) DO UPDATE SET
        provider_name = excluded.provider_name,
        provider_session_id = excluded.provider_session_id,
        name = excluded.name,
        working_directory = excluded.working_directory,
        last_activity_at = excluded.last_activity_at,
        archived = excluded.archived,
        custom_title = excluded.custom_title,
        -- pinned / done_at intentionally omitted: only setPinned() and
        -- setDone() mutate them, so upserts from stale info snapshots
        -- can't clobber a pin or a done marker
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        git_branch = excluded.git_branch,
        worktree_path = excluded.worktree_path,
        original_directory = excluded.original_directory,
        parent_session_id = excluded.parent_session_id,
        preferred_model = excluded.preferred_model,
        reasoning_budget = excluded.reasoning_budget,
        runtime_mode = excluded.runtime_mode,
        resume_cursor_json = excluded.resume_cursor_json,
        runtime_payload_json = excluded.runtime_payload_json,
        transcript_path = excluded.transcript_path,
        last_message_text = excluded.last_message_text,
        last_message_from = excluded.last_message_from,
        last_message_at = excluded.last_message_at,
        git_info_branch = excluded.git_info_branch,
        git_info_is_worktree = excluded.git_info_is_worktree,
        project_id = excluded.project_id,
        model = excluded.model,
        model_options_json = excluded.model_options_json,
        original_git_branch = excluded.original_git_branch,
        config_dir = excluded.config_dir,
        account_id = excluded.account_id
    `),
    );

    this.stmtGetBySessionId = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions WHERE session_id = ?"),
    );

    this.stmtGetByInstanceId = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions WHERE instance_id = ?"),
    );

    this.stmtGetManagedByInstanceId = this.configureStatement(
      this.db.prepare("SELECT * FROM managed_sessions WHERE instance_id = ?"),
    );

    this.stmtGetByJsonlPath = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions WHERE jsonl_path = ?"),
    );

    this.stmtGetAllActive = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions WHERE archived = 0 ORDER BY last_activity_at DESC"),
    );

    this.stmtGetAll = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions WHERE archived = 0 ORDER BY last_activity_at DESC"),
    );

    this.stmtGetAllIncludeArchived = this.configureStatement(
      this.db.prepare("SELECT * FROM sessions ORDER BY last_activity_at DESC"),
    );

    // Without statistics SQLite can prefer the archived index for both
    // probes, scanning every active row twice on each managed save.
    this.stmtManagedConflict = this.db.prepare(`
      SELECT 1 FROM managed_sessions INDEXED BY idx_managed_sessions_provider_session_id
      WHERE provider_session_id = ? AND archived = 0 AND instance_id != ?
      UNION ALL
      SELECT 1 FROM managed_sessions INDEXED BY idx_managed_sessions_transcript_path
      WHERE transcript_path = ? AND archived = 0 AND instance_id != ?
      LIMIT 1
    `);
    this.stmtManagedDuplicateCandidates = this.db.prepare(`
      SELECT * FROM managed_sessions WHERE archived = 0 AND (
        provider_session_id IN (
          SELECT provider_session_id FROM managed_sessions
          WHERE archived = 0 AND provider_session_id != ''
          GROUP BY provider_session_id HAVING COUNT(*) > 1
        ) OR transcript_path IN (
          SELECT transcript_path FROM managed_sessions
          WHERE archived = 0 AND transcript_path != ''
          GROUP BY transcript_path HAVING COUNT(*) > 1
        )
      ) ORDER BY last_activity_at DESC
    `);
    this.stmtManagedKeys = this.configureStatement(
      this.db.prepare(
        "SELECT provider_session_id, transcript_path FROM managed_sessions WHERE archived = 0",
      ),
    );
    this.stmtGetAllManagedActive = this.configureStatement(
      this.db.prepare(
        "SELECT * FROM managed_sessions WHERE archived = 0 ORDER BY last_activity_at DESC",
      ),
    );

    this.stmtGetByProjectId = this.configureStatement(
      this.db.prepare(
        "SELECT * FROM sessions WHERE project_id = ? AND archived = 0 ORDER BY last_activity_at DESC",
      ),
    );

    this.stmtGetManagedByProjectId = this.configureStatement(
      this.db.prepare(
        "SELECT * FROM managed_sessions WHERE project_id = ? AND archived = 0 ORDER BY last_activity_at DESC",
      ),
    );

    this.stmtArchive = this.configureStatement(
      this.db.prepare("UPDATE sessions SET archived = 1 WHERE session_id = ?"),
    );

    this.stmtArchiveByInstanceId = this.configureStatement(
      this.db.prepare("UPDATE sessions SET archived = 1 WHERE instance_id = ?"),
    );

    this.stmtArchiveManaged = this.configureStatement(
      this.db.prepare("UPDATE managed_sessions SET archived = 1 WHERE instance_id = ?"),
    );

    this.stmtUnarchive = this.configureStatement(
      this.db.prepare("UPDATE sessions SET archived = 0 WHERE session_id = ?"),
    );

    this.stmtUpdateStats = this.db.prepare(`
      UPDATE sessions SET
        input_tokens = @input_tokens,
        output_tokens = @output_tokens,
        cache_creation_tokens = @cache_creation_tokens,
        cache_read_tokens = @cache_read_tokens
      WHERE session_id = @session_id
    `);

    this.stmtUpdateLastActivity = this.db.prepare(
      "UPDATE sessions SET last_activity_at = ? WHERE session_id = ? AND last_activity_at IS NOT ?",
    );

    this.stmtUpdateName = this.db.prepare(
      "UPDATE sessions SET name = ?, custom_title = ? WHERE session_id = ?",
    );

    this.stmtSetPinned = this.db.prepare("UPDATE sessions SET pinned = ? WHERE instance_id = ?");

    this.stmtSetManagedPinned = this.db.prepare(
      "UPDATE managed_sessions SET pinned = ? WHERE instance_id = ?",
    );

    this.stmtSetDone = this.db.prepare("UPDATE sessions SET done_at = ? WHERE instance_id = ?");

    this.stmtSetManagedDone = this.db.prepare(
      "UPDATE managed_sessions SET done_at = ? WHERE instance_id = ?",
    );

    this.stmtGetJsonlPaths = this.db.prepare("SELECT jsonl_path FROM sessions");

    this.stmtDeleteBySessionId = this.db.prepare("DELETE FROM sessions WHERE session_id = ?");

    this.stmtDeleteByInstanceId = this.db.prepare("DELETE FROM sessions WHERE instance_id = ?");

    this.stmtDeleteManagedByInstanceId = this.db.prepare(
      "DELETE FROM managed_sessions WHERE instance_id = ?",
    );

    this.stmtInsertSessionEvent = this.db.prepare(
      "INSERT INTO session_events (instance_id, timestamp, event, payload_json) VALUES (?, ?, ?, ?)",
    );

    this.stmtGetSessionEvents = this.db.prepare(
      "SELECT * FROM session_events WHERE instance_id = ? ORDER BY timestamp ASC, id ASC",
    );

    this.stmtDeleteSessionEvents = this.db.prepare(
      "DELETE FROM session_events WHERE instance_id = ?",
    );

    this.stmtUpdateSessionEventPayload = this.db.prepare(
      "UPDATE session_events SET payload_json = ? WHERE id = ?",
    );

    this.stmtUpdateAllowedTools = this.db.prepare(
      "UPDATE sessions SET allowed_tools = ? WHERE session_id = ?",
    );

    this.stmtUpdateWorkingDirectory = this.db.prepare(
      "UPDATE sessions SET working_directory = ? WHERE session_id = ?",
    );

    this.stmtUpdateSessionModel = this.db.prepare(
      "UPDATE sessions SET model = ? WHERE session_id = ?",
    );

    this.stmtUpdatePreferredModel = this.db.prepare(
      "UPDATE sessions SET preferred_model = ? WHERE session_id = ?",
    );

    this.stmtGetProjectStats = this.db.prepare(`
      SELECT
        COALESCE(SUM(session_count), 0) as session_count,
        COALESCE(SUM(input_tokens), 0) as input_tokens,
        COALESCE(SUM(output_tokens), 0) as output_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
        COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
      FROM (
        SELECT
          COUNT(*) as session_count,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
          COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
        FROM sessions
        WHERE archived = 0 AND type = 'external' AND working_directory = ?
        UNION ALL
        SELECT
          COUNT(*) as session_count,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
          COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
        FROM managed_sessions
        WHERE archived = 0 AND working_directory = ?
      )
    `);

    this.stmtGetGlobalStats = this.db.prepare(`
      SELECT
        COALESCE(SUM(session_count), 0) as session_count,
        COALESCE(SUM(input_tokens), 0) as input_tokens,
        COALESCE(SUM(output_tokens), 0) as output_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
        COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
      FROM (
        SELECT
          COUNT(*) as session_count,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
          COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
        FROM sessions
        WHERE archived = 0 AND type = 'external'
        UNION ALL
        SELECT
          COUNT(*) as session_count,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
          COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
        FROM managed_sessions
        WHERE archived = 0
      )
    `);

    // Project CRUD
    this.stmtUpsertProject = this.db.prepare(`
      INSERT INTO projects (id, name, slug, directory, repo_root, remote_url, target_branch, custom_instructions, default_provider, default_model, account_ids_json, created_at, last_activity_at, suggestions_json)
      VALUES (@id, @name, @slug, @directory, @repo_root, @remote_url, @target_branch, @custom_instructions, @default_provider, @default_model, @account_ids_json, @created_at, @last_activity_at, @suggestions_json)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        slug = excluded.slug,
        directory = excluded.directory,
        repo_root = excluded.repo_root,
        remote_url = excluded.remote_url,
        target_branch = excluded.target_branch,
        custom_instructions = excluded.custom_instructions,
        default_provider = excluded.default_provider,
        default_model = excluded.default_model,
        account_ids_json = excluded.account_ids_json,
        last_activity_at = excluded.last_activity_at,
        suggestions_json = excluded.suggestions_json
    `);
    this.stmtGetProject = this.db.prepare("SELECT * FROM projects WHERE id = ?");
    this.stmtGetProjectBySlug = this.db.prepare("SELECT * FROM projects WHERE slug = ?");
    this.stmtGetProjectByDir = this.db.prepare("SELECT * FROM projects WHERE directory = ?");
    this.stmtGetAllProjects = this.db.prepare(
      "SELECT * FROM projects ORDER BY last_activity_at DESC NULLS LAST, created_at DESC",
    );
    this.stmtDeleteProject = this.db.prepare("DELETE FROM projects WHERE id = ?");
    this.stmtAddRemovedProjectDir = this.db.prepare(
      "INSERT OR REPLACE INTO removed_projects (directory, removed_at) VALUES (?, ?)",
    );
    this.stmtClearRemovedProjectDir = this.db.prepare(
      "DELETE FROM removed_projects WHERE directory = ?",
    );
    this.stmtGetRemovedProjectDirs = this.db.prepare("SELECT directory FROM removed_projects");
    this.stmtUpdateProjectActivity = this.db.prepare(
      "UPDATE projects SET last_activity_at = ? WHERE id = ?",
    );
    this.stmtUpdateSessionProjectId = this.db.prepare(
      "UPDATE sessions SET project_id = ? WHERE working_directory = ?",
    );
    this.stmtUpdateManagedSessionProjectId = this.db.prepare(
      "UPDATE managed_sessions SET project_id = ? WHERE working_directory = ?",
    );
    this.stmtClearSessionProjectId = this.db.prepare(
      "UPDATE sessions SET project_id = NULL WHERE project_id = ?",
    );
    this.stmtClearManagedSessionProjectId = this.db.prepare(
      "UPDATE managed_sessions SET project_id = NULL WHERE project_id = ?",
    );
    this.stmtGetDistinctSessionDirs = this.db.prepare(`
      SELECT DISTINCT working_directory FROM (
        SELECT working_directory FROM sessions WHERE archived = 0
        UNION
        SELECT working_directory FROM managed_sessions WHERE archived = 0
      )
    `);
    this.stmtGetProjectModelStats = this.db.prepare(`
      SELECT
        model,
        provider_name,
        COALESCE(SUM(session_count), 0) as session_count,
        COALESCE(SUM(input_tokens), 0) as input_tokens,
        COALESCE(SUM(output_tokens), 0) as output_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) as cache_creation_tokens,
        COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
      FROM (
        SELECT model, provider_name, COUNT(*) as session_count,
          SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens,
          SUM(cache_creation_tokens) as cache_creation_tokens, SUM(cache_read_tokens) as cache_read_tokens
        FROM sessions WHERE archived = 0 AND working_directory = ? AND model IS NOT NULL
        GROUP BY model, provider_name
        UNION ALL
        SELECT model, provider_name, COUNT(*) as session_count,
          SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens,
          SUM(cache_creation_tokens) as cache_creation_tokens, SUM(cache_read_tokens) as cache_read_tokens
        FROM managed_sessions WHERE archived = 0 AND working_directory = ? AND model IS NOT NULL
        GROUP BY model, provider_name
      )
      GROUP BY model, provider_name
      ORDER BY (input_tokens + output_tokens) DESC
    `);

    // Spin-offs (legacy storage remains in the `handoffs` table)
    this.stmtInsertSpinOff = this.db.prepare(`
      INSERT INTO handoffs (id, source_chat_id, source_chat_name, target_chat_id, target_chat_name,
        source_anchor_message_index, packet_json, status, created_at, sent_at)
      VALUES (@id, @source_chat_id, @source_chat_name, @target_chat_id, @target_chat_name,
        @source_anchor_message_index, @packet_json, @status, @created_at, @sent_at)
    `);
    this.stmtGetSpinOff = this.db.prepare("SELECT * FROM handoffs WHERE id = ?");
    this.stmtGetSpinOffsBySourceChat = this.db.prepare(
      "SELECT * FROM handoffs WHERE source_chat_id = ? ORDER BY created_at DESC",
    );
    this.stmtGetSpinOffsByTargetChat = this.db.prepare(
      "SELECT * FROM handoffs WHERE target_chat_id = ? ORDER BY created_at DESC",
    );
    this.stmtUpdateSpinOffStatus = this.db.prepare(`
      UPDATE handoffs SET status = @status, target_chat_id = @target_chat_id,
        target_chat_name = @target_chat_name, sent_at = @sent_at
      WHERE id = @id
    `);

    // Global settings
    this.stmtGetGlobalSettings = this.db.prepare("SELECT * FROM global_settings WHERE id = 1");
    this.stmtUpdateGlobalSettings = this.db.prepare(`
      UPDATE global_settings SET
        theme = @theme,
        default_open_target = @default_open_target,
        default_provider = @default_provider,
        default_model = @default_model,
        provider_defaults_json = @provider_defaults_json,
        custom_instructions = @custom_instructions,
        project_order_json = @project_order_json,
        suggestions_json = @suggestions_json,
        max_processes = @max_processes,
        sidebar_layout = @sidebar_layout,
        provider_profiles_json = @provider_profiles_json,
        accounts_json = @accounts_json
      WHERE id = 1
    `);

    // Search statements
    //
    // Ranking: blend FTS5 bm25 relevance with recency.
    // FTS5 rank is negative (more negative = more relevant).
    // Recency boost: 1 / (1 + age_in_days / 30)  — half-life ~30 days.
    // Combined: rank * recency_boost (both negative and <1, so product is more negative for recent+relevant).
    // The combined score is computed inline and used directly for ORDER BY + LIMIT.

    this.stmtSearchProject = this.db.prepare(
      buildSearchStatementSql(
        "search_index MATCH ?\n        AND s.project_id = ?\n        AND s.archived = '0'",
      ),
    );

    this.stmtSearchGlobal = this.db.prepare(
      buildSearchStatementSql("search_index MATCH ?\n        AND s.archived = '0'", {
        projectBoost: true,
      }),
    );

    // Recent chats (empty-query search): plain recency scan of the index, no MATCH
    this.stmtRecentChatsProject = this.db.prepare(
      buildRecentChatsStatementSql("s.project_id = ? AND s.archived = '0'"),
    );

    this.stmtRecentChatsGlobal = this.db.prepare(buildRecentChatsStatementSql("s.archived = '0'"));

    this.stmtDeleteSearchDoc = this.db.prepare("DELETE FROM search_index WHERE rowid = ?");
    this.stmtGetSearchDocRowids = this.db.prepare(
      "SELECT doc_rowid FROM search_index_docs WHERE instance_id = ?",
    );
    this.stmtDeleteSearchDocRowids = this.db.prepare(
      "DELETE FROM search_index_docs WHERE instance_id = ?",
    );
    this.stmtInsertSearchDocRowid = this.db.prepare(
      "INSERT OR REPLACE INTO search_index_docs (instance_id, source, doc_rowid) VALUES (?, ?, ?)",
    );

    this.stmtInsertSearchDoc = this.db.prepare(`
      INSERT INTO search_index (
        instance_id, source, project_id,
        last_activity_at, last_message_at, created_at, archived, pinned,
        provider, login_root,
        title, summary, first_prompt, last_message_text, git_branch,
        transcript_content
      ) VALUES (
        @instance_id, @source, @project_id,
        @last_activity_at, @last_message_at, @created_at, @archived, @pinned,
        @provider, @login_root,
        @title, @summary, @first_prompt, @last_message_text, @git_branch,
        @transcript_content
      )
    `);

    this.stmtUpsertSearchContent = this.db.prepare(`
      INSERT OR REPLACE INTO search_content (instance_id, transcript_text, source_key)
      VALUES (?, ?, ?)
    `);

    this.stmtGetSearchContentSourceKey = this.db.prepare(
      "SELECT source_key FROM search_content WHERE instance_id = ?",
    );

    this.stmtGetSearchContent = this.db.prepare(
      "SELECT transcript_text FROM search_content WHERE instance_id = ?",
    );

    this.stmtDeleteSearchContent = this.db.prepare(
      "DELETE FROM search_content WHERE instance_id = ?",
    );

    for (const value of Object.values(this)) {
      if (
        value &&
        typeof value === "object" &&
        "setAllowUnknownNamedParameters" in value &&
        typeof value.setAllowUnknownNamedParameters === "function" &&
        "setAllowBareNamedParameters" in value &&
        typeof value.setAllowBareNamedParameters === "function"
      ) {
        value.setAllowBareNamedParameters(true);
        value.setAllowUnknownNamedParameters(true);
      }
    }
  }

  upsert(row: SessionRow): void {
    this.stmtUpsert.run(asBindParams(normalizeSessionRow(row)));
  }

  upsertMany(rows: SessionRow[]): void {
    this.withTransaction(() => {
      for (const row of rows) {
        this.stmtUpsert.run(asBindParams(normalizeSessionRow(row)));
      }
    });
  }

  getBySessionId(sessionId: string): SessionRow | undefined {
    return asRow(this.stmtGetBySessionId.get(sessionId) as Record<string, unknown>);
  }

  getByInstanceId(instanceId: string): SessionRow | undefined {
    return asRow(this.stmtGetByInstanceId.get(instanceId) as Record<string, unknown>);
  }

  getManagedByInstanceId(instanceId: string): ManagedInstanceRow | undefined {
    return asRow(this.stmtGetManagedByInstanceId.get(instanceId) as Record<string, unknown>);
  }

  getByJsonlPath(jsonlPath: string): SessionRow | undefined {
    return asRow(this.stmtGetByJsonlPath.get(jsonlPath) as Record<string, unknown>);
  }

  getAllActive(): SessionRow[] {
    return asRows(this.stmtGetAllActive.all() as Record<string, unknown>[]);
  }

  getAll(includeArchived = false): SessionRow[] {
    if (includeArchived) {
      return asRows(this.stmtGetAllIncludeArchived.all() as Record<string, unknown>[]);
    }
    return asRows(this.stmtGetAll.all() as Record<string, unknown>[]);
  }

  archive(sessionId: string): void {
    const row = this.getBySessionId(sessionId);
    this.stmtArchive.run(sessionId);
    if (row) this.syncSearchIndexForInstance(row.instance_id);
  }

  archiveByInstanceId(instanceId: string): void {
    this.stmtArchiveByInstanceId.run(instanceId);
    this.syncSearchIndexForInstance(instanceId);
  }

  upsertManaged(row: ManagedInstanceRow): void {
    this.stmtUpsertManaged.run(asBindParams(normalizeManagedInstanceRow(row)));
    // The bulk import invalidates separately. Once clean,
    // check just the written keys, including writes from stats backfill.
    if (!this.checkManagedDuplicates && !row.archived) {
      this.checkManagedDuplicates = !!this.stmtManagedConflict.get(
        row.provider_session_id || null,
        row.instance_id,
        row.transcript_path || null,
        row.instance_id,
      );
    }
  }

  getManagedDuplicateCandidates(): ManagedInstanceRow[] {
    if (!this.checkManagedDuplicates) return [];
    const rows = this.stmtManagedDuplicateCandidates.all();
    // Keep checking until a clean read, even if archiving failed partway.
    this.checkManagedDuplicates = rows.length > 0;
    return asRows(rows as Record<string, unknown>[]);
  }

  getManagedSessionKeys(): Pick<ManagedInstanceRow, "provider_session_id" | "transcript_path">[] {
    return asRows(this.stmtManagedKeys.all() as Record<string, unknown>[]);
  }

  getAllManagedActive(): ManagedInstanceRow[] {
    return asRows(this.stmtGetAllManagedActive.all() as Record<string, unknown>[]);
  }

  getByProjectId(projectId: string): SessionRow[] {
    return asRows(this.stmtGetByProjectId.all(projectId) as Record<string, unknown>[]);
  }

  getManagedByProjectId(projectId: string): ManagedInstanceRow[] {
    return asRows(this.stmtGetManagedByProjectId.all(projectId) as Record<string, unknown>[]);
  }

  archiveManaged(instanceId: string): void {
    this.stmtArchiveManaged.run(instanceId);
    this.syncSearchIndexForInstance(instanceId);
  }

  unarchive(sessionId: string): void {
    this.stmtUnarchive.run(sessionId);
    const row = this.getBySessionId(sessionId);
    if (row) this.syncSearchIndexForInstance(row.instance_id);
  }

  updateStats(
    sessionId: string,
    stats: {
      inputTokens: number;
      outputTokens: number;
      cacheCreationTokens: number;
      cacheReadTokens: number;
    },
  ): void {
    this.stmtUpdateStats.run({
      session_id: sessionId,
      input_tokens: stats.inputTokens,
      output_tokens: stats.outputTokens,
      cache_creation_tokens: stats.cacheCreationTokens,
      cache_read_tokens: stats.cacheReadTokens,
    } as SQLiteBindParams);
  }

  updateLastActivity(sessionId: string, timestamp: number): void {
    // Shutdown calls this for every chat; skip the search-doc rewrite (which
    // re-tokenizes the whole transcript) when the timestamp didn't move.
    const result = this.stmtUpdateLastActivity.run(timestamp, sessionId, timestamp);
    if (Number(result.changes) === 0) return;
    const row = this.getBySessionId(sessionId);
    if (row) this.syncSearchIndexForInstance(row.instance_id);
  }

  updateName(sessionId: string, name: string, customTitle: boolean): void {
    this.stmtUpdateName.run(name, customTitle ? 1 : 0, sessionId);
    const row = this.getBySessionId(sessionId);
    if (row) this.syncSearchIndexForInstance(row.instance_id);
  }

  /** Set the pinned flag on whichever session table(s) know this instance. */
  setPinned(instanceId: string, pinned: boolean): boolean {
    const value = pinned ? 1 : 0;
    const external = this.stmtSetPinned.run(value, instanceId);
    const managed = this.stmtSetManagedPinned.run(value, instanceId);
    const changed = Number(external.changes) > 0 || Number(managed.changes) > 0;
    // Keep the search index's pinned column fresh — recentChats() sorts pinned-first
    if (changed) this.syncSearchIndexForInstance(instanceId);
    return changed;
  }

  /**
   * Mark a chat done as of `doneAt`, or clear the marker with `null`.
   *
   * Stored as a timestamp rather than a boolean so "new activity revives a
   * done chat" is derived, not pushed: a chat reads as done only while its
   * recency is at or below `done_at`. There is no single choke point where
   * activity is recorded, so a push-based revive would leak.
   */
  setDone(instanceId: string, doneAt: number | null): boolean {
    const external = this.stmtSetDone.run(doneAt, instanceId);
    const managed = this.stmtSetManagedDone.run(doneAt, instanceId);
    return Number(external.changes) > 0 || Number(managed.changes) > 0;
  }

  /**
   * Mark many chats at once, stamping the same `doneAt` on all of them.
   * Returns the subset of ids the write actually reached.
   *
   * Callers pass explicit ids rather than a "older than X" predicate because
   * `last_activity_at` is only half of a chat's recency — the other half is the
   * last message in its transcript — so only the caller knows what is stale.
   */
  setDoneBulk(instanceIds: readonly string[], doneAt: number | null): string[] {
    if (instanceIds.length === 0) return [];
    return this.withTransaction(() => {
      const updated: string[] = [];
      for (const id of instanceIds) {
        if (this.setDone(id, doneAt)) updated.push(id);
      }
      return updated;
    });
  }

  updateProvider(sessionId: string, provider: string): void {
    this.db
      .prepare("UPDATE sessions SET provider_name = ? WHERE session_id = ?")
      .run(provider, sessionId);
  }

  updateAllowedTools(sessionId: string, tools: string[]): void {
    this.stmtUpdateAllowedTools.run(JSON.stringify(tools), sessionId);
  }

  getJsonlPaths(): Set<string> {
    const rows = asRows<{ jsonl_path: string }>(
      this.stmtGetJsonlPaths.all() as Record<string, unknown>[],
    );
    return new Set(rows.map((r) => r.jsonl_path));
  }

  updateWorkingDirectory(sessionId: string, workingDirectory: string): void {
    this.stmtUpdateWorkingDirectory.run(workingDirectory, sessionId);
    const row = this.getBySessionId(sessionId);
    if (row) this.syncSearchIndexForInstance(row.instance_id);
  }

  updateSessionModel(sessionId: string, model: string | null): void {
    this.stmtUpdateSessionModel.run(model, sessionId);
  }

  updatePreferredModel(sessionId: string, model: string | null): void {
    this.stmtUpdatePreferredModel.run(model, sessionId);
  }

  getProjectStats(workingDirectory: string): {
    sessionCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  } {
    const row = asRow<{
      session_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_creation_tokens: number;
      cache_read_tokens: number;
    }>(this.stmtGetProjectStats.get(workingDirectory, workingDirectory) as Record<string, unknown>);
    if (!row) {
      return {
        sessionCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      };
    }
    return {
      sessionCount: row.session_count,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheCreationTokens: row.cache_creation_tokens,
      cacheReadTokens: row.cache_read_tokens,
    };
  }

  getGlobalStats(): {
    sessionCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  } {
    const row = asRow<{
      session_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_creation_tokens: number;
      cache_read_tokens: number;
    }>(this.stmtGetGlobalStats.get() as Record<string, unknown>);
    if (!row) {
      return {
        sessionCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      };
    }
    return {
      sessionCount: row.session_count,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheCreationTokens: row.cache_creation_tokens,
      cacheReadTokens: row.cache_read_tokens,
    };
  }

  deleteBySessionId(sessionId: string): void {
    const row = this.getBySessionId(sessionId);
    this.stmtDeleteBySessionId.run(sessionId);
    if (row) {
      this.syncSearchIndexForInstance(row.instance_id);
      // Clean up search content if the instance is fully gone
      if (!this.getManagedByInstanceId(row.instance_id)) {
        this.stmtDeleteSearchContent.run(row.instance_id);
      }
    }
  }

  deleteByInstanceId(instanceId: string): void {
    this.stmtDeleteByInstanceId.run(instanceId);
    this.syncSearchIndexForInstance(instanceId);
    if (!this.getManagedByInstanceId(instanceId)) {
      this.stmtDeleteSearchContent.run(instanceId);
      this.db.prepare("DELETE FROM chat_reads WHERE instance_id = ?").run(instanceId);
    }
  }

  deleteManagedByInstanceId(instanceId: string): void {
    this.stmtDeleteManagedByInstanceId.run(instanceId);
    this.stmtDeleteSessionEvents.run(instanceId);
    this.deleteTurnBaseline(instanceId);
    this.syncSearchIndexForInstance(instanceId);
    if (!this.getByInstanceId(instanceId)) {
      this.stmtDeleteSearchContent.run(instanceId);
      this.db.prepare("DELETE FROM chat_reads WHERE instance_id = ?").run(instanceId);
    }
  }

  // =========================================================================
  // Session events (Relay-level events merged into history at hydrate time)
  // =========================================================================

  insertSessionEvent(
    instanceId: string,
    timestamp: number,
    event: string,
    payloadJson: string | null,
  ): void {
    this.stmtInsertSessionEvent.run(instanceId, timestamp, event, payloadJson);
  }

  /** Replace one event's payload in place; it keeps its timestamp (and position). */
  updateSessionEventPayload(rowId: number, payloadJson: string | null): void {
    this.stmtUpdateSessionEventPayload.run(payloadJson, rowId);
  }

  /**
   * Which transcript token-counting version a project's stored chat totals were
   * last recomputed with (0 = never). Lets a counting fix recompute old rows once.
   */
  getStatsRecountVersion(directory: string): number {
    const row = this.db
      .prepare("SELECT version FROM stats_recounts WHERE directory = ?")
      .get(directory) as { version?: number } | undefined;
    return typeof row?.version === "number" ? row.version : 0;
  }

  setStatsRecountVersion(directory: string, version: number): void {
    this.db
      .prepare(
        `INSERT INTO stats_recounts (directory, version) VALUES (?, ?)
         ON CONFLICT(directory) DO UPDATE SET version = excluded.version`,
      )
      .run(directory, version);
  }

  /** The running turn's worktree baseline; kept here so a restart can reconcile it. */
  saveTurnBaseline(instanceId: string, snapshotJson: string): void {
    this.db
      .prepare(
        `INSERT INTO turn_baselines (instance_id, snapshot_json) VALUES (?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET snapshot_json = excluded.snapshot_json`,
      )
      .run(instanceId, snapshotJson);
  }

  deleteTurnBaseline(instanceId: string): void {
    this.db.prepare("DELETE FROM turn_baselines WHERE instance_id = ?").run(instanceId);
  }

  getTurnBaselines(): Array<{ instance_id: string; snapshot_json: string }> {
    return asRows<{ instance_id: string; snapshot_json: string }>(
      this.db.prepare("SELECT instance_id, snapshot_json FROM turn_baselines").all() as Record<
        string,
        unknown
      >[],
    );
  }

  getSessionEvents(instanceId: string): SessionEventRow[] {
    return asRows<SessionEventRow>(
      this.stmtGetSessionEvents.all(instanceId) as Record<string, unknown>[],
    );
  }

  // =========================================================================
  // Project CRUD
  // =========================================================================

  upsertProject(row: ProjectRow): void {
    this.stmtUpsertProject.run(asBindParams(normalizeProjectRow(row)));
  }

  getProject(id: string): ProjectRow | undefined {
    return asRow(this.stmtGetProject.get(id) as Record<string, unknown>);
  }

  getProjectBySlug(slug: string): ProjectRow | undefined {
    return asRow(this.stmtGetProjectBySlug.get(slug) as Record<string, unknown>);
  }

  getProjectByDirectory(directory: string): ProjectRow | undefined {
    return asRow(this.stmtGetProjectByDir.get(directory) as Record<string, unknown>);
  }

  getAllProjects(): ProjectRow[] {
    return asRows(this.stmtGetAllProjects.all() as Record<string, unknown>[]);
  }

  deleteProject(id: string): void {
    this.stmtDeleteProject.run(id);
  }

  /** Tombstone a directory so session-history recovery won't re-create its project. */
  addRemovedProjectDirectory(directory: string, removedAt: number): void {
    this.stmtAddRemovedProjectDir.run(directory, removedAt);
  }

  clearRemovedProjectDirectory(directory: string): void {
    this.stmtClearRemovedProjectDir.run(directory);
  }

  getRemovedProjectDirectories(): Set<string> {
    const rows = this.stmtGetRemovedProjectDirs.all() as Array<{ directory?: unknown }>;
    return new Set(
      rows.map((row) => (typeof row.directory === "string" ? row.directory : "")).filter(Boolean),
    );
  }

  updateProjectActivity(id: string, timestamp: number): void {
    this.stmtUpdateProjectActivity.run(timestamp, id);
  }

  /** Bulk-assign project_id to all sessions matching a working directory */
  assignSessionsToProject(projectId: string | null, directory: string): void {
    this.stmtUpdateSessionProjectId.run(projectId, directory);
    this.stmtUpdateManagedSessionProjectId.run(projectId, directory);
  }

  /** Clear project_id on every session (any directory) currently assigned to a project */
  unassignSessionsFromProject(projectId: string): void {
    this.stmtClearSessionProjectId.run(projectId);
    this.stmtClearManagedSessionProjectId.run(projectId);
  }

  /** Get token usage breakdown by model for a project directory */
  getProjectModelStats(workingDirectory: string): Array<{
    model: string;
    providerName: string;
    sessionCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  }> {
    const rows = asRows<{
      model: string;
      provider_name: string;
      session_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_creation_tokens: number;
      cache_read_tokens: number;
    }>(
      this.stmtGetProjectModelStats.all(workingDirectory, workingDirectory) as Record<
        string,
        unknown
      >[],
    );
    return rows.map((r) => ({
      model: r.model,
      providerName: r.provider_name,
      sessionCount: r.session_count,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      cacheReadTokens: r.cache_read_tokens,
    }));
  }

  /** Get distinct working directories from active sessions (for migration backfill) */
  getDistinctSessionDirectories(): string[] {
    const rows = asRows<{ working_directory: string }>(
      this.stmtGetDistinctSessionDirs.all() as Record<string, unknown>[],
    );
    return rows.map((r) => r.working_directory);
  }

  // =========================================================================
  // Global Settings
  // =========================================================================

  getGlobalSettings(): GlobalSettingsRow {
    const row = asRow<GlobalSettingsRow>(
      this.stmtGetGlobalSettings.get() as Record<string, unknown>,
    );
    if (!row) {
      this.db.exec("INSERT OR IGNORE INTO global_settings (id) VALUES (1)");
      return asRow<GlobalSettingsRow>(
        this.stmtGetGlobalSettings.get() as Record<string, unknown>,
      ) as GlobalSettingsRow;
    }
    return row;
  }

  updateGlobalSettings(patch: Partial<Omit<GlobalSettingsRow, "id">>): GlobalSettingsRow {
    const current = this.getGlobalSettings();
    // Use "key in patch" checks so explicit null clears the value (vs omitted = keep current)
    this.stmtUpdateGlobalSettings.run(
      asBindParams({
        theme: "theme" in patch ? patch.theme : current.theme,
        default_open_target:
          "default_open_target" in patch ? patch.default_open_target : current.default_open_target,
        default_provider:
          "default_provider" in patch ? patch.default_provider : current.default_provider,
        default_model: "default_model" in patch ? patch.default_model : current.default_model,
        provider_defaults_json:
          "provider_defaults_json" in patch
            ? patch.provider_defaults_json
            : current.provider_defaults_json,
        custom_instructions:
          "custom_instructions" in patch ? patch.custom_instructions : current.custom_instructions,
        project_order_json:
          "project_order_json" in patch ? patch.project_order_json : current.project_order_json,
        suggestions_json:
          "suggestions_json" in patch ? patch.suggestions_json : current.suggestions_json,
        max_processes: "max_processes" in patch ? patch.max_processes : current.max_processes,
        sidebar_layout: "sidebar_layout" in patch ? patch.sidebar_layout : current.sidebar_layout,
        provider_profiles_json:
          "provider_profiles_json" in patch
            ? patch.provider_profiles_json
            : (current.provider_profiles_json ?? null),
        accounts_json:
          "accounts_json" in patch ? patch.accounts_json : (current.accounts_json ?? null),
      }),
    );
    return this.getGlobalSettings();
  }

  // =========================================================================
  // Search
  // =========================================================================

  /**
   * Persist extracted transcript text for use during search indexing.
   * `sourceKey` identifies the transcript file state the text came from, so
   * startup can skip re-parsing unchanged transcripts; omit it for text built
   * from in-memory history.
   */
  updateSearchContent(instanceId: string, transcriptText: string, sourceKey?: string): void {
    this.stmtUpsertSearchContent.run(instanceId, transcriptText, sourceKey ?? null);
  }

  /** Whether stored search text was extracted from exactly this transcript state */
  hasSearchContentForSource(instanceId: string, sourceKey: string): boolean {
    const row = this.stmtGetSearchContentSourceKey.get(instanceId) as
      | { source_key: string | null }
      | undefined;
    return row?.source_key === sourceKey;
  }

  /** Remove all search docs for an instance before rebuilding its preferred doc */
  removeFromSearchIndex(instanceId: string): void {
    // Delete by rowid: a `WHERE instance_id = ?` on the FTS table scans every
    // doc (UNINDEXED columns have no lookup), which made per-chat syncs on
    // restore and shutdown cost seconds in aggregate.
    const docs = this.stmtGetSearchDocRowids.all(instanceId) as Array<{ doc_rowid: number }>;
    for (const doc of docs) {
      this.stmtDeleteSearchDoc.run(doc.doc_rowid);
    }
    this.stmtDeleteSearchDocRowids.run(instanceId);
  }

  /**
   * The login root a search doc is filed under: a managed row's bound
   * `config_dir`, an external row's transcript root — either falling back to
   * the server's own dir for the provider (the default account). Empty only
   * when neither is known.
   */
  private searchDocLoginRoot(
    source: "session" | "managed",
    row: SessionRow | ManagedInstanceRow,
  ): string {
    const provider = row.provider_name as ProviderKind;
    const bound =
      source === "managed"
        ? (row as ManagedInstanceRow).config_dir
        : loginRootForTranscriptPath(provider, (row as SessionRow).jsonl_path);
    const root = bound || this.defaultLoginRoots[provider];
    return root ? normalizeConfigDir(root) : "";
  }

  private insertSearchDoc(
    source: "session" | "managed",
    row: SessionRow | ManagedInstanceRow,
  ): void {
    // Asides live inside their source chat's sidecar; they are never results.
    if (source === "managed" && isAsideManagedRow(row as ManagedInstanceRow)) return;
    // Read transcript text from the search_content side table (populated by instance-manager)
    const contentRow = this.stmtGetSearchContent.get(row.instance_id) as
      | { transcript_text: string }
      | undefined;

    const result = this.stmtInsertSearchDoc.run(
      asBindParams({
        instance_id: row.instance_id,
        source,
        project_id: row.project_id ?? "",
        last_activity_at: String(row.last_activity_at),
        last_message_at: row.last_message_at == null ? "" : String(row.last_message_at),
        created_at: String(row.created_at),
        archived: String(row.archived),
        pinned: String(row.pinned ?? 0),
        provider: row.provider_name ?? "",
        login_root: this.searchDocLoginRoot(source, row),
        title: row.name ?? "",
        summary: "summary" in row ? (row.summary ?? "") : "",
        first_prompt: "first_prompt" in row ? (row.first_prompt ?? "") : "",
        last_message_text: row.last_message_text ?? "",
        git_branch: row.git_branch ?? "",
        transcript_content: contentRow?.transcript_text ?? "",
      }),
    );
    this.stmtInsertSearchDocRowid.run(row.instance_id, source, result.lastInsertRowid);
  }

  // =========================================================================
  // Spin-offs
  // =========================================================================

  insertSpinOff(row: SpinOffRow): void {
    this.stmtInsertSpinOff.run(asBindParams(row));
  }

  getSpinOff(id: string): SpinOffRow | undefined {
    return asRow<SpinOffRow>(this.stmtGetSpinOff.get(id) as Record<string, unknown> | undefined);
  }

  getSpinOffsBySourceChat(sourceChatId: string): SpinOffRow[] {
    return asRows<SpinOffRow>(
      this.stmtGetSpinOffsBySourceChat.all(sourceChatId) as Record<string, unknown>[],
    );
  }

  getSpinOffsByTargetChat(targetChatId: string): SpinOffRow[] {
    return asRows<SpinOffRow>(
      this.stmtGetSpinOffsByTargetChat.all(targetChatId) as Record<string, unknown>[],
    );
  }

  updateSpinOffStatus(
    id: string,
    status: string,
    targetChatId: string | null,
    targetChatName: string | null,
    sentAt: number | null,
  ): void {
    this.stmtUpdateSpinOffStatus.run(
      asBindParams({
        id,
        status,
        target_chat_id: targetChatId,
        target_chat_name: targetChatName,
        sent_at: sentAt,
      }),
    );
  }

  /** Rebuild the preferred search doc for an instance, favoring managed rows over session shadows */
  syncSearchIndexForInstance(instanceId: string): void {
    this.removeFromSearchIndex(instanceId);

    const managed = this.getManagedByInstanceId(instanceId);
    if (managed && isAsideManagedRow(managed)) return;
    if (managed && !managed.archived) {
      this.insertSearchDoc("managed", managed);
      return;
    }

    const session = this.getByInstanceId(instanceId);
    if (session && !session.archived) {
      this.insertSearchDoc("session", session);
    }
  }

  /** Rebuild search docs for an instance after persistence changes */
  indexSession(instanceId: string, source: "session" | "managed"): void {
    void source;
    this.syncSearchIndexForInstance(instanceId);
  }

  /** Rebuild the entire search index from sessions + managed_sessions */
  rebuildSearchIndex(): void {
    this.withTransaction(() => {
      this.db.exec("DELETE FROM search_index");
      this.db.exec("DELETE FROM search_index_docs");

      // Index managed sessions first so we can skip their shadow session rows
      const managed = asRows<ManagedInstanceRow>(
        this.db.prepare("SELECT * FROM managed_sessions").all() as Record<string, unknown>[],
      );
      const managedInstanceIds = new Set<string>();
      for (const row of managed) {
        managedInstanceIds.add(row.instance_id);
        if (!row.archived) {
          this.insertSearchDoc("managed", row);
        }
      }

      // Index session rows, skipping any that are shadows of managed sessions
      const sessions = this.getAll(true);
      for (const row of sessions) {
        if (managedInstanceIds.has(row.instance_id)) continue;
        if (!row.archived) {
          this.insertSearchDoc("session", row);
        }
      }
    });
  }

  /**
   * The account a search hit belongs to (undefined = default). Looked up per
   * result (≤ limit rows, both by primary-key-ish indexes) rather than
   * indexed: a rebuild of the FTS table for a column the UI only filters on
   * isn't worth it, and the lookup follows account changes immediately.
   */
  private searchResultAccountId(
    r: SearchResultRow,
    accounts: SearchAccountLookup | undefined,
  ): string | undefined {
    if (r.source === "managed") {
      const managed = this.getManagedByInstanceId(r.instance_id);
      // Rows written before accounts carried an id: the bound login names it.
      // A row with no `config_dir` is the default account — never guessed.
      const id =
        managed?.account_id ||
        (managed?.config_dir && accounts
          ? accounts.findForLogin(managed.provider_name as ProviderKind, managed.config_dir)?.id
          : undefined);
      return id && id !== DEFAULT_ACCOUNT_ID ? id : undefined;
    }
    if (!accounts) return undefined;
    const session = this.getByInstanceId(r.instance_id);
    const provider = session?.provider_name;
    const root = loginRootForTranscriptPath(provider, session?.jsonl_path);
    if (!provider || !root) return undefined;
    const id = accounts.findForLogin(provider as ProviderKind, root)?.id;
    return id && id !== DEFAULT_ACCOUNT_ID ? id : undefined;
  }

  /**
   * A prepared search/recent statement for a login-root filter shape. Filter
   * values are bound, so only the pair count varies; statements are cached
   * per (kind, scope, pair count, mode).
   */
  private filteredStatement(
    kind: "search-project" | "search-global" | "recent-project" | "recent-global",
    filter: { sql: string },
  ): StatementSync {
    const key = `${kind}:${filter.sql}`;
    let stmt = this.filteredSearchStatements.get(key);
    if (stmt) return stmt;
    switch (kind) {
      case "search-project":
        stmt = this.db.prepare(
          buildSearchStatementSql(
            `search_index MATCH ?\n        AND s.project_id = ?\n        AND s.archived = '0'\n        AND ${filter.sql}`,
          ),
        );
        break;
      case "search-global":
        stmt = this.db.prepare(
          buildSearchStatementSql(
            `search_index MATCH ?\n        AND s.archived = '0'\n        AND ${filter.sql}`,
            { projectBoost: true },
          ),
        );
        break;
      case "recent-project":
        stmt = this.db.prepare(
          buildRecentChatsStatementSql(`s.project_id = ? AND s.archived = '0' AND ${filter.sql}`),
        );
        break;
      case "recent-global":
        stmt = this.db.prepare(buildRecentChatsStatementSql(`s.archived = '0' AND ${filter.sql}`));
        break;
    }
    this.filteredSearchStatements.set(key, stmt);
    return stmt;
  }

  /** Map a search_index row to the shared SearchResult shape */
  private toSearchResult(
    r: SearchResultRow,
    extras: {
      snippet: string | null;
      matchField: string | null;
      rank: number;
      accounts?: SearchAccountLookup;
    },
  ): SearchResult {
    const accountId = this.searchResultAccountId(r, extras.accounts);
    return {
      instanceId: r.instance_id,
      source: r.source as "session" | "managed",
      projectId: r.project_id || null,
      lastActivityAt: Number(r.last_activity_at),
      lastMessageAt:
        r.last_message_at != null && r.last_message_at !== "" ? Number(r.last_message_at) : null,
      createdAt: Number(r.created_at),
      title: r.title,
      summary: r.summary || null,
      gitBranch: r.git_branch || null,
      snippet: extras.snippet,
      matchField: extras.matchField,
      rank: extras.rank,
      ...(accountId ? { accountId } : {}),
    };
  }

  /** Search chats using FTS5 */
  search(
    query: string,
    options: {
      projectId?: string;
      boostProjectId?: string;
      limit?: number;
      /**
       * Account lookup (the `AccountStore`). Needed to resolve an external
       * chat's account from its transcript root; without it external results
       * carry no `accountId` (managed rows still report their stored one).
       */
      accounts?: SearchAccountLookup;
      /** Scope to an account's logins inside the SQL, before ranking/limiting. */
      loginRoots?: SearchLoginRootFilter;
    } = {},
  ): SearchResult[] {
    const limit = options.limit ?? 20;
    const filter = buildLoginRootFilterSql(options.loginRoots);

    // Sanitize for FTS5: wrap each token in quotes to avoid syntax errors
    const tokens = query
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => `"${token.replace(/"/g, '""')}"`);

    if (tokens.length === 0) return [];

    // Prefix-match the last token while the user is still typing it — trailing
    // whitespace means the word is complete, so match it exactly.
    if (!/\s$/.test(query)) {
      tokens[tokens.length - 1] += "*";
    }

    try {
      const now = Date.now();
      const filterParams = filter?.params ?? [];
      const executeSearch = (ftsQuery: string): SearchResultRow[] =>
        options.projectId
          ? asRows<SearchResultRow>(
              (filter
                ? this.filteredStatement("search-project", filter)
                : this.stmtSearchProject
              ).all(now, ftsQuery, options.projectId, ...filterParams, limit) as Record<
                string,
                unknown
              >[],
            )
          : asRows<SearchResultRow>(
              (filter
                ? this.filteredStatement("search-global", filter)
                : this.stmtSearchGlobal
              ).all(now, options.boostProjectId ?? "", ftsQuery, ...filterParams, limit) as Record<
                string,
                unknown
              >[],
            );

      // Tokens are ANDed, so one wrong word kills the whole query. When the
      // strict query matches nothing, retry with OR and flag results as partial.
      let partial = false;
      let rows = executeSearch(tokens.join(" "));
      if (rows.length === 0 && tokens.length > 1) {
        rows = executeSearch(tokens.join(" OR "));
        partial = rows.length > 0;
      }

      const results = rows.map((r) => {
        // FTS5 snippet() returns text even for non-matching columns (just no
        // highlights). Only treat a snippet as a real match if it contains a
        // <mark> tag — that means the search term actually hit that field.
        const hasHit = (s: string | null | undefined): s is string =>
          s != null && s.includes("<mark>");

        const hitTitle = hasHit(r.title_snippet) ? r.title_snippet : null;
        const hitSummary = hasHit(r.summary_snippet) ? r.summary_snippet : null;
        const hitPrompt = hasHit(r.prompt_snippet) ? r.prompt_snippet : null;
        const hitMessage = hasHit(r.message_snippet) ? r.message_snippet : null;
        const hitTranscript = hasHit(r.transcript_snippet) ? r.transcript_snippet : null;

        // Prefer summary/prompt/message/transcript over title for the displayed snippet,
        // since the title is already shown as the result heading.
        const bestSnippet =
          hitSummary || hitPrompt || hitMessage || hitTranscript || hitTitle || null;
        const matchField = hitSummary
          ? "summary"
          : hitPrompt
            ? "first prompt"
            : hitMessage
              ? "message"
              : hitTranscript
                ? "transcript"
                : hitTitle
                  ? "title"
                  : null;

        return this.toSearchResult(r, {
          snippet: sanitizeSnippet(bestSnippet),
          matchField,
          rank: r.combined_rank,
          accounts: options.accounts,
        });
      });

      if (partial) {
        for (const result of results) result.partial = true;
      }
      return results;
    } catch {
      // FTS5 query syntax errors should not crash the server
      return [];
    }
  }

  /** Most recently active chats, for the search dialog's empty-query state */
  recentChats(
    options: {
      projectId?: string;
      limit?: number;
      accounts?: SearchAccountLookup;
      /** Scope to an account's logins inside the SQL, before limiting. */
      loginRoots?: SearchLoginRootFilter;
    } = {},
  ): SearchResult[] {
    const limit = options.limit ?? 20;
    const filter = buildLoginRootFilterSql(options.loginRoots);
    const filterParams = filter?.params ?? [];
    const rows = options.projectId
      ? asRows<SearchResultRow>(
          (filter
            ? this.filteredStatement("recent-project", filter)
            : this.stmtRecentChatsProject
          ).all(options.projectId, ...filterParams, limit) as Record<string, unknown>[],
        )
      : asRows<SearchResultRow>(
          (filter
            ? this.filteredStatement("recent-global", filter)
            : this.stmtRecentChatsGlobal
          ).all(...filterParams, limit) as Record<string, unknown>[],
        );

    return rows.map((r) =>
      this.toSearchResult(r, {
        snippet: null,
        matchField: null,
        rank: 0,
        accounts: options.accounts,
      }),
    );
  }

  clear(): void {
    this.db.exec("DELETE FROM sessions");
    this.db.exec("DELETE FROM managed_sessions");
    this.db.exec("DELETE FROM session_events");
    this.db.exec("DELETE FROM turn_baselines");
    this.db.exec("DELETE FROM delegated_tasks");
    this.db.exec("DELETE FROM stats_recounts");
  }

  checkpointWal(): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** A consistent copy of this database, taken through SQLite itself. */
  backupTo(path: string): void {
    this.db.prepare("VACUUM INTO ?").run(path);
  }

  /**
   * Merge another Relay database into this one: its Projects, managed chats and
   * what hangs off them (session events, delegated tasks, Workstreams). Rows
   * this database already has always win — nothing is overwritten, so running
   * it twice changes nothing. One transaction; the source is only read.
   *
   * Terminal-chat rows (`sessions`) aren't copied: they are an index of the
   * provider transcripts both databases already see. Only their pin and done
   * marks carry over. Search docs are rebuilt at startup.
   */
  importFromDatabase(sourcePath: string): DatabaseImportResult {
    const result: DatabaseImportResult = {
      projects: 0,
      chats: 0,
      instanceIds: [],
      artifactIds: [],
    };
    this.db.prepare("ATTACH DATABASE ? AS src").run(sourcePath);
    const columnsOf = (schema: "main" | "src", table: string): string[] =>
      (this.db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name?: string }>)
        .map((column) => column.name ?? "")
        .filter(Boolean);
    // Databases written by another version may lack a table or a column; copy
    // what both sides have and let defaults fill the rest.
    const shared = (table: string, omit: string[] = []): string[] | null => {
      const source = new Set(columnsOf("src", table));
      if (source.size === 0) return null;
      const columns = columnsOf("main", table).filter(
        (column) => source.has(column) && !omit.includes(column),
      );
      return columns.length ? columns : null;
    };
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec(
        "CREATE TEMP TABLE IF NOT EXISTS imported_chats (instance_id TEXT PRIMARY KEY); DELETE FROM temp.imported_chats;",
      );

      // Projects are keyed by directory. One already registered here keeps its
      // own row; the source's chats are re-pointed at it.
      const projectIds = new Map<string, string>();
      const projectColumns = shared("projects");
      if (projectColumns) {
        const existing = this.db.prepare("SELECT id FROM main.projects WHERE directory = ?");
        const idTaken = this.db.prepare("SELECT 1 FROM main.projects WHERE id = ?");
        const slugTaken = this.db.prepare("SELECT 1 FROM main.projects WHERE slug = ?");
        const insert = this.db.prepare(
          `INSERT INTO main.projects (${projectColumns.join(", ")}) VALUES (${projectColumns.map(() => "?").join(", ")})`,
        );
        const rows = this.db
          .prepare(`SELECT ${projectColumns.join(", ")} FROM src.projects`)
          .all() as Array<Record<string, SQLInputValue>>;
        for (const row of rows) {
          const id = String(row.id);
          const here = existing.get(row.directory) as { id: string } | undefined;
          if (here) {
            projectIds.set(id, here.id);
            continue;
          }
          if (idTaken.get(id)) continue;
          // A slug in use here is dropped; ProjectManager assigns a free one.
          if (row.slug != null && slugTaken.get(row.slug)) row.slug = null;
          insert.run(...projectColumns.map((column) => row[column] ?? null));
          // An explicit import is a re-registration, like adding the Project.
          this.db
            .prepare("DELETE FROM main.removed_projects WHERE directory = ?")
            .run(row.directory);
          projectIds.set(id, id);
          result.projects++;
        }
      }

      const chatColumns = shared("managed_sessions");
      if (chatColumns) {
        this.checkManagedDuplicates = true;
        const idTaken = this.db.prepare(
          "SELECT 1 FROM main.managed_sessions WHERE instance_id = ?",
        );
        // The same provider session managed on both sides is one chat, not two.
        const sessionTaken = this.db.prepare(
          "SELECT 1 FROM main.managed_sessions WHERE provider_name = ? AND provider_session_id = ?",
        );
        const insert = this.db.prepare(
          `INSERT INTO main.managed_sessions (${chatColumns.join(", ")}) VALUES (${chatColumns.map(() => "?").join(", ")})`,
        );
        const remember = this.db.prepare(
          "INSERT INTO temp.imported_chats (instance_id) VALUES (?)",
        );
        const rows = this.db
          .prepare(`SELECT ${chatColumns.join(", ")} FROM src.managed_sessions`)
          .all() as Array<Record<string, SQLInputValue>>;
        for (const row of rows) {
          const id = String(row.instance_id);
          if (idTaken.get(id)) continue;
          if (
            row.provider_session_id != null &&
            sessionTaken.get(row.provider_name, row.provider_session_id)
          )
            continue;
          if (typeof row.project_id === "string")
            row.project_id = projectIds.get(row.project_id) ?? row.project_id;
          insert.run(...chatColumns.map((column) => row[column] ?? null));
          remember.run(id);
          result.instanceIds.push(id);
          result.chats++;
        }
      }

      // `id` is this database's own autoincrement.
      const eventColumns = shared("session_events", ["id"]);
      if (eventColumns) {
        this.db.exec(
          `INSERT INTO main.session_events (${eventColumns.join(", ")})
           SELECT ${eventColumns.join(", ")} FROM src.session_events
           WHERE instance_id IN (SELECT instance_id FROM temp.imported_chats)
           ORDER BY id`,
        );
      }
      const taskColumns = shared("delegated_tasks");
      if (taskColumns) {
        this.db.exec(
          `INSERT OR IGNORE INTO main.delegated_tasks (${taskColumns.join(", ")})
           SELECT ${taskColumns.join(", ")} FROM src.delegated_tasks
           WHERE child_instance_id IN (SELECT instance_id FROM temp.imported_chats)`,
        );
      }
      const memberColumns = shared("workstream_members");
      const workstreamColumns = shared("workstreams");
      if (memberColumns && workstreamColumns) {
        this.db.exec(
          `INSERT OR IGNORE INTO main.workstreams (${workstreamColumns.join(", ")})
           SELECT ${workstreamColumns.join(", ")} FROM src.workstreams
           WHERE id IN (
             SELECT workstream_id FROM src.workstream_members
             WHERE instance_id IN (SELECT instance_id FROM temp.imported_chats)
           );
           INSERT OR IGNORE INTO main.workstream_members (${memberColumns.join(", ")})
           SELECT ${memberColumns.join(", ")} FROM src.workstream_members
           WHERE instance_id IN (SELECT instance_id FROM temp.imported_chats)
             AND workstream_id IN (SELECT id FROM main.workstreams);`,
        );
      }
      // Artifacts made in the imported chats, and those of their Workstreams.
      const artifactColumns = shared("artifacts");
      const versionColumns = shared("artifact_versions");
      if (artifactColumns && versionColumns) {
        const imported = this.db
          .prepare(
            `SELECT id FROM src.artifacts
             WHERE id NOT IN (SELECT id FROM main.artifacts)
               AND (instance_id IN (SELECT instance_id FROM temp.imported_chats)${
                 memberColumns
                   ? ` OR workstream_id IN (
                   SELECT workstream_id FROM src.workstream_members
                   WHERE instance_id IN (SELECT instance_id FROM temp.imported_chats))`
                   : ""
               })`,
          )
          .all() as Array<{ id: string }>;
        for (const { id } of imported) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO main.artifacts (${artifactColumns.join(", ")})
               SELECT ${artifactColumns.join(", ")} FROM src.artifacts WHERE id = ?`,
            )
            .run(id);
          this.db
            .prepare(
              `INSERT OR IGNORE INTO main.artifact_versions (${versionColumns.join(", ")})
               SELECT ${versionColumns.join(", ")} FROM src.artifact_versions WHERE artifact_id = ?`,
            )
            .run(id);
          result.artifactIds.push(id);
        }
      }
      // Automations from the source home arrive paused so two homes never both fire.
      const automationColumns = shared("automations");
      if (automationColumns) {
        const selectExprs = automationColumns.map((col) => {
          if (col === "enabled") return "0";
          if (col === "next_run_at") return "NULL";
          if (col === "paused_reason") {
            return "COALESCE(paused_reason, 'Imported paused — review and re-enable')";
          }
          return col;
        });
        this.db.exec(
          `INSERT OR IGNORE INTO main.automations (${automationColumns.join(", ")})
           SELECT ${selectExprs.join(", ")} FROM src.automations
           WHERE archived_at IS NULL`,
        );
      }
      const runColumns = shared("automation_runs");
      if (runColumns && automationColumns) {
        // Imported active (queued/running) runs arrive terminal so they never fire in this home.
        const runSelectExprs = runColumns.map((col) => {
          if (col === "status") {
            return "CASE WHEN status IN ('queued', 'running') THEN 'skipped' ELSE status END";
          }
          if (col === "ended_at") {
            return "CASE WHEN status IN ('queued', 'running') THEN COALESCE(ended_at, created_at) ELSE ended_at END";
          }
          if (col === "error") {
            return "CASE WHEN status IN ('queued', 'running') THEN COALESCE(error, 'Imported from another Relay home') ELSE error END";
          }
          return col;
        });
        this.db.exec(
          `INSERT OR IGNORE INTO main.automation_runs (${runColumns.join(", ")})
           SELECT ${runSelectExprs.join(", ")} FROM src.automation_runs
           WHERE automation_id IN (SELECT id FROM main.automations)`,
        );
      }
      // Pins and done marks the user set on terminal chats over there.
      const flags = new Set(columnsOf("src", "sessions"));
      if (flags.has("pinned") && flags.has("done_at")) {
        this.db.exec(
          `UPDATE main.sessions SET
             pinned = MAX(pinned, (SELECT s.pinned FROM src.sessions s WHERE s.session_id = main.sessions.session_id)),
             done_at = NULLIF(MAX(COALESCE(done_at, 0), COALESCE((SELECT s.done_at FROM src.sessions s WHERE s.session_id = main.sessions.session_id), 0)), 0)
           WHERE session_id IN (SELECT session_id FROM src.sessions WHERE pinned = 1 OR done_at IS NOT NULL)`,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* no transaction was open */
      }
      throw error;
    } finally {
      this.db.exec("DETACH DATABASE src");
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}

export interface DatabaseImportResult {
  projects: number;
  chats: number;
  /** The managed chats that were added. */
  instanceIds: string[];
  /** The artifacts that were added (their files are copied by the caller). */
  artifactIds: string[];
}
