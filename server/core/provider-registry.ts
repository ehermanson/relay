import {
  hasInstallableProviderUpdate,
  describeProviderUpdateResult,
} from "#core/provider-update.js";
import type { ProviderUpdateResult } from "#core/types.js";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CoreConfig } from "#core/config.js";
import { ClaudeProcess } from "#core/claude-process.js";
import { readAgentModelFromTranscript } from "#core/agent-model.js";
import {
  capReasoningEffortLevels,
  DEFAULT_PROVIDER_CAPABILITIES,
  findProviderModelLabel,
  getBuiltinProviderModels,
  getProviderDisplayName,
  resolveProviderDefaultModelOption,
} from "#core/provider-catalog.js";
import type { ProviderSession } from "#core/provider.js";
import type {
  FileChange,
  HistoryEntry,
  AccountLoginStatus,
  ProviderCapabilities,
  ProviderDescriptor,
  ProviderKind,
  ProviderModelOption,
  ProviderModelOptions,
  ProviderRuntimeMode,
  ProviderSessionBootstrap,
  ProviderRuntimeBinding,
  ReasoningEffort,
  RelayMcpEndpoint,
  SessionStats,
  TaskItem,
} from "#core/types.js";
import {
  createSdkSessionSync,
  getClaudeAccountIdentitySnapshot,
  getSdkDiscoveredModels,
  probeClaudeAccountIdentity,
  refreshSdkDiscoveredModelsIfStale,
} from "#core/providers/claude-sdk.js";
import {
  findClaudeBinary,
  isClaudeInstalled,
  resolveClaudeConfigDir,
} from "#core/providers/claude-cli.js";
import {
  claudeEffortCapForModel,
  readClaudeEffortCaps,
} from "#core/providers/claude-effort-cap.js";
import { readClaudeWorktreeState } from "#core/providers/claude-worktree-state.js";
import { findCodexBinary, isCodexInstalled } from "#core/providers/codex-cli.js";
import {
  antigravityDataDir,
  findAntigravityBinary,
  resolveAntigravityHomeDir,
  isAntigravityInstalled,
} from "#core/providers/antigravity-cli.js";
import { AntigravityAcpSession } from "#core/providers/antigravity-session.js";
import {
  getCachedAntigravityModels,
  refreshAntigravityModelsIfStale,
} from "#core/providers/antigravity-models.js";
import {
  antigravitySessionIdFromTranscriptPath,
  antigravityTranscriptPath,
  parseAntigravityTranscript,
  readAntigravityAgentHistory,
  readAntigravityConversationMetadata,
} from "#core/providers/antigravity-transcript.js";
import { listClaudeSkillCatalog } from "#core/providers/claude-plugins.js";
import {
  catalogInvocation,
  compareCatalogSkills,
  type CatalogSkill,
  type ProviderSkillCatalog,
} from "#core/skill-catalog.js";
import { discoverSkills } from "#core/skills.js";
import {
  buildVersionAdvisory,
  compareSemver,
  executeUpdateCommand,
} from "#core/provider-versions.js";
import type { ProviderVersionAdvisory } from "#core/types.js";
import { getCachedCodexModels, refreshCodexModelsIfStale } from "#core/providers/codex-models.js";
import {
  CodexAppServerSession,
  getCodexAccountIdentitySnapshot,
  probeCodexAccountIdentity,
  fetchCodexSkillCatalog,
} from "#core/providers/codex-app-server.js";
import {
  findCodexTranscriptPath,
  parseCodexTranscript,
  readCodexAgentHistory,
  resolveCodexAgentRolloutPath,
} from "#core/providers/codex-transcript.js";
import {
  DEFAULT_CODEX_TRANSCRIPT_ACTIVITY_WINDOW_MS,
  listCodexTranscripts,
  readCodexSessionMeta,
  selectCodexExternalTranscripts,
} from "#core/providers/codex-discovery.js";
import {
  isGitWorktree,
  isRelayWorktreePath,
  resolveAnyWorktreeOrigin,
  resolveWorktreeOrigin,
} from "#core/git.js";

const execFileAsync = promisify(execFile);

type QueryFn = ((params: { prompt: unknown; options?: unknown }) => unknown) | null;

interface ProviderTranscriptParseResult {
  cwd: string;
  /** Session start recorded in the transcript, when the provider stores one. */
  createdAt?: number;
  history: HistoryEntry[];
  tasks: Map<string, TaskItem>;
  files: Map<string, FileChange>;
  stats: SessionStats;
}

interface ProviderDriverContext {
  providerDirs: Record<ProviderKind, string>;
  logger: CoreConfig["logger"];
  sdkQueryFn: QueryFn;
  registeredDirectories?: Set<string>;
  /**
   * Set when the context is scoped to a non-default account: the config dir
   * `providerDirs` was rebound to. Drivers use it to decide whether a cold
   * discovery cache is worth awaiting (a second account's first picker open)
   * versus the default account's boot path, which must not block on a probe.
   */
  accountConfigDir?: string;
}

interface ProviderSessionOptions {
  resumeSessionId?: string;
  /**
   * Fork this provider session into a new one instead of starting fresh
   * (aside chats). `cursor` is the source's `getForkCursor()` — the end of its
   * last completed turn — when the source is mid-turn; absent = fork it all.
   */
  forkFrom?: { sessionId: string; cursor?: string };
  /** Read-only side thread: the provider must not modify files. */
  readOnly?: boolean;
  model?: string;
  runtimeMode?: ProviderRuntimeMode;
  allowedTools?: string[];
  modelOptions?: ProviderModelOptions;
  bootstrapContext?: ProviderSessionBootstrap;
  /**
   * Provider config dir this chat is bound to (`InstanceInfo.configDir`).
   * Claude pins it as `CLAUDE_CONFIG_DIR` on the spawn so a resume runs under
   * the account whose transcript it continues. Absent = `config.providerDirs`.
   */
  configDir?: string;
  /**
   * Relay's MCP endpoint plus this chat's bearer token. Set only for
   * providers advertising `supportsRelayOrchestration`; the driver injects
   * the server into the session and adds the orchestration instructions.
   */
  relayMcp?: RelayMcpEndpoint;
  /** Directories outside the chat's cwd it may read and write (its Workstream's folder). */
  additionalDirectories?: string[];
  /**
   * The chat's token totals so far, on a resume. Claude counts usage per
   * process, so its driver continues from these; Codex reports whole-thread
   * totals itself and ignores them.
   */
  initialStats?: SessionStats;
}

interface ProviderCaptureContext {
  proc: ProviderSession;
  binding?: ProviderRuntimeBinding;
  fallbackSessionId?: string;
  workingDirectory: string;
  providerDirs: Record<ProviderKind, string>;
}

export interface DiscoveredExternalSession {
  provider: ProviderKind;
  cwd: string;
  transcriptPath: string;
  sessionId: string;
  pid?: number;
}

export interface ProviderDiscoveryTiming {
  provider: ProviderKind;
  ms: number;
  sessionCount: number;
}

export interface LiveExternalDiscoveryResult {
  sessions: DiscoveredExternalSession[];
  timings: ProviderDiscoveryTiming[];
}

interface ProviderExternalDiscoveryContext extends ProviderDriverContext {
  excludePids: Set<number>;
  runningProcessCwds?: Map<string, Map<string, { count: number; pids: number[] }>>;
  /**
   * How recently a transcript must have been written to count as a live
   * session without a matching process. Only drivers whose sessions can run
   * without a discoverable local process (Codex Desktop) consult it.
   */
  transcriptActivityWindowMs?: number;
  /**
   * Every config dir per provider whose transcripts may hold a live external
   * session: the default (`providerDirs[provider]`) first, then each account
   * login's dir. A terminal session under a non-default account writes its
   * transcript there, so Claude pairs a cwd's process with the newest JSONL
   * across `providerRoots.claude` and Codex reads `providerRoots.codex` (one
   * `CODEX_HOME` per login). Absent = default only.
   */
  providerRoots?: Partial<Record<ProviderKind, string[]>>;
}

/**
 * Everything a driver may need to locate one delegated agent's transcript on
 * disk. Reading history must never boot/resume a session, so drivers only get
 * file-system facts here — no live session handle.
 */
export interface ProviderAgentHistoryContext {
  providerDirs: Record<ProviderKind, string>;
  /** Parent chat's transcript path when known (Claude child files live beside it). */
  transcriptPath?: string;
  /** Parent chat's provider session id (Claude session uuid / Codex root thread id). */
  sessionId?: string;
  workingDirectory: string;
  /** Relay agent key (`AgentInfo.agentId`). */
  agentId: string;
  /** Provider-native id (`AgentInfo.providerAgentId`) when the chat has seen one. */
  providerAgentId?: string;
  /** InstanceManager's cached Claude JSONL parser (mtime/size LRU — same machinery as hydrate). */
  parseClaudeTranscript: (filePath: string) => ProviderTranscriptParseResult;
}

interface ProviderDriver {
  kind: ProviderKind;
  capabilities: ProviderCapabilities;
  isAvailable(context: ProviderDriverContext): boolean;
  createSession(
    config: CoreConfig,
    options: ProviderSessionOptions | undefined,
    context: ProviderDriverContext,
  ): ProviderSession;
  getModels(context: ProviderDriverContext): Promise<ProviderModelOption[]>;
  parseTranscript(
    filePath: string,
    parseClaudeTranscript: (filePath: string) => ProviderTranscriptParseResult,
  ): ProviderTranscriptParseResult;
  resolveManagedTranscriptPath(options: {
    providerDirs: Record<ProviderKind, string>;
    sessionId?: string;
    transcriptPath?: string;
    workingDirectory?: string;
  }): string | undefined;
  captureManagedSession(
    context: ProviderCaptureContext,
  ): { sessionId: string; transcriptPath?: string } | null;
  /**
   * The directory a session is working in when the provider moved it away
   * from its spawn cwd mid-session (Claude `EnterWorktree`). Null when it is in
   * its spawn cwd. File-system read only; must be cheap enough per watcher tick.
   */
  readSessionWorkingDirectory?(transcriptPath: string): string | null;
  /**
   * The highest reasoning effort the login's settings allow for a model
   * (undefined = uncapped). `configDir` is the login's dir, or undefined for
   * the server's own. File-system read only.
   */
  readModelEffortCaps?(
    configDir: string | undefined,
  ): (modelId: string) => ReasoningEffort | undefined;
  discoverExternalSessions?(
    context: ProviderExternalDiscoveryContext,
  ): Promise<DiscoveredExternalSession[]>;
  /**
   * Read one delegated agent's transcript from disk, with every message
   * stamped `agentId = context.agentId`. Null when unavailable. Must not start
   * or resume any provider process.
   */
  readAgentHistory?(context: ProviderAgentHistoryContext): Promise<HistoryEntry[] | null>;
  readAgentModel?(context: ProviderAgentHistoryContext): string | undefined;
  /** Path of a delegated agent's own transcript file, when it exists. Lookup only. */
  resolveAgentTranscriptPath?(context: ProviderAgentHistoryContext): string | undefined;
  /**
   * Account logins (`ProviderCapabilities.supportsAccountLogins`): ask the
   * provider which login a config dir holds. `probeAccountIdentity` may spawn
   * a short-lived provider process and caches per dir; `getAccountIdentitySnapshot`
   * is a synchronous cache read that never probes.
   */
  probeAccountIdentity?(
    configDir: string,
    logger: CoreConfig["logger"],
    options: { force?: boolean },
  ): Promise<ProviderAccountIdentitySnapshot>;
  getAccountIdentitySnapshot?(configDir: string): ProviderAccountIdentitySnapshot;
  /**
   * The Skills & Plugins catalog for one project directory and login
   * (`configDir` absent = the server's own). May spawn a short-lived
   * provider process (never a chat session). Providers without it get the
   * filesystem scan from `skills.ts`.
   */
  listSkillCatalog?(context: {
    cwd: string;
    configDir: string | undefined;
    logger: CoreConfig["logger"];
  }): Promise<ProviderSkillCatalog>;
}

/** The probed half of `AccountLoginStatus` — what a driver knows about one config dir. */
export type ProviderAccountIdentitySnapshot = Pick<
  AccountLoginStatus,
  "probeState" | "identity" | "probeError" | "probedAt"
>;

/**
 * Claude writes each subagent's transcript next to the parent's:
 * `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl`. Returns undefined
 * when either id is missing; existence is the caller's check.
 */
export function resolveClaudeAgentTranscriptPath(
  parentTranscriptPath: string | undefined,
  providerAgentId: string | undefined,
): string | undefined {
  if (!parentTranscriptPath || !providerAgentId) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(providerAgentId)) return undefined;
  const stem = basename(parentTranscriptPath).replace(/\.jsonl$/, "");
  return join(dirname(parentTranscriptPath), stem, "subagents", `agent-${providerAgentId}.jsonl`);
}

/** Attribute the child's own messages without overwriting nested agent attribution. */
function attributeHistoryToAgent(history: HistoryEntry[], agentId: string): HistoryEntry[] {
  return history.map((entry) => {
    const message = entry.message;
    switch (message.type) {
      case "output":
      case "activity":
      case "user":
        return message.agentId ? entry : { ...entry, message: { ...message, agentId } };
      case "agent_update":
        // A grandchild announced inside the child transcript: keep its own key,
        // but record who spawned it when the child didn't say.
        return message.agent.parentAgentId
          ? entry
          : {
              ...entry,
              message: { ...message, agent: { ...message.agent, parentAgentId: agentId } },
            };
      default:
        return entry;
    }
  });
}

type ClaudeSdkModelInfo = NonNullable<ReturnType<typeof getSdkDiscoveredModels>>[number];

/** Strip the CLI's 1M-context alias suffix (e.g. "claude-opus-4-8[1m]"). */
function stripClaude1mSuffix(id: string): string {
  return id.replace(/\[1m\]$/i, "");
}

/**
 * Strip gateway provider prefix from a model id so the canonical claude-* id
 * is visible. Examples:
 *   "vertex_ai/claude-sonnet-5"          → "claude-sonnet-5"
 *   "bedrock/anthropic.claude-opus-4-8"  → "claude-opus-4-8"
 *   "foundry/claude-haiku-4-5-20251001"  → "claude-haiku-4-5-20251001"
 */
function stripGatewayPrefix(modelId: string): string {
  return modelId.replace(/^[^/]+\/(?:anthropic\.)?/, "");
}

export function inferClaudeModelIdFromSdkInfo(model: ClaudeSdkModelInfo): string | null {
  // Newer CLIs report the canonical id directly — always prefer it. The
  // display-text fallbacks below exist only for CLIs that predate
  // `resolvedModel`; do not extend their family whitelist, new families are
  // covered by resolvedModel.
  if (model.resolvedModel?.startsWith("claude-")) return stripClaude1mSuffix(model.resolvedModel);
  if (model.value.startsWith("claude-")) return stripClaude1mSuffix(model.value);
  // Gateway providers (Vertex AI, Bedrock, Foundry) prefix the model id with
  // the provider name. Strip the prefix and retry the claude- check.
  const stripped = stripGatewayPrefix(model.value);
  if (stripped !== model.value && stripped.startsWith("claude-")) {
    return stripClaude1mSuffix(stripped);
  }
  const text = `${model.displayName ?? ""} ${model.description ?? ""}`;
  const match = text.match(/\b(Opus|Sonnet|Haiku|Fable)\s+(\d+)(?:\.(\d+))?\b/i);
  if (!match) return null;
  const family = match[1].toLowerCase();
  const major = match[2];
  const minor = match[3];
  return minor ? `claude-${family}-${major}-${minor}` : `claude-${family}-${major}`;
}

function resolveClaudeProjectDir(providerRoot: string, workingDirectory: string): string {
  const projectsDir = join(providerRoot, "projects");
  return join(projectsDir, workingDirectory.replace(/[^A-Za-z0-9_-]/g, "-"));
}

/**
 * `<sessionId>.jsonl` → path across every project dir under one Claude root,
 * built in one pass and reused briefly: restore can miss hundreds of rows in a
 * row, and a per-miss directory scan multiplies into tens of thousands of stats.
 */
const CLAUDE_TRANSCRIPT_INDEX_TTL_MS = 10_000;
const claudeTranscriptIndex = new Map<string, { builtAt: number; paths: Map<string, string> }>();

/** `<sessionId>.jsonl` in any project dir under the root — wherever the CLI last relocated it. */
function findClaudeTranscriptBySessionId(
  providerRoot: string,
  sessionId: string,
): string | undefined {
  const fileName = `${sessionId}.jsonl`;
  const cached = claudeTranscriptIndex.get(providerRoot);
  if (cached && Date.now() - cached.builtAt < CLAUDE_TRANSCRIPT_INDEX_TTL_MS) {
    const hit = cached.paths.get(fileName);
    // A hit can go stale when the CLI relocates the file again; re-index then.
    if (!hit || existsSync(hit)) return hit;
  }
  const projectsDir = join(providerRoot, "projects");
  const paths = new Map<string, string>();
  let dirs: string[];
  try {
    dirs = readdirSync(projectsDir);
  } catch {
    claudeTranscriptIndex.delete(providerRoot);
    return undefined;
  }
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(join(projectsDir, dir));
    } catch {
      continue; // not a directory
    }
    for (const file of files) {
      if (file.endsWith(".jsonl")) paths.set(file, join(projectsDir, dir, file));
    }
  }
  claudeTranscriptIndex.set(providerRoot, { builtAt: Date.now(), paths });
  return paths.get(fileName);
}

function normalizeDiscoveryDirectory(directory: string): string {
  if (isRelayWorktreePath(directory)) {
    return resolveWorktreeOrigin(directory) ?? directory;
  }
  if (isGitWorktree(directory)) {
    return resolveAnyWorktreeOrigin(directory) ?? directory;
  }
  return directory;
}

function buildDiscoveryDirectoryCandidates(directory: string): string[] {
  const candidates = new Set<string>();
  const push = (value: string | null | undefined) => {
    if (!value) return;
    candidates.add(value);
    candidates.add(normalizeDiscoveryDirectory(value));
    if (existsSync(value)) {
      try {
        candidates.add(realpathSync(value));
      } catch {
        // best-effort canonicalization only
      }
    }
  };
  push(directory);
  return [...candidates];
}

function isRegisteredDiscoveryDirectory(
  directory: string,
  registeredDirectories?: Set<string>,
): boolean {
  if (!registeredDirectories || registeredDirectories.size === 0) return true;
  if (registeredDirectories.has(directory)) return true;
  if (existsSync(directory)) {
    try {
      if (registeredDirectories.has(realpathSync(directory))) return true;
    } catch {
      // best-effort canonicalization only
    }
  }
  for (const candidate of buildDiscoveryDirectoryCandidates(directory)) {
    if (registeredDirectories.has(candidate)) return true;
  }
  return false;
}

async function findRunningProcessCwdsAsync(
  commandName: string,
  excludePids: Set<number>,
): Promise<Map<string, { count: number; pids: number[] }>> {
  const all = await findRunningProcessCwdsByCommandAsync([commandName], excludePids);
  return all.get(commandName) ?? new Map();
}

async function findRunningProcessCwdsByCommandAsync(
  commandNames: string[],
  excludePids: Set<number>,
): Promise<Map<string, Map<string, { count: number; pids: number[] }>>> {
  const names = new Set(commandNames);
  const grouped = new Map<string, Map<string, { count: number; pids: number[] }>>();
  for (const name of names) {
    grouped.set(name, new Map());
  }

  try {
    if (names.size === 0) return grouped;

    const { stdout: psOutput } = await execFileAsync("ps", ["-eo", "pid=,ppid=,comm="], {
      encoding: "utf-8",
      timeout: 5000,
    });

    const ppidByPid = new Map<number, number>();
    const candidates: Array<{ pid: number; command: string }> = [];
    for (const line of psOutput.split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = parseInt(match[1], 10);
      ppidByPid.set(pid, parseInt(match[2], 10));
      const command = match[3].split("/").pop() ?? match[3];
      if (!names.has(command)) continue;
      if (excludePids.has(pid)) continue;
      candidates.push({ pid, command });
    }

    // Exclude descendants of this Relay server process. SDK-managed provider
    // CLIs are spawned as children of Relay but don't expose their PID
    // (ProviderSession.pid is undefined for SDK sessions), so excludePids
    // can't cover them. Without this check they get mispaired with external
    // sessions' JSONLs, and takeover then SIGKILLs a managed session's process.
    const isRelayDescendant = (pid: number): boolean => {
      let current = ppidByPid.get(pid);
      for (let depth = 0; current !== undefined && current > 1 && depth < 64; depth++) {
        if (current === process.pid) return true;
        current = ppidByPid.get(current);
      }
      return false;
    };

    const pids: number[] = [];
    const commandByPid = new Map<number, string>();
    for (const { pid, command } of candidates) {
      if (isRelayDescendant(pid)) continue;
      pids.push(pid);
      commandByPid.set(pid, command);
    }

    if (pids.length === 0) return grouped;

    const BATCH_SIZE = 64;
    for (let offset = 0; offset < pids.length; offset += BATCH_SIZE) {
      const batch = pids.slice(offset, offset + BATCH_SIZE);
      const { stdout } = await execFileAsync(
        "lsof",
        ["-p", batch.join(","), "-a", "-d", "cwd", "-Fp", "-Fn"],
        { encoding: "utf-8", timeout: 5000 },
      );

      let currentPid: number | null = null;
      for (const line of stdout.split("\n")) {
        if (line.startsWith("p")) {
          const parsed = parseInt(line.slice(1), 10);
          currentPid = Number.isFinite(parsed) ? parsed : null;
          continue;
        }
        if (!line.startsWith("n/") || currentPid === null) continue;
        const command = commandByPid.get(currentPid);
        if (!command) continue;
        const cwd = line.slice(1);
        const cwdInfo =
          grouped.get(command) ?? new Map<string, { count: number; pids: number[] }>();
        const existing = cwdInfo.get(cwd) ?? { count: 0, pids: [] };
        existing.count++;
        existing.pids.push(currentPid);
        cwdInfo.set(cwd, existing);
        grouped.set(command, cwdInfo);
      }
    }
  } catch {
    return grouped;
  }

  return grouped;
}

async function discoverClaudeExternalSessions(
  context: ProviderExternalDiscoveryContext,
): Promise<DiscoveredExternalSession[]> {
  const cwdInfoMap =
    context.runningProcessCwds?.get("claude") ??
    (await findRunningProcessCwdsAsync("claude", context.excludePids));
  const sessions: DiscoveredExternalSession[] = [];
  // Every account's config dir is a candidate root: a terminal `claude` under
  // a non-default CLAUDE_CONFIG_DIR writes its transcript there, and pairing
  // it with the default root's newest JSONL would attach the wrong file.
  const roots = claudeDiscoveryRoots(context);
  for (const [cwd, info] of cwdInfoMap) {
    if (!isRegisteredDiscoveryDirectory(cwd, context.registeredDirectories)) continue;
    const jsonlPaths = findRecentJsonlsAcrossRoots(
      roots.map((root) => resolveClaudeProjectDir(root, cwd)),
      info.count,
    );
    for (let i = 0; i < jsonlPaths.length; i++) {
      const transcriptPath = jsonlPaths[i];
      const fileName = transcriptPath.split("/").pop() || "";
      sessions.push({
        provider: "claude",
        cwd,
        transcriptPath,
        sessionId: fileName.replace(".jsonl", ""),
        pid: info.pids[i],
      });
    }
  }
  return sessions;
}

/** Default root first, then each account login root — deduped, never empty. */
function claudeDiscoveryRoots(context: ProviderExternalDiscoveryContext): string[] {
  const roots = [context.providerDirs.claude, ...(context.providerRoots?.claude ?? [])];
  return [...new Set(roots.filter((root): root is string => !!root))];
}

/** The `count` most recently modified JSONLs across several project dirs (missing dirs skipped). */
function findRecentJsonlsAcrossRoots(projectDirs: string[], count: number): string[] {
  const candidates: Array<{ path: string; mtime: number }> = [];
  for (const projectDir of new Set(projectDirs)) {
    if (!existsSync(projectDir)) continue;
    let files: string[];
    try {
      files = readdirSync(projectDir).filter((file) => file.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const fullPath = join(projectDir, file);
      try {
        candidates.push({ path: fullPath, mtime: statSync(fullPath).mtimeMs });
      } catch {
        // vanished between readdir and stat
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates.slice(0, count).map((entry) => entry.path);
}

async function discoverCodexExternalSessions(
  context: ProviderExternalDiscoveryContext,
): Promise<DiscoveredExternalSession[]> {
  const cwdInfoMap =
    context.runningProcessCwds?.get("codex") ??
    (await findRunningProcessCwdsAsync("codex", context.excludePids));
  // Process-backed cwds plus still-being-written rollouts (Codex Desktop
  // exposes no `codex` process with the project cwd) — see codex-discovery.ts.
  // Every Codex home (one per account login) can hold a live rollout; rollout
  // paths are absolute, so candidates from different homes never collide.
  const roots = [
    ...new Set(
      (context.providerRoots?.codex ?? [context.providerDirs.codex]).filter(
        (root): root is string => !!root,
      ),
    ),
  ];
  const selected = selectCodexExternalTranscripts({
    transcripts: roots.flatMap((root) => listCodexTranscripts(root)),
    readMeta: (candidate) => readCodexSessionMeta(candidate.path, candidate.mtime),
    processCwds: cwdInfoMap,
    isRegisteredDirectory: (cwd) =>
      isRegisteredDiscoveryDirectory(cwd, context.registeredDirectories),
    activeSince:
      Date.now() -
      (context.transcriptActivityWindowMs ?? DEFAULT_CODEX_TRANSCRIPT_ACTIVITY_WINDOW_MS),
  });
  return selected.map((transcript) => ({
    provider: "codex",
    cwd: transcript.cwd,
    transcriptPath: transcript.path,
    sessionId: transcript.sessionId,
    pid: transcript.pid,
  }));
}

/**
 * Terminal `agy` sessions: an `agy` process in a registered cwd, paired with
 * that cwd's conversations. `last_conversations.json` names the one the CLI
 * resumes there; other recent conversations in the same workspace fill in
 * when several processes share a cwd.
 *
 * Nothing ties an `agy` process to its conversation (it holds no transcript
 * open), so a PID is attached only when one process runs in the cwd. With
 * several, the sessions are listed without PIDs: takeover signals a PID, and
 * a guessed pairing could stop someone else's terminal chat.
 */
export async function discoverAntigravityExternalSessions(
  context: ProviderExternalDiscoveryContext,
): Promise<DiscoveredExternalSession[]> {
  const cwdInfoMap =
    context.runningProcessCwds?.get("agy") ??
    (await findRunningProcessCwdsAsync("agy", context.excludePids));
  if (cwdInfoMap.size === 0) return [];
  const home = context.providerDirs.antigravity;
  const dataDir = antigravityDataDir(home);
  const metadata = readAntigravityConversationMetadata(dataDir);
  let lastByCwd: Record<string, string> = {};
  try {
    lastByCwd = JSON.parse(
      readFileSync(join(dataDir, "cache", "last_conversations.json"), "utf-8"),
    ) as Record<string, string>;
  } catch {
    // no conversation started from the terminal yet
  }
  const sessions: DiscoveredExternalSession[] = [];
  for (const [cwd, info] of cwdInfoMap) {
    if (!isRegisteredDiscoveryDirectory(cwd, context.registeredDirectories)) continue;
    const ids: string[] = [];
    const last = lastByCwd[cwd];
    if (typeof last === "string") ids.push(last);
    const recent = [...metadata.values()]
      .filter((meta) => !meta.internal && meta.workspaces[0] === cwd && meta.id !== last)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const meta of recent) ids.push(meta.id);
    let index = 0;
    for (const sessionId of ids) {
      if (index >= info.count) break;
      const transcriptPath = antigravityTranscriptPath(home, sessionId);
      if (!existsSync(transcriptPath)) continue;
      sessions.push({
        provider: "antigravity",
        cwd,
        transcriptPath,
        sessionId,
        ...(info.count === 1 && info.pids.length === 1 ? { pid: info.pids[0] } : {}),
      });
      index++;
    }
  }
  return sessions;
}

function createClaudeSession(
  config: CoreConfig,
  options: ProviderSessionOptions | undefined,
  context: ProviderDriverContext,
): ProviderSession {
  // The chat's bound account wins over the server default: a resume must run
  // under the config dir its transcript lives in, and a new chat under the
  // profile it was created with.
  const configDir = options?.configDir ?? config.providerDirs.claude;
  if (context.sdkQueryFn) {
    return createSdkSessionSync(
      {
        cwd: config.workingDirectory,
        model: options?.model,
        reasoningEffort: options?.modelOptions?.reasoningEffort,
        fastMode: options?.modelOptions?.fastMode,
        runtimeMode: options?.runtimeMode ?? config.defaultRuntimeMode,
        resumeSessionId: options?.resumeSessionId,
        forkFrom: options?.forkFrom,
        readOnly: options?.readOnly,
        logger: config.logger,
        processTimeout: config.processTimeout,
        allowedTools: options?.allowedTools,
        bootstrapContext: options?.bootstrapContext,
        additionalDirectories: options?.additionalDirectories,
        configDir,
        relayMcp: options?.relayMcp,
        initialStats: options?.initialStats,
      },
      context.sdkQueryFn as Parameters<typeof createSdkSessionSync>[1],
    );
  }

  if (options?.forkFrom || options?.readOnly) {
    throw new Error("Aside chats need the Claude Agent SDK");
  }
  // The legacy process reads `config.providerDirs.claude` for its spawn env.
  if (configDir && configDir !== config.providerDirs.claude) {
    config = { ...config, providerDirs: { ...config.providerDirs, claude: configDir } };
  }
  const proc = options?.resumeSessionId
    ? new ClaudeProcess(config, {
        resumeSessionId: options.resumeSessionId,
        model: options?.model,
        runtimeMode: options?.runtimeMode,
      })
    : new ClaudeProcess(config, {
        model: options?.model,
        runtimeMode: options?.runtimeMode,
      });

  if (options?.allowedTools) {
    for (const tool of options.allowedTools) {
      proc.addAllowedTool(tool);
    }
  }

  return proc;
}

const PROVIDER_DRIVERS: Record<ProviderKind, ProviderDriver> = {
  claude: {
    kind: "claude",
    capabilities: DEFAULT_PROVIDER_CAPABILITIES.claude,
    isAvailable() {
      return isClaudeInstalled();
    },
    createSession(config, options, context) {
      return createClaudeSession(config, options, context);
    },
    async getModels(context) {
      // The discovery cache is per config dir (one account = one dir). Kick a
      // background re-probe when the account's snapshot is stale so a
      // long-running server surfaces newly released models without a restart.
      // A non-default account with a cold cache awaits the probe instead (like
      // Codex): its first picker open should show that account's list, not
      // builtins. The default account keeps its non-blocking boot path — the
      // prewarm fills its entry.
      const configDir = context.providerDirs.claude;
      const refresh = refreshSdkDiscoveredModelsIfStale(context.logger, configDir);
      if (context.accountConfigDir && !getSdkDiscoveredModels(configDir)) {
        await refresh;
      } else {
        void refresh;
      }

      const sdkModels = getSdkDiscoveredModels(configDir);
      const builtins = getBuiltinProviderModels("claude");
      if (!sdkModels?.length) return builtins;

      // The SDK-discovered list is canonical (mirrors the Codex driver): new
      // models the CLI reports surface in SDK order without a catalog bump.
      // The builtin catalog only enriches metadata and appends still-valid
      // models the SDK no longer enumerates.

      // Programmatic per-model capabilities — derived from SDK metadata where
      // available. This is what makes e.g. new Opus higher reasoning tiers
      // surface in the UI without hardcoding it client-side.
      const claudeProviderCaps = DEFAULT_PROVIDER_CAPABILITIES.claude;
      const builtinEffortLevels = claudeProviderCaps.reasoningEffortLevels ?? [];
      const buildModelCapabilities = (
        sdkMatch: ClaudeSdkModelInfo | undefined,
        builtinOverride: Partial<ProviderCapabilities> | undefined,
      ): Partial<ProviderCapabilities> | undefined => {
        const override: Partial<ProviderCapabilities> = { ...(builtinOverride ?? {}) };
        if (sdkMatch) {
          if (typeof sdkMatch.supportsEffort === "boolean") {
            override.supportsReasoningEffort = sdkMatch.supportsEffort;
          }
          if (sdkMatch.supportedEffortLevels && sdkMatch.supportedEffortLevels.length > 0) {
            const allowed = new Set<string>(sdkMatch.supportedEffortLevels);
            // Ultracode isn't an SDK effort level; it needs an xhigh-capable model.
            if (allowed.has("xhigh")) allowed.add("ultracode");
            // Use per-model levels as filter base (preserves per-model isDefault),
            // falling back to provider-level levels for SDK-only extras.
            const baseLevels = override.reasoningEffortLevels ?? builtinEffortLevels;
            const filtered = baseLevels.filter((level) => allowed.has(level.effort));
            if (filtered.length > 0) override.reasoningEffortLevels = filtered;
          }
          if (typeof sdkMatch.supportsFastMode === "boolean") {
            override.supportsFastMode = sdkMatch.supportsFastMode;
          }
        }
        return Object.keys(override).length > 0 ? override : undefined;
      };

      const builtinById = new Map(builtins.map((b) => [b.id, b]));
      const defaultEntry = sdkModels.find((m) => m.value === "default");
      const defaultId = defaultEntry ? inferClaudeModelIdFromSdkInfo(defaultEntry) : null;

      const discovered: ProviderModelOption[] = [];
      const seenIds = new Set<string>();
      const seenLabels = new Set<string>();
      for (const m of sdkModels) {
        if (m.value === "default") continue;
        // Fall back to the raw alias for entries we can't canonicalize — the
        // CLI accepts its own alias values as --model.
        const id = inferClaudeModelIdFromSdkInfo(m) ?? m.value;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const builtin = builtinById.get(id);
        const label = findProviderModelLabel("claude", id) ?? m.displayName ?? id;
        seenLabels.add(label);
        const capabilities = buildModelCapabilities(m, builtin?.capabilities);
        discovered.push({
          provider: "claude" as const,
          id,
          label,
          description: m.description || builtin?.description,
          isDefault: defaultId !== null && id === defaultId,
          ...(capabilities ? { capabilities } : {}),
        });
      }

      // Builtin catalog entries the SDK didn't report stay selectable below
      // the discovered list — the Claude API accepts full model IDs even when
      // the SDK's alias list doesn't enumerate them, so removing them would
      // make valid choices disappear without actually preventing session use.
      const extras = builtins
        .filter((b) => !seenIds.has(b.id) && !seenLabels.has(b.label))
        .map((b) => ({ ...b, isDefault: false }));

      const models = [...discovered, ...extras];
      if (models.some((model) => model.isDefault)) return models;
      const defaultModel = resolveProviderDefaultModelOption("claude", models);
      return models.map((model) => ({
        ...model,
        isDefault: model.id === defaultModel?.id,
      }));
    },
    parseTranscript(filePath, parseClaudeTranscript) {
      return parseClaudeTranscript(filePath);
    },
    async readAgentHistory(context) {
      // The Relay key is the spawning tool_use id; the file is named by the
      // provider agent id, so we need the latter. Without it there is nothing
      // to read — "unknown stays unknown".
      if (!context.providerAgentId) return null;
      const parentPath =
        context.transcriptPath ??
        (context.sessionId
          ? join(
              resolveClaudeProjectDir(context.providerDirs.claude, context.workingDirectory),
              `${context.sessionId}.jsonl`,
            )
          : undefined);
      const childPath = resolveClaudeAgentTranscriptPath(parentPath, context.providerAgentId);
      if (!childPath || !existsSync(childPath)) return null;
      const parsed = context.parseClaudeTranscript(childPath);
      return attributeHistoryToAgent(parsed.history, context.agentId);
    },
    readAgentModel(context) {
      const path = this.resolveAgentTranscriptPath!(context);
      return path ? readAgentModelFromTranscript(path, "claude") : undefined;
    },
    resolveAgentTranscriptPath(context) {
      const parentPath =
        context.transcriptPath ??
        (context.sessionId
          ? join(
              resolveClaudeProjectDir(context.providerDirs.claude, context.workingDirectory),
              `${context.sessionId}.jsonl`,
            )
          : undefined);
      return resolveClaudeAgentTranscriptPath(parentPath, context.providerAgentId);
    },
    resolveManagedTranscriptPath(options) {
      const derivedPath =
        options.sessionId && options.workingDirectory
          ? join(
              resolveClaudeProjectDir(options.providerDirs.claude, options.workingDirectory),
              `${options.sessionId}.jsonl`,
            )
          : undefined;
      if (options.transcriptPath && existsSync(options.transcriptPath)) {
        // A Claude transcript is named `<sessionId>.jsonl`. A stored path naming
        // another session while this session's own file exists is a mispairing
        // (see captureManagedSession) — repair it instead of reading another
        // chat's transcript.
        const namesOtherSession =
          options.sessionId && basename(options.transcriptPath) !== `${options.sessionId}.jsonl`;
        if (!namesOtherSession || !derivedPath || !existsSync(derivedPath)) {
          return options.transcriptPath;
        }
      }
      if (derivedPath && existsSync(derivedPath)) return derivedPath;
      // EnterWorktree/ExitWorktree relocate the transcript into the new cwd's
      // project dir, so neither the stored nor the derived path may exist.
      const relocated = options.sessionId
        ? findClaudeTranscriptBySessionId(options.providerDirs.claude, options.sessionId)
        : undefined;
      return relocated ?? derivedPath ?? options.transcriptPath;
    },
    readSessionWorkingDirectory(transcriptPath) {
      return readClaudeWorktreeState(transcriptPath)?.worktreePath ?? null;
    },
    readModelEffortCaps(configDir) {
      const caps = readClaudeEffortCaps(configDir ?? resolveClaudeConfigDir());
      return (modelId) => claudeEffortCapForModel(caps, modelId);
    },
    captureManagedSession(context) {
      const binding = context.binding ?? context.proc.getRuntimeBinding();
      const runtimeSessionId = binding.providerSessionId ?? context.fallbackSessionId;
      const projectDir = resolveClaudeProjectDir(
        context.providerDirs.claude,
        context.workingDirectory,
      );
      if (!existsSync(projectDir)) {
        return runtimeSessionId ? { sessionId: runtimeSessionId } : null;
      }

      // With a known session id the transcript path is determined, even if
      // the CLI hasn't flushed the file yet. Never fall through to the
      // newest-file guess: with concurrent chats in one project that is
      // another chat's transcript.
      if (runtimeSessionId) {
        return {
          sessionId: runtimeSessionId,
          transcriptPath: join(projectDir, `${runtimeSessionId}.jsonl`),
        };
      }

      const files = readdirSync(projectDir)
        .filter((file) => file.endsWith(".jsonl"))
        .map((file) => {
          const fullPath = join(projectDir, file);
          try {
            return { path: fullPath, mtime: statSync(fullPath).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { path: string; mtime: number } => entry !== null)
        .sort((a, b) => b.mtime - a.mtime);

      if (files.length === 0) {
        return runtimeSessionId ? { sessionId: runtimeSessionId } : null;
      }

      const newest = files[0];
      const fileName = newest.path.split("/").pop() || "";
      return {
        sessionId: runtimeSessionId ?? fileName.replace(".jsonl", ""),
        transcriptPath: newest.path,
      };
    },
    discoverExternalSessions(context) {
      return discoverClaudeExternalSessions(context);
    },
    probeAccountIdentity(configDir, logger, options) {
      return probeClaudeAccountIdentity(configDir, logger, options);
    },
    listSkillCatalog({ cwd, configDir, logger }) {
      return listClaudeSkillCatalog({ cwd, configDir, logger });
    },
    getAccountIdentitySnapshot(configDir) {
      return getClaudeAccountIdentitySnapshot(configDir);
    },
  },
  codex: {
    kind: "codex",
    capabilities: DEFAULT_PROVIDER_CAPABILITIES.codex,
    isAvailable() {
      return isCodexInstalled();
    },
    createSession(config, options) {
      // `config.providerDirs.codex` is the chat's bound Codex home (the manager
      // rebinds it per instance); every spawn of the session pins CODEX_HOME
      // to it, so a resume runs under the login whose rollout it continues.
      return new CodexAppServerSession({
        codexHome: config.providerDirs.codex,
        cwd: config.workingDirectory,
        model: options?.model,
        runtimeMode: options?.runtimeMode ?? config.defaultRuntimeMode,
        resumeSessionId: options?.resumeSessionId,
        forkFrom: options?.forkFrom,
        readOnly: options?.readOnly,
        logger: config.logger,
        processTimeout: config.processTimeout,
        modelOptions: options?.modelOptions,
        bootstrapContext: options?.bootstrapContext,
        relayMcp: options?.relayMcp,
        additionalDirectories: options?.additionalDirectories,
      });
    },
    async getModels(context) {
      // Prefer the pre-warm cache populated at server boot so the first
      // /api/provider-models?provider=codex hit doesn't pay the cost of
      // spawning `codex app-server`. On a warm cache, kick a background
      // re-probe when stale so a long-running server picks up models added by
      // a CLI update (including Relay's own provider-update flow) without a
      // restart; on a cold cache, await the probe directly. The cache is per
      // Codex home (one account login = one home): `providerDirs.codex` is the
      // server's own home, or the account's when `accountConfigDir` is set, so
      // a second account's first picker open probes (and shows) its own list.
      const codexHome = context.providerDirs.codex;
      const cached = getCachedCodexModels(codexHome);
      if (cached) {
        void refreshCodexModelsIfStale({ logger: context.logger, codexHome });
      } else {
        await refreshCodexModelsIfStale({ logger: context.logger, codexHome });
      }
      const discovered = getCachedCodexModels(codexHome) ?? [];
      if (discovered.length === 0) {
        return getBuiltinProviderModels("codex");
      }

      // Discovered list is canonical — new models the Codex binary reports
      // should surface even if we haven't added them to the builtin catalog.
      // Builtins still contribute polished labels + any per-model capability
      // overrides (Codex JSON-RPC doesn't expose capability metadata today).
      const builtinById = new Map(
        getBuiltinProviderModels("codex").map((model) => [model.id, model]),
      );
      // Default resolution: trust the binary's `isDefault` if any model is
      // marked. Otherwise fall back to our builtin catalog's default mark so
      // a predictable model (e.g. gpt-5.4) is selected. Without this, Codex
      // binaries that don't report `isDefault` would leave no model marked,
      // and `resolveProviderDefaultModelOption` would fall through to
      // `candidateModels[0]` — whatever the binary happened to list first.
      const discoveredHasDefault = discovered.some((model) => model.isDefault);
      const mergedModels = discovered.map((model) => {
        const builtin = builtinById.get(model.id);
        if (!builtin) {
          return {
            ...model,
            label:
              model.label && model.label !== model.id
                ? model.label
                : (findProviderModelLabel("codex", model.id) ?? model.label),
          };
        }
        const isDefault = discoveredHasDefault
          ? model.isDefault
          : (builtin.isDefault ?? model.isDefault);
        return {
          ...model,
          label: builtin.label || model.label,
          description: model.description ?? builtin.description,
          // Prefer discovered metadata where available; fall back to builtin.
          hidden: model.hidden ?? builtin.hidden,
          isDefault,
          availabilityNote: model.availabilityNote ?? builtin.availabilityNote,
          upgradeTo: model.upgradeTo ?? builtin.upgradeTo,
          ...(builtin.capabilities ? { capabilities: builtin.capabilities } : {}),
        };
      });
      if (mergedModels.some((model) => model.isDefault)) {
        return mergedModels;
      }
      const defaultModel = resolveProviderDefaultModelOption("codex", mergedModels);
      return mergedModels.map((model) => ({
        ...model,
        isDefault: model.id === defaultModel?.id,
      }));
    },
    parseTranscript(filePath) {
      const parsed = parseCodexTranscript(filePath);
      return {
        cwd: parsed.cwd,
        history: parsed.history,
        tasks: parsed.tasks,
        files: parsed.files,
        stats: parsed.stats,
      };
    },
    async readAgentHistory(context) {
      // Codex: the Relay key *is* the child thread id (== providerAgentId).
      const threadId = context.providerAgentId ?? context.agentId;
      return readCodexAgentHistory(context.providerDirs.codex, threadId, {
        rootThreadId: context.sessionId,
      });
    },
    readAgentModel(context) {
      const path = this.resolveAgentTranscriptPath!(context);
      return path ? readAgentModelFromTranscript(path, "codex") : undefined;
    },
    resolveAgentTranscriptPath(context) {
      return resolveCodexAgentRolloutPath(
        context.providerDirs.codex,
        context.providerAgentId ?? context.agentId,
      );
    },
    resolveManagedTranscriptPath(options) {
      if (options.transcriptPath && existsSync(options.transcriptPath)) {
        return options.transcriptPath;
      }
      if (!options.sessionId) {
        return options.transcriptPath;
      }
      return (
        findCodexTranscriptPath(options.providerDirs.codex, options.sessionId) ??
        options.transcriptPath
      );
    },
    captureManagedSession(context) {
      const binding = context.binding ?? context.proc.getRuntimeBinding();
      const sessionId = binding.providerSessionId ?? context.fallbackSessionId;
      if (!sessionId) {
        return null;
      }
      return {
        sessionId,
        transcriptPath:
          findCodexTranscriptPath(context.providerDirs.codex, sessionId) ?? binding.transcriptPath,
      };
    },
    discoverExternalSessions(context) {
      return discoverCodexExternalSessions(context);
    },
    probeAccountIdentity(configDir, logger, options) {
      return probeCodexAccountIdentity(configDir, logger, options);
    },
    listSkillCatalog({ cwd, configDir, logger }) {
      return fetchCodexSkillCatalog({ cwd, codexHome: configDir, logger });
    },
    getAccountIdentitySnapshot(configDir) {
      return getCodexAccountIdentitySnapshot(configDir);
    },
  },
  antigravity: {
    kind: "antigravity",
    capabilities: DEFAULT_PROVIDER_CAPABILITIES.antigravity,
    isAvailable() {
      return isAntigravityInstalled();
    },
    createSession(config, options) {
      if (options?.forkFrom) {
        throw new Error("Antigravity can't fork a conversation");
      }
      return new AntigravityAcpSession({
        home: config.providerDirs.antigravity ?? resolveAntigravityHomeDir(),
        cwd: config.workingDirectory,
        model: options?.model,
        runtimeMode: options?.runtimeMode ?? config.defaultRuntimeMode,
        modelOptions: options?.modelOptions,
        resumeSessionId: options?.resumeSessionId,
        readOnly: options?.readOnly,
        bootstrapContext: options?.bootstrapContext,
        relayMcp: options?.relayMcp,
        additionalDirectories: options?.additionalDirectories,
        initialStats: options?.initialStats,
        logger: config.logger,
        processTimeout: config.processTimeout,
      });
    },
    async getModels(context) {
      // `agy models` is quick but still a process; serve the cache and
      // re-probe in the background once it is stale.
      const home = context.providerDirs.antigravity;
      if (getCachedAntigravityModels(home)) {
        void refreshAntigravityModelsIfStale({ home, logger: context.logger });
      } else {
        await refreshAntigravityModelsIfStale({ home, logger: context.logger });
      }
      const discovered = getCachedAntigravityModels(home) ?? [];
      return discovered.length > 0 ? discovered : getBuiltinProviderModels("antigravity");
    },
    parseTranscript(filePath) {
      const parsed = parseAntigravityTranscript(filePath);
      return {
        cwd: parsed.cwd,
        createdAt: parsed.createdAt,
        history: parsed.history,
        tasks: parsed.tasks,
        files: parsed.files,
        stats: parsed.stats,
      };
    },
    async readAgentHistory(context) {
      const childId = context.providerAgentId;
      if (!childId) return null;
      return readAntigravityAgentHistory(
        context.providerDirs.antigravity,
        childId,
        context.agentId,
      );
    },
    readAgentModel(context) {
      const path = this.resolveAgentTranscriptPath!(context);
      return path ? readAgentModelFromTranscript(path, "antigravity") : undefined;
    },
    resolveAgentTranscriptPath(context) {
      const childId = context.providerAgentId;
      if (!childId || !/^[A-Za-z0-9-]+$/.test(childId)) return undefined;
      const path = antigravityTranscriptPath(context.providerDirs.antigravity, childId);
      return existsSync(path) ? path : undefined;
    },
    resolveManagedTranscriptPath(options) {
      if (options.transcriptPath && existsSync(options.transcriptPath)) {
        return options.transcriptPath;
      }
      if (!options.sessionId) return options.transcriptPath;
      return antigravityTranscriptPath(options.providerDirs.antigravity, options.sessionId);
    },
    captureManagedSession(context) {
      const binding = context.binding ?? context.proc.getRuntimeBinding();
      const sessionId =
        binding.providerSessionId ??
        (binding.transcriptPath
          ? antigravitySessionIdFromTranscriptPath(binding.transcriptPath)
          : undefined) ??
        context.fallbackSessionId;
      if (!sessionId) return null;
      return {
        sessionId,
        transcriptPath: antigravityTranscriptPath(context.providerDirs.antigravity, sessionId),
      };
    },
    discoverExternalSessions(context) {
      return discoverAntigravityExternalSessions(context);
    },
  },
};

export function getProviderDriver(provider: ProviderKind): ProviderDriver {
  return PROVIDER_DRIVERS[provider];
}

/**
 * One provider's Skills & Plugins catalog for a project and login. Uses the
 * driver's `listSkillCatalog` when it has one; otherwise, or when that query
 * fails, the skill folders that provider reads (no plugins, no enabled state).
 */
export async function listProviderSkillCatalog(
  provider: ProviderKind,
  context: { cwd: string; configDir: string | undefined; logger: CoreConfig["logger"] },
): Promise<ProviderSkillCatalog> {
  const driver = getProviderDriver(provider);
  let error: string | undefined;
  if (driver.listSkillCatalog) {
    try {
      return await driver.listSkillCatalog(context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      context.logger.warn(`[ProviderRegistry] ${provider} skill catalog failed: ${message}`);
      error = `Couldn't ask ${getProviderDisplayName(provider)} for its skills; showing skill folders only.`;
    }
  }
  const prefix = getProviderCapabilities(provider).skillCatalog?.invocationPrefix;
  // Only this provider's login dir is scanned; the others are switched off.
  const skills = discoverSkills(context.cwd, {
    claudeDir: provider === "claude" ? (context.configDir ?? undefined) : null,
    codexDir: provider === "codex" ? (context.configDir ?? undefined) : null,
    providers: [provider],
  })
    .map(
      (skill): CatalogSkill => ({
        provider,
        kind: "skill",
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        scope: skill.source,
        path: skill.path,
        ...(prefix ? { invocation: catalogInvocation(prefix, skill.name) } : {}),
      }),
    )
    .sort(compareCatalogSkills);
  return { provider, source: "filesystem", ...(error ? { error } : {}), skills, plugins: [] };
}

export function isProviderAvailable(
  provider: ProviderKind,
  context: ProviderDriverContext,
): boolean {
  // Tolerate unknown/stale provider kinds (e.g. a persisted row or WS payload
  // naming a provider this build no longer registers) — report unavailable
  // rather than throwing on the undefined driver lookup.
  const driver = PROVIDER_DRIVERS[provider] as ProviderDriver | undefined;
  return driver?.isAvailable(context) ?? false;
}

// ─── Version advisory cache ─────────────────────────────────────────────────
//
// Background-refreshed in-memory cache: probes each available provider's
// installed CLI vs the latest npm version, stashes the result here, and
// `getProviderCapabilities()` merges it into the descriptor returned to the
// UI. First-paint descriptors carry no advisory (status reads as "unknown" on
// the client) — the probe completes a few seconds later and the next refetch
// of `/api/providers` picks up the populated advisory.

const ADVISORY_REFRESH_INTERVAL_MS = 30 * 60 * 1_000;
const versionAdvisoryCache = new Map<ProviderKind, ProviderVersionAdvisory>();
let advisoryRefreshTimer: NodeJS.Timeout | null = null;
const inflightProbes = new Map<ProviderKind, Promise<void>>();
const probeGenerations = new Map<ProviderKind, number>();

const PROVIDER_BINARY_LOCATORS: Partial<Record<ProviderKind, () => string | null>> = {
  claude: findClaudeBinary,
  codex: findCodexBinary,
  antigravity: findAntigravityBinary,
};

export function getCachedVersionAdvisory(
  provider: ProviderKind,
): ProviderVersionAdvisory | undefined {
  return versionAdvisoryCache.get(provider);
}

async function probeProviderVersionAdvisory(
  provider: ProviderKind,
  generation: number,
  options: { force?: boolean } = {},
): Promise<void> {
  const locator = PROVIDER_BINARY_LOCATORS[provider];
  if (!locator) return;
  const binaryPath = locator();
  const advisory = await buildVersionAdvisory({
    provider,
    binaryPath,
    force: options.force,
  });
  // A force-refresh may be started while an older background probe is still in
  // flight. Only the newest generation is allowed to publish so stale pre-update
  // results cannot overwrite the post-update advisory.
  if (probeGenerations.get(provider) === generation) {
    versionAdvisoryCache.set(provider, advisory);
  }
}

/**
 * Refresh advisories for one or all providers. Probes run in parallel; each
 * provider's probe is deduped via `inflightProbes` so concurrent callers (e.g.
 * UI mount + the background timer) share a single probe.
 *
 * Returns when all relevant probes complete. Never throws — individual probe
 * failures are absorbed by `buildVersionAdvisory()` which returns a status:
 * "unknown" advisory.
 */
export async function refreshProviderVersionAdvisories(
  options: {
    provider?: ProviderKind;
    force?: boolean;
  } = {},
): Promise<void> {
  const candidates: ProviderKind[] = options.provider
    ? [options.provider]
    : (Object.keys(PROVIDER_BINARY_LOCATORS) as ProviderKind[]);

  await Promise.all(
    candidates.map((provider) => {
      const existing = inflightProbes.get(provider);
      if (existing && !options.force) return existing;
      const generation = (probeGenerations.get(provider) ?? 0) + 1;
      probeGenerations.set(provider, generation);
      const probe = probeProviderVersionAdvisory(provider, generation, options).finally(() => {
        if (inflightProbes.get(provider) === probe) {
          inflightProbes.delete(provider);
        }
      });
      inflightProbes.set(provider, probe);
      return probe;
    }),
  );
}

export type ProviderUpdateOutcome = ProviderUpdateResult;

const inflightUpdates = new Map<ProviderKind, Promise<ProviderUpdateOutcome>>();

/**
 * Run the cached advisory's update command for a provider, then force-refresh
 * the advisory so callers see the post-update state. The command is always
 * server-derived (from `buildUpdateCommand`), never client-supplied.
 *
 * Concurrent calls for the same provider share a single run — a second
 * request while an update is in flight awaits the same result rather than
 * spawning a second package-manager process.
 */
export function runProviderUpdate(provider: ProviderKind): Promise<ProviderUpdateOutcome> {
  const existing = inflightUpdates.get(provider);
  if (existing) return existing;

  const run = (async (): Promise<ProviderUpdateOutcome> => {
    const advisory = versionAdvisoryCache.get(provider);
    if (
      !advisory ||
      advisory.status !== "behind_latest" ||
      !advisory.updateCommand ||
      !advisory.installMethod ||
      advisory.installMethod === "manual" ||
      !hasInstallableProviderUpdate(advisory)
    ) {
      return {
        status: "no_update",
        command: advisory?.updateCommand ?? null,
        output: "",
        message:
          "No automatic update is currently available through the detected install method. Re-check availability and try again.",
      };
    }
    const providerBinaryPath =
      advisory.installMethod === "native" ? PROVIDER_BINARY_LOCATORS[provider]?.() : null;
    const result = await executeUpdateCommand(advisory.updateCommand, advisory.installMethod, {
      providerBinaryPath,
    });
    // Re-probe regardless of outcome so the advisory reflects reality (the
    // command may have partially succeeded, or failed after upgrading).
    await refreshProviderVersionAdvisories({ provider, force: true });
    return describeProviderUpdateResult(advisory, versionAdvisoryCache.get(provider), result);
  })().finally(() => {
    inflightUpdates.delete(provider);
  });

  inflightUpdates.set(provider, run);
  return run;
}

function ensureAdvisoryRefreshTimer(): void {
  if (advisoryRefreshTimer) return;
  // Kick off an initial probe non-blocking; subsequent probes fire every 30min.
  void refreshProviderVersionAdvisories();
  advisoryRefreshTimer = setInterval(() => {
    void refreshProviderVersionAdvisories();
  }, ADVISORY_REFRESH_INTERVAL_MS);
  // Don't keep the process alive just for the version probe.
  advisoryRefreshTimer.unref?.();
}

export function listAvailableProviders(context: ProviderDriverContext): ProviderDescriptor[] {
  // Testing override: set RELAY_HIDE_PROVIDERS=1 to simulate no providers installed
  if (process.env.RELAY_HIDE_PROVIDERS === "1") {
    return [];
  }

  // Lazily start the background refresh on first descriptor request so test
  // environments that never call this don't accumulate stray intervals.
  ensureAdvisoryRefreshTimer();

  return (Object.keys(PROVIDER_DRIVERS) as ProviderKind[])
    .filter((provider) => isProviderAvailable(provider, context))
    .map((provider) => ({
      provider,
      label: getProviderDisplayName(provider),
      capabilities: getProviderCapabilities(provider),
    }));
}

export async function getProviderModels(
  provider: ProviderKind,
  context: ProviderDriverContext,
): Promise<ProviderModelOption[]> {
  return getProviderDriver(provider).getModels(context);
}

export function getProviderCapabilities(provider: ProviderKind): ProviderCapabilities {
  // Return static provider-level defaults. Per-model capability overrides
  // (derived from SDK discovery in getModels()) are applied via
  // mergeCapabilities() in the route — this avoids leaking capabilities from
  // one model onto another through provider-level aggregation.
  const base = getProviderDriver(provider).capabilities;
  const advisory = versionAdvisoryCache.get(provider);
  const effective = buildEffectiveProviderCapabilities(provider, base, advisory);
  // Always include a versionAdvisory if we have one cached; the UI uses its
  // presence (vs absence) to know whether the probe has completed yet.
  return advisory ? { ...effective, versionAdvisory: advisory } : effective;
}

const CODEX_WRITES_MIN_VERSION = "0.144.0";

function isTruthyEnvironmentValue(value: string | undefined): boolean {
  return value != null && ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function readClaudeUserSettings(): Record<string, unknown> | null {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isClaudeAutoModeAvailable(
  env: NodeJS.ProcessEnv = process.env,
  userSettings: Record<string, unknown> | null = readClaudeUserSettings(),
): boolean {
  if (userSettings?.disableAutoMode === "disable") return false;
  return [
    "CLAUDE_CODE_ENABLE_AUTO_MODE",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ].some((name) => isTruthyEnvironmentValue(env[name]));
}

export function buildEffectiveProviderCapabilities(
  provider: ProviderKind,
  base: ProviderCapabilities,
  advisory?: ProviderVersionAdvisory,
  options: {
    env?: NodeJS.ProcessEnv;
    claudeUserSettings?: Record<string, unknown> | null;
  } = {},
): ProviderCapabilities {
  const runtimeModes = { ...base.runtimeModes };

  if (provider === "codex") {
    const version = advisory?.currentVersion;
    const isValidVersion = !!version && /^v?\d+(?:\.\d+){0,2}(?:[-+]|$)/i.test(version);
    if (!isValidVersion || compareSemver(version, CODEX_WRITES_MIN_VERSION) < 0) {
      delete runtimeModes["writes-only"];
    }
  }

  if (
    provider === "claude" &&
    !isClaudeAutoModeAvailable(options.env, options.claudeUserSettings)
  ) {
    delete runtimeModes.auto;
  }

  return { ...base, runtimeModes };
}

export function createManagedProviderSession(
  provider: ProviderKind,
  config: CoreConfig,
  options: ProviderSessionOptions | undefined,
  context: ProviderDriverContext,
): ProviderSession {
  const driver = getProviderDriver(provider);
  if (!driver.isAvailable(context)) {
    const binary = provider === "codex" ? "Codex CLI" : getProviderDisplayName(provider);
    throw new Error(`${binary} is not available on this machine`);
  }
  const requestedMode = options?.runtimeMode ?? config.defaultRuntimeMode;
  const runtimeMode = getProviderCapabilities(provider).runtimeModes?.[requestedMode]
    ? requestedMode
    : "approval-required";
  return driver.createSession(config, { ...options, runtimeMode }, context);
}

/**
 * Hide reasoning-effort levels above what the login's settings allow, on the
 * provider capabilities (models no setting names) and on each model's
 * resolved capabilities.
 */
export function applyModelEffortCaps<M extends ProviderModelOption>(
  provider: ProviderKind,
  configDir: string | undefined,
  capabilities: ProviderCapabilities,
  models: M[],
): { capabilities: ProviderCapabilities; models: M[] } {
  const capFor = getProviderDriver(provider).readModelEffortCaps?.(configDir);
  if (!capFor) return { capabilities, models };
  const cap = (base: ProviderCapabilities, modelId: string | undefined): ProviderCapabilities => {
    const levels = capReasoningEffortLevels(base.reasoningEffortLevels, capFor(modelId ?? ""));
    return levels === base.reasoningEffortLevels
      ? base
      : { ...base, reasoningEffortLevels: levels };
  };
  return {
    capabilities: cap(capabilities, undefined),
    models: models.map((model) =>
      model.resolvedCapabilities
        ? { ...model, resolvedCapabilities: cap(model.resolvedCapabilities, model.id) }
        : model,
    ),
  };
}

export function readSessionWorkingDirectoryForProvider(
  provider: ProviderKind,
  transcriptPath: string,
): string | null {
  return getProviderDriver(provider).readSessionWorkingDirectory?.(transcriptPath) ?? null;
}

export function resolveManagedTranscriptPathForProvider(
  provider: ProviderKind,
  options: Parameters<ProviderDriver["resolveManagedTranscriptPath"]>[0],
): string | undefined {
  return getProviderDriver(provider).resolveManagedTranscriptPath(options);
}

export function parseTranscriptForProvider(
  provider: ProviderKind,
  filePath: string,
  parseClaudeTranscript: (filePath: string) => ProviderTranscriptParseResult,
): ProviderTranscriptParseResult {
  return getProviderDriver(provider).parseTranscript(filePath, parseClaudeTranscript);
}

/**
 * Read a delegated agent's transcript through its provider driver. Resolves
 * to null when the provider has no child-history support or the file is
 * missing. Never boots a session.
 */
export async function readAgentHistoryForProvider(
  provider: ProviderKind,
  context: ProviderAgentHistoryContext,
): Promise<HistoryEntry[] | null> {
  const driver = getProviderDriver(provider);
  if (!driver.readAgentHistory) return null;
  return driver.readAgentHistory(context);
}

/**
 * Probe which account a provider config dir is logged in as. Resolves to an
 * "unknown" snapshot for providers without account profiles, so routes never
 * branch on the provider name.
 */
export function probeProviderAccountIdentity(
  provider: ProviderKind,
  configDir: string,
  logger: CoreConfig["logger"],
  options: { force?: boolean } = {},
): Promise<ProviderAccountIdentitySnapshot> {
  const driver = getProviderDriver(provider);
  if (!driver.probeAccountIdentity) return Promise.resolve({ probeState: "unknown" });
  return driver.probeAccountIdentity(configDir, logger, options);
}

/** Cached identity for a provider config dir; never spawns anything. */
export function getProviderAccountIdentitySnapshot(
  provider: ProviderKind,
  configDir: string,
): ProviderAccountIdentitySnapshot {
  return (
    getProviderDriver(provider).getAccountIdentitySnapshot?.(configDir) ?? {
      probeState: "unknown",
    }
  );
}

export function resolveAgentTranscriptPathForProvider(
  provider: ProviderKind,
  context: ProviderAgentHistoryContext,
): string | undefined {
  return getProviderDriver(provider).resolveAgentTranscriptPath?.(context);
}

export function readAgentModelForProvider(
  provider: ProviderKind,
  context: ProviderAgentHistoryContext,
): string | undefined {
  return getProviderDriver(provider).readAgentModel?.(context);
}

export function captureManagedSessionForProvider(
  provider: ProviderKind,
  context: ProviderCaptureContext,
): { sessionId: string; transcriptPath?: string } | null {
  return getProviderDriver(provider).captureManagedSession(context);
}

export async function discoverLiveExternalSessions(
  context: ProviderDriverContext & Pick<ProviderExternalDiscoveryContext, "providerRoots">,
  excludePids: Set<number>,
  options: { transcriptActivityWindowMs?: number } = {},
): Promise<LiveExternalDiscoveryResult> {
  const activeProviders = getRegisteredProviders().filter((provider) => {
    const driver = getProviderDriver(provider);
    return driver.discoverExternalSessions && driver.isAvailable(context);
  });
  const processCommands = activeProviders.flatMap((provider) => {
    if (provider === "claude") return ["claude"];
    if (provider === "codex") return ["codex"];
    if (provider === "antigravity") return ["agy"];
    return [];
  });
  const runningProcessCwds = await findRunningProcessCwdsByCommandAsync(
    processCommands,
    excludePids,
  );

  const results = await Promise.all(
    activeProviders.map(async (provider) => {
      const driver = getProviderDriver(provider);
      const startedAt = performance.now();
      const sessions = await driver.discoverExternalSessions!({
        ...context,
        excludePids,
        runningProcessCwds,
        transcriptActivityWindowMs: options.transcriptActivityWindowMs,
      });
      return {
        provider,
        sessions,
        ms: performance.now() - startedAt,
      };
    }),
  );
  return {
    sessions: results.flatMap((result) => result.sessions),
    timings: results.map((result) => ({
      provider: result.provider,
      ms: result.ms,
      sessionCount: result.sessions.length,
    })),
  };
}

export function getRegisteredProviders(): ProviderKind[] {
  return Object.keys(PROVIDER_DRIVERS) as ProviderKind[];
}
