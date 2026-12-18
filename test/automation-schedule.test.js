import "./test-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AGENT_MIN_RECURRING_INTERVAL_MS,
  USER_MIN_RECURRING_INTERVAL_MS,
  computeNextRunAt,
  formatAutomationSchedule,
  parseAutomationLink,
  presetToSchedule,
  previewNextRuns,
  relayAutomationLink,
  validateAutomationSchedule,
} from "../dist/server/core/automation-schedule.js";

describe("automation-schedule", () => {
  it("parses and builds relay://automation/<id> links", () => {
    const id = "auto-123-abc";
    assert.equal(relayAutomationLink(id), "relay://automation/auto-123-abc");
    assert.equal(parseAutomationLink("relay://automation/auto-123-abc"), id);
    assert.equal(parseAutomationLink("relay://automation/auto-123-abc/"), id);
    assert.equal(parseAutomationLink("relay://automation/"), null);
    assert.equal(parseAutomationLink("relay://automation/a/b"), null);
    assert.equal(parseAutomationLink("auto-123-abc"), null);
    assert.equal(parseAutomationLink("auto-123-abc", true), id);
    assert.equal(parseAutomationLink("relay://chat/auto-123-abc", true), null);
  });

  it("enforces minimum recurring cadence including cron lists and ranges", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");

    // 5m allowed for user, rejected for agent (15m floor)
    const fiveMinUser = validateAutomationSchedule(
      { scheduleKind: "interval", intervalMs: 5 * 60_000, timezone: "UTC" },
      { kind: "project", minIntervalMs: USER_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(fiveMinUser.ok, true);

    const fiveMinAgent = validateAutomationSchedule(
      { scheduleKind: "interval", intervalMs: 5 * 60_000, timezone: "UTC" },
      { kind: "project", minIntervalMs: AGENT_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(fiveMinAgent.ok, false);

    // Cron list `0,2 * * * *` has 2-minute spacing and must be rejected
    const tightList = validateAutomationSchedule(
      { scheduleKind: "cron", cronExpr: "0,2 * * * *", timezone: "UTC" },
      { kind: "project", minIntervalMs: USER_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(tightList.ok, false);

    // 6-field cron (seconds) must be rejected
    const sixField = validateAutomationSchedule(
      { scheduleKind: "cron", cronExpr: "*/30 * * * * *", timezone: "UTC" },
      { kind: "project", minIntervalMs: USER_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(sixField.ok, false);
  });

  it("enforces one-shot only for followups with 1-minute minimum delay", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");

    const recurringFollowup = validateAutomationSchedule(
      { scheduleKind: "interval", intervalMs: 30 * 60_000, timezone: "UTC" },
      { kind: "followup", minIntervalMs: AGENT_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(recurringFollowup.ok, false);

    const tooSoon = validateAutomationSchedule(
      { scheduleKind: "once", runAt: now + 30_000, timezone: "UTC" },
      { kind: "followup", minIntervalMs: AGENT_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(tooSoon.ok, false);

    const okFollowup = validateAutomationSchedule(
      { scheduleKind: "once", runAt: now + 120_000, timezone: "UTC" },
      { kind: "followup", minIntervalMs: AGENT_MIN_RECURRING_INTERVAL_MS, nowMs: now },
    );
    assert.equal(okFollowup.ok, true);
    if (okFollowup.ok) {
      assert.equal(okFollowup.nextRunAt, now + 120_000);
    }
  });

  it("anchors fixed-interval nextRunAt to schedule rather than completion time", () => {
    const anchor = Date.parse("2026-06-01T12:00:00Z");
    const intervalMs = 15 * 60_000;
    // Fired at 12:00, tick jitter checked at 12:00:07 -> next is still 12:15:00
    assert.equal(
      computeNextRunAt(
        { scheduleKind: "interval", intervalMs, timezone: "UTC" },
        anchor + 7_000,
        anchor,
      ),
      anchor + intervalMs,
    );
    // Machine slept until 12:47 -> next future occurrence is 13:00:00
    assert.equal(
      computeNextRunAt(
        { scheduleKind: "interval", intervalMs, timezone: "UTC" },
        anchor + 47 * 60_000,
        anchor,
      ),
      anchor + 4 * intervalMs,
    );
  });

  it("handles DST spring-forward gap and fall-back repeat in America/New_York", () => {
    // Spring-forward: 2026-03-08 02:00 EST -> 03:00 EDT (02:30 does not exist)
    const beforeSpring = Date.parse("2026-03-08T05:00:00Z"); // 00:00 EST
    const springRuns = previewNextRuns(
      { scheduleKind: "cron", cronExpr: "30 2 * * *", timezone: "America/New_York" },
      2,
      beforeSpring,
    );
    assert.equal(springRuns.length, 2);
    // Ensure consecutive runs are at least 12h apart and in valid monotonic order
    assert.ok(springRuns[0] > beforeSpring);
    assert.ok(springRuns[1] - springRuns[0] >= 12 * 60 * 60_000);

    // Fall-back: 2026-11-01 02:00 EDT -> 01:00 EST (01:30 occurs twice in wall-clock)
    // Cron should fire at most ONCE for 01:30 on 2026-11-01, then next on 2026-11-02
    const beforeFall = Date.parse("2026-11-01T04:00:00Z"); // 00:00 EDT
    const fallRuns = previewNextRuns(
      { scheduleKind: "cron", cronExpr: "30 1 * * *", timezone: "America/New_York" },
      2,
      beforeFall,
    );
    assert.equal(fallRuns.length, 2);
    // Difference across fall-back day is ~24-25h (not 1h duplicate!)
    const deltaHours = (fallRuns[1] - fallRuns[0]) / (60 * 60_000);
    assert.ok(
      deltaHours >= 24 && deltaHours <= 25.5,
      `expected ~24-25h between fall-back runs, got ${deltaHours}h`,
    );
  });

  it("converts presets and formats schedules consistently", () => {
    const daily = presetToSchedule({ kind: "daily", hour: 9, minute: 30 }, "America/New_York");
    assert.equal(daily.ok, true);
    if (daily.ok) {
      assert.equal(daily.spec.cronExpr, "30 9 * * *");
      assert.equal(formatAutomationSchedule(daily.spec), "Daily at 9:30 AM");
    }

    const weekdays = presetToSchedule({ kind: "weekdays", hour: 17, minute: 0 }, "UTC");
    assert.equal(weekdays.ok, true);
    if (weekdays.ok) {
      assert.equal(weekdays.spec.cronExpr, "0 17 * * 1-5");
      assert.equal(formatAutomationSchedule(weekdays.spec), "Weekdays at 5:00 PM");
    }

    const weekly = presetToSchedule(
      { kind: "weekly", daysOfWeek: [5, 1], hour: 8, minute: 0 },
      "UTC",
    );
    assert.equal(weekly.ok, true);
    if (weekly.ok) {
      assert.equal(weekly.spec.cronExpr, "0 8 * * 1,5");
      assert.equal(formatAutomationSchedule(weekly.spec), "Mon, Fri at 8:00 AM");
    }
  });
});
