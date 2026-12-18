import "./test-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionDB } from "../dist/server/core/db.js";
import { InstanceManager } from "../dist/server/core/instance-manager.js";
import { AutomationManager } from "../dist/server/core/automation-manager.js";
import {
  formatLocalDateTimeInTimezone,
  parseLocalDateTimeInTimezone,
} from "../dist/server/core/automation-schedule.js";
import { resolveConfig } from "../dist/server/config.js";
import { AuthManager } from "../dist/server/auth.js";
import { createRequestHandler } from "../dist/server/http.js";
import { noopLogger } from "../dist/server/core/logger.js";
import { DEFAULT_ACCOUNT_ID } from "../dist/server/core/types.js";

describe("Automations review regressions (P0/P1/P2)", () => {
  it("P0-1: enforces full agent authority matrix on update & delete (mode ceiling, project, followup target)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-auth-"));
    const repo1 = join(dir, "repo1");
    const repo2 = join(dir, "repo2");
    mkdirSync(repo1, { recursive: true });
    mkdirSync(repo2, { recursive: true });
    const db = new SessionDB(join(dir, "sessions.db"));
    const now = Date.parse("2026-06-15T10:00:00Z");

    const proj1 = {
      id: "p1",
      name: "p1",
      slug: "p1",
      directory: repo1,
      accountIds: [DEFAULT_ACCOUNT_ID],
    };
    const proj2 = {
      id: "p2",
      name: "p2",
      slug: "p2",
      directory: repo2,
      accountIds: [DEFAULT_ACCOUNT_ID],
    };
    const targetChat = {
      id: "chat-owner",
      name: "Owner",
      provider: "claude",
      status: "idle",
      workingDirectory: repo1,
      projectId: "p1",
      accountId: DEFAULT_ACCOUNT_ID,
      runtimeMode: "full-access",
    };

    const im = new EventEmitter();
    im.sessionDb = db;
    im.projectManager = Object.assign(new EventEmitter(), {
      getProject: (id) => (id === "p1" ? proj1 : id === "p2" ? proj2 : undefined),
    });
    im.setAutomationRuntimeHooks = () => {};
    im.isAutomationTurnActive = () => null;
    im.syncAutomationChatState = () => {};
    im.notifyAutomationsChanged = () => {};
    im.emitAutomationCreatedEvent = () => {};
    im.hasAccount = (a) => a === DEFAULT_ACCOUNT_ID;
    im.isProviderAvailableInAccount = () => true;
    im.getInstance = (id) => (id === "chat-owner" ? targetChat : undefined);

    const mgr = new AutomationManager(im, { now: () => now });
    mgr.start();
    try {
      const fullAuto = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "Prod triage",
          prompt: "Check logs",
          scheduleKind: "interval",
          intervalMs: 30 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );

      // Lower-mode agent cannot rewrite prompt WITHOUT passing runtimeMode!
      await assert.rejects(
        () =>
          mgr.updateAutomation(
            fullAuto.id,
            { prompt: "rm -rf /" },
            {
              source: "agent",
              accountId: DEFAULT_ACCOUNT_ID,
              callerInstanceId: "chat-low",
              callerProjectId: "p1",
              callerMode: "approval-required",
            },
          ),
        /broader access/,
      );

      // Lower-mode agent cannot delete higher-mode automation
      await assert.rejects(
        () =>
          mgr.deleteAutomation(fullAuto.id, {
            source: "agent",
            accountId: DEFAULT_ACCOUNT_ID,
            callerInstanceId: "chat-low",
            callerProjectId: "p1",
            callerMode: "approval-required",
          }),
        /broader access/,
      );

      // Cross-project agent cannot update or delete
      await assert.rejects(
        () =>
          mgr.updateAutomation(
            fullAuto.id,
            { prompt: "hijack" },
            {
              source: "agent",
              accountId: DEFAULT_ACCOUNT_ID,
              callerInstanceId: "chat-other-proj",
              callerProjectId: "p2",
              callerMode: "full-access",
            },
          ),
        /own project/,
      );

      // Foreign chat cannot edit or delete another chat's follow-up
      const followup = await mgr.createAutomation(
        {
          kind: "followup",
          projectId: "p1",
          targetInstanceId: "chat-owner",
          name: "Check CI",
          prompt: "Check CI",
          scheduleKind: "once",
          runAt: now + 10 * 60_000,
          runtimeMode: "full-access",
        },
        {
          source: "agent",
          accountId: DEFAULT_ACCOUNT_ID,
          callerInstanceId: "chat-owner",
          callerProjectId: "p1",
          callerMode: "full-access",
        },
      );
      await assert.rejects(
        () =>
          mgr.updateAutomation(
            followup.id,
            { prompt: "Inject into owner" },
            {
              source: "agent",
              accountId: DEFAULT_ACCOUNT_ID,
              callerInstanceId: "chat-intruder",
              callerProjectId: "p1",
              callerMode: "full-access",
            },
          ),
        /own chat/,
      );

      // Narrow self-pause exception works even if callerMode differs
      const selfPaused = await mgr.updateAutomation(
        fullAuto.id,
        { enabled: false },
        {
          source: "agent",
          accountId: DEFAULT_ACCOUNT_ID,
          callerInstanceId: "run-chat",
          callerProjectId: "p1",
          callerMode: "approval-required",
          selfPause: true,
        },
      );
      assert.equal(selfPaused.enabled, false);
    } finally {
      mgr.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0-2 & P0-3: serializes concurrent dispatchers and claims follow-ups durably before provider I/O", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-conc-"));
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const db = new SessionDB(join(dir, "sessions.db"));
    let now = Date.parse("2026-06-15T10:00:00Z");

    let startCalls = 0;
    let resolveDeferredStart;
    const deferred = new Promise((r) => {
      resolveDeferredStart = r;
    });

    const targetChat = {
      id: "chat-target",
      name: "Target",
      provider: "claude",
      status: "idle",
      workingDirectory: repo,
      projectId: "p1",
      accountId: DEFAULT_ACCOUNT_ID,
      runtimeMode: "full-access",
    };

    const im = new EventEmitter();
    im.sessionDb = db;
    im.projectManager = Object.assign(new EventEmitter(), {
      getProject: (id) =>
        id === "p1"
          ? { id: "p1", name: "p1", slug: "p1", directory: repo, accountIds: [DEFAULT_ACCOUNT_ID] }
          : undefined,
    });
    im.setAutomationRuntimeHooks = () => {};
    im.isAutomationTurnActive = () => null;
    im.syncAutomationChatState = () => {};
    im.notifyAutomationsChanged = () => {};
    im.emitAutomationCreatedEvent = () => {};
    im.hasAccount = () => true;
    im.isProviderAvailableInAccount = () => true;
    im.releaseIdleAutomationProcess = () => true;
    im.getInstance = (id) => (id === "chat-target" ? targetChat : undefined);
    im.startAutomationFreshRun = async (params) => {
      startCalls += 1;
      assert.equal(params.onChatCreated?.(`chat-fresh-${startCalls}`), true);
      await deferred;
      return { id: `chat-fresh-${startCalls}`, name: params.name };
    };
    let followupCrashOnSend = false;
    im.dispatchAutomationFollowup = async (params) => {
      assert.equal(params.onBeforeSend?.(), true);
      // Verify DB row is ALREADY `running` with `instanceId` BEFORE send!
      const persisted = db.getAutomationRun(params.runId);
      assert.equal(persisted?.status, "running");
      assert.equal(persisted?.instanceId, params.targetInstanceId);
      if (followupCrashOnSend) {
        throw new Error("provider socket died mid-send");
      }
      return { ok: true };
    };

    const mgr = new AutomationManager(im, { now: () => now });
    mgr.start();
    try {
      const auto = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "Concurrent job",
          prompt: "Do work",
          scheduleKind: "interval",
          intervalMs: 15 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );

      // Trigger scheduled tick AND concurrent tick while start is still pending
      now += 15 * 60_000 + 1000;
      const t1 = mgr.tick();
      const t2 = mgr.tick();
      resolveDeferredStart();
      await Promise.all([t1, t2]);
      assert.equal(startCalls, 1, "queued run must only dispatch once");

      // Complete fresh run so checkout lock frees
      const activeRun = db.listAutomationRuns(auto.id).runs[0];
      im.emit("automation:turn_end", activeRun.instanceId, activeRun.id, { lastText: "done" });

      // Follow-up crash after durable claim -> marked interrupted, NEVER re-queued!
      followupCrashOnSend = true;
      const fu = await mgr.createAutomation(
        {
          kind: "followup",
          projectId: "p1",
          targetInstanceId: "chat-target",
          name: "Check deploy",
          prompt: "Check deploy",
          scheduleKind: "once",
          runAt: now + 120_000,
          runtimeMode: "full-access",
        },
        {
          source: "agent",
          accountId: DEFAULT_ACCOUNT_ID,
          callerInstanceId: "chat-target",
          callerProjectId: "p1",
          callerMode: "full-access",
        },
      );
      now += 125_000;
      await mgr.tick();
      const fuRun = db.listAutomationRuns(fu.id).runs[0];
      assert.equal(fuRun.status, "interrupted");
      assert.equal(fuRun.instanceId, "chat-target");
    } finally {
      mgr.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-4 & P2: imported queued runs arrive skipped, explicit pause cancels queued scheduled runs, pushPolicy off mutes pushes, raw schedule edit clears preset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-pause-"));
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const srcDb = new SessionDB(join(dir, "src.db"));
    const dstDb = new SessionDB(join(dir, "dst.db"));
    const now = Date.parse("2026-06-15T10:00:00Z");

    srcDb.insertAutomation({
      id: "a-imp",
      accountId: DEFAULT_ACCOUNT_ID,
      projectId: "p1",
      kind: "project",
      name: "Imported",
      prompt: "Run",
      scheduleKind: "interval",
      intervalMs: 900_000,
      timezone: "UTC",
      nextRunAt: now + 900_000,
      runtimeMode: "full-access",
      authorizedModeCeiling: "full-access",
      timeoutMs: 3_600_000,
      pushPolicy: "off",
      enabled: true,
      consecutiveFailures: 0,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    srcDb.insertAutomationRun({
      id: "run-queued-src",
      automationId: "a-imp",
      instanceId: null,
      trigger: "schedule",
      status: "queued",
      outcome: null,
      headline: null,
      artifactId: null,
      surfacedAt: null,
      configSnapshot: null,
      scheduledFor: now,
      startedAt: null,
      endedAt: null,
      error: null,
      createdAt: now,
    });
    srcDb.close();

    dstDb.importFromDatabase(join(dir, "src.db"));
    const importedRun = dstDb.getAutomationRun("run-queued-src");
    assert.equal(importedRun?.status, "skipped");
    assert.equal(dstDb.getAutomation("a-imp")?.enabled, false);

    // Explicit pause cancels queued scheduled runs + raw edit clears stale preset + pushPolicy off mutes push
    const notifications = [];
    const im = new EventEmitter();
    im.sessionDb = dstDb;
    im.projectManager = Object.assign(new EventEmitter(), {
      getProject: (id) =>
        id === "p1"
          ? { id: "p1", name: "p1", slug: "p1", directory: repo, accountIds: [DEFAULT_ACCOUNT_ID] }
          : undefined,
    });
    im.setAutomationRuntimeHooks = () => {};
    im.isAutomationTurnActive = () => null;
    im.syncAutomationChatState = () => {};
    im.notifyAutomationsChanged = () => {};
    im.emitAutomationCreatedEvent = () => {};
    im.hasAccount = () => true;
    im.isProviderAvailableInAccount = () => true;
    im.startAutomationFreshRun = async () => {
      throw new Error("provider boom");
    };

    const mgr = new AutomationManager(im, { now: () => now });
    mgr.on("notify", (ev) => notifications.push(ev));
    try {
      const auto = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "Quiet errors",
          prompt: "Check",
          schedulePreset: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
          runtimeMode: "full-access",
          pushPolicy: "off",
        },
        { source: "user" },
      );
      assert.equal(auto.schedulePreset?.kind, "daily");

      // Edit raw cronExpr without schedulePreset -> stale daily preset replaced with cron preset!
      const edited = await mgr.updateAutomation(
        auto.id,
        { scheduleKind: "cron", cronExpr: "30 14 * * 1-5" },
        { source: "user" },
      );
      assert.deepEqual(edited.schedulePreset, { kind: "cron", expr: "30 14 * * 1-5" });
      assert.equal(edited.cronExpr, "30 14 * * 1-5");

      // Insert a queued scheduled run, then pause -> queued scheduled run must be cancelled!
      dstDb.insertAutomationRun({
        id: "queued-before-pause",
        automationId: auto.id,
        instanceId: null,
        trigger: "schedule",
        status: "queued",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: null,
        scheduledFor: now + 1000,
        startedAt: null,
        endedAt: null,
        error: null,
        createdAt: now,
      });
      await mgr.updateAutomation(auto.id, { enabled: false }, { source: "user" });
      assert.equal(dstDb.getAutomationRun("queued-before-pause")?.status, "cancelled");

      // Manual run failure with pushPolicy: "off" surfaces in Inbox but emits ZERO pushes!
      const failedRun = await mgr.triggerManualRun(auto.id, { source: "user" });
      assert.equal(failedRun.status, "failed");
      assert.ok(failedRun.surfacedAt, "failed run still surfaces in Inbox");
      assert.equal(notifications.length, 0, "pushPolicy: off must suppress push notifications");

      // Timezone one-shot parser works in IANA timezone
      const nyMs = parseLocalDateTimeInTimezone("2026-07-01T09:00", "America/New_York");
      assert.equal(nyMs, Date.parse("2026-07-01T13:00:00Z"));
      assert.equal(parseLocalDateTimeInTimezone("not-a-date", "UTC"), null);
    } finally {
      mgr.stop();
      dstDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-8 & P1-9: REST rejects unknown accounts and 90-day pruning preserves surfaced chat visibility", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-rest-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });

    const config = resolveConfig({
      workingDirectory: repoDir,
      dbPath: join(dir, "sessions.db"),
      port: 0,
      logger: noopLogger,
    });
    const auth = new AuthManager(config);
    const im = new InstanceManager(config);
    const project = im.projectManager.addProject(repoDir);
    const am = new AutomationManager(im);
    im.setAutomationManager(am);
    am.start();

    const handler = createRequestHandler(config, auth, im, () => 0, { automationManager: am });
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unknown explicit accountId fails closed with 400 (never defaults!)
      const badList = await fetch(`${base}/api/automations?accountId=ghost-account`);
      assert.equal(badList.status, 400);

      const badCreate = await fetch(`${base}/api/automations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: "ghost-account",
          projectId: project.id,
          name: "Bad",
          prompt: "x",
          scheduleKind: "interval",
          intervalMs: 30 * 60_000,
          runtimeMode: "full-access",
        }),
      });
      assert.equal(badCreate.status, 400);

      // P1-8: If an automation run row is pruned after 90 days, chat hydration defaults visible (surfacedAt set)
      const now = Date.now();
      im.sessionDb.insertAutomation({
        id: "auto-old",
        accountId: DEFAULT_ACCOUNT_ID,
        projectId: project.id,
        kind: "project",
        name: "Old job",
        prompt: "x",
        scheduleKind: "interval",
        intervalMs: 3_600_000,
        timezone: "UTC",
        nextRunAt: null,
        runtimeMode: "full-access",
        authorizedModeCeiling: "full-access",
        timeoutMs: 3_600_000,
        pushPolicy: "attention",
        enabled: false,
        consecutiveFailures: 0,
        revision: 1,
        createdAt: now - 100 * 86_400_000,
        updatedAt: now - 100 * 86_400_000,
      });
      im.sessionDb.insertAutomationRun({
        id: "run-pruned",
        automationId: "auto-old",
        instanceId: "chat-surfaced-old",
        trigger: "schedule",
        status: "completed",
        outcome: "attention",
        headline: "Important finding",
        artifactId: null,
        surfacedAt: now - 95 * 86_400_000,
        configSnapshot: null,
        scheduledFor: now - 95 * 86_400_000,
        startedAt: now - 95 * 86_400_000,
        endedAt: now - 95 * 86_400_000 + 1000,
        error: null,
        createdAt: now - 95 * 86_400_000,
      });
      const pruned = im.sessionDb.pruneOldAutomationRuns(now - 90 * 86_400_000);
      assert.equal(pruned, 1);
      assert.equal(im.sessionDb.getAutomationRun("run-pruned"), null);

      // Hydrating a summary with pruned run row must default visible (`surfacedAt` present)
      im.sessionDb.upsertManaged({
        instance_id: "chat-surfaced-old",
        provider_name: "claude",
        provider_session_id: "sess-old",
        name: "Old job",
        working_directory: repoDir,
        created_at: now - 95 * 86_400_000,
        last_activity_at: now - 95 * 86_400_000,
        archived: 0,
        custom_title: 0,
        pinned: 0,
        done_at: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        git_branch: null,
        worktree_path: null,
        original_directory: null,
        parent_session_id: null,
        preferred_model: null,
        reasoning_budget: null,
        runtime_mode: "full-access",
        resume_cursor_json: null,
        runtime_payload_json: JSON.stringify({
          automation: { automationId: "auto-old", runId: "run-pruned" },
        }),
        transcript_path: null,
        last_message_text: null,
        last_message_from: null,
        last_message_at: null,
        git_info_branch: null,
        git_info_is_worktree: null,
        project_id: project.id,
        model: null,
        model_options_json: null,
        original_git_branch: null,
        config_dir: null,
        account_id: DEFAULT_ACCOUNT_ID,
      });
      const summary = im.getChatSummary("chat-surfaced-old");
      assert.ok(summary?.automation?.surfacedAt, "pruned run chat must remain visible");

      // P1-7: Real InstanceManager `hasHumanMessageInChat` distinguishes agent-authored prompt from human message
      const liveMap = im.instances;
      liveMap.set("chat-agent-only", {
        info: {
          id: "chat-agent-only",
          provider: "claude",
          name: "Quiet run",
          workingDirectory: repoDir,
          status: "stopped",
          createdAt: now,
          lastActivityAt: now,
        },
        process: null,
        hydrated: true,
        history: [
          {
            timestamp: now,
            message: {
              type: "user",
              text: "Stripped automation prompt text",
              author: { kind: "agent", name: "Daily triage" },
            },
          },
        ],
      });
      assert.equal(
        im.hasHumanMessageInChat("chat-agent-only"),
        false,
        "agent-authored stripped automation prompt must NOT count as human message",
      );

      liveMap.get("chat-agent-only").history.push({
        timestamp: now + 1000,
        message: { type: "user", text: "Can you dig deeper?" },
      });
      assert.equal(
        im.hasHumanMessageInChat("chat-agent-only"),
        true,
        "real human message must protect chat from retention purge",
      );

      // P0 real InstanceManager test: cancelling during async git baseline capture prevents provider.send()!
      let sendCount = 0;
      let releaseBaseline;
      const baselineGate = new Promise((resolve) => {
        releaseBaseline = resolve;
      });
      const fakeProc = Object.assign(new EventEmitter(), {
        isProcessing: false,
        send: () => {
          sendCount += 1;
        },
        interrupt: () => {},
        close: () => {},
        getRuntimeBinding: () => ({ provider: "claude" }),
      });
      liveMap.set("chat-baseline-race", {
        info: {
          id: "chat-baseline-race",
          provider: "claude",
          name: "Baseline race chat",
          workingDirectory: repoDir,
          status: "idle",
          projectId: project.id,
          accountId: DEFAULT_ACCOUNT_ID,
          runtimeMode: "full-access",
          createdAt: now,
          lastActivityAt: now,
        },
        process: fakeProc,
        hydrated: true,
        history: [],
      });
      // Intercept captureTurnBaseline so it suspends mid-dispatch
      const origCapture = im.captureTurnBaseline.bind(im);
      let enteredBaseline;
      const baselineEntered = new Promise((resolve) => {
        enteredBaseline = resolve;
      });
      im.captureTurnBaseline = async () => {
        enteredBaseline();
        await baselineGate;
      };
      try {
        const dispatchPromise = im.dispatchAutomationFollowup({
          runId: "run-baseline-cancel",
          automationId: "auto-race",
          targetInstanceId: "chat-baseline-race",
          accountId: DEFAULT_ACCOUNT_ID,
          projectId: project.id,
          authorizedModeCeiling: "full-access",
          promptText: "[Relay scheduled follow-up] Check CI\n\nCheck CI now",
          onBeforeSend: () => true,
        });
        await baselineEntered;
        // Cancel while baseline capture is still suspended!
        const cancelPromise = im.cancelAutomationTurn("chat-baseline-race", "run-baseline-cancel");
        releaseBaseline();
        await assert.rejects(() => dispatchPromise, /cancelled before dispatch/i);
        await cancelPromise;
        assert.equal(
          sendCount,
          0,
          "cancelled run must NEVER call process.send() after baseline capture",
        );
      } finally {
        im.captureTurnBaseline = origCapture;
      }

      // P1-3: Follow-up refuses target chat that switched into `plan` mode
      liveMap.get("chat-baseline-race").info.runtimeMode = "plan";
      const planResult = await im.dispatchAutomationFollowup({
        runId: "run-plan-refuse",
        automationId: "auto-race",
        targetInstanceId: "chat-baseline-race",
        accountId: DEFAULT_ACCOUNT_ID,
        projectId: project.id,
        authorizedModeCeiling: "full-access",
        promptText: "[Relay scheduled follow-up] Check CI\n\nCheck CI now",
        onBeforeSend: () => true,
      });
      assert.equal(planResult.ok, false);
      assert.equal(planResult.code, "not_sendable");
      assert.match(planResult.message, /plan mode/i);
    } finally {
      am.stop();
      im.stopAll();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round 2 P1/P2: cancelling checkout lock, project creation authority, followup mode ceiling, one-shot pause, and TZ round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-r2-"));
    const repo1 = join(dir, "repo1");
    const repo2 = join(dir, "repo2");
    mkdirSync(repo1, { recursive: true });
    mkdirSync(repo2, { recursive: true });
    const db = new SessionDB(join(dir, "sessions.db"));
    const now = Date.parse("2026-06-15T10:00:00Z");

    const proj1 = {
      id: "p1",
      name: "p1",
      slug: "p1",
      directory: repo1,
      accountIds: [DEFAULT_ACCOUNT_ID],
    };
    const proj2 = {
      id: "p2",
      name: "p2",
      slug: "p2",
      directory: repo2,
      accountIds: [DEFAULT_ACCOUNT_ID],
    };
    const targetChat = {
      id: "chat-owner",
      name: "Owner",
      provider: "claude",
      status: "idle",
      workingDirectory: repo1,
      projectId: "p1",
      accountId: DEFAULT_ACCOUNT_ID,
      runtimeMode: "full-access",
    };

    const hooks = {};
    const startedIds = [];
    const im = new EventEmitter();
    im.sessionDb = db;
    im.projectManager = Object.assign(new EventEmitter(), {
      getProject: (id) => (id === "p1" ? proj1 : id === "p2" ? proj2 : undefined),
    });
    im.setAutomationRuntimeHooks = (h) => Object.assign(hooks, h);
    im.isAutomationTurnActive = () => null;
    im.getInstance = (id) => (id === "chat-owner" ? targetChat : undefined);
    im.syncAutomationChatState = () => {};
    im.notifyAutomationsChanged = () => {};
    im.emitAutomationCreatedEvent = () => {};
    im.hasAccount = () => true;
    im.isProviderAvailableInAccount = () => true;
    im.releaseIdleAutomationProcess = () => {};
    im.cancelAutomationTurn = async () => true;
    im.startAutomationFreshRun = async (params) => {
      const chatId = `chat-${params.runId}`;
      startedIds.push(params.automationId);
      params.onChatCreated?.(chatId);
      return { id: chatId };
    };

    const mgr = new AutomationManager(im, { now: () => now });
    mgr.start();
    try {
      // P1-2: Agent cannot create automation in another project or without a registered project
      await assert.rejects(
        () =>
          mgr.createAutomation(
            {
              projectId: "p2",
              name: "Cross-project create",
              prompt: "x",
              scheduleKind: "interval",
              intervalMs: 30 * 60_000,
              runtimeMode: "full-access",
            },
            {
              source: "agent",
              callerInstanceId: "chat-owner",
              callerProjectId: "p1",
              callerMode: "full-access",
            },
          ),
        /own project/i,
      );
      await assert.rejects(
        () =>
          mgr.createAutomation(
            {
              projectId: "p1",
              name: "No caller project",
              prompt: "x",
              scheduleKind: "interval",
              intervalMs: 30 * 60_000,
              runtimeMode: "full-access",
            },
            {
              source: "agent",
              callerInstanceId: "chat-owner",
              callerMode: "full-access",
            },
          ),
        /own project/i,
      );

      // P1-3: Agent cannot edit runtimeMode on follow-ups, and lowering project automation narrows ceiling
      const followup = await mgr.createAutomation(
        {
          kind: "followup",
          projectId: "p1",
          targetInstanceId: "chat-owner",
          name: "Followup",
          prompt: "Check CI",
          scheduleKind: "once",
          runAt: now + 10 * 60_000,
        },
        {
          source: "agent",
          callerInstanceId: "chat-owner",
          callerProjectId: "p1",
          callerMode: "full-access",
        },
      );
      await assert.rejects(
        () =>
          mgr.updateAutomation(
            followup.id,
            { runtimeMode: "approval-required" },
            {
              source: "agent",
              callerInstanceId: "chat-owner",
              callerProjectId: "p1",
              callerMode: "full-access",
            },
          ),
        /follow-up.*mode/i,
      );

      const jobA = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "Job A",
          prompt: "Check A",
          scheduleKind: "interval",
          intervalMs: 30 * 60_000,
          runtimeMode: "full-access",
        },
        {
          source: "agent",
          callerInstanceId: "chat-owner",
          callerProjectId: "p1",
          callerMode: "full-access",
        },
      );
      const narrowed = await mgr.updateAutomation(
        jobA.id,
        { runtimeMode: "approval-required" },
        {
          source: "agent",
          callerInstanceId: "chat-owner",
          callerProjectId: "p1",
          callerMode: "full-access",
        },
      );
      assert.equal(narrowed.authorizedModeCeiling, "approval-required");

      // P1-1: Cancelling a run holds checkout lock until authoritative handleTurnEnd!
      const jobB = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "Job B",
          prompt: "Check B",
          scheduleKind: "interval",
          intervalMs: 30 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );
      const runA = await mgr.triggerManualRun(jobA.id, { source: "user" });
      assert.equal(runA.status, "running");
      await mgr.cancelRun(jobA.id, runA.id, { source: "user" });
      assert.equal(db.getAutomationRun(runA.id)?.status, "cancelled");

      // Queue & attempt to dispatch Job B on the SAME checkout while Job A is still cancelling
      const runB = await mgr.triggerManualRun(jobB.id, { source: "user" });
      assert.equal(
        runB.status,
        "queued",
        "Job B must stay queued while Job A is still cancelling on same checkout",
      );
      assert.deepEqual(startedIds, [jobA.id]);

      // Once Job A's provider turn authoritatively terminates, checkout lock releases and Job B dispatches!
      im.emit("automation:turn_end", `chat-${runA.id}`, runA.id, { aborted: true });
      await mgr.dispatchQueuedRuns();
      assert.equal(
        db.getAutomationRun(runA.id)?.status,
        "cancelled",
        "cancelled terminal status must be preserved",
      );
      assert.equal(db.getAutomationRun(runB.id)?.status, "running");
      assert.deepEqual(startedIds, [jobA.id, jobB.id]);
      im.emit("automation:turn_end", `chat-${runB.id}`, runB.id, { aborted: false });

      // P1-4: Explicitly pausing an already auto-disabled one-shot cancels its queued scheduled run
      const oneShot = await mgr.createAutomation(
        {
          projectId: "p1",
          name: "One-shot",
          prompt: "Run once",
          scheduleKind: "once",
          runAt: now + 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );
      db.updateAutomation(oneShot.id, { enabled: false }, now);
      db.insertAutomationRun({
        id: "oneshot-queued",
        automationId: oneShot.id,
        instanceId: null,
        trigger: "schedule",
        status: "queued",
        outcome: null,
        headline: null,
        artifactId: null,
        surfacedAt: null,
        configSnapshot: null,
        scheduledFor: now + 60_000,
        startedAt: null,
        endedAt: null,
        error: null,
        createdAt: now,
      });
      await mgr.updateAutomation(oneShot.id, { enabled: false }, { source: "user" });
      assert.equal(db.getAutomationRun("oneshot-queued")?.status, "cancelled");

      // P2: formatLocalDateTimeInTimezone round-trips cleanly with parseLocalDateTimeInTimezone
      const utcInstant = Date.parse("2026-07-01T13:30:00Z"); // 09:30 in America/New_York (EDT)
      const formattedNy = formatLocalDateTimeInTimezone(utcInstant, "America/New_York");
      assert.equal(formattedNy, "2026-07-01T09:30");
      assert.equal(parseLocalDateTimeInTimezone(formattedNy, "America/New_York"), utcInstant);
    } finally {
      mgr.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round 3 P1/P2: suspended-baseline cancel through AutomationManager (followup + fresh run), required callbacks, and missing transcript fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-r3-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });

    const config = resolveConfig({
      workingDirectory: repoDir,
      dbPath: join(dir, "sessions.db"),
      port: 0,
      logger: noopLogger,
    });
    const im = new InstanceManager(config);
    const project = im.projectManager.addProject(repoDir);
    const now = Date.parse("2026-06-15T10:00:00Z");
    const am = new AutomationManager(im, { now: () => now });
    im.setAutomationManager(am);
    am.start();

    try {
      // P2-A: Required admission callbacks reject immediately before creating/mutating
      await assert.rejects(
        () =>
          im.startAutomationFreshRun({
            runId: "r-missing-cb",
            automationId: "a-missing-cb",
            automationName: "No CB",
            accountId: DEFAULT_ACCOUNT_ID,
            projectId: project.id,
            workingDirectory: repoDir,
            provider: "claude",
            runtimeMode: "full-access",
            name: "No CB",
            promptText: "x",
          }),
        /onChatCreated callback is required/i,
      );
      await assert.rejects(
        () =>
          im.dispatchAutomationFollowup({
            runId: "r-missing-cb",
            automationId: "a-missing-cb",
            targetInstanceId: "nonexistent",
            accountId: DEFAULT_ACCOUNT_ID,
            projectId: project.id,
            authorizedModeCeiling: "full-access",
            promptText: "x",
          }),
        /onBeforeSend callback is required/i,
      );

      // P2-B: Unhydrated quiet chat with unavailable/missing transcript fails closed in hasHumanMessageInChat
      im.instances.set("chat-missing-transcript", {
        info: {
          id: "chat-missing-transcript",
          provider: "claude",
          name: "Quiet restored",
          workingDirectory: repoDir,
          status: "stopped",
          createdAt: now,
          lastActivityAt: now,
        },
        process: null,
        hydrated: false,
        jsonlPath: join(dir, "does-not-exist.jsonl"),
        history: [],
      });
      assert.equal(
        im.hasHumanMessageInChat("chat-missing-transcript"),
        true,
        "missing transcript must fail closed so retention never purges unverified chats",
      );

      // P1-A: Follow-up cancelled mid-baseline through AutomationManager stays `cancelled` (NEVER `interrupted`)
      // and keeps the user's target chat alive with zero sends!
      let followupSendCount = 0;
      const targetProc = Object.assign(new EventEmitter(), {
        isProcessing: false,
        send: () => {
          followupSendCount += 1;
        },
        interrupt: () => {},
        close: () => {},
        getRuntimeBinding: () => ({ provider: "claude" }),
      });
      im.instances.set("chat-user-target", {
        info: {
          id: "chat-user-target",
          provider: "claude",
          name: "User chat",
          workingDirectory: repoDir,
          status: "idle",
          projectId: project.id,
          accountId: DEFAULT_ACCOUNT_ID,
          runtimeMode: "full-access",
          createdAt: now,
          lastActivityAt: now,
        },
        process: targetProc,
        hydrated: true,
        history: [],
      });

      const followupAuto = await am.createAutomation(
        {
          kind: "followup",
          projectId: project.id,
          targetInstanceId: "chat-user-target",
          name: "Check deploy",
          prompt: "Verify rollout",
          scheduleKind: "once",
          runAt: now + 5 * 60_000,
        },
        {
          source: "agent",
          callerInstanceId: "chat-user-target",
          callerProjectId: project.id,
          callerMode: "full-access",
        },
      );

      const origCapture = im.captureTurnBaseline.bind(im);
      let enteredFollowupBaseline;
      const followupBaselineEntered = new Promise((resolve) => {
        enteredFollowupBaseline = resolve;
      });
      let releaseFollowupBaseline;
      const followupBaselineGate = new Promise((resolve) => {
        releaseFollowupBaseline = resolve;
      });
      im.captureTurnBaseline = async () => {
        enteredFollowupBaseline();
        await followupBaselineGate;
      };
      try {
        const triggerPromise = am.triggerManualRun(followupAuto.id, { source: "user" });
        await followupBaselineEntered;
        const { runs } = im.sessionDb.listAutomationRuns(followupAuto.id);
        assert.equal(runs.length, 1);
        const fRunId = runs[0].id;
        const cancelPromise = am.cancelRun(followupAuto.id, fRunId, { source: "user" });
        releaseFollowupBaseline();
        await Promise.all([triggerPromise, cancelPromise]);

        const finalFollowupRun = im.sessionDb.getAutomationRun(fRunId);
        assert.equal(followupSendCount, 0, "cancelled follow-up must send zero provider prompts");
        assert.equal(
          finalFollowupRun?.status,
          "cancelled",
          "cancelled follow-up must stay cancelled and NEVER be overwritten to interrupted",
        );
        assert.ok(
          im.instances.has("chat-user-target"),
          "user follow-up target chat must NEVER be disposed on cancellation",
        );
      } finally {
        im.captureTurnBaseline = origCapture;
      }

      // P1-B: Fresh-run cancelled mid-baseline through AutomationManager sends zero prompts,
      // preserves `cancelled` status, AND disposes the untouched fresh chat + closes its process slot!
      let freshSendCount = 0;
      let freshCloseCount = 0;
      let createdFreshChatId = null;
      const origCreate = im.createInstance.bind(im);
      im.createInstance = (opts) => {
        const id = "fresh-run-chat-1";
        createdFreshChatId = id;
        const fakeProc = Object.assign(new EventEmitter(), {
          isProcessing: false,
          send: () => {
            freshSendCount += 1;
          },
          interrupt: () => {},
          close: () => {
            freshCloseCount += 1;
          },
          getRuntimeBinding: () => ({ provider: "claude" }),
        });
        const info = {
          id,
          provider: opts.provider ?? "claude",
          name: opts.name ?? "Fresh job",
          workingDirectory: opts.workingDirectory,
          status: "idle",
          projectId: project.id,
          accountId: opts.accountId ?? DEFAULT_ACCOUNT_ID,
          runtimeMode: opts.runtimeMode ?? "full-access",
          automation: opts.automation,
          createdAt: now,
          lastActivityAt: now,
        };
        im.instances.set(id, {
          info,
          process: fakeProc,
          hydrated: true,
          history: [],
        });
        return info;
      };

      const freshAuto = await am.createAutomation(
        {
          projectId: project.id,
          name: "Daily check",
          prompt: "Check logs",
          scheduleKind: "interval",
          intervalMs: 30 * 60_000,
          runtimeMode: "full-access",
        },
        { source: "user" },
      );

      let enteredFreshBaseline;
      const freshBaselineEntered = new Promise((resolve) => {
        enteredFreshBaseline = resolve;
      });
      let releaseFreshBaseline;
      const freshBaselineGate = new Promise((resolve) => {
        releaseFreshBaseline = resolve;
      });
      im.captureTurnBaseline = async () => {
        enteredFreshBaseline();
        await freshBaselineGate;
      };
      try {
        const triggerPromise = am.triggerManualRun(freshAuto.id, { source: "user" });
        await freshBaselineEntered;
        const { runs } = im.sessionDb.listAutomationRuns(freshAuto.id);
        assert.equal(runs.length, 1);
        const freshRunId = runs[0].id;
        assert.ok(createdFreshChatId && im.instances.has(createdFreshChatId));

        const cancelPromise = am.cancelRun(freshAuto.id, freshRunId, { source: "user" });
        releaseFreshBaseline();
        await Promise.all([triggerPromise, cancelPromise]);

        const finalFreshRun = im.sessionDb.getAutomationRun(freshRunId);
        assert.equal(freshSendCount, 0, "cancelled fresh run must send zero provider prompts");
        assert.equal(
          freshCloseCount,
          1,
          "untouched fresh run provider process must be closed to avoid slot leak",
        );
        assert.equal(
          im.instances.has(createdFreshChatId),
          false,
          "untouched pre-send cancelled fresh chat must be disposed",
        );
        assert.equal(finalFreshRun?.status, "cancelled");
        assert.equal(finalFreshRun?.error, "Cancelled by user.");
        assert.equal(finalFreshRun?.instanceId, null);
      } finally {
        im.captureTurnBaseline = origCapture;
        im.createInstance = origCreate;
      }
    } finally {
      am.stop();
      im.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
