import "./test-env.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleMcpPayload } from "../dist/server/core/orchestration/mcp-protocol.js";
import { createRelayMcpServer } from "../dist/server/core/orchestration/tools.js";
import { DEFAULT_ACCOUNT_ID } from "../dist/server/core/types.js";

function callTool(server, ctx, name, args) {
  return handleMcpPayload(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    server,
    ctx,
  );
}

function parseResult(res) {
  assert.ok(res?.result, `expected result, got ${JSON.stringify(res)}`);
  const text = res.result.content[0].text;
  return { isError: Boolean(res.result.isError), data: JSON.parse(text) };
}

describe("Automation MCP tools & guardrails", () => {
  const server = createRelayMcpServer("3.0.0");

  function makeCtx(overrides = {}) {
    let activeTurn = overrides.activeTurn ?? null;
    const caller = {
      id: "chat-1",
      name: "Main chat",
      provider: "claude",
      preferredModel: "claude-sonnet-5-5",
      status: "processing",
      workingDirectory: "/repo",
      projectId: "proj-1",
      accountId: DEFAULT_ACCOUNT_ID,
      runtimeMode: "full-access",
      createdAt: 1000,
      lastActivityAt: 1000,
      ...(overrides.caller ?? {}),
    };
    const created = [];
    const updated = [];
    const reported = [];

    const host = {
      getChat: (id) => (id === caller.id ? caller : undefined),
      listProjectChats: () => [caller],
      getProject: (id) =>
        id === "proj-1"
          ? {
              id: "proj-1",
              name: "demo",
              slug: "demo",
              directory: "/repo",
              accountIds: [DEFAULT_ACCOUNT_ID],
            }
          : undefined,
      getHistory: () => [],
      accountIdOf: (c) => c.accountId ?? DEFAULT_ACCOUNT_ID,
      listProviders: async () => [],
      delegateTask: async () => {
        throw new Error("should not reach delegateTask");
      },
      getDelegatedTask: () => undefined,
      createChat: async () => {
        throw new Error("should not reach createChat");
      },
      waitForDelegatedTask: async () => {
        throw new Error("unused");
      },
      cancelDelegatedTask: () => {
        throw new Error("should not reach cancel");
      },
      sendChatMessage: async () => {
        throw new Error("should not reach sendChatMessage");
      },
      waitForChatTurn: async () => "finished",
      publishHtmlRender: async () => {
        throw new Error("unused");
      },
      publishUiView: () => {
        throw new Error("unused");
      },
      writeArtifact: async () => {
        throw new Error("unused");
      },
      readArtifact: () => {
        throw new Error("unused");
      },
      listArtifacts: () => ({ artifacts: [] }),
      getActiveAutomationTurn: () => activeTurn,
      listAutomations: () => created,
      createAutomation: async (_callerId, input) => {
        const auto = {
          id: `auto-${created.length + 1}`,
          accountId: DEFAULT_ACCOUNT_ID,
          projectId: input.projectId,
          kind: input.kind ?? "project",
          name: input.name,
          prompt: input.prompt,
          scheduleKind: input.scheduleKind ?? "cron",
          cronExpr: input.cronExpr ?? null,
          intervalMs: input.intervalMs ?? null,
          runAt: input.runAt ?? null,
          timezone: input.timezone ?? "UTC",
          nextRunAt: Date.now() + 3_600_000,
          provider: input.provider ?? "claude",
          model: input.model ?? "claude-sonnet-5-5",
          runtimeMode: input.runtimeMode ?? "full-access",
          authorizedModeCeiling: "full-access",
          timeoutMs: 3_600_000,
          pushPolicy: input.pushPolicy ?? "attention",
          enabled: true,
          consecutiveFailures: 0,
          revision: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        created.push(auto);
        return auto;
      },
      updateAutomation: async (_callerId, id, patch) => {
        updated.push({ id, patch });
        const found = created.find((a) => a.id === id) ?? {
          id,
          accountId: DEFAULT_ACCOUNT_ID,
          projectId: "proj-1",
          kind: "project",
          name: "Existing",
          prompt: "x",
          scheduleKind: "cron",
          cronExpr: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: null,
          runtimeMode: "full-access",
          authorizedModeCeiling: "full-access",
          timeoutMs: 3_600_000,
          pushPolicy: "attention",
          enabled: false,
          consecutiveFailures: 0,
          revision: 2,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        return { ...found, ...patch };
      },
      deleteAutomation: async () => true,
      reportAutomationOutcome: (_callerId, input) => {
        reported.push(input);
        return { runId: "run-99", outcome: input.outcome, headline: input.headline };
      },
    };
    return {
      ctx: { host, callerId: caller.id },
      created,
      updated,
      reported,
      setActiveTurn: (t) => {
        activeTurn = t;
      },
    };
  }

  it("creates project automations and followups while rejecting cross-kind fields", async () => {
    const h = makeCtx();

    // Valid project automation
    const res1 = parseResult(
      await callTool(server, h.ctx, "automation_create", {
        kind: "project",
        name: "Daily triage",
        prompt: "Review open issues",
        cron: "0 9 * * *",
      }),
    );
    assert.equal(res1.isError, false);
    assert.equal(res1.data.automation.link, "relay://automation/auto-1");
    assert.equal(res1.data.nextRuns.length, 3);

    // Valid one-shot followup
    const res2 = parseResult(
      await callTool(server, h.ctx, "automation_create", {
        kind: "followup",
        prompt: "Check CI status",
        delayMinutes: 20,
      }),
    );
    assert.equal(res2.isError, false);
    assert.equal(res2.data.automation.kind, "followup");

    // Cross-kind fields rejected
    const bad = parseResult(
      await callTool(server, h.ctx, "automation_create", {
        kind: "followup",
        prompt: "Check CI",
        cron: "0 9 * * *",
      }),
    );
    assert.equal(bad.isError, true);
    assert.equal(bad.data.error.code, "invalid_request");
  });

  it("blocks delegation, chat_create, chat_send, and non-self-pause mutations during automation turns", async () => {
    const h = makeCtx({
      activeTurn: { runId: "run-99", automationId: "auto-1", kind: "project" },
      caller: { automation: { automationId: "auto-1", runId: "run-99" } },
    });

    for (const [tool, args] of [
      ["delegate_task", { task: "do x" }],
      ["chat_create", { message: "hello" }],
      ["chat_send", { chatId: "other", message: "hi" }],
      ["task_cancel", { taskId: "t1" }],
      ["automation_create", { kind: "followup", prompt: "loop", delayMinutes: 5 }],
    ]) {
      const res = parseResult(await callTool(server, h.ctx, tool, args));
      assert.equal(res.isError, true, `${tool} should be blocked`);
      assert.equal(res.data.error.code, "forbidden_in_automation", tool);
    }

    // Cannot edit other automation or re-enable during run
    const badEdit = parseResult(
      await callTool(server, h.ctx, "automation_update", {
        automation: "relay://automation/auto-2",
        enabled: false,
      }),
    );
    assert.equal(badEdit.isError, true);
    assert.equal(badEdit.data.error.code, "forbidden_in_automation");

    // CAN self-pause its own automation
    const selfPause = parseResult(
      await callTool(server, h.ctx, "automation_update", {
        automation: "relay://automation/auto-1",
        enabled: false,
      }),
    );
    assert.equal(selfPause.isError, false);
    assert.equal(h.updated.length, 1);
    assert.equal(h.updated[0].patch.enabled, false);

    // CAN call automation_report
    const report = parseResult(
      await callTool(server, h.ctx, "automation_report", {
        outcome: "attention",
        headline: "2 failing PRs found",
        artifact: "relay://artifact/11111111-2222-3333-4444-555566667777",
      }),
    );
    assert.equal(report.isError, false);
    assert.equal(h.reported.length, 1);
    assert.equal(h.reported[0].artifactId, "11111111-2222-3333-4444-555566667777");
  });
});
