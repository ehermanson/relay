import "./test-env.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionDB } from "../dist/server/core/db.js";
import { DEFAULT_ACCOUNT_ID } from "../dist/server/core/types.js";

function makeAutomation(overrides = {}) {
  const now = Date.now();
  return {
    id: overrides.id ?? "auto-1",
    accountId: DEFAULT_ACCOUNT_ID,
    projectId: "proj-1",
    workstreamId: null,
    kind: "project",
    name: "Daily triage",
    prompt: "Check issues",
    scheduleKind: "cron",
    schedulePreset: { kind: "daily", hour: 9, minute: 0 },
    cronExpr: "0 9 * * *",
    intervalMs: null,
    runAt: null,
    timezone: "UTC",
    nextRunAt: now + 60_000,
    provider: "claude",
    model: "claude-sonnet-5-5",
    modelOptions: null,
    runtimeMode: "full-access",
    authorizedModeCeiling: "full-access",
    checkoutPath: null,
    targetInstanceId: null,
    timeoutMs: 3_600_000,
    pushPolicy: "attention",
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    revision: 1,
    createdByInstanceId: null,
    createdAt: now,
    updatedAt: now,
    lastRunAt: null,
    archivedAt: null,
    ...overrides,
  };
}

describe("SessionDB automations persistence", () => {
  it("supports CRUD, atomic scheduled claim, deduplication, and manual runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-auto-db-"));
    try {
      const db = new SessionDB(join(dir, "sessions.db"));
      const now = 1_700_000_000_000;
      const scheduledFor = now + 60_000;
      const nextAfter = scheduledFor + 86_400_000;

      db.insertAutomation(
        makeAutomation({ id: "a1", nextRunAt: scheduledFor, createdAt: now, updatedAt: now }),
      );
      const fetched = db.getAutomation("a1");
      assert.ok(fetched);
      assert.equal(fetched.name, "Daily triage");
      assert.equal(fetched.revision, 1);

      const updated = db.updateAutomation("a1", { name: "Morning triage" }, now + 1000);
      assert.equal(updated?.name, "Morning triage");
      assert.equal(updated?.revision, 2);

      // Atomic claim succeeds once
      const claimed1 = db.claimScheduledAutomationRun({
        automationId: "a1",
        expectedNextRunAt: scheduledFor,
        nextRunAt: nextAfter,
        nowMs: scheduledFor,
        run: {
          id: "run-1",
          automationId: "a1",
          instanceId: null,
          trigger: "schedule",
          status: "queued",
          outcome: null,
          headline: null,
          artifactId: null,
          surfacedAt: null,
          configSnapshot: null,
          scheduledFor,
          startedAt: null,
          endedAt: null,
          error: null,
          createdAt: scheduledFor,
        },
      });
      assert.equal(claimed1, true);
      assert.equal(db.getAutomation("a1")?.nextRunAt, nextAfter);

      // Duplicate claim for same scheduledFor fails
      const claimedDup = db.claimScheduledAutomationRun({
        automationId: "a1",
        expectedNextRunAt: scheduledFor,
        nextRunAt: nextAfter,
        nowMs: scheduledFor + 100,
        run: {
          id: "run-1-dup",
          automationId: "a1",
          instanceId: null,
          trigger: "schedule",
          status: "queued",
          outcome: null,
          headline: null,
          artifactId: null,
          surfacedAt: null,
          configSnapshot: null,
          scheduledFor,
          startedAt: null,
          endedAt: null,
          error: null,
          createdAt: scheduledFor + 100,
        },
      });
      assert.equal(claimedDup, false);

      // Multiple manual runs can share the same scheduledFor timestamp
      db.insertAutomationRun({
        id: "manual-1",
        automationId: "a1",
        instanceId: null,
        trigger: "manual",
        status: "queued",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: null,
        scheduledFor,
        startedAt: null,
        endedAt: null,
        error: null,
        createdAt: scheduledFor + 200,
      });
      db.insertAutomationRun({
        id: "manual-2",
        automationId: "a1",
        instanceId: null,
        trigger: "manual",
        status: "queued",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: null,
        scheduledFor,
        startedAt: null,
        endedAt: null,
        error: null,
        createdAt: scheduledFor + 300,
      });
      const history = db.listAutomationRuns("a1");
      assert.equal(history.total, 3);
      assert.equal(history.runs[0].id, "manual-2");

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects only unsurfaced artifact-free quiet runs for retention purge", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-auto-purge-"));
    try {
      const db = new SessionDB(join(dir, "sessions.db"));
      const base = 1_700_000_000_000;
      db.insertAutomation(makeAutomation({ id: "a1", createdAt: base, updatedAt: base }));

      const addRun = (id, overrides) =>
        db.insertAutomationRun({
          id,
          automationId: "a1",
          instanceId: `chat-${id}`,
          trigger: "schedule",
          status: "completed",
          outcome: "quiet",
          headline: null,
          artifactId: null,
          surfacedAt: null,
          configSnapshot: null,
          scheduledFor: base,
          startedAt: base,
          endedAt: base + 1000,
          error: null,
          createdAt: base,
          ...overrides,
        });

      addRun("old-quiet", {
        createdAt: base - 20 * 86_400_000,
        scheduledFor: base - 20 * 86_400_000,
      });
      addRun("old-surfaced", {
        createdAt: base - 20 * 86_400_000,
        scheduledFor: base - 19 * 86_400_000,
        surfacedAt: base - 19 * 86_400_000,
      });
      addRun("old-artifact", {
        createdAt: base - 20 * 86_400_000,
        scheduledFor: base - 18 * 86_400_000,
        artifactId: "art-1",
      });
      addRun("recent-1", { createdAt: base - 1000, scheduledFor: base - 1000 });
      addRun("recent-2", { createdAt: base - 2000, scheduledFor: base - 2000 });
      addRun("recent-3", { createdAt: base - 3000, scheduledFor: base - 3000 });

      const candidates = db.listPurgeableQuietRunChats({
        cutoffMs: base - 14 * 86_400_000,
        keepPerAutomation: 2,
      });
      const ids = candidates.map((c) => c.runId);
      assert.deepEqual(ids, ["old-quiet", "recent-3"]);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports automations paused during importFromDatabase", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-auto-import-"));
    try {
      const srcPath = join(dir, "src.db");
      const dstPath = join(dir, "dst.db");
      const src = new SessionDB(srcPath);
      src.insertAutomation(makeAutomation({ id: "imported-1", enabled: true }));
      src.close();

      const dst = new SessionDB(dstPath);
      dst.importFromDatabase(srcPath);
      const imported = dst.getAutomation("imported-1");
      assert.ok(imported);
      assert.equal(imported.enabled, false);
      assert.equal(imported.nextRunAt, null);
      assert.match(imported.pausedReason ?? "", /Imported paused/i);
      dst.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
