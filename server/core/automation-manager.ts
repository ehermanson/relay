/**
 * AutomationManager — durable scheduler, validator, runner, and lifecycle
 * coordinator for Relay Automations and one-shot in-chat follow-ups.
 *
 * Owns schedules, durable state, eligibility, budgets, timeouts, and policies.
 * Delegates provider execution, turn ownership, cancellation, and process
 * release to `InstanceManager`'s narrow automation hooks.
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import type { InstanceManager } from "#core/instance-manager.js";
import { MaxProcessesError } from "#core/instance-manager.js";
import { listWorktrees } from "#core/git.js";
import { getProviderCapabilities } from "#core/provider-registry.js";
import {
  buildAutomationRunMessage,
  buildScheduledFollowupMessage,
  exceedsRuntimeModeCeiling,
  resolveChildRuntimeMode,
} from "#core/orchestration/delegation.js";
import {
  AGENT_CREATE_RATE_LIMIT_PER_HOUR,
  AGENT_MIN_RECURRING_INTERVAL_MS,
  CONSECUTIVE_FAILURE_BREAKER,
  DEFAULT_AUTOMATION_TIMEOUT_MS,
  DEFAULT_DAILY_RUN_BUDGET,
  FOLLOWUP_BUSY_GRACE_MS,
  FOLLOWUP_CATCH_UP_WINDOW_MS,
  MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT,
  MAX_AUTOMATION_TIMEOUT_MS,
  MIN_AUTOMATION_TIMEOUT_MS,
  PENDING_INPUT_TIMEOUT_MS,
  RECURRING_CATCH_UP_WINDOW_MS,
  USER_MIN_RECURRING_INTERVAL_MS,
  computeNextRunAt,
  formatAutomationSchedule,
  presetToSchedule,
  resolveTimezone,
  validateAutomationSchedule,
} from "#core/automation-schedule.js";
import {
  DEFAULT_ACCOUNT_ID,
  type Automation,
  type AutomationDailyBudgetStatus,
  type AutomationKind,
  type AutomationPushPolicy,
  type AutomationRun,
  type AutomationRunConfigSnapshot,
  type AutomationRunOutcome,
  type AutomationRunTrigger,
  type AutomationScheduleKind,
  type AutomationSchedulePreset,
  type AutomationSummary,
  type InstanceInfo,
  type ProviderKind,
  type ProviderModelOptions,
  type ProviderRuntimeMode,
} from "#core/types.js";

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const DEFAULT_MAX_CONCURRENT_RUNS = 2;
const CAPACITY_RETRY_DEADLINE_MS = 30 * 60_000; // 30 minutes
const QUIET_CHAT_RETENTION_DAYS = 14;
const QUIET_CHAT_KEEP_PER_AUTOMATION = 50;
const RUN_HISTORY_RETENTION_DAYS = 90;
const RETENTION_SWEEP_INTERVAL_MS = 60 * 60_000; // 1 hour
const MAX_NAME_LENGTH = 100;
const MAX_PROMPT_LENGTH = 16_000;
const MAX_HEADLINE_LENGTH = 200;

export class AutomationError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = "AutomationError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface AutomationNotificationEvent {
  automationId: string;
  runId?: string;
  instanceId?: string;
  accountId: string;
  title: string;
  body: string;
  tag: string;
  url: string;
  kind: "attention" | "error" | "paused" | "budget" | "info";
}

export interface CreateAutomationInput {
  accountId?: string;
  projectId: string;
  workstreamId?: string | null;
  kind?: AutomationKind;
  name: string;
  prompt: string;
  scheduleKind?: AutomationScheduleKind;
  schedulePreset?: AutomationSchedulePreset | null;
  cronExpr?: string | null;
  intervalMs?: number | null;
  runAt?: number | null;
  timezone?: string | null;
  provider?: ProviderKind | null;
  model?: string | null;
  modelOptions?: ProviderModelOptions | null;
  runtimeMode?: ProviderRuntimeMode;
  checkoutPath?: string | null;
  targetInstanceId?: string | null;
  timeoutMs?: number;
  pushPolicy?: AutomationPushPolicy;
  enabled?: boolean;
}

export interface UpdateAutomationInput {
  name?: string;
  prompt?: string;
  workstreamId?: string | null;
  scheduleKind?: AutomationScheduleKind;
  schedulePreset?: AutomationSchedulePreset | null;
  cronExpr?: string | null;
  intervalMs?: number | null;
  runAt?: number | null;
  timezone?: string | null;
  provider?: ProviderKind | null;
  model?: string | null;
  modelOptions?: ProviderModelOptions | null;
  runtimeMode?: ProviderRuntimeMode;
  checkoutPath?: string | null;
  timeoutMs?: number;
  pushPolicy?: AutomationPushPolicy;
  enabled?: boolean;
}

export interface AutomationActorContext {
  source: "user" | "agent";
  accountId?: string;
  callerInstanceId?: string;
  callerProjectId?: string;
  callerMode?: ProviderRuntimeMode;
  /** True only for the narrow active-run self-pause exception. */
  selfPause?: boolean;
}

interface ActiveRunTracker {
  runId: string;
  automationId: string;
  kind: AutomationKind;
  instanceId: string;
  checkoutKey: string;
  timeoutMs: number;
  pushPolicy: AutomationPushPolicy;
  activeStartedAt: number;
  cumulativeActiveMs: number;
  waitingForInputSince: number | null;
  cancelling?: boolean;
  report?: {
    outcome: "quiet" | "attention";
    headline?: string;
    artifactId?: string;
  };
}

export interface AutomationManagerOptions {
  now?: () => number;
  tickIntervalMs?: number;
  maxConcurrentRuns?: number;
  dailyRunBudget?: number;
  wakeSettleDelayMs?: number;
}

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function offeredModesForProvider(provider: ProviderKind | null | undefined): ProviderRuntimeMode[] {
  if (!provider) {
    return ["approval-required", "writes-only", "auto", "full-access"];
  }
  const map = getProviderCapabilities(provider).runtimeModes;
  if (!map) return ["approval-required", "full-access"];
  return (Object.keys(map) as ProviderRuntimeMode[]).filter((m) => m !== "plan");
}

function normalizePathKey(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function sanitizeHeadline(text: string | undefined): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= MAX_HEADLINE_LENGTH
    ? cleaned
    : `${cleaned.slice(0, MAX_HEADLINE_LENGTH - 1).trimEnd()}…`;
}

function fallbackHeadline(lastText: string | undefined): string {
  const firstLine = lastText
    ?.split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  return sanitizeHeadline(firstLine) ?? "Completed without report — review output";
}

export class AutomationManager extends EventEmitter {
  private readonly instanceManager: InstanceManager;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly defaultDailyRunBudget: number;
  private readonly wakeSettleDelayMs: number;

  private tickTimer: NodeJS.Timeout | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;
  private wakeRetryTimer: NodeJS.Timeout | null = null;
  private readonly pendingReleaseTimers = new Set<NodeJS.Timeout>();
  private started = false;
  private held = false;
  private tickInFlight = false;
  private dispatchInFlight: Promise<void> | null = null;
  private dispatchPending = false;
  private inFlightAdmissions = 0;
  private reservedSlots = 0;
  private readonly reservedCheckouts = new Set<string>();
  private lastTickAt = 0;
  private wakeStaggerUntil = 0;

  /** Active runs keyed by `runId`. */
  private readonly activeRuns = new Map<string, ActiveRunTracker>();
  /** Fast reverse lookup `instanceId` -> `runId` for active runs. */
  private readonly activeRunByInstance = new Map<string, string>();
  /** Accounts that already received today's daily-budget notification (`accountId:dayKey`). */
  private readonly budgetNotifiedToday = new Set<string>();
  /** Per-chat agent rate-limit timestamps for creates/reschedules (`instanceId` -> epoch ms[]). */
  private readonly agentMutationLog = new Map<string, number[]>();

  private readonly onTurnEndBound: (
    instanceId: string,
    runId: string,
    outcome: { aborted?: boolean; error?: string; lastText?: string },
  ) => void;
  private readonly onInstanceStatusBound: (instanceId: string, info: InstanceInfo) => void;
  private readonly onHumanMessageBound: (instanceId: string) => void;
  private readonly onChatPinnedBound: (instanceId: string) => void;
  private readonly onChatRemovedBound: (
    instanceId: string,
    opts: { purged: boolean; preSendCleanup?: boolean },
  ) => void;
  private readonly onProjectRemovedBound: (projectId: string) => void;

  constructor(instanceManager: InstanceManager, options?: AutomationManagerOptions) {
    super();
    this.instanceManager = instanceManager;
    this.now = options?.now ?? (() => Date.now());
    this.tickIntervalMs = options?.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.maxConcurrentRuns = options?.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.defaultDailyRunBudget = options?.dailyRunBudget ?? DEFAULT_DAILY_RUN_BUDGET;
    this.wakeSettleDelayMs = options?.wakeSettleDelayMs ?? 3_000;

    this.onTurnEndBound = (instanceId, runId, outcome) => {
      this.handleTurnEnd(instanceId, runId, outcome);
    };
    this.onInstanceStatusBound = (instanceId, info) => {
      this.handleInstanceStatus(instanceId, info);
    };
    this.onHumanMessageBound = (instanceId) => {
      this.surfaceChatRun(instanceId);
    };
    this.onChatPinnedBound = (instanceId) => {
      this.surfaceChatRun(instanceId);
    };
    this.onChatRemovedBound = (instanceId, opts) => {
      this.handleChatRemoved(instanceId, opts.purged, opts.preSendCleanup === true);
    };
    this.onProjectRemovedBound = (projectId) => {
      this.handleProjectRemoved(projectId);
    };
  }

  private get db() {
    return this.instanceManager.sessionDb;
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  start(): void {
    if (this.started) return;
    this.started = true;
    this.held = false;
    this.lastTickAt = this.now();

    this.instanceManager.setAutomationRuntimeHooks({
      getPendingAdmissions: () => this.inFlightAdmissions,
      setHold: (hold) => this.setHold(hold),
    });

    this.instanceManager.on("automation:turn_end", this.onTurnEndBound);
    this.instanceManager.on("instance:status", this.onInstanceStatusBound);
    this.instanceManager.on("automation:human_message", this.onHumanMessageBound);
    this.instanceManager.on("automation:chat_pinned", this.onChatPinnedBound);
    this.instanceManager.on("automation:chat_removed", this.onChatRemovedBound);
    this.instanceManager.projectManager.on("project:removed", this.onProjectRemovedBound);

    this.recoverAfterRestart();

    this.tickTimer = setInterval(() => {
      void this.tick().catch((err) => {
        this.emit("error_logged", err);
      });
    }, this.tickIntervalMs);
    this.tickTimer.unref();

    this.retentionTimer = setInterval(() => {
      try {
        this.runRetentionSweep();
      } catch (err) {
        this.emit("error_logged", err);
      }
    }, RETENTION_SWEEP_INTERVAL_MS);
    this.retentionTimer.unref();

    // Run one initial tick soon after startup (never blocking constructor/start).
    setTimeout(() => {
      if (this.started && !this.held) {
        void this.tick().catch((err) => {
          this.emit("error_logged", err);
        });
      }
    }, 500).unref();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.held = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    if (this.wakeRetryTimer) {
      clearTimeout(this.wakeRetryTimer);
      this.wakeRetryTimer = null;
    }
    for (const timer of this.pendingReleaseTimers) {
      clearTimeout(timer);
    }
    this.pendingReleaseTimers.clear();
    this.instanceManager.setAutomationRuntimeHooks(null);
    this.instanceManager.off("automation:turn_end", this.onTurnEndBound);
    this.instanceManager.off("instance:status", this.onInstanceStatusBound);
    this.instanceManager.off("automation:human_message", this.onHumanMessageBound);
    this.instanceManager.off("automation:chat_pinned", this.onChatPinnedBound);
    this.instanceManager.off("automation:chat_removed", this.onChatRemovedBound);
    this.instanceManager.projectManager.off("project:removed", this.onProjectRemovedBound);
    this.activeRuns.clear();
    this.activeRunByInstance.clear();
  }

  setHold(hold: boolean): void {
    this.held = hold;
  }

  isHeld(): boolean {
    return this.held;
  }

  /** Called from `Relay.reconcile()` on desktop powerMonitor resume. */
  reconcile(): void {
    if (!this.started || this.held) return;
    const now = this.now();
    this.wakeStaggerUntil = now + 60_000;
    if (this.wakeRetryTimer) clearTimeout(this.wakeRetryTimer);
    this.wakeRetryTimer = setTimeout(() => {
      this.wakeRetryTimer = null;
      if (this.started && !this.held) {
        void this.tick().catch((err) => {
          this.emit("error_logged", err);
        });
      }
    }, this.wakeSettleDelayMs);
    this.wakeRetryTimer.unref();
  }

  /**
   * At-most-once restart recovery:
   * - `running` runs (possibly dispatched before crash/restart) become
   *   `interrupted`, surfaced for manual retry, without tripping the breaker.
   * - `queued` runs with no `instanceId` (never dispatched) stay queued if
   *   still within their catch-up window, otherwise become `skipped`.
   */
  recoverAfterRestart(): void {
    const now = this.now();
    const active = this.db.listActiveAutomationRuns();
    for (const run of active) {
      const auto = this.db.getAutomation(run.automationId, { includeArchived: true });
      if (run.status === "running" || run.instanceId) {
        this.db.updateAutomationRun(run.id, {
          status: "interrupted",
          outcome: "error",
          headline: "Interrupted by server restart",
          error: "Relay restarted while this automation run was in progress.",
          endedAt: now,
          surfacedAt: run.surfacedAt ?? now,
        });
        if (run.instanceId) {
          this.instanceManager.syncAutomationChatState(run.instanceId);
        }
        if (auto && auto.pushPolicy !== "off") {
          this.emitNotification({
            automationId: auto.id,
            runId: run.id,
            instanceId: run.instanceId ?? undefined,
            accountId: auto.accountId,
            title: `${auto.name} interrupted`,
            body: "Relay restarted mid-run. Open to review or retry.",
            tag: `automation:interrupted:${run.id}`,
            url: run.instanceId
              ? this.chatUrl(auto.projectId, run.instanceId)
              : `/automations/${encodeURIComponent(auto.id)}`,
            kind: "error",
          });
        }
        this.instanceManager.notifyAutomationsChanged(run.automationId, run.id);
      } else if (run.status === "queued") {
        const windowMs =
          auto?.kind === "followup" ? FOLLOWUP_CATCH_UP_WINDOW_MS : RECURRING_CATCH_UP_WINDOW_MS;
        if (!auto || auto.archivedAt !== null || now - run.scheduledFor > windowMs) {
          this.db.updateAutomationRun(run.id, {
            status: "skipped",
            endedAt: now,
            error: "Missed while Relay was stopped.",
          });
          this.instanceManager.notifyAutomationsChanged(run.automationId, run.id);
        }
      }
    }
  }

  // ===========================================================================
  // Query & Summary Helpers
  // ===========================================================================

  getDailyBudgetStatus(accountId = DEFAULT_ACCOUNT_ID): AutomationDailyBudgetStatus {
    const now = this.now();
    const dayStart = startOfUtcDay(now);
    const limit = this.resolveDailyRunBudget();
    const used = this.db.countScheduledRunsSince(accountId, dayStart);
    return {
      used,
      limit,
      exhausted: used >= limit,
      resetsAt: dayStart + 86_400_000,
    };
  }

  private resolveDailyRunBudget(): number {
    try {
      const settings = this.db.getGlobalSettings();
      const raw = settings.provider_defaults_json
        ? JSON.parse(settings.provider_defaults_json)
        : null;
      const configured =
        raw && typeof raw === "object"
          ? (raw as Record<string, unknown>).automationDailyRunBudget
          : undefined;
      if (typeof configured === "number" && Number.isFinite(configured) && configured >= 10) {
        return Math.round(configured);
      }
    } catch {
      // ignore
    }
    return this.defaultDailyRunBudget;
  }

  listAutomations(filter?: {
    accountId?: string;
    projectId?: string;
    kind?: AutomationKind;
  }): AutomationSummary[] {
    const automations = this.db.listAutomations(filter);
    const ids = automations.map((a) => a.id);
    const latestRuns = this.db.listLatestAutomationRuns(ids);
    const activeCounts = new Map<string, number>();
    for (const run of this.db.listActiveAutomationRuns()) {
      activeCounts.set(run.automationId, (activeCounts.get(run.automationId) ?? 0) + 1);
    }
    return automations.map((auto) => {
      const project = this.instanceManager.projectManager.getProject(auto.projectId);
      return {
        ...auto,
        projectName: project?.name,
        projectSlug: project?.slug,
        latestRun: latestRuns.get(auto.id) ?? null,
        activeRunCount: activeCounts.get(auto.id) ?? 0,
      };
    });
  }

  getAutomationDetail(
    id: string,
    options?: { limit?: number; offset?: number },
  ): {
    automation: AutomationSummary;
    runs: AutomationRun[];
    totalRuns: number;
  } | null {
    const auto = this.db.getAutomation(id);
    if (!auto) return null;
    const { runs, total } = this.db.listAutomationRuns(id, options);
    const project = this.instanceManager.projectManager.getProject(auto.projectId);
    const activeRunCount = this.db
      .listActiveAutomationRuns()
      .filter((r) => r.automationId === id).length;
    return {
      automation: {
        ...auto,
        projectName: project?.name,
        projectSlug: project?.slug,
        latestRun: runs[0] ?? null,
        activeRunCount,
      },
      runs,
      totalRuns: total,
    };
  }

  // ===========================================================================
  // CRUD + Validation (Shared by REST & MCP)
  // ===========================================================================

  async createAutomation(
    input: CreateAutomationInput,
    actor: AutomationActorContext,
  ): Promise<Automation> {
    const now = this.now();
    const kind: AutomationKind = input.kind ?? "project";
    const accountId = actor.accountId ?? input.accountId ?? DEFAULT_ACCOUNT_ID;

    if (!this.instanceManager.hasAccount(accountId)) {
      throw new AutomationError("invalid_account", `Unknown account "${accountId}".`, 400);
    }

    if (actor.source === "agent" && actor.callerInstanceId) {
      this.assertAgentRateLimit(actor.callerInstanceId, now);
    }

    const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new AutomationError("invalid_request", `Name must be 1-${MAX_NAME_LENGTH} characters.`);
    }
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_PROMPT_LENGTH) {
      throw new AutomationError(
        "invalid_request",
        `Prompt must be 1-${MAX_PROMPT_LENGTH} characters.`,
      );
    }

    const project = this.instanceManager.projectManager.getProject(input.projectId);
    if (!project || !this.projectInAccount(project.accountIds, accountId)) {
      throw new AutomationError(
        "project_not_found",
        `Project "${input.projectId}" does not exist in this account.`,
        404,
      );
    }
    // P1-2: Enforce own-project authority consistently for all agent mutations (create/update/delete).
    if (actor.source === "agent") {
      if (!actor.callerProjectId || project.id !== actor.callerProjectId) {
        throw new AutomationError(
          "forbidden",
          "Agents can only create automations belonging to their own project.",
          403,
        );
      }
    }

    // Strict discriminated kind checks (reject cross-kind fields instead of ignoring)
    if (kind === "followup") {
      if (input.workstreamId) {
        throw new AutomationError("invalid_request", "Follow-ups cannot specify workstreamId.");
      }
      if (input.checkoutPath) {
        throw new AutomationError("invalid_request", "Follow-ups inherit their chat's checkout.");
      }
      if (input.cronExpr || input.intervalMs) {
        throw new AutomationError("invalid_request", "Follow-ups must be one-shot (runAt only).");
      }
      if (!input.targetInstanceId) {
        throw new AutomationError("invalid_request", "Follow-ups require targetInstanceId.");
      }
      if (actor.source === "agent" && input.targetInstanceId !== actor.callerInstanceId) {
        throw new AutomationError(
          "forbidden",
          "Scheduled follow-ups can only target the current chat.",
          403,
        );
      }
      const target = this.instanceManager.getInstance(input.targetInstanceId);
      if (!target || target.external || target.aside || target.review || target.delegation) {
        throw new AutomationError("invalid_request", "Target chat is not eligible for follow-ups.");
      }
    } else {
      if (input.targetInstanceId) {
        throw new AutomationError(
          "invalid_request",
          "Standing project automations run in fresh chats and cannot set targetInstanceId.",
        );
      }
    }

    // Workstream validation
    let workstreamId: string | null = null;
    if (input.workstreamId) {
      const ws = this.db.getWorkstream(input.workstreamId);
      if (!ws || ws.accountId !== accountId) {
        throw new AutomationError(
          "invalid_request",
          `Workstream "${input.workstreamId}" not found in this account.`,
        );
      }
      workstreamId = ws.id;
    }

    // Checkout validation (main checkout or verified existing linked worktree)
    let checkoutPath: string | null = null;
    if (kind === "project" && input.checkoutPath) {
      if (actor.source === "agent") {
        throw new AutomationError(
          "forbidden",
          "Agents cannot specify arbitrary checkout paths; automations use the project's main checkout.",
          403,
        );
      }
      checkoutPath = await this.validateCheckoutPath(project.directory, input.checkoutPath);
    }

    // Schedule resolution & validation
    const timezone = resolveTimezone(input.timezone);
    let scheduleSpec = {
      scheduleKind:
        input.scheduleKind ??
        (input.schedulePreset ? "cron" : kind === "followup" ? "once" : "cron"),
      cronExpr: input.cronExpr ?? null,
      intervalMs: input.intervalMs ?? null,
      runAt: input.runAt ?? null,
      timezone,
      preset: input.schedulePreset ?? null,
    };
    if (input.schedulePreset) {
      const converted = presetToSchedule(input.schedulePreset, timezone);
      if (!converted.ok) throw new AutomationError("invalid_schedule", converted.error);
      scheduleSpec = {
        scheduleKind: converted.spec.scheduleKind,
        cronExpr: converted.spec.cronExpr ?? null,
        intervalMs: converted.spec.intervalMs ?? null,
        runAt: converted.spec.runAt ?? null,
        timezone: converted.spec.timezone,
        preset: converted.spec.preset ?? null,
      };
    }

    const minIntervalMs =
      actor.source === "agent" ? AGENT_MIN_RECURRING_INTERVAL_MS : USER_MIN_RECURRING_INTERVAL_MS;
    const validated = validateAutomationSchedule(scheduleSpec, {
      kind,
      minIntervalMs,
      nowMs: now,
    });
    if (!validated.ok) {
      throw new AutomationError("invalid_schedule", validated.error);
    }

    // Provider, model, and runtime mode ceiling
    const provider = input.provider ?? null;
    if (provider && !this.instanceManager.isProviderAvailableInAccount(provider, accountId)) {
      throw new AutomationError(
        "provider_unavailable",
        `Provider "${provider}" is not available in this account.`,
      );
    }
    const offeredModes = offeredModesForProvider(provider);
    const requestedMode: ProviderRuntimeMode =
      input.runtimeMode ??
      actor.callerMode ??
      (offeredModes.includes("full-access")
        ? "full-access"
        : (offeredModes[0] ?? "approval-required"));

    if (requestedMode === "plan") {
      throw new AutomationError(
        "invalid_runtime_mode",
        "Plan mode cannot be used for unattended automations (it requires interactive plan approval).",
      );
    }

    const ceiling: ProviderRuntimeMode =
      actor.source === "agent" && actor.callerMode ? actor.callerMode : requestedMode;
    const modeCheck = resolveChildRuntimeMode(ceiling, requestedMode, offeredModes);
    if (!modeCheck.ok) {
      throw new AutomationError(modeCheck.code, modeCheck.message, 403);
    }

    // Timeout validation
    const timeoutMs = input.timeoutMs ?? DEFAULT_AUTOMATION_TIMEOUT_MS;
    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs < MIN_AUTOMATION_TIMEOUT_MS ||
      timeoutMs > MAX_AUTOMATION_TIMEOUT_MS
    ) {
      throw new AutomationError(
        "invalid_request",
        `Timeout must be between ${MIN_AUTOMATION_TIMEOUT_MS / 60_000} and ${MAX_AUTOMATION_TIMEOUT_MS / 60_000} minutes.`,
      );
    }

    const pushPolicy: AutomationPushPolicy = input.pushPolicy ?? "attention";
    if (pushPolicy !== "attention" && pushPolicy !== "always" && pushPolicy !== "off") {
      throw new AutomationError(
        "invalid_request",
        "pushPolicy must be 'attention', 'always', or 'off'.",
      );
    }

    const enabled = input.enabled ?? true;
    if (
      enabled &&
      this.db.countActiveAutomations(accountId) >= MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT
    ) {
      throw new AutomationError(
        "limit_reached",
        `Maximum of ${MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT} active automations per account reached.`,
        429,
      );
    }

    const automation: Automation = {
      id: randomUUID(),
      accountId,
      projectId: project.id,
      workstreamId,
      kind,
      name,
      prompt,
      scheduleKind: validated.spec.scheduleKind,
      schedulePreset: validated.spec.preset ?? null,
      cronExpr: validated.spec.cronExpr ?? null,
      intervalMs: validated.spec.intervalMs ?? null,
      runAt: validated.spec.runAt ?? null,
      timezone: validated.spec.timezone,
      nextRunAt: enabled ? validated.nextRunAt : null,
      provider,
      model: input.model ?? null,
      modelOptions: input.modelOptions ?? null,
      runtimeMode: modeCheck.mode,
      authorizedModeCeiling: ceiling,
      checkoutPath,
      targetInstanceId: kind === "followup" ? (input.targetInstanceId ?? null) : null,
      timeoutMs: Math.round(timeoutMs),
      pushPolicy,
      enabled,
      pausedReason: null,
      consecutiveFailures: 0,
      revision: 1,
      createdByInstanceId: actor.callerInstanceId ?? null,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      archivedAt: null,
    };

    this.db.insertAutomation(automation);
    if (actor.source === "agent" && actor.callerInstanceId) {
      this.recordAgentMutation(actor.callerInstanceId, now);
      this.instanceManager.emitAutomationCreatedEvent(actor.callerInstanceId, {
        automationId: automation.id,
        name: automation.name,
        kind: automation.kind,
        scheduleSummary: formatAutomationSchedule(validated.spec),
        nextRunAt: automation.nextRunAt,
        runtimeMode: automation.runtimeMode,
        checkoutPath: automation.checkoutPath ?? project.directory,
      });
    }
    this.instanceManager.notifyAutomationsChanged(automation.id);
    return automation;
  }

  async updateAutomation(
    id: string,
    patch: UpdateAutomationInput,
    actor: AutomationActorContext,
  ): Promise<Automation> {
    const existing = this.db.getAutomation(id);
    if (!existing) {
      throw new AutomationError("not_found", `Automation "${id}" not found.`, 404);
    }
    if (actor.accountId && existing.accountId !== actor.accountId) {
      throw new AutomationError("not_found", `Automation "${id}" not found.`, 404);
    }

    // P0-1 & P1-2: Authorize the complete automation against the caller on EVERY agent mutation.
    if (actor.source === "agent") {
      if (!actor.callerProjectId || existing.projectId !== actor.callerProjectId) {
        throw new AutomationError(
          "forbidden",
          "Agents can only manage automations belonging to their own project.",
          403,
        );
      }
      if (existing.kind === "followup" && existing.targetInstanceId !== actor.callerInstanceId) {
        throw new AutomationError(
          "forbidden",
          "Agents can only modify follow-ups targeting their own chat.",
          403,
        );
      }
      const isNarrowSelfPause =
        actor.selfPause === true &&
        patch.enabled === false &&
        Object.keys(patch).every((k) => k === "enabled");
      if (!isNarrowSelfPause) {
        if (!actor.callerMode) {
          throw new AutomationError("forbidden", "Caller runtime mode is required.", 403);
        }
        const effectiveResultMode = patch.runtimeMode ?? existing.runtimeMode;
        if (exceedsRuntimeModeCeiling(actor.callerMode, effectiveResultMode)) {
          throw new AutomationError(
            "mode_escalation_denied",
            `This chat (${actor.callerMode}) cannot modify an automation running with broader access (${effectiveResultMode}).`,
            403,
          );
        }
      }
    }

    const now = this.now();
    const reschedulingOrEnabling =
      patch.enabled === true ||
      patch.scheduleKind !== undefined ||
      patch.schedulePreset !== undefined ||
      patch.cronExpr !== undefined ||
      patch.intervalMs !== undefined ||
      patch.runAt !== undefined ||
      patch.timezone !== undefined;

    if (actor.source === "agent" && actor.callerInstanceId && reschedulingOrEnabling) {
      this.assertAgentRateLimit(actor.callerInstanceId, now);
    }

    const nextPatch: Parameters<typeof this.db.updateAutomation>[1] = {};

    if (patch.name !== undefined) {
      const name = patch.name.trim().replace(/\s+/g, " ");
      if (!name || name.length > MAX_NAME_LENGTH) {
        throw new AutomationError(
          "invalid_request",
          `Name must be 1-${MAX_NAME_LENGTH} characters.`,
        );
      }
      nextPatch.name = name;
    }

    if (patch.prompt !== undefined) {
      const prompt = patch.prompt.trim();
      if (!prompt || prompt.length > MAX_PROMPT_LENGTH) {
        throw new AutomationError(
          "invalid_request",
          `Prompt must be 1-${MAX_PROMPT_LENGTH} characters.`,
        );
      }
      nextPatch.prompt = prompt;
    }

    if (patch.workstreamId !== undefined) {
      if (existing.kind === "followup" && patch.workstreamId) {
        throw new AutomationError("invalid_request", "Follow-ups cannot specify workstreamId.");
      }
      if (patch.workstreamId === null) {
        nextPatch.workstreamId = null;
      } else {
        const ws = this.db.getWorkstream(patch.workstreamId);
        if (!ws || ws.accountId !== existing.accountId) {
          throw new AutomationError("invalid_request", "Workstream not found in this account.");
        }
        nextPatch.workstreamId = ws.id;
      }
    }

    if (patch.checkoutPath !== undefined) {
      if (existing.kind === "followup") {
        throw new AutomationError("invalid_request", "Follow-ups inherit their chat's checkout.");
      }
      if (actor.source === "agent") {
        throw new AutomationError("forbidden", "Agents cannot modify checkoutPath.", 403);
      }
      if (patch.checkoutPath === null) {
        nextPatch.checkoutPath = null;
      } else {
        const project = this.instanceManager.projectManager.getProject(existing.projectId);
        if (!project)
          throw new AutomationError("project_not_found", "Project no longer exists.", 404);
        nextPatch.checkoutPath = await this.validateCheckoutPath(
          project.directory,
          patch.checkoutPath,
        );
      }
    }

    // Provider / runtimeMode validation (never silently broaden ceiling!)
    const targetProvider = patch.provider !== undefined ? patch.provider : existing.provider;
    if (
      targetProvider &&
      !this.instanceManager.isProviderAvailableInAccount(targetProvider, existing.accountId)
    ) {
      throw new AutomationError(
        "provider_unavailable",
        `Provider "${targetProvider}" is not available in this account.`,
      );
    }
    if (patch.provider !== undefined) nextPatch.provider = patch.provider;
    if (patch.model !== undefined) nextPatch.model = patch.model;
    if (patch.modelOptions !== undefined) nextPatch.modelOptions = patch.modelOptions;

    if (patch.runtimeMode !== undefined) {
      if (existing.kind === "followup") {
        throw new AutomationError(
          "invalid_request",
          "Follow-ups inherit their target chat's access mode and cannot change runtimeMode.",
        );
      }
      if (patch.runtimeMode === "plan") {
        throw new AutomationError(
          "invalid_runtime_mode",
          "Plan mode cannot be used for automations.",
        );
      }
      const offered = offeredModesForProvider(targetProvider);
      if (actor.source === "agent") {
        const ceiling = actor.callerMode ?? existing.authorizedModeCeiling;
        if (exceedsRuntimeModeCeiling(existing.authorizedModeCeiling, patch.runtimeMode)) {
          throw new AutomationError(
            "mode_escalation_denied",
            "Agents cannot broaden an automation's runtime mode ceiling.",
            403,
          );
        }
        const check = resolveChildRuntimeMode(ceiling, patch.runtimeMode, offered);
        if (!check.ok) throw new AutomationError(check.code, check.message, 403);
        nextPatch.runtimeMode = check.mode;
        // Narrow authorizedModeCeiling alongside agent mode reductions so execution matches.
        if (exceedsRuntimeModeCeiling(check.mode, existing.authorizedModeCeiling)) {
          nextPatch.authorizedModeCeiling = check.mode;
        }
      } else {
        // Explicit user edit may raise the ceiling.
        if (offered.length > 0 && !offered.includes(patch.runtimeMode)) {
          throw new AutomationError(
            "runtime_mode_unavailable",
            `Provider does not support runtime mode "${patch.runtimeMode}".`,
          );
        }
        nextPatch.runtimeMode = patch.runtimeMode;
        nextPatch.authorizedModeCeiling = patch.runtimeMode;
      }
    }

    if (patch.timeoutMs !== undefined) {
      if (
        !Number.isFinite(patch.timeoutMs) ||
        patch.timeoutMs < MIN_AUTOMATION_TIMEOUT_MS ||
        patch.timeoutMs > MAX_AUTOMATION_TIMEOUT_MS
      ) {
        throw new AutomationError("invalid_request", "Invalid timeoutMs.");
      }
      nextPatch.timeoutMs = Math.round(patch.timeoutMs);
    }

    if (patch.pushPolicy !== undefined) {
      if (
        patch.pushPolicy !== "attention" &&
        patch.pushPolicy !== "always" &&
        patch.pushPolicy !== "off"
      ) {
        throw new AutomationError("invalid_request", "Invalid pushPolicy.");
      }
      nextPatch.pushPolicy = patch.pushPolicy;
    }

    // Schedule update
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const scheduleChanged =
      patch.scheduleKind !== undefined ||
      patch.schedulePreset !== undefined ||
      patch.cronExpr !== undefined ||
      patch.intervalMs !== undefined ||
      patch.runAt !== undefined ||
      patch.timezone !== undefined;

    if (scheduleChanged || (patch.enabled === true && !existing.enabled)) {
      const tz = resolveTimezone(patch.timezone ?? existing.timezone);
      const rawScheduleEdited =
        patch.scheduleKind !== undefined ||
        patch.cronExpr !== undefined ||
        patch.intervalMs !== undefined ||
        patch.runAt !== undefined;
      let spec = {
        scheduleKind: patch.scheduleKind ?? existing.scheduleKind,
        cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
        intervalMs: patch.intervalMs !== undefined ? patch.intervalMs : existing.intervalMs,
        runAt: patch.runAt !== undefined ? patch.runAt : existing.runAt,
        timezone: tz,
        // Clear stale preset when raw schedule fields change without supplying a new preset.
        preset:
          patch.schedulePreset !== undefined
            ? patch.schedulePreset
            : rawScheduleEdited
              ? null
              : existing.schedulePreset,
      };
      if (patch.schedulePreset) {
        const converted = presetToSchedule(patch.schedulePreset, tz);
        if (!converted.ok) throw new AutomationError("invalid_schedule", converted.error);
        spec = {
          scheduleKind: converted.spec.scheduleKind,
          cronExpr: converted.spec.cronExpr ?? null,
          intervalMs: converted.spec.intervalMs ?? null,
          runAt: converted.spec.runAt ?? null,
          timezone: converted.spec.timezone,
          preset: converted.spec.preset ?? null,
        };
      }
      const minIntervalMs =
        actor.source === "agent" ? AGENT_MIN_RECURRING_INTERVAL_MS : USER_MIN_RECURRING_INTERVAL_MS;
      const validated = validateAutomationSchedule(spec, {
        kind: existing.kind,
        minIntervalMs,
        nowMs: now,
        allowPastOnce: !nextEnabled,
      });
      if (!validated.ok) throw new AutomationError("invalid_schedule", validated.error);
      nextPatch.scheduleKind = validated.spec.scheduleKind;
      nextPatch.schedulePreset = validated.spec.preset ?? null;
      nextPatch.cronExpr = validated.spec.cronExpr ?? null;
      nextPatch.intervalMs = validated.spec.intervalMs ?? null;
      nextPatch.runAt = validated.spec.runAt ?? null;
      nextPatch.timezone = validated.spec.timezone;
      nextPatch.nextRunAt = nextEnabled ? validated.nextRunAt : null;
    }

    if (patch.enabled !== undefined) {
      if (
        patch.enabled &&
        !existing.enabled &&
        this.db.countActiveAutomations(existing.accountId) >= MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT
      ) {
        throw new AutomationError(
          "limit_reached",
          `Maximum of ${MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT} active automations per account reached.`,
          429,
        );
      }
      nextPatch.enabled = patch.enabled;
      if (patch.enabled) {
        nextPatch.pausedReason = null;
        nextPatch.consecutiveFailures = 0;
      } else {
        nextPatch.nextRunAt = null;
      }
    }

    const updated = this.db.updateAutomation(id, nextPatch, now);
    if (!updated) throw new AutomationError("not_found", `Automation "${id}" not found.`, 404);
    // Explicit pause cancels queued never-dispatched scheduled runs (including claimed one-shots).
    if (patch.enabled === false) {
      this.db.cancelQueuedScheduledRunsForAutomation(
        id,
        now,
        "Cancelled because automation was paused.",
      );
    }
    if (actor.source === "agent" && actor.callerInstanceId && reschedulingOrEnabling) {
      this.recordAgentMutation(actor.callerInstanceId, now);
    }
    this.instanceManager.notifyAutomationsChanged(id);
    return updated;
  }

  async deleteAutomation(id: string, actor: AutomationActorContext): Promise<boolean> {
    const existing = this.db.getAutomation(id);
    if (!existing) return false;
    if (actor.accountId && existing.accountId !== actor.accountId) return false;
    if (actor.source === "agent") {
      if (!actor.callerProjectId || existing.projectId !== actor.callerProjectId) {
        throw new AutomationError(
          "forbidden",
          "Agents can only delete automations belonging to their own project.",
          403,
        );
      }
      if (existing.kind === "followup" && existing.targetInstanceId !== actor.callerInstanceId) {
        throw new AutomationError(
          "forbidden",
          "Agents can only delete follow-ups targeting their own chat.",
          403,
        );
      }
      if (actor.callerMode && exceedsRuntimeModeCeiling(actor.callerMode, existing.runtimeMode)) {
        throw new AutomationError(
          "mode_escalation_denied",
          `This chat (${actor.callerMode}) cannot delete an automation with broader access (${existing.runtimeMode}).`,
          403,
        );
      }
    }
    const now = this.now();
    const archived = this.db.archiveAutomation(id, now);
    if (!archived) return false;
    // Cancel any active queued/running runs for this automation
    for (const run of this.db.listActiveAutomationRuns()) {
      if (run.automationId === id) {
        await this.cancelRun(id, run.id, actor).catch(() => {});
      }
    }
    this.instanceManager.notifyAutomationsChanged(id);
    return true;
  }

  async triggerManualRun(id: string, actor: AutomationActorContext): Promise<AutomationRun> {
    const auto = this.db.getAutomation(id);
    if (!auto) throw new AutomationError("not_found", `Automation "${id}" not found.`, 404);
    if (actor.accountId && auto.accountId !== actor.accountId) {
      throw new AutomationError("not_found", `Automation "${id}" not found.`, 404);
    }
    if (this.held) {
      throw new AutomationError("restarting", "Relay is updating; try again shortly.", 503);
    }
    const existingActive = this.db
      .listActiveAutomationRuns()
      .find((r) => r.automationId === auto.id);
    if (existingActive) {
      throw new AutomationError(
        "already_running",
        "This automation already has an active run.",
        409,
      );
    }
    const now = this.now();
    const run: AutomationRun = {
      id: randomUUID(),
      automationId: auto.id,
      instanceId: null,
      trigger: "manual",
      status: "queued",
      outcome: null,
      headline: null,
      artifactId: null,
      surfacedAt: null,
      configSnapshot: this.snapshotConfig(auto),
      scheduledFor: now,
      startedAt: null,
      endedAt: null,
      error: null,
      createdAt: now,
    };
    this.db.insertAutomationRun(run);
    this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
    await this.pumpDispatch();
    return this.db.getAutomationRun(run.id) ?? run;
  }

  async cancelRun(
    automationId: string,
    runId: string,
    actor?: AutomationActorContext,
  ): Promise<AutomationRun | null> {
    const auto = this.db.getAutomation(automationId, { includeArchived: true });
    if (!auto) return null;
    if (actor?.accountId && auto.accountId !== actor.accountId) return null;
    const run = this.db.getAutomationRun(runId);
    if (!run || run.automationId !== automationId) return null;
    if (run.status !== "queued" && run.status !== "running") return run;

    const now = this.now();
    const tracker = this.activeRuns.get(runId);
    const updated = this.db.updateAutomationRun(runId, {
      status: "cancelled",
      endedAt: now,
      error: "Cancelled by user.",
    });
    if (tracker) {
      // P1-1: Keep cancelling checkout reservation until authoritative turn termination!
      tracker.cancelling = true;
      const interrupted = await this.instanceManager.cancelAutomationTurn(
        tracker.instanceId,
        runId,
      );
      if (!interrupted) {
        // No live turn to wait for — release reservation & idle process now.
        this.activeRuns.delete(runId);
        this.activeRunByInstance.delete(tracker.instanceId);
        if (tracker.kind === "project") {
          this.scheduleIdleProcessRelease(tracker.instanceId, runId);
        }
      }
    }
    if (run.instanceId) {
      this.instanceManager.syncAutomationChatState(run.instanceId);
    }
    this.instanceManager.notifyAutomationsChanged(automationId, runId);
    return updated;
  }

  /**
   * Called by `automation_report` MCP tool from an active automation run chat.
   * Stores the latest valid report; final outcome is decided at turn end.
   */
  recordAgentReport(
    instanceId: string,
    input: { outcome: "quiet" | "attention"; headline?: string; artifactId?: string },
  ): { runId: string; outcome: "quiet" | "attention"; headline?: string } {
    const activeTurn = this.instanceManager.isAutomationTurnActive(instanceId);
    if (!activeTurn || activeTurn.kind !== "project") {
      throw new AutomationError(
        "not_an_automation_run",
        "automation_report can only be called during an active Automation run.",
      );
    }
    const tracker = this.activeRuns.get(activeTurn.runId);
    if (!tracker || tracker.instanceId !== instanceId) {
      throw new AutomationError(
        "not_an_automation_run",
        "No active automation run found for this chat.",
      );
    }
    const headline = sanitizeHeadline(input.headline) ?? undefined;
    tracker.report = {
      outcome: input.outcome,
      ...(headline ? { headline } : {}),
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
    };
    this.db.updateAutomationRun(tracker.runId, {
      ...(headline ? { headline } : {}),
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
    });
    return { runId: tracker.runId, outcome: input.outcome, headline };
  }

  // ===========================================================================
  // Tick Loop, Claiming, Dispatch & Timeouts
  // ===========================================================================

  async tick(): Promise<void> {
    if (!this.started || this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      const now = this.now();
      // Detect sleep / wall-clock jump in CLI server mode
      if (
        this.lastTickAt > 0 &&
        now - this.lastTickAt > Math.max(60_000, this.tickIntervalMs * 4)
      ) {
        this.wakeStaggerUntil = now + 60_000;
      }
      this.lastTickAt = now;

      await this.enforceTimeouts(now);
      if (!this.held) {
        this.claimDueAutomations(now);
        await this.pumpDispatch();
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  private async enforceTimeouts(now: number): Promise<void> {
    for (const tracker of [...this.activeRuns.values()]) {
      if (tracker.cancelling) continue;
      if (tracker.waitingForInputSince !== null) {
        if (now - tracker.waitingForInputSince >= PENDING_INPUT_TIMEOUT_MS) {
          tracker.cancelling = true;
          this.db.updateAutomationRun(tracker.runId, {
            status: "cancelled",
            outcome: "error",
            headline: "Timed out waiting for user input (24h)",
            error: "Run waited 24 hours for user input and was cancelled.",
            endedAt: now,
            surfacedAt: now,
          });
          this.instanceManager.syncAutomationChatState(tracker.instanceId);
          this.instanceManager.notifyAutomationsChanged(tracker.automationId, tracker.runId);
          const interrupted = await this.instanceManager.cancelAutomationTurn(
            tracker.instanceId,
            tracker.runId,
          );
          if (!interrupted) {
            this.activeRuns.delete(tracker.runId);
            this.activeRunByInstance.delete(tracker.instanceId);
            if (tracker.kind === "project") {
              this.scheduleIdleProcessRelease(tracker.instanceId, tracker.runId);
            }
          }
        }
        continue;
      }

      const elapsedActive = tracker.cumulativeActiveMs + (now - tracker.activeStartedAt);
      if (elapsedActive >= tracker.timeoutMs) {
        const auto = this.db.getAutomation(tracker.automationId, { includeArchived: true });
        tracker.cancelling = true;
        this.finishRunWithFailure(
          tracker.runId,
          auto,
          tracker.instanceId,
          `Run timed out after ${Math.round(tracker.timeoutMs / 60_000)} minutes.`,
          now,
        );
        const interrupted = await this.instanceManager.cancelAutomationTurn(
          tracker.instanceId,
          tracker.runId,
        );
        if (!interrupted) {
          this.activeRuns.delete(tracker.runId);
          this.activeRunByInstance.delete(tracker.instanceId);
          if (tracker.kind === "project") {
            this.scheduleIdleProcessRelease(tracker.instanceId, tracker.runId);
          }
        }
      }
    }
  }

  private claimDueAutomations(now: number): void {
    const due = this.db.listDueAutomations(now);
    if (due.length === 0) return;

    const activeAutomationIds = new Set(
      this.db.listActiveAutomationRuns().map((r) => r.automationId),
    );
    const dayStart = startOfUtcDay(now);
    const dailyLimit = this.resolveDailyRunBudget();

    for (const auto of due) {
      if (this.held) break;
      const scheduledFor = auto.nextRunAt;
      if (scheduledFor === null) continue;

      const lateness = Math.max(0, now - scheduledFor);
      const isOnce = auto.scheduleKind === "once";
      const nextAfter = isOnce
        ? null
        : computeNextRunAt(auto, Math.max(now, scheduledFor), scheduledFor);

      // Expired past catch-up window?
      const catchUpWindow =
        auto.kind === "followup" ? FOLLOWUP_CATCH_UP_WINDOW_MS : RECURRING_CATCH_UP_WINDOW_MS;
      if (lateness > catchUpWindow) {
        const skippedRun: AutomationRun = {
          id: randomUUID(),
          automationId: auto.id,
          instanceId: null,
          trigger: "schedule",
          status: "skipped",
          outcome: null,
          headline: "Missed while Relay was offline",
          artifactId: null,
          surfacedAt: null,
          configSnapshot: this.snapshotConfig(auto),
          scheduledFor,
          startedAt: null,
          endedAt: now,
          error: "Scheduled time passed while Relay was offline or asleep.",
          createdAt: now,
        };
        const claimed = this.db.claimScheduledAutomationRun({
          automationId: auto.id,
          expectedNextRunAt: scheduledFor,
          nextRunAt: nextAfter,
          disableAfterClaim: isOnce,
          run: skippedRun,
          nowMs: now,
        });
        if (claimed) {
          if ((auto.kind === "followup" || isOnce) && auto.pushPolicy !== "off") {
            this.emitNotification({
              automationId: auto.id,
              runId: skippedRun.id,
              accountId: auto.accountId,
              title: `${auto.name} missed`,
              body: "Scheduled time passed while Relay was offline or asleep.",
              tag: `automation:missed:${skippedRun.id}`,
              url: `/automations/${encodeURIComponent(auto.id)}`,
              kind: "info",
            });
          }
          this.instanceManager.notifyAutomationsChanged(auto.id, skippedRun.id);
        }
        continue;
      }

      // Overlap = skip (never notify or trip circuit breaker)
      if (activeAutomationIds.has(auto.id)) {
        const skippedRun: AutomationRun = {
          id: randomUUID(),
          automationId: auto.id,
          instanceId: null,
          trigger: "schedule",
          status: "skipped",
          outcome: null,
          headline: "Skipped (previous run still active)",
          artifactId: null,
          surfacedAt: null,
          configSnapshot: this.snapshotConfig(auto),
          scheduledFor,
          startedAt: null,
          endedAt: now,
          error: "Previous run is still active.",
          createdAt: now,
        };
        if (
          this.db.claimScheduledAutomationRun({
            automationId: auto.id,
            expectedNextRunAt: scheduledFor,
            nextRunAt: nextAfter,
            disableAfterClaim: isOnce,
            run: skippedRun,
            nowMs: now,
          })
        ) {
          this.instanceManager.notifyAutomationsChanged(auto.id, skippedRun.id);
        }
        continue;
      }

      // Daily account run budget (project scheduled runs only; manual & follow-ups exempt)
      if (auto.kind === "project") {
        const usedToday = this.db.countScheduledRunsSince(auto.accountId, dayStart);
        if (usedToday >= dailyLimit) {
          const skippedRun: AutomationRun = {
            id: randomUUID(),
            automationId: auto.id,
            instanceId: null,
            trigger: "schedule",
            status: "skipped",
            outcome: null,
            headline: `Daily run budget (${dailyLimit}/day) reached`,
            artifactId: null,
            surfacedAt: null,
            configSnapshot: this.snapshotConfig(auto),
            scheduledFor,
            startedAt: null,
            endedAt: now,
            error: `Account daily scheduled run budget (${dailyLimit}/day) reached.`,
            createdAt: now,
          };
          if (
            this.db.claimScheduledAutomationRun({
              automationId: auto.id,
              expectedNextRunAt: scheduledFor,
              nextRunAt: nextAfter,
              disableAfterClaim: isOnce,
              run: skippedRun,
              nowMs: now,
            })
          ) {
            const budgetKey = `${auto.accountId}:${dayStart}`;
            if (auto.pushPolicy !== "off" && !this.budgetNotifiedToday.has(budgetKey)) {
              this.budgetNotifiedToday.add(budgetKey);
              this.emitNotification({
                automationId: auto.id,
                runId: skippedRun.id,
                accountId: auto.accountId,
                title: "Daily automation budget reached",
                body: `Reached ${dailyLimit} scheduled runs today. Further scheduled runs will resume tomorrow.`,
                tag: `automation:budget:${budgetKey}`,
                url: "/automations",
                kind: "budget",
              });
            }
            this.instanceManager.notifyAutomationsChanged(auto.id, skippedRun.id);
          }
          continue;
        }
      }

      const trigger: AutomationRunTrigger = lateness > 60_000 ? "catch_up" : "schedule";
      const run: AutomationRun = {
        id: randomUUID(),
        automationId: auto.id,
        instanceId: null,
        trigger,
        status: "queued",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: this.snapshotConfig(auto),
        scheduledFor,
        startedAt: null,
        endedAt: null,
        error: null,
        createdAt: now,
      };
      const claimed = this.db.claimScheduledAutomationRun({
        automationId: auto.id,
        expectedNextRunAt: scheduledFor,
        nextRunAt: nextAfter,
        disableAfterClaim: isOnce,
        run,
        nowMs: now,
      });
      if (claimed) {
        activeAutomationIds.add(auto.id);
        this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
      }
    }
  }

  /** Single serialized dispatch pump shared by `tick()` and `triggerManualRun()`. */
  private async pumpDispatch(): Promise<void> {
    if (this.dispatchInFlight) {
      this.dispatchPending = true;
      return this.dispatchInFlight;
    }
    const runPump = (async () => {
      do {
        this.dispatchPending = false;
        await this.dispatchQueuedRuns();
      } while (this.dispatchPending && this.started && !this.held);
    })();
    this.dispatchInFlight = runPump;
    try {
      await runPump;
    } finally {
      if (this.dispatchInFlight === runPump) {
        this.dispatchInFlight = null;
      }
    }
  }

  private async dispatchQueuedRuns(): Promise<void> {
    if (this.held) return;
    const queued = this.db
      .listActiveAutomationRuns()
      .filter((r) => r.status === "queued" && !r.instanceId);
    if (queued.length === 0) return;

    const now = this.now();
    const staggering = now < this.wakeStaggerUntil;
    let catchUpsDispatchedThisTick = 0;

    for (const run of queued) {
      if (this.held) break;
      if (staggering && run.trigger === "catch_up" && catchUpsDispatchedThisTick >= 1) {
        break;
      }

      const auto = this.db.getAutomation(run.automationId, { includeArchived: true });
      if (!auto || auto.archivedAt !== null) {
        this.db.updateAutomationRun(run.id, {
          status: "cancelled",
          endedAt: now,
          error: "Automation was deleted before run started.",
        });
        this.instanceManager.notifyAutomationsChanged(run.automationId, run.id);
        continue;
      }

      // P1-4: Paused recurring automations must never execute queued scheduled runs.
      if (!auto.enabled && run.trigger !== "manual" && auto.scheduleKind !== "once") {
        this.db.updateAutomationRun(run.id, {
          status: "cancelled",
          endedAt: now,
          error: "Automation was paused before run started.",
        });
        this.instanceManager.notifyAutomationsChanged(run.automationId, run.id);
        continue;
      }

      // P1-11: Enforce admission deadline BEFORE all concurrency/checkout gates.
      const deadlineMs =
        auto.kind === "followup" ? FOLLOWUP_BUSY_GRACE_MS : CAPACITY_RETRY_DEADLINE_MS;
      if (now - run.createdAt >= deadlineMs) {
        const msg =
          auto.kind === "followup"
            ? "Follow-up missed: target chat or checkout remained busy past grace period."
            : "Skipped: Relay remained at capacity or checkout remained busy past retry deadline.";
        this.db.updateAutomationRun(run.id, {
          status: "skipped",
          endedAt: now,
          headline: msg,
          error: msg,
        });
        if (auto.pushPolicy !== "off") {
          this.emitNotification({
            automationId: auto.id,
            runId: run.id,
            instanceId: auto.targetInstanceId ?? undefined,
            accountId: auto.accountId,
            title: `${auto.name} skipped`,
            body: msg,
            tag: `automation:deadline:${run.id}`,
            url: `/automations/${encodeURIComponent(auto.id)}`,
            kind: "info",
          });
        }
        this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
        continue;
      }

      const activeProcessingCount =
        [...this.activeRuns.values()].filter((t) => t.waitingForInputSince === null).length +
        this.reservedSlots;
      if (activeProcessingCount >= this.maxConcurrentRuns) {
        break;
      }

      // Derive actual Checkout key (for follow-ups, use the target Chat's actual workingDirectory!)
      const project = this.instanceManager.projectManager.getProject(auto.projectId);
      const targetChat =
        auto.kind === "followup" && auto.targetInstanceId
          ? this.instanceManager.getInstance(auto.targetInstanceId)
          : undefined;
      const targetCheckout =
        auto.kind === "followup"
          ? (targetChat?.workingDirectory ?? project?.directory ?? "")
          : (auto.checkoutPath ?? project?.directory ?? "");
      const checkoutKey = targetCheckout ? normalizePathKey(targetCheckout) : auto.projectId;
      if (
        this.reservedCheckouts.has(checkoutKey) ||
        [...this.activeRuns.values()].some((t) => t.checkoutKey === checkoutKey)
      ) {
        continue;
      }

      // Reserve slot & checkout synchronously BEFORE any async validation.
      this.inFlightAdmissions += 1;
      this.reservedSlots += 1;
      this.reservedCheckouts.add(checkoutKey);
      try {
        const dispatched = await this.dispatchSingleRun(auto, run, checkoutKey);
        if (dispatched && run.trigger === "catch_up") {
          catchUpsDispatchedThisTick += 1;
        }
      } catch (err) {
        this.emit("error_logged", err);
      } finally {
        this.reservedCheckouts.delete(checkoutKey);
        this.reservedSlots -= 1;
        this.inFlightAdmissions -= 1;
      }
    }
  }

  private async dispatchSingleRun(
    auto: Automation,
    run: AutomationRun,
    checkoutKey: string,
  ): Promise<boolean> {
    const now = this.now();
    const initialRevision = auto.revision;

    // Fail-closed scope validation at dispatch time (never fall back silently)
    if (!this.instanceManager.hasAccount(auto.accountId)) {
      this.pauseAndFailInvalidScope(
        auto,
        run,
        `Account "${auto.accountId}" no longer exists.`,
        now,
      );
      return false;
    }
    const project = this.instanceManager.projectManager.getProject(auto.projectId);
    if (!project || !this.projectInAccount(project.accountIds, auto.accountId)) {
      this.pauseAndFailInvalidScope(
        auto,
        run,
        "Project was removed or is no longer in this account.",
        now,
      );
      return false;
    }

    if (auto.kind === "followup") {
      return this.dispatchFollowupRun(auto, run, checkoutKey, now);
    }

    // Validate checkout directory exists and matches verified checkout
    const workingDirectory = auto.checkoutPath ?? project.directory;
    if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
      this.pauseAndFailInvalidScope(
        auto,
        run,
        `Checkout directory "${workingDirectory}" no longer exists.`,
        now,
      );
      return false;
    }
    if (auto.checkoutPath) {
      try {
        await this.validateCheckoutPath(project.directory, auto.checkoutPath);
      } catch (err) {
        this.pauseAndFailInvalidScope(
          auto,
          run,
          err instanceof Error ? err.message : "Linked checkout is no longer valid.",
          now,
        );
        return false;
      }
    }

    // Re-check run/automation state after async checkout validation (P0-2)
    const freshRun = this.db.getAutomationRun(run.id);
    const freshAuto = this.db.getAutomation(auto.id, { includeArchived: true });
    if (
      !freshRun ||
      freshRun.status !== "queued" ||
      freshRun.instanceId !== null ||
      !freshAuto ||
      freshAuto.archivedAt !== null ||
      freshAuto.revision !== initialRevision ||
      (!freshAuto.enabled && run.trigger !== "manual" && freshAuto.scheduleKind !== "once")
    ) {
      return false;
    }

    // Validate provider/login/mode fail-closed
    const provider = freshAuto.provider ?? undefined;
    if (
      provider &&
      !this.instanceManager.isProviderAvailableInAccount(provider, freshAuto.accountId)
    ) {
      this.pauseAndFailInvalidScope(
        freshAuto,
        run,
        `Provider "${provider}" is unavailable in this account.`,
        now,
      );
      return false;
    }
    if (freshAuto.runtimeMode === "plan") {
      this.pauseAndFailInvalidScope(
        freshAuto,
        run,
        "Plan mode is not permitted for automations.",
        now,
      );
      return false;
    }
    if (exceedsRuntimeModeCeiling(freshAuto.authorizedModeCeiling, freshAuto.runtimeMode)) {
      this.pauseAndFailInvalidScope(
        freshAuto,
        run,
        `Runtime mode "${freshAuto.runtimeMode}" exceeds authorized ceiling "${freshAuto.authorizedModeCeiling}".`,
        now,
      );
      return false;
    }
    if (provider) {
      const offered = offeredModesForProvider(provider);
      if (offered.length > 0 && !offered.includes(freshAuto.runtimeMode)) {
        this.pauseAndFailInvalidScope(
          freshAuto,
          run,
          `Provider "${provider}" does not support runtime mode "${freshAuto.runtimeMode}".`,
          now,
        );
        return false;
      }
    }

    // Validate optional workstream still belongs to account
    let workstreamId: string | undefined;
    if (freshAuto.workstreamId) {
      const ws = this.db.getWorkstream(freshAuto.workstreamId);
      if (ws && ws.accountId === freshAuto.accountId && ws.status !== "done") {
        workstreamId = ws.id;
      }
    }

    // Atomically claim queued -> running BEFORE provider I/O (at-most-once)
    if (!this.db.claimQueuedRunForDispatch(run.id, { startedAt: now })) {
      return false;
    }
    const promptText = buildAutomationRunMessage(freshAuto.name, freshAuto.prompt);
    let createdChatId: string | null = null;

    try {
      await this.instanceManager.startAutomationFreshRun({
        runId: run.id,
        automationId: freshAuto.id,
        automationName: freshAuto.name,
        accountId: freshAuto.accountId,
        projectId: freshAuto.projectId,
        workingDirectory,
        workstreamId,
        provider,
        model: freshAuto.model ?? undefined,
        modelOptions: freshAuto.modelOptions ?? undefined,
        runtimeMode: freshAuto.runtimeMode,
        name: freshAuto.name,
        promptText,
        // Register tracker & DB instanceId synchronously BEFORE async baseline/send (P1-10)
        onChatCreated: (chatId) => {
          const current = this.db.getAutomationRun(run.id);
          if (!current || current.status !== "running") return false;
          createdChatId = chatId;
          this.db.updateAutomationRun(run.id, { instanceId: chatId });
          const tracker: ActiveRunTracker = {
            runId: run.id,
            automationId: freshAuto.id,
            kind: "project",
            instanceId: chatId,
            checkoutKey,
            timeoutMs: freshAuto.timeoutMs,
            pushPolicy: freshAuto.pushPolicy,
            activeStartedAt: now,
            cumulativeActiveMs: 0,
            waitingForInputSince: null,
          };
          this.activeRuns.set(run.id, tracker);
          this.activeRunByInstance.set(chatId, run.id);
          return true;
        },
      });

      // Fail closed if the execution hook did not register via `onChatCreated`.
      if (!createdChatId) {
        throw new Error(
          "Execution contract violation: startAutomationFreshRun did not invoke onChatCreated.",
        );
      }

      this.instanceManager.notifyAutomationsChanged(freshAuto.id, run.id);
      return true;
    } catch (err) {
      if (createdChatId) {
        this.activeRuns.delete(run.id);
        this.activeRunByInstance.delete(createdChatId);
      }
      // If cancelled concurrently before dispatch completed, preserve terminal cancelled status
      const after = this.db.getAutomationRun(run.id);
      if (after?.status === "cancelled") {
        this.instanceManager.notifyAutomationsChanged(freshAuto.id, run.id);
        return false;
      }
      if (err instanceof MaxProcessesError && !createdChatId) {
        // Verified pre-send capacity exhaustion: revert to queued for retry
        this.db.updateAutomationRunIfStatus(run.id, ["running"], {
          status: "queued",
          startedAt: null,
        });
        this.instanceManager.notifyAutomationsChanged(freshAuto.id, run.id);
        return false;
      }
      if (!after || after.status === "running" || after.status === "queued") {
        const currentInstanceId = after?.instanceId ?? null;
        this.finishRunWithFailure(
          run.id,
          freshAuto,
          currentInstanceId,
          err instanceof Error ? err.message : String(err),
          now,
        );
      }
      return false;
    }
  }

  private async dispatchFollowupRun(
    auto: Automation,
    run: AutomationRun,
    checkoutKey: string,
    now: number,
  ): Promise<boolean> {
    const targetId = auto.targetInstanceId;
    if (!targetId) {
      this.pauseAndFailInvalidScope(auto, run, "Follow-up has no target chat.", now);
      return false;
    }
    const promptText = buildScheduledFollowupMessage(auto.name, auto.prompt);
    let claimedRunning = false;

    let result: Awaited<ReturnType<InstanceManager["dispatchAutomationFollowup"]>>;
    try {
      result = await this.instanceManager.dispatchAutomationFollowup({
        runId: run.id,
        automationId: auto.id,
        targetInstanceId: targetId,
        accountId: auto.accountId,
        projectId: auto.projectId,
        authorizedModeCeiling: auto.authorizedModeCeiling,
        promptText,
        // P0-3: Atomically claim `running` + `instanceId` BEFORE provider I/O!
        onBeforeSend: () => {
          const ok = this.db.claimQueuedRunForDispatch(run.id, {
            startedAt: now,
            instanceId: targetId,
            surfacedAt: now,
          });
          if (!ok) return false;
          claimedRunning = true;
          const tracker: ActiveRunTracker = {
            runId: run.id,
            automationId: auto.id,
            kind: "followup",
            instanceId: targetId,
            checkoutKey,
            timeoutMs: auto.timeoutMs,
            pushPolicy: auto.pushPolicy,
            activeStartedAt: now,
            cumulativeActiveMs: 0,
            waitingForInputSince: null,
          };
          this.activeRuns.set(run.id, tracker);
          this.activeRunByInstance.set(targetId, run.id);
          return true;
        },
      });
    } catch (err) {
      if (claimedRunning) {
        this.activeRuns.delete(run.id);
        this.activeRunByInstance.delete(targetId);
        // Preserve already-finalized terminal status (e.g. cancelled before first send)
        const after = this.db.getAutomationRun(run.id);
        if (after?.status === "cancelled") {
          this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
          return false;
        }
        // Ambiguous failure after durable claim: mark interrupted ONLY if still running, NEVER re-queue
        this.db.updateAutomationRunIfStatus(run.id, ["running"], {
          status: "interrupted",
          outcome: "error",
          headline: sanitizeHeadline(err instanceof Error ? err.message : String(err)),
          error: err instanceof Error ? err.message : String(err),
          endedAt: now,
        });
      } else {
        const after = this.db.getAutomationRun(run.id);
        if (!after || after.status === "running" || after.status === "queued") {
          this.finishRunWithFailure(
            run.id,
            auto,
            targetId,
            err instanceof Error ? err.message : String(err),
            now,
          );
        }
      }
      this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
      return false;
    }

    if (result.ok) {
      if (!claimedRunning) {
        throw new Error(
          "Execution contract violation: dispatchAutomationFollowup did not invoke onBeforeSend.",
        );
      }
      this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
      return true;
    }

    if (claimedRunning) {
      this.activeRuns.delete(run.id);
      this.activeRunByInstance.delete(targetId);
      if (result.code === "capacity") {
        // Capacity rejected before send: revert cleanly to queued
        this.db.updateAutomationRun(run.id, {
          status: "queued",
          startedAt: null,
          instanceId: null,
        });
      }
    }

    if (result.code === "claim_failed" || result.code === "restarting") {
      return false;
    }

    if (result.code === "busy" || result.code === "capacity") {
      if (now - run.createdAt < FOLLOWUP_BUSY_GRACE_MS) {
        return false; // stay queued and retry on next tick
      }
      this.db.updateAutomationRun(run.id, {
        status: "skipped",
        endedAt: now,
        headline: result.message,
        error: result.message,
      });
      if (auto.pushPolicy !== "off") {
        this.emitNotification({
          automationId: auto.id,
          runId: run.id,
          instanceId: targetId,
          accountId: auto.accountId,
          title: `Follow-up missed: ${auto.name}`,
          body: result.message,
          tag: `automation:followup-missed:${run.id}`,
          url: this.chatUrl(auto.projectId, targetId),
          kind: "info",
        });
      }
      this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
      return false;
    }

    // Terminal ineligibility (done, needs_input, deleted, read-only, escalation)
    this.db.updateAutomationRun(run.id, {
      status: "skipped",
      endedAt: now,
      headline: result.message,
      error: result.message,
    });
    if (auto.pushPolicy !== "off") {
      this.emitNotification({
        automationId: auto.id,
        runId: run.id,
        instanceId: targetId,
        accountId: auto.accountId,
        title: `Follow-up skipped: ${auto.name}`,
        body: result.message,
        tag: `automation:followup-skipped:${run.id}`,
        url: `/automations/${encodeURIComponent(auto.id)}`,
        kind: "info",
      });
    }
    this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
    return false;
  }

  // ===========================================================================
  // Completion, Surfacing, Circuit Breaker & Retention
  // ===========================================================================

  private handleTurnEnd(
    instanceId: string,
    runId: string,
    result: { aborted?: boolean; error?: string; lastText?: string },
  ): void {
    const tracker = this.activeRuns.get(runId);
    if (!tracker || tracker.instanceId !== instanceId) return;
    this.activeRuns.delete(runId);
    this.activeRunByInstance.delete(instanceId);

    const now = this.now();
    const auto = this.db.getAutomation(tracker.automationId, { includeArchived: true });
    const existingTerminal = this.db.getAutomationRun(runId);

    // Preserve already-finalized terminal status (e.g. cancelled or timed-out while waiting for interrupt)
    if (
      tracker.cancelling ||
      (existingTerminal &&
        existingTerminal.status !== "running" &&
        existingTerminal.status !== "queued")
    ) {
      if (tracker.kind === "project") {
        this.instanceManager.syncAutomationChatState(instanceId);
        this.scheduleIdleProcessRelease(instanceId, runId);
      }
      this.instanceManager.notifyAutomationsChanged(tracker.automationId, runId);
      return;
    }

    if (tracker.kind === "followup") {
      const status = result.aborted ? "cancelled" : result.error ? "failed" : "completed";
      this.db.updateAutomationRun(runId, {
        status,
        outcome: result.error ? "error" : "attention",
        headline: result.error ? sanitizeHeadline(result.error) : fallbackHeadline(result.lastText),
        error: result.error ?? null,
        endedAt: now,
      });
      this.instanceManager.notifyAutomationsChanged(tracker.automationId, runId);
      return;
    }

    if (result.aborted) {
      this.db.updateAutomationRun(runId, {
        status: "cancelled",
        endedAt: now,
        error: "Run was cancelled.",
      });
      this.instanceManager.syncAutomationChatState(instanceId);
      this.instanceManager.notifyAutomationsChanged(tracker.automationId, runId);
      this.scheduleIdleProcessRelease(instanceId, runId);
      return;
    }

    if (result.error) {
      this.finishRunWithFailure(runId, auto, instanceId, result.error, now);
      this.scheduleIdleProcessRelease(instanceId, runId);
      return;
    }

    // Clean completion: missing `automation_report` defaults to `attention` (never silent drop!)
    // Visibility (Inbox surfacing) is driven by outcome, independent of pushPolicy.
    const report = tracker.report;
    const outcome: AutomationRunOutcome = report ? report.outcome : "attention";
    const headline =
      report?.headline ?? (outcome === "attention" ? fallbackHeadline(result.lastText) : null);
    const shouldSurface = outcome === "attention";
    const existingRun = this.db.getAutomationRun(runId);
    const surfacedAt = shouldSurface
      ? (existingRun?.surfacedAt ?? now)
      : (existingRun?.surfacedAt ?? null);

    this.db.updateAutomationRun(runId, {
      status: "completed",
      outcome,
      headline,
      artifactId: report?.artifactId ?? existingRun?.artifactId ?? null,
      surfacedAt,
      endedAt: now,
    });
    if (auto && auto.consecutiveFailures > 0) {
      this.db.updateAutomation(auto.id, { consecutiveFailures: 0 }, now);
    }

    this.instanceManager.syncAutomationChatState(instanceId);
    this.instanceManager.notifyAutomationsChanged(tracker.automationId, runId);

    const shouldPush =
      tracker.pushPolicy === "always" ||
      (tracker.pushPolicy === "attention" && outcome === "attention");
    if (shouldPush && auto) {
      this.emitNotification({
        automationId: auto.id,
        runId,
        instanceId,
        accountId: auto.accountId,
        title: auto.name,
        body: headline ?? "Automation run completed.",
        tag: `automation:done:${runId}`,
        url: this.chatUrl(auto.projectId, instanceId),
        kind: outcome === "attention" ? "attention" : "info",
      });
    }

    // Release the provider process slot once idle & resumable so fresh runs never exhaust maxProcesses
    this.scheduleIdleProcessRelease(instanceId, runId);
  }

  private scheduleIdleProcessRelease(instanceId: string, runId: string): void {
    const timer = setTimeout(() => {
      this.pendingReleaseTimers.delete(timer);
      if (!this.started) return;
      this.instanceManager.releaseIdleAutomationProcess?.(instanceId, runId);
    }, 250);
    timer.unref();
    this.pendingReleaseTimers.add(timer);
  }

  private handleInstanceStatus(instanceId: string, info: InstanceInfo): void {
    const runId = this.activeRunByInstance.get(instanceId);
    if (!runId) return;
    const tracker = this.activeRuns.get(runId);
    if (!tracker) return;

    const now = this.now();
    const needsInput = Boolean(info.pendingPermission || info.pendingTool || info.pendingPlan);
    if (needsInput && tracker.waitingForInputSince === null) {
      // Pause active execution clock and release scheduler concurrency slot; surface immediately
      tracker.cumulativeActiveMs += Math.max(0, now - tracker.activeStartedAt);
      tracker.waitingForInputSince = now;
      const run = this.db.getAutomationRun(runId);
      if (run && !run.surfacedAt) {
        this.db.updateAutomationRun(runId, { surfacedAt: now });
        this.instanceManager.syncAutomationChatState(instanceId);
        this.instanceManager.notifyAutomationsChanged(tracker.automationId, runId);
      }
    } else if (!needsInput && tracker.waitingForInputSince !== null) {
      // User answered input — restart active processing clock
      tracker.waitingForInputSince = null;
      tracker.activeStartedAt = now;
    }
  }

  private surfaceChatRun(instanceId: string): void {
    const run = this.db.getAutomationRunByInstanceId(instanceId);
    if (!run || run.surfacedAt) return;
    const now = this.now();
    this.db.updateAutomationRun(run.id, { surfacedAt: now });
    this.instanceManager.syncAutomationChatState(instanceId);
    this.instanceManager.notifyAutomationsChanged(run.automationId, run.id);
  }

  private handleChatRemoved(instanceId: string, purged: boolean, preSendCleanup = false): void {
    const now = this.now();
    const activeRunId = this.activeRunByInstance.get(instanceId);
    if (activeRunId) {
      this.activeRuns.delete(activeRunId);
      this.activeRunByInstance.delete(instanceId);
      if (!preSendCleanup) {
        // Only cancel still-active runs; preserve pre-existing terminal status/error (e.g. "Cancelled by user.")
        this.db.updateAutomationRunIfStatus(activeRunId, ["queued", "running"], {
          status: "cancelled",
          endedAt: now,
          error: "Run chat was deleted.",
        });
      }
    }
    if (purged) {
      this.db.nullAutomationRunInstanceId(instanceId);
    }
    const paused = this.db.pauseAutomationsForTargetInstance(
      instanceId,
      "Target chat was deleted",
      now,
    );
    if (activeRunId || purged || paused > 0) {
      this.instanceManager.notifyAutomationsChanged();
    }
  }

  private handleProjectRemoved(projectId: string): void {
    const now = this.now();
    const paused = this.db.pauseAutomationsForProject(projectId, "Project was removed", now);
    if (paused > 0) {
      this.instanceManager.notifyAutomationsChanged();
    }
  }

  private finishRunWithFailure(
    runId: string,
    auto: Automation | null,
    instanceId: string | null,
    errorMessage: string,
    now: number,
  ): void {
    const existing = this.db.getAutomationRun(runId);
    this.db.updateAutomationRun(runId, {
      status: "failed",
      outcome: "error",
      headline: sanitizeHeadline(errorMessage),
      error: errorMessage,
      surfacedAt: existing?.surfacedAt ?? now,
      endedAt: now,
    });
    if (instanceId) {
      this.instanceManager.syncAutomationChatState(instanceId);
    }

    if (!auto) {
      this.instanceManager.notifyAutomationsChanged(undefined, runId);
      return;
    }

    const failures = auto.consecutiveFailures + 1;
    const shouldTripBreaker = auto.kind === "project" && failures >= CONSECUTIVE_FAILURE_BREAKER;
    this.db.updateAutomation(
      auto.id,
      {
        consecutiveFailures: failures,
        ...(shouldTripBreaker
          ? {
              enabled: false,
              nextRunAt: null,
              pausedReason: `Paused after ${failures} consecutive failures: ${sanitizeHeadline(errorMessage) ?? errorMessage}`,
            }
          : {}),
      },
      now,
    );

    if (auto.pushPolicy !== "off") {
      this.emitNotification({
        automationId: auto.id,
        runId,
        instanceId: instanceId ?? undefined,
        accountId: auto.accountId,
        title: shouldTripBreaker ? `${auto.name} paused` : `${auto.name} failed`,
        body: shouldTripBreaker
          ? `Paused after ${failures} consecutive failures: ${errorMessage}`
          : errorMessage,
        tag: `automation:failed:${runId}`,
        url: instanceId
          ? this.chatUrl(auto.projectId, instanceId)
          : `/automations/${encodeURIComponent(auto.id)}`,
        kind: shouldTripBreaker ? "paused" : "error",
      });
    }
    this.instanceManager.notifyAutomationsChanged(auto.id, runId);
  }

  private pauseAndFailInvalidScope(
    auto: Automation,
    run: AutomationRun,
    reason: string,
    now: number,
  ): void {
    this.db.updateAutomationRun(run.id, {
      status: "failed",
      outcome: "error",
      headline: sanitizeHeadline(reason),
      error: reason,
      surfacedAt: now,
      endedAt: now,
    });
    this.db.updateAutomation(
      auto.id,
      {
        enabled: false,
        nextRunAt: null,
        pausedReason: reason,
      },
      now,
    );
    if (auto.pushPolicy !== "off") {
      this.emitNotification({
        automationId: auto.id,
        runId: run.id,
        accountId: auto.accountId,
        title: `${auto.name} paused`,
        body: reason,
        tag: `automation:paused:${auto.id}`,
        url: `/automations/${encodeURIComponent(auto.id)}`,
        kind: "paused",
      });
    }
    this.instanceManager.notifyAutomationsChanged(auto.id, run.id);
  }

  /** Whether push notifications are explicitly muted (`pushPolicy === "off"`) for an active run chat. */
  isPushMutedForInstance(instanceId: string): boolean {
    const runId = this.activeRunByInstance.get(instanceId);
    if (!runId) return false;
    return this.activeRuns.get(runId)?.pushPolicy === "off";
  }

  /**
   * Purge quiet, unsurfaced run Chats older than 14 days or beyond the latest
   * 50 quiet runs per automation — strictly protecting Chats that are active,
   * surfaced, pinned, human-messaged, or have Artifacts.
   */
  runRetentionSweep(): { purgedChats: number; prunedRuns: number } {
    const now = this.now();
    const candidates = this.db.listPurgeableQuietRunChats({
      cutoffMs: now - QUIET_CHAT_RETENTION_DAYS * 86_400_000,
      keepPerAutomation: QUIET_CHAT_KEEP_PER_AUTOMATION,
    });
    let purgedChats = 0;
    for (const candidate of candidates) {
      const id = candidate.instanceId;
      if (this.activeRunByInstance.has(id)) continue;
      const info = this.instanceManager.getInstance(id);
      if (info) {
        if (
          info.status === "processing" ||
          info.pinned ||
          info.pendingPermission ||
          info.pendingTool ||
          info.pendingPlan ||
          info.automation?.surfacedAt
        ) {
          continue;
        }
        if (this.instanceManager.hasHumanMessageInChat(id)) continue;
      }
      if (this.instanceManager.hasChatArtifacts(id)) continue;
      if (this.instanceManager.hasDependentChats?.(id)) continue;
      if (this.instanceManager.removeInstance(id, { purge: true })) {
        purgedChats += 1;
      } else {
        // Chat was already gone from memory — clean up DB link cleanly
        this.db.nullAutomationRunInstanceId(id);
      }
    }
    const prunedRuns = this.db.pruneOldAutomationRuns(
      now - RUN_HISTORY_RETENTION_DAYS * 86_400_000,
    );
    return { purgedChats, prunedRuns };
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private snapshotConfig(auto: Automation): AutomationRunConfigSnapshot {
    return {
      provider: auto.provider ?? null,
      model: auto.model ?? null,
      modelOptions: auto.modelOptions ?? null,
      runtimeMode: auto.runtimeMode,
      checkoutPath: auto.checkoutPath ?? null,
      workstreamId: auto.workstreamId ?? null,
      timeoutMs: auto.timeoutMs,
      pushPolicy: auto.pushPolicy,
    };
  }

  private projectInAccount(accountIds: string[] | undefined, accountId: string): boolean {
    const ids = accountIds && accountIds.length > 0 ? accountIds : [DEFAULT_ACCOUNT_ID];
    return ids.includes(accountId);
  }

  private async validateCheckoutPath(projectDir: string, candidatePath: string): Promise<string> {
    const trimmed = candidatePath.trim();
    if (!trimmed || !existsSync(trimmed)) {
      throw new AutomationError(
        "invalid_checkout",
        `Checkout path "${candidatePath}" does not exist.`,
      );
    }
    let canonicalCandidate: string;
    try {
      canonicalCandidate = realpathSync(trimmed);
      if (!statSync(canonicalCandidate).isDirectory()) {
        throw new AutomationError("invalid_checkout", "Checkout path must be a directory.");
      }
    } catch (err) {
      if (err instanceof AutomationError) throw err;
      throw new AutomationError(
        "invalid_checkout",
        `Cannot resolve checkout path "${candidatePath}".`,
      );
    }
    const canonicalProject = normalizePathKey(projectDir);
    if (canonicalCandidate === canonicalProject) return canonicalCandidate;

    const worktrees = await listWorktrees(projectDir).catch(() => []);
    const valid = worktrees.some((wt) => normalizePathKey(wt.path) === canonicalCandidate);
    if (!valid) {
      throw new AutomationError(
        "invalid_checkout",
        "Checkout path must be the project's main directory or one of its existing git worktrees.",
      );
    }
    return canonicalCandidate;
  }

  private assertAgentRateLimit(callerInstanceId: string, now: number): void {
    const cutoff = now - 60 * 60_000;
    const memHits = (this.agentMutationLog.get(callerInstanceId) ?? []).filter((t) => t >= cutoff);
    this.agentMutationLog.set(callerInstanceId, memHits);
    const dbHits = this.db.countAgentCreatedAutomationsSince(callerInstanceId, cutoff);
    if (Math.max(memHits.length, dbHits) >= AGENT_CREATE_RATE_LIMIT_PER_HOUR) {
      throw new AutomationError(
        "rate_limited",
        `Rate limit reached: at most ${AGENT_CREATE_RATE_LIMIT_PER_HOUR} automation changes per hour from one chat.`,
        429,
      );
    }
  }

  private recordAgentMutation(callerInstanceId: string, now: number): void {
    const cutoff = now - 60 * 60_000;
    const hits = (this.agentMutationLog.get(callerInstanceId) ?? []).filter((t) => t >= cutoff);
    hits.push(now);
    this.agentMutationLog.set(callerInstanceId, hits);
  }

  private chatUrl(projectId: string, instanceId: string): string {
    const project = this.instanceManager.projectManager.getProject(projectId);
    const slug = encodeURIComponent(project?.slug ?? projectId);
    return `/projects/${slug}/chats/${encodeURIComponent(instanceId)}`;
  }

  private emitNotification(event: AutomationNotificationEvent): void {
    this.emit("notify", event);
  }
}
