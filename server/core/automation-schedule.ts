/**
 * Pure schedule evaluation, validation, and formatting for Relay Automations.
 *
 * Browser-safe so the UI can import it via `@shared/automation-schedule` for
 * live previews and human-readable labels that match the server verbatim.
 */

import { Cron } from "croner";
import type {
  AutomationKind,
  AutomationScheduleKind,
  AutomationSchedulePreset,
  AutomationScheduleSpec,
} from "#core/types.js";

export const USER_MIN_RECURRING_INTERVAL_MS = 5 * 60_000; // 5 minutes
export const AGENT_MIN_RECURRING_INTERVAL_MS = 15 * 60_000; // 15 minutes
export const FOLLOWUP_MIN_DELAY_MS = 60_000; // 1 minute
export const MAX_INTERVAL_MS = 365 * 24 * 60 * 60_000; // 1 year
export const DEFAULT_AUTOMATION_TIMEOUT_MS = 60 * 60_000; // 60 minutes
export const MIN_AUTOMATION_TIMEOUT_MS = 60_000; // 1 minute
export const MAX_AUTOMATION_TIMEOUT_MS = 4 * 60 * 60_000; // 4 hours
export const PENDING_INPUT_TIMEOUT_MS = 24 * 60 * 60_000; // 24 hours
export const DEFAULT_DAILY_RUN_BUDGET = 300;
export const MAX_ACTIVE_AUTOMATIONS_PER_ACCOUNT = 50;
export const AGENT_CREATE_RATE_LIMIT_PER_HOUR = 5;
export const CONSECUTIVE_FAILURE_BREAKER = 5;
export const RECURRING_CATCH_UP_WINDOW_MS = 24 * 60 * 60_000; // 24 hours
export const FOLLOWUP_CATCH_UP_WINDOW_MS = 15 * 60_000; // 15 minutes
export const FOLLOWUP_BUSY_GRACE_MS = 5 * 60_000; // 5 minutes

export const AUTOMATION_LINK_PREFIX = "relay://automation/";

/** Canonical link form agents and UI use to refer to an Automation. */
export function relayAutomationLink(automationId: string): string {
  return `${AUTOMATION_LINK_PREFIX}${automationId}`;
}

/**
 * Parse a `relay://automation/<id>` link (or bare id when `allowBare` is true).
 * Returns the trimmed id or null when invalid.
 */
export function parseAutomationLink(raw: string, allowBare = false): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(AUTOMATION_LINK_PREFIX)) {
    const rest = trimmed.slice(AUTOMATION_LINK_PREFIX.length).replace(/\/+$/, "");
    if (!rest || rest.includes("/") || /\s/.test(rest)) return null;
    return rest;
  }
  if (!allowBare) return null;
  if (trimmed.includes("://") || trimmed.includes("/") || /\s/.test(trimmed)) return null;
  return trimmed;
}

export function getHostTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function resolveTimezone(tz?: string | null): string {
  const trimmed = tz?.trim();
  if (!trimmed) return getHostTimezone();
  return trimmed;
}

/**
 * Parse a wall-clock `YYYY-MM-DDTHH:mm` (or `YYYY-MM-DDTHH:mm:ss`) string in
 * the given IANA `timezone` and return its epoch ms, or `null` if invalid.
 */
export function parseLocalDateTimeInTimezone(
  localDateTime: string,
  timezone: string,
): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localDateTime.trim());
  if (!match) return null;
  if (!isValidTimezone(timezone)) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const wallUtcOf = (ms: number) => {
    const parts = formatter.formatToParts(new Date(ms));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour") === 24 ? 0 : get("hour"),
      get("minute"),
      get("second"),
    );
  };

  // Two-step fixed-point iteration resolves standard and DST-offset boundaries.
  let guess = targetUtc;
  for (let i = 0; i < 3; i += 1) {
    const diff = targetUtc - wallUtcOf(guess);
    if (diff === 0) break;
    guess += diff;
  }
  return Number.isFinite(guess) ? guess : null;
}

/**
 * Format an epoch ms timestamp as a `YYYY-MM-DDTHH:mm` wall-clock string in
 * the given IANA `timezone` (for `<input type="datetime-local">` parity).
 */
export function formatLocalDateTimeInTimezone(ms: number, timezone: string): string {
  const tz = isValidTimezone(timezone) ? timezone : getHostTimezone();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
}

/**
 * Normalize a 5-field cron expression. Rejects 6-field (seconds) or malformed
 * strings so spacing validation and UI previews stay strictly 5-field POSIX cron.
 */
export function normalizeCronExpr(raw: string): string | null {
  const fields = raw.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return null;
  return fields.join(" ");
}

function clampInt(value: number, min: number, max: number): number | null {
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

/** Convert a structured UI preset into a concrete `AutomationScheduleSpec`. */
export function presetToSchedule(
  preset: AutomationSchedulePreset,
  timezone = getHostTimezone(),
): { ok: true; spec: AutomationScheduleSpec } | { ok: false; error: string } {
  const tz = resolveTimezone(timezone);
  if (!isValidTimezone(tz)) {
    return { ok: false, error: `Invalid timezone: "${tz}".` };
  }
  switch (preset.kind) {
    case "interval": {
      if (!Number.isFinite(preset.everyMinutes) || preset.everyMinutes <= 0) {
        return { ok: false, error: "Interval minutes must be a positive number." };
      }
      const everyMinutes = Math.round(preset.everyMinutes);
      return {
        ok: true,
        spec: {
          scheduleKind: "interval",
          intervalMs: everyMinutes * 60_000,
          timezone: tz,
          preset: { kind: "interval", everyMinutes },
        },
      };
    }
    case "daily": {
      const hour = clampInt(preset.hour, 0, 23);
      const minute = clampInt(preset.minute, 0, 59);
      if (hour === null || minute === null) {
        return { ok: false, error: "Daily time must have hour 0-23 and minute 0-59." };
      }
      return {
        ok: true,
        spec: {
          scheduleKind: "cron",
          cronExpr: `${minute} ${hour} * * *`,
          timezone: tz,
          preset: { kind: "daily", hour, minute },
        },
      };
    }
    case "weekdays": {
      const hour = clampInt(preset.hour, 0, 23);
      const minute = clampInt(preset.minute, 0, 59);
      if (hour === null || minute === null) {
        return { ok: false, error: "Weekday time must have hour 0-23 and minute 0-59." };
      }
      return {
        ok: true,
        spec: {
          scheduleKind: "cron",
          cronExpr: `${minute} ${hour} * * 1-5`,
          timezone: tz,
          preset: { kind: "weekdays", hour, minute },
        },
      };
    }
    case "weekly": {
      const hour = clampInt(preset.hour, 0, 23);
      const minute = clampInt(preset.minute, 0, 59);
      if (hour === null || minute === null) {
        return { ok: false, error: "Weekly time must have hour 0-23 and minute 0-59." };
      }
      const uniqueDays = [...new Set(preset.daysOfWeek)]
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        .sort((a, b) => a - b);
      if (uniqueDays.length === 0) {
        return { ok: false, error: "Select at least one day of the week (0=Sun..6=Sat)." };
      }
      return {
        ok: true,
        spec: {
          scheduleKind: "cron",
          cronExpr: `${minute} ${hour} * * ${uniqueDays.join(",")}`,
          timezone: tz,
          preset: { kind: "weekly", daysOfWeek: uniqueDays, hour, minute },
        },
      };
    }
    case "once": {
      if (!Number.isFinite(preset.runAt)) {
        return { ok: false, error: "One-shot runAt must be a valid timestamp." };
      }
      return {
        ok: true,
        spec: {
          scheduleKind: "once",
          runAt: Math.round(preset.runAt),
          timezone: tz,
          preset: { kind: "once", runAt: Math.round(preset.runAt) },
        },
      };
    }
    case "cron": {
      const expr = normalizeCronExpr(preset.expr);
      if (!expr) {
        return {
          ok: false,
          error: "Cron expression must have exactly 5 fields (min hour dom mon dow).",
        };
      }
      return {
        ok: true,
        spec: {
          scheduleKind: "cron",
          cronExpr: expr,
          timezone: tz,
          preset: { kind: "cron", expr },
        },
      };
    }
  }
}

export interface ValidateScheduleOptions {
  kind: AutomationKind;
  minIntervalMs: number;
  nowMs?: number;
  /** Allow past `runAt` when validating an existing already-completed one-shot. */
  allowPastOnce?: boolean;
}

export type ValidateScheduleResult =
  | { ok: true; spec: AutomationScheduleSpec; nextRunAt: number | null }
  | { ok: false; error: string };

/**
 * Validate a schedule spec (including cron syntax, DST/TZ validity, minimum
 * spacing across consecutive occurrences, and kind constraints) and compute
 * its first upcoming `nextRunAt`.
 */
export function validateAutomationSchedule(
  raw: AutomationScheduleSpec,
  options: ValidateScheduleOptions,
): ValidateScheduleResult {
  const nowMs = options.nowMs ?? Date.now();
  const timezone = resolveTimezone(raw.timezone);
  if (!isValidTimezone(timezone)) {
    return { ok: false, error: `Invalid IANA timezone: "${timezone}".` };
  }

  const scheduleKind: AutomationScheduleKind = raw.scheduleKind;
  if (options.kind === "followup" && scheduleKind !== "once") {
    return { ok: false, error: "In-chat follow-ups must be one-shot (scheduleKind: 'once')." };
  }

  if (scheduleKind === "once") {
    const runAt = raw.runAt;
    if (typeof runAt !== "number" || !Number.isFinite(runAt)) {
      return { ok: false, error: "One-shot schedules require a numeric runAt timestamp." };
    }
    const rounded = Math.round(runAt);
    if (!options.allowPastOnce) {
      const minDelay = options.kind === "followup" ? FOLLOWUP_MIN_DELAY_MS : 10_000;
      if (rounded < nowMs + minDelay) {
        const mins = Math.ceil(minDelay / 60_000);
        return {
          ok: false,
          error:
            options.kind === "followup"
              ? `Follow-up must be scheduled at least ${mins} minute in the future.`
              : "One-shot run time must be in the future.",
        };
      }
    }
    const spec: AutomationScheduleSpec = {
      scheduleKind: "once",
      cronExpr: null,
      intervalMs: null,
      runAt: rounded,
      timezone,
      preset: raw.preset?.kind === "once" ? { kind: "once", runAt: rounded } : (raw.preset ?? null),
    };
    return { ok: true, spec, nextRunAt: rounded > nowMs ? rounded : null };
  }

  if (scheduleKind === "interval") {
    const intervalMs = raw.intervalMs;
    if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return { ok: false, error: "Interval schedules require a positive intervalMs." };
    }
    const rounded = Math.round(intervalMs);
    if (rounded < options.minIntervalMs) {
      return {
        ok: false,
        error: `Minimum recurring cadence is ${Math.ceil(options.minIntervalMs / 60_000)} minutes.`,
      };
    }
    if (rounded > MAX_INTERVAL_MS) {
      return { ok: false, error: "Interval cannot exceed 365 days." };
    }
    const spec: AutomationScheduleSpec = {
      scheduleKind: "interval",
      cronExpr: null,
      intervalMs: rounded,
      runAt: null,
      timezone,
      preset: raw.preset ?? { kind: "interval", everyMinutes: Math.round(rounded / 60_000) },
    };
    return { ok: true, spec, nextRunAt: nowMs + rounded };
  }

  if (scheduleKind === "cron") {
    const cronExpr = typeof raw.cronExpr === "string" ? normalizeCronExpr(raw.cronExpr) : null;
    if (!cronExpr) {
      return {
        ok: false,
        error: "Cron schedules require a 5-field cron expression (min hour dom mon dow).",
      };
    }
    let job: Cron;
    try {
      job = new Cron(cronExpr, { timezone, paused: true, legacyMode: true });
    } catch (err) {
      return {
        ok: false,
        error: `Invalid cron expression "${cronExpr}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const upcoming = job.nextRuns(25, new Date(nowMs));
    if (upcoming.length === 0) {
      return { ok: false, error: `Cron expression "${cronExpr}" has no upcoming occurrences.` };
    }
    // Check spacing across the upcoming occurrences (catches lists/ranges like `0,2 * * * *`).
    for (let i = 1; i < upcoming.length; i += 1) {
      const gap = upcoming[i].getTime() - upcoming[i - 1].getTime();
      if (gap < options.minIntervalMs) {
        return {
          ok: false,
          error: `Cron expression "${cronExpr}" fires too frequently (minimum spacing is ${Math.ceil(options.minIntervalMs / 60_000)} minutes).`,
        };
      }
    }
    const spec: AutomationScheduleSpec = {
      scheduleKind: "cron",
      cronExpr,
      intervalMs: null,
      runAt: null,
      timezone,
      preset: raw.preset ?? { kind: "cron", expr: cronExpr },
    };
    return { ok: true, spec, nextRunAt: upcoming[0].getTime() };
  }

  return { ok: false, error: `Unsupported schedule kind: ${String(scheduleKind)}.` };
}

/**
 * Compute the next occurrence strictly after `fromMs`.
 *
 * For `interval`, if `anchorMs` is provided, steps forward in exact multiples
 * of `intervalMs` from `anchorMs` so fixed intervals do not drift with tick
 * jitter or execution duration.
 */
export function computeNextRunAt(
  spec: Pick<
    AutomationScheduleSpec,
    "scheduleKind" | "cronExpr" | "intervalMs" | "runAt" | "timezone"
  >,
  fromMs: number,
  anchorMs?: number | null,
): number | null {
  if (spec.scheduleKind === "once") {
    if (typeof spec.runAt !== "number" || !Number.isFinite(spec.runAt)) return null;
    return spec.runAt > fromMs ? spec.runAt : null;
  }

  if (spec.scheduleKind === "interval") {
    const interval = spec.intervalMs;
    if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) return null;
    if (typeof anchorMs === "number" && Number.isFinite(anchorMs)) {
      if (anchorMs > fromMs) return anchorMs;
      const steps = Math.floor((fromMs - anchorMs) / interval) + 1;
      return anchorMs + steps * interval;
    }
    return fromMs + interval;
  }

  if (spec.scheduleKind === "cron") {
    const expr = spec.cronExpr ? normalizeCronExpr(spec.cronExpr) : null;
    if (!expr) return null;
    const tz = resolveTimezone(spec.timezone);
    if (!isValidTimezone(tz)) return null;
    try {
      // `legacyMode: true` uses standard POSIX OR semantics when both DOM and DOW are set.
      const job = new Cron(expr, { timezone: tz, paused: true, legacyMode: true });
      const next = job.nextRun(new Date(fromMs));
      return next ? next.getTime() : null;
    } catch {
      return null;
    }
  }

  return null;
}

/** Return up to `count` upcoming fire timestamps strictly after `fromMs`. */
export function previewNextRuns(
  spec: Pick<
    AutomationScheduleSpec,
    "scheduleKind" | "cronExpr" | "intervalMs" | "runAt" | "timezone"
  >,
  count = 3,
  fromMs = Date.now(),
  anchorMs?: number | null,
): number[] {
  const limit = Math.max(0, Math.min(20, Math.floor(count)));
  if (limit === 0) return [];

  if (spec.scheduleKind === "once") {
    const next = computeNextRunAt(spec, fromMs);
    return next !== null ? [next] : [];
  }

  if (spec.scheduleKind === "interval") {
    const interval = spec.intervalMs;
    if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) return [];
    const first = computeNextRunAt(spec, fromMs, anchorMs);
    if (first === null) return [];
    const runs: number[] = [];
    for (let i = 0; i < limit; i += 1) {
      runs.push(first + i * interval);
    }
    return runs;
  }

  if (spec.scheduleKind === "cron") {
    const expr = spec.cronExpr ? normalizeCronExpr(spec.cronExpr) : null;
    if (!expr) return [];
    const tz = resolveTimezone(spec.timezone);
    if (!isValidTimezone(tz)) return [];
    try {
      const job = new Cron(expr, { timezone: tz, paused: true, legacyMode: true });
      return job.nextRuns(limit, new Date(fromMs)).map((d) => d.getTime());
    } catch {
      return [];
    }
  }

  return [];
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function formatClock(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const mm = String(minute).padStart(2, "0");
  return `${h12}:${mm} ${period}`;
}

/** Concise human-readable label for an Automation's schedule. */
export function formatAutomationSchedule(
  spec: Pick<
    AutomationScheduleSpec,
    "scheduleKind" | "cronExpr" | "intervalMs" | "runAt" | "timezone" | "preset"
  >,
): string {
  const preset = spec.preset;
  if (preset) {
    switch (preset.kind) {
      case "daily":
        return `Daily at ${formatClock(preset.hour, preset.minute)}`;
      case "weekdays":
        return `Weekdays at ${formatClock(preset.hour, preset.minute)}`;
      case "weekly": {
        const days = preset.daysOfWeek
          .filter((d) => d >= 0 && d <= 6)
          .map((d) => DAY_NAMES[d])
          .join(", ");
        return `${days || "Weekly"} at ${formatClock(preset.hour, preset.minute)}`;
      }
      case "interval":
        return formatIntervalMinutes(preset.everyMinutes);
      case "once":
        return formatOnce(preset.runAt, spec.timezone);
      case "cron":
        return formatCronFallback(preset.expr);
    }
  }

  if (spec.scheduleKind === "interval" && spec.intervalMs) {
    return formatIntervalMinutes(Math.round(spec.intervalMs / 60_000));
  }
  if (spec.scheduleKind === "once" && spec.runAt) {
    return formatOnce(spec.runAt, spec.timezone);
  }
  if (spec.scheduleKind === "cron" && spec.cronExpr) {
    return formatCronFallback(spec.cronExpr);
  }
  return "Custom schedule";
}

function formatIntervalMinutes(minutes: number): string {
  if (minutes < 60) return `Every ${minutes} min`;
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return days === 1 ? "Every day" : `Every ${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `Every ${h}h ${m}m`;
}

function formatOnce(runAt: number, timezone: string): string {
  try {
    const tz = isValidTimezone(timezone) ? timezone : getHostTimezone();
    const formatted = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: tz,
    }).format(new Date(runAt));
    return `Once · ${formatted}`;
  } catch {
    return `Once · ${new Date(runAt).toISOString()}`;
  }
}

function formatCronFallback(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length === 5) {
    const [min, hour, dom, mon, dow] = parts;
    const m = /^\d+$/.test(min) ? Number(min) : null;
    const h = /^\d+$/.test(hour) ? Number(hour) : null;
    if (m !== null && h !== null && dom === "*" && mon === "*") {
      if (dow === "*") return `Daily at ${formatClock(h, m)}`;
      if (dow === "1-5") return `Weekdays at ${formatClock(h, m)}`;
      if (/^[0-6](,[0-6])*$/.test(dow)) {
        const days = dow
          .split(",")
          .map((d) => DAY_NAMES[Number(d)])
          .join(", ");
        return `${days} at ${formatClock(h, m)}`;
      }
    }
  }
  return `Cron: ${expr}`;
}
