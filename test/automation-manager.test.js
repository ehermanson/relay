import "./test-env.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionDB } from "../dist/server/core/db.js";
import { AutomationManager } from "../dist/server/core/automation-manager.js";
import { DEFAULT_ACCOUNT_ID } from "../dist/server/core/types.js";

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), "relay-auto-mgr-"));
  const projectDir = join(dir, "repo");
  mkdirSync(projectDir, { recursive: true });
  const db = new SessionDB(join(dir, "sessions.db"));
  let currentNow = Date.parse("2026-06-15T09:00:00Z");

  const project = {
    id: "proj-1",
    name: "demo",
    slug: "demo",
    directory: projectDir,
    accountIds: [DEFAULT_ACCOUNT_ID],
  };

  const instances = new Map();
  const activeTurns = new Map();
  const humanMessaged = new Set();
  const artifactChats = new Set();
  const createdEvents = [];
  const releasedProcesses = [];
  const purgedChats = [];
  const cancelledTurns = [];
  let failNextStart = null;
  let chatCounter = 0;

  const projectManager = new EventEmitter();
  projectManager.getProject = (id) => (id === project.id ? project : undefined);

  const im = new EventEmitter();
  im.sessionDb = db;
  im.projectManager = projectManager;
  im.setAutomationRuntimeHooks = () => {};
  im.isAutomationTurnActive = (id) => activeTurns.get(id) ?? null;
  im.syncAutomationChatState = () => {};
  im.notifyAutomationsChanged = () => {};
  im.emitAutomationCreatedEvent = (id, ref) => createdEvents.push({ id, ref });
  im.hasAccount = (accountId) => accountId === DEFAULT_ACCOUNT_ID;
  im.isProviderAvailableInAccount = () => true;
  im.getInstance = (id) => instances.get(id);
  im.hasHumanMessageInChat = (id) => humanMessaged.has(id);
  im.hasChatArtifacts = (id) => artifactChats.has(id);
  im.releaseIdleAutomationProcess = (id) => {
    releasedProcesses.push(id);
    return true;
  };
  im.cancelAutomationTurn = async (instanceId, runId) => {
    cancelledTurns.push({ instanceId, runId });
    activeTurns.delete(instanceId);
    return true;
  };
  im.removeInstance = (id, opts) => {
    if (opts?.purge) {
      purgedChats.push(id);
      instances.delete(id);
      im.emit("automation:chat_removed", id, { purged: true });
      return true;
    }
    return false;
  };
  im.startAutomationFreshRun = async (params) => {
    if (failNextStart) {
      const err = failNextStart;
      failNextStart = null;
      throw err;
    }
    const id = `chat-${++chatCounter}`;
    const info = {
      id,
      name: params.name,
      status: "processing",
      projectId: params.projectId,
      accountId: params.accountId,
      runtimeMode: params.runtimeMode,
      automation: { automationId: params.automationId, runId: params.runId },
    };
    instances.set(id, info);
    activeTurns.set(id, {
      runId: params.runId,
      automationId: params.automationId,
      kind: "project",
    });
    if (params.onChatCreated && !params.onChatCreated(id)) {
      throw new Error("cancelled before dispatch");
    }
    return info;
  };
  im.dispatchAutomationFollowup = async (params) => {
    const target = instances.get(params.targetInstanceId);
    if (!target) return { ok: false, code: "not_found", message: "Missing target" };
    if (target.status === "processing") {
      return { ok: false, code: "busy", message: "Target chat is mid-turn." };
    }
    if (params.onBeforeSend && !params.onBeforeSend()) {
      return { ok: false, code: "claim_failed", message: "Already claimed" };
    }
    activeTurns.set(params.targetInstanceId, {
      runId: params.runId,
      automationId: params.automationId,
      kind: "followup",
    });
    return { ok: true };
  };

  const notifications = [];
  const manager = new AutomationManager(im, {
    now: () => currentNow,
    tickIntervalMs: 60_000,
    maxConcurrentRuns: 2,
    dailyRunBudget: 3,
    wakeSettleDelayMs: 10,
  });
  manager.on("notify", (ev) => notifications.push(ev));

  return {
    dir,
    db,
    im,
    manager,
    project,
    instances,
    activeTurns,
    humanMessaged,
    artifactChats,
    createdEvents,
    releasedProcesses,
    purgedChats,
    cancelledTurns,
    notifications,
    getNow: () => currentNow,
    setNow: (ms) => {
      currentNow = ms;
    },
    advance: (ms) => {
      currentNow += ms;
    },
    setFailNextStart: (err) => {
      failNextStart = err;
    },
    cleanup: () => {
      manager.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("AutomationManager", () => {
  it("recovers running runs as interrupted without tripping breaker", async () => {
    const h = createHarness();
    try {
      const auto = await h.manager.createAutomation(
        {
          projectId: h.project.id,
          name: "Daily triage",
          prompt: "Triage issues",
          scheduleKind: "interval",
          intervalMs: 60 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );

      h.db.insertAutomationRun({
        id: "orphan-run",
        automationId: auto.id,
        instanceId: "chat-old",
        trigger: "schedule",
        status: "running",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: null,
        scheduledFor: h.getNow() - 60_000,
        startedAt: h.getNow() - 60_000,
        endedAt: null,
        error: null,
        createdAt: h.getNow() - 60_000,
      });

      h.manager.start();
      const recovered = h.db.getAutomationRun("orphan-run");
      assert.equal(recovered?.status, "interrupted");
      assert.equal(recovered?.outcome, "error");
      assert.ok(recovered?.surfacedAt);
      assert.equal(h.db.getAutomation(auto.id)?.consecutiveFailures, 0);
      assert.equal(h.notifications.length, 1);
      assert.equal(h.notifications[0].kind, "error");
    } finally {
      h.cleanup();
    }
  });

  it("handles quiet report vs unreported default-to-attention and releases idle processes", async () => {
    const h = createHarness();
    try {
      h.manager.start();
      const auto = await h.manager.createAutomation(
        {
          projectId: h.project.id,
          name: "Log check",
          prompt: "Check logs",
          scheduleKind: "interval",
          intervalMs: 15 * 60_000,
          runtimeMode: "full-access",
          pushPolicy: "attention",
        },
        { source: "user" },
      );

      // Run 1: explicit quiet report -> stays unsurfaced, no push
      const run1 = await h.manager.triggerManualRun(auto.id, { source: "user" });
      assert.equal(run1.status, "running");
      assert.ok(run1.instanceId);
      h.manager.recordAgentReport(run1.instanceId, { outcome: "quiet", headline: "All clean" });
      h.activeTurns.delete(run1.instanceId);
      h.im.emit("automation:turn_end", run1.instanceId, run1.id, { lastText: "All clean" });

      const done1 = h.db.getAutomationRun(run1.id);
      assert.equal(done1?.status, "completed");
      assert.equal(done1?.outcome, "quiet");
      assert.equal(done1?.surfacedAt, null);
      assert.equal(h.notifications.length, 0);

      // Run 2: agent forgets automation_report -> defaults to attention, surfaces + pushes
      const run2 = await h.manager.triggerManualRun(auto.id, { source: "user" });
      assert.ok(run2.instanceId);
      h.activeTurns.delete(run2.instanceId);
      h.im.emit("automation:turn_end", run2.instanceId, run2.id, {
        lastText: "Found 3 unhandled 500s in prod",
      });

      const done2 = h.db.getAutomationRun(run2.id);
      assert.equal(done2?.status, "completed");
      assert.equal(done2?.outcome, "attention");
      assert.ok(done2?.surfacedAt);
      assert.match(done2?.headline ?? "", /unhandled 500s/);
      assert.equal(h.notifications.length, 1);
      assert.equal(h.notifications[0].kind, "attention");
    } finally {
      h.cleanup();
    }
  });

  it("enforces agent guardrails (15m floor, plan refusal, ceiling, rate limit, inline card)", async () => {
    const h = createHarness();
    try {
      h.manager.start();

      // Plan mode rejected
      await assert.rejects(
        () =>
          h.manager.createAutomation(
            {
              projectId: h.project.id,
              name: "Bad plan",
              prompt: "x",
              scheduleKind: "interval",
              intervalMs: 30 * 60_000,
              runtimeMode: "plan",
            },
            {
              source: "agent",
              callerInstanceId: "caller-1",
              callerProjectId: h.project.id,
              callerMode: "full-access",
            },
          ),
        /Plan mode/,
      );

      // Agent <15m rejected
      await assert.rejects(
        () =>
          h.manager.createAutomation(
            {
              projectId: h.project.id,
              name: "Too fast",
              prompt: "x",
              scheduleKind: "interval",
              intervalMs: 5 * 60_000,
              runtimeMode: "approval-required",
            },
            {
              source: "agent",
              callerInstanceId: "caller-1",
              callerProjectId: h.project.id,
              callerMode: "approval-required",
            },
          ),
        /15 minutes/,
      );

      // Mode escalation rejected
      await assert.rejects(
        () =>
          h.manager.createAutomation(
            {
              projectId: h.project.id,
              name: "Escalate",
              prompt: "x",
              scheduleKind: "interval",
              intervalMs: 30 * 60_000,
              runtimeMode: "full-access",
            },
            {
              source: "agent",
              callerInstanceId: "caller-1",
              callerProjectId: h.project.id,
              callerMode: "approval-required",
            },
          ),
        /more access/,
      );

      // Valid agent create emits inline creation event & enforces 5/hr rate limit
      for (let i = 0; i < 5; i += 1) {
        await h.manager.createAutomation(
          {
            projectId: h.project.id,
            name: `Job ${i}`,
            prompt: "Do work",
            scheduleKind: "interval",
            intervalMs: 30 * 60_000,
            runtimeMode: "approval-required",
          },
          {
            source: "agent",
            callerInstanceId: "caller-1",
            callerProjectId: h.project.id,
            callerMode: "approval-required",
          },
        );
      }
      assert.equal(h.createdEvents.length, 5);
      await assert.rejects(
        () =>
          h.manager.createAutomation(
            {
              projectId: h.project.id,
              name: "Job 6",
              prompt: "Do work",
              scheduleKind: "interval",
              intervalMs: 30 * 60_000,
              runtimeMode: "approval-required",
            },
            {
              source: "agent",
              callerInstanceId: "caller-1",
              callerProjectId: h.project.id,
              callerMode: "approval-required",
            },
          ),
        /Rate limit/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("enforces daily scheduled run budget, circuit breaker, and artifact-safe retention", async () => {
    const h = createHarness();
    try {
      h.manager.start();
      const auto = await h.manager.createAutomation(
        {
          projectId: h.project.id,
          name: "Hourly check",
          prompt: "Check health",
          scheduleKind: "interval",
          intervalMs: 15 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );

      // Daily budget is 3 in harness: run 3 scheduled ticks, 4th should skip + notify budget once
      for (let i = 0; i < 3; i += 1) {
        h.advance(15 * 60_000 + 1000);
        await h.manager.tick();
        const latest = h.db.listAutomationRuns(auto.id).runs[0];
        assert.equal(latest.status, "running");
        h.manager.recordAgentReport(latest.instanceId, { outcome: "quiet" });
        h.activeTurns.delete(latest.instanceId);
        h.im.emit("automation:turn_end", latest.instanceId, latest.id, { lastText: "ok" });
      }

      h.advance(15 * 60_000 + 1000);
      await h.manager.tick();
      const budgetSkipped = h.db.listAutomationRuns(auto.id).runs[0];
      assert.equal(budgetSkipped.status, "skipped");
      assert.match(budgetSkipped.headline ?? "", /budget/i);
      assert.equal(h.notifications.filter((n) => n.kind === "budget").length, 1);

      // Retention: protect chat-1 (has artifact) and chat-2 (has human message), purge chat-3
      h.artifactChats.add("chat-1");
      h.humanMessaged.add("chat-2");
      for (const id of ["chat-1", "chat-2", "chat-3"]) {
        h.instances.get(id).status = "stopped";
      }
      h.advance(20 * 86_400_000);
      const swept = h.manager.runRetentionSweep();
      assert.equal(swept.purgedChats, 1);
      assert.deepEqual(h.purgedChats, ["chat-3"]);

      // Circuit breaker: 5 consecutive failures auto-pause
      for (let i = 0; i < 5; i += 1) {
        h.setFailNextStart(new Error("boom"));
        await h.manager.triggerManualRun(auto.id, { source: "user" });
      }
      const pausedAuto = h.db.getAutomation(auto.id);
      assert.equal(pausedAuto?.enabled, false);
      assert.match(pausedAuto?.pausedReason ?? "", /5 consecutive failures/);
    } finally {
      h.cleanup();
    }
  });
});
