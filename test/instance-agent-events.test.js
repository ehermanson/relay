// Isolate worktrees/git env even when this file is run directly with `node --test`.
import "./test-env.js";
/**
 * Live delegated-agent frames and chat state.
 *
 * A background child keeps emitting output/activity after the root turn has
 * gone idle. Those frames are recorded in history and broadcast, but they must
 * never drive the chat's own status, plan file, pending permission, or preview.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { InstanceManager } from "../dist/server/core/instance-manager.js";
import { resolveConfig } from "../dist/server/config.js";

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

class FakeProviderSession extends EventEmitter {
  constructor() {
    super();
    this.provider = "claude";
    this.isProcessing = false;
    this.pid = undefined;
    this.stats = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
    this.sent = [];
  }
  send(text) {
    this.sent.push(text);
  }
  interrupt() {}
  close() {}
  setModel() {}
  addAllowedTool() {}
  setRuntimeMode() {}
  setSessionId() {}
  getRuntimeBinding() {
    return { provider: this.provider, providerSessionId: "fake-session" };
  }
  respondToRequest() {
    return false;
  }
}

function tick(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("live delegated-agent frames", () => {
  const cleanups = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  async function bootChat(provider = "claude") {
    const tempDir = mkdtempSync(join(tmpdir(), "relay-agent-events-"));
    const manager = new InstanceManager(
      resolveConfig({
        password: "test",
        logger: noopLogger,
        maxProcesses: 3,
        dbPath: join(tempDir, "sessions.db"),
        providerDirs: { claude: join(tempDir, ".claude"), codex: join(tempDir, ".codex") },
        workingDirectory: tempDir,
      }),
    );
    cleanups.push(() => {
      manager.stopAll();
      rmSync(tempDir, { recursive: true, force: true });
    });
    const proc = new FakeProviderSession();
    proc.provider = provider;
    manager.createProviderSession = () => proc;
    const info = manager.createInstance({ provider });
    await manager.sendMessage(info.id, "delegate this");
    await tick();
    const instance = manager.instances.get(info.id);
    assert.equal(instance.process, proc, "fake process wired");
    assert.equal(instance.info.status, "processing");
    return { manager, proc, instance, id: info.id };
  }

  it("replays the streamed Codex prefix until the completed item takes over", async () => {
    const { manager, proc, instance, id } = await bootChat("codex");
    const transcript = join(instance.info.workingDirectory, "session.jsonl");
    const record = (payload) =>
      JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload }) + "\n";
    writeFileSync(transcript, record({ type: "user_message", message: "delegate this" }));
    const answers = () =>
      manager
        .getHistory(id)
        .flatMap(({ message }) =>
          message.type === "output" && message.text ? [message.text] : [],
        );
    const delta = (text) =>
      proc.emit("output", { type: "output", text, isWaiting: false, raw: { itemId: "answer" } });
    const prefix = "**Build installed.**\n\n```sh\ncheck\n```\n\n- one\n- two\n\nI'm";
    const suffix = " leaning toward the former.";
    proc.emit("activity", {
      type: "activity",
      activity: "tool_use",
      tool: "Bash",
      toolUseId: "cmd",
      description: "Check build",
    });
    delta(prefix.slice(0, 10));
    delta(prefix.slice(10));
    await tick();
    instance.jsonlPath = transcript;
    proc.getRuntimeBinding = () => ({
      provider: "codex",
      providerSessionId: "fake-session",
      transcriptPath: transcript,
    });
    assert.deepEqual(answers(), [prefix]);
    assert.deepEqual(answers(), [prefix], "a passive read must not erase live output");
    delta(suffix);
    await tick();
    assert.deepEqual(answers(), [prefix + suffix]);
    appendFileSync(
      transcript,
      record({
        type: "item_completed",
        item: {
          type: "AgentMessage",
          id: "answer",
          content: [{ type: "Text", text: prefix + suffix }],
        },
      }),
    );
    assert.deepEqual(answers(), [prefix + suffix], "disk catching up must not double the answer");
    proc.emit("output", { type: "output", text: "", isWaiting: true });
    await tick();
    assert.equal(instance.info.status, "idle");
    assert.deepEqual(answers(), [prefix + suffix]);
    assert.equal(
      manager.getHistory(id).some((e) => e.message.activity === "tool_use"),
      false,
      "idle replay returns to the canonical transcript",
    );
  });

  it("keeps the latest agent state on full replay when the transcript lags", async () => {
    const { manager, proc, instance, id } = await bootChat();
    instance.jsonlPath = join(instance.info.workingDirectory, "session.jsonl");
    writeFileSync(
      instance.jsonlPath,
      JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "agent-a",
              name: "Agent",
              input: { description: "Inspect files" },
            },
          ],
        },
      }) + "\n",
    );
    assert.equal(
      manager.getHistory(id).find((e) => e.message.type === "agent_update").message.agent.status,
      "pending",
    );
    for (const agent of [
      { agentId: "agent-a", status: "completed" },
      { agentId: "agent-b", status: "running" },
    ]) {
      proc.emit("agentUpdate", { type: "agent_update", agent });
    }
    await tick();
    const updates = manager.getHistory(id).filter((e) => e.message.type === "agent_update");
    assert.deepEqual(
      updates.map((e) => [e.message.agent.agentId, e.message.agent.status]),
      [
        ["agent-a", "completed"],
        ["agent-b", "running"],
      ],
    );

    proc.emit("agentUpdate", {
      type: "agent_update",
      agent: { agentId: "agent-a", status: "running" },
    });
    await tick();
    appendFileSync(
      instance.jsonlPath,
      JSON.stringify({
        type: "user",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "agent-a", content: "Done" }],
        },
        toolUseResult: { status: "completed", content: [{ type: "text", text: "Done" }] },
      }) + "\n",
    );
    await tick();
    proc.emit("agentUpdate", {
      type: "agent_update",
      agent: { agentId: "agent-a", model: "updated" },
    });
    await tick();
    const last = manager
      .getHistory(id)
      .findLast((e) => e.message.type === "agent_update" && e.message.agent.agentId === "agent-a");
    assert.equal(last.message.agent.status, "completed");
    assert.equal(last.message.agent.model, "updated");
  });

  it("does not append finished live agents from before the replay window", async () => {
    const { manager, proc, instance, id } = await bootChat();
    for (const agent of [
      { agentId: "old-done", name: "old-done", status: "completed" },
      { agentId: "old-running", name: "old-running", status: "running" },
    ]) {
      proc.emit("agentUpdate", { type: "agent_update", agent });
    }
    await tick();
    // The retained transcript window starts after those agents were first seen,
    // as when their turns were trimmed from a long chat's history.
    instance.jsonlPath = join(instance.info.workingDirectory, "session.jsonl");
    writeFileSync(
      instance.jsonlPath,
      JSON.stringify({
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "later turn" },
      }) + "\n",
    );
    await tick();
    proc.emit("agentUpdate", {
      type: "agent_update",
      agent: { agentId: "new-done", name: "new-done", status: "completed" },
    });
    await tick();
    const agents = manager
      .getHistory(id)
      .filter((e) => e.message.type === "agent_update")
      .map((e) => e.message.agent.agentId);
    assert.deepEqual(agents, ["old-running", "new-done"]);
  });

  it("child output/activity never flips an idle chat back to processing", async () => {
    const { manager, proc, instance, id } = await bootChat();
    const outputs = [];
    const activities = [];
    manager.on("instance:output", (_id, m) => outputs.push(m));
    manager.on("instance:activity", (_id, m) => activities.push(m));

    // Root turn ends: chat goes idle.
    proc.emit("output", { type: "output", text: "", isWaiting: true });
    await tick();
    assert.equal(instance.info.status, "idle");

    // Background child keeps working.
    proc.emit("output", {
      type: "output",
      text: "child progress",
      isWaiting: false,
      agentId: "toolu_child",
    });
    proc.emit("activity", {
      type: "activity",
      activity: "tool_use",
      tool: "Edit",
      input: { file_path: "/x/plan.md" },
      agentId: "toolu_child",
      permissionDenied: "Edit",
    });
    await tick();

    assert.equal(instance.info.status, "idle", "attributed frames do not set processing");
    assert.equal(instance.planFilePath, undefined, "child edits never become the plan file");
    assert.equal(
      instance.info.pendingPermission,
      undefined,
      "child denial never becomes chat pending state",
    );
    assert.notEqual(instance.info.lastMessage?.text, "child progress", "preview stays the root's");

    // ...but they are recorded and broadcast for the nested transcript.
    assert.ok(
      instance.history.some(
        (e) => e.message.type === "output" && e.message.agentId === "toolu_child",
      ),
    );
    assert.ok(
      instance.history.some(
        (e) => e.message.type === "activity" && e.message.agentId === "toolu_child",
      ),
    );
    assert.ok(outputs.some((m) => m.agentId === "toolu_child"));
    assert.ok(activities.some((m) => m.agentId === "toolu_child"));

    // Control: an unattributed root activity still drives status.
    proc.emit("activity", { type: "activity", activity: "tool_use", tool: "Read", input: {} });
    await tick();
    assert.equal(instance.info.status, "processing");
    assert.equal(manager.instances.get(id)?.info.status, "processing");
  });

  it("a child's file_list updates the chat's files without setting processing", async () => {
    const { manager, proc, instance, id } = await bootChat();
    const fileStats = [];
    manager.on("instance:file_stats", (_id, m) => fileStats.push(m));
    proc.emit("output", { type: "output", text: "", isWaiting: true });
    await tick();
    assert.equal(instance.info.status, "idle");

    proc.emit("activity", {
      type: "activity",
      activity: "file_list",
      description: "Files changed",
      files: [{ path: "/x/drawer.ts", editCount: 1, type: "added" }],
      agentId: "toolu_child",
    });
    await tick();

    assert.equal(instance.info.status, "idle", "a child's edit does not mark the chat busy");
    assert.deepEqual(
      manager.getChangedFiles(id).map((f) => f.path),
      ["/x/drawer.ts"],
    );
    assert.deepEqual(
      fileStats.at(-1)?.files.map((f) => f.path),
      ["/x/drawer.ts"],
      "broadcast as file_stats so the Files/Review sidecars appear",
    );
  });

  it("a child's isWaiting never ends the root turn", async () => {
    const { proc, instance } = await bootChat();
    proc.emit("output", { type: "output", text: "", isWaiting: true, agentId: "toolu_child" });
    await tick();
    assert.equal(instance.info.status, "processing", "root turn still in flight");
  });
});
