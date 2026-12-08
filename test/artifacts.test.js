import "./test-env.js";
/**
 * Artifacts (`plans/artifacts.md`): links, the storage/policy service (scope,
 * account isolation, versions, conflicts, publish by path), the MCP tools
 * end to end on a real manager, the sandboxed routes, and purge.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import {
  ARTIFACT_EVENT,
  artifactKindFromPath,
  parseArtifactLinkHref,
  parseArtifactReference,
  readArtifactEventReference,
  relayArtifactLink,
  splitArtifactLinks,
} from "../dist/server/core/artifacts.js";
import { ArtifactService } from "../dist/server/core/artifact-service.js";
import { SessionDB } from "../dist/server/core/db.js";
import { HTML_RENDER_CONTENT_SECURITY_POLICY } from "../dist/server/core/html-render.js";
import { handleMcpPayload } from "../dist/server/core/orchestration/mcp-protocol.js";
import { createRelayMcpServer } from "../dist/server/core/orchestration/tools.js";
import { buildChatView } from "../dist/server/core/orchestration/chat-view.js";
import { InstanceManager } from "../dist/server/core/instance-manager.js";
import { resolveConfig } from "../dist/server/config.js";
import { noopLogger } from "../dist/server/core/logger.js";
import { registerArtifactRoutes } from "../dist/server/routes/artifacts.js";

const ID = "0f3a2c1e-1111-4222-8333-444455556666";
// A 1x1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("artifact links", () => {
  it("parses links, versions and bare ids, and nothing else", () => {
    assert.deepEqual(parseArtifactReference(`relay://artifact/${ID}`), { id: ID });
    assert.deepEqual(parseArtifactReference(`relay://artifact/${ID}@3`), { id: ID, version: 3 });
    assert.deepEqual(parseArtifactReference(` <${ID.toUpperCase()}> `), { id: ID });
    assert.equal(parseArtifactReference(`relay://artifact/${ID}@0`), null);
    assert.equal(parseArtifactReference("relay://artifact/../etc"), null);
    assert.equal(parseArtifactReference(`relay://chat/${ID}`), null);
    assert.equal(parseArtifactLinkHref(ID), null, "an href must be a link");
    assert.equal(relayArtifactLink(ID, 2), `relay://artifact/${ID}@2`);
  });

  it("splits prose around bare links", () => {
    const segments = splitArtifactLinks(`See relay://artifact/${ID}@2, then relay://artifact/x.`);
    assert.deepEqual(segments, [
      { kind: "text", text: "See " },
      { kind: "artifact", href: `relay://artifact/${ID}@2` },
      { kind: "text", text: ", then relay://artifact/x." },
    ]);
  });

  it("reads event payloads defensively and infers kinds", () => {
    assert.deepEqual(
      readArtifactEventReference({ artifactId: ID, version: 2, title: " Doc ", kind: "markdown" }),
      { artifactId: ID, version: 2, title: "Doc", kind: "markdown" },
    );
    assert.equal(
      readArtifactEventReference({ artifactId: ID, version: 0, kind: "html" }),
      undefined,
    );
    assert.equal(
      readArtifactEventReference({ artifactId: "x", version: 1, kind: "html" }),
      undefined,
    );
    assert.equal(artifactKindFromPath("/a/report.HTML"), "html");
    assert.equal(artifactKindFromPath("/a/notes.md"), "markdown");
    assert.equal(artifactKindFromPath("/a/data.json"), undefined);
  });
});

describe("artifact service", () => {
  const cleanups = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  /** A service over a real DB with a fake chat world. */
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "relay-artifacts-"));
    const db = new SessionDB(join(dir, "sessions.db"), noopLogger);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const chats = new Map();
    const workstreams = new Map();
    const chat = (id, extra = {}) => {
      chats.set(id, { id, name: id, provider: "claude", preferredModel: "opus", ...extra });
      return id;
    };
    const service = new ArtifactService(db, join(dir, "artifacts"), {
      getChat: (id) => chats.get(id),
      accountIdOf: (c) => c.accountId ?? "default",
      workstreamOf: (id) => {
        for (let cur = id; cur; cur = chats.get(cur)?.delegation?.parentInstanceId) {
          if (workstreams.has(cur)) return workstreams.get(cur);
        }
        return null;
      },
    });
    return { dir, db, service, chat, chats, workstreams };
  }

  it("creates, versions, reads source, and records provenance", async () => {
    const { service, chat } = setup();
    const a = chat("a");
    const first = await service.write(a, {
      title: "Plan",
      kind: "markdown",
      description: "The plan",
      content: "# One",
      note: "first",
    });
    assert.equal(first.created, true);
    assert.equal(first.version, 1);
    const second = await service.write(a, {
      artifact: { id: first.artifact.id },
      content: "# Two",
      baseVersion: 1,
    });
    assert.equal(second.version, 2);
    assert.equal(second.artifact.title, "Plan", "title kept");
    assert.equal(second.artifact.description, "The plan", "description kept");

    const latest = service.read(a, { id: first.artifact.id });
    assert.equal(latest.content, "# Two");
    assert.equal(latest.version.n, 2);
    assert.deepEqual(
      latest.versions.map((v) => [v.n, v.instanceId, v.provider, v.model, v.note ?? null]),
      [
        [1, "a", "claude", "opus", "first"],
        [2, "a", "claude", "opus", null],
      ],
    );
    assert.equal(service.read(a, { id: first.artifact.id, version: 1 }).content, "# One");
    assert.throws(
      () => service.read(a, { id: first.artifact.id }, { version: 3 }),
      (e) => e.code === "artifact_not_found",
    );
  });

  it("refuses a stale baseVersion and a kind change", async () => {
    const { service, chat } = setup();
    const a = chat("a");
    const { artifact } = await service.write(a, { title: "T", kind: "markdown", content: "x" });
    await service.write(a, { artifact, content: "y" });
    await assert.rejects(
      service.write(a, { artifact, content: "z", baseVersion: 1 }),
      (e) => e.code === "artifact_conflict" && /Version 2/.test(e.message),
    );
    await assert.rejects(
      service.write(a, { artifact, kind: "html", content: "<p>z</p>" }),
      (e) => e.code === "invalid_request",
    );
    assert.equal(service.get(artifact.id).latestVersion, 2);
  });

  it("scopes writes to the delegation family and reads to the account", async () => {
    const { service, chat } = setup();
    const parent = chat("parent");
    const child = chat("child", { delegation: { parentInstanceId: "parent", taskId: "t" } });
    const stranger = chat("stranger");
    const other = chat("other", { accountId: "work" });
    const { artifact } = await service.write(parent, {
      title: "Doc",
      kind: "markdown",
      content: "x",
    });

    const byChild = await service.write(child, { artifact, content: "child edit" });
    assert.equal(byChild.version, 2, "a delegated child writes its parent's artifact");
    await assert.rejects(
      service.write(stranger, { artifact, content: "no" }),
      (e) => e.code === "artifact_not_writable",
    );
    assert.equal(service.read(stranger, artifact).content, "child edit", "reading is account-wide");
    assert.throws(
      () => service.read(other, artifact),
      (e) => e.code === "artifact_not_found",
    );
    await assert.rejects(
      service.write(other, { artifact, content: "no" }),
      (e) => e.code === "artifact_not_found",
      "another account's artifact reads as missing, even for writes",
    );

    assert.deepEqual(
      service.listForChat(child).map((a) => a.id),
      [artifact.id],
    );
    assert.deepEqual(service.listForChat(stranger), []);
    assert.deepEqual(service.listForChat(other), []);
  });

  it("puts a Workstream member's artifacts in the Workstream", async () => {
    const { service, chat, workstreams } = setup();
    const a = chat("a");
    const b = chat("b");
    const outsider = chat("outsider");
    const ws = { id: "ws-1", accountId: "default", name: "Launch" };
    workstreams.set("a", ws);
    workstreams.set("b", ws);
    const { artifact } = await service.write(a, {
      title: "Status",
      kind: "markdown",
      content: "x",
    });
    assert.equal(artifact.workstreamId, "ws-1");
    assert.equal((await service.write(b, { artifact, content: "b" })).version, 2);
    await assert.rejects(
      service.write(outsider, { artifact, content: "no" }),
      (e) => e.code === "artifact_not_writable",
    );
    assert.deepEqual(
      service.listForChat(b, "workstream").map((x) => x.id),
      [artifact.id],
    );
    assert.deepEqual(service.listForChat(b, "chat"), [], "b's family made none");
    assert.deepEqual(
      service.listForWorkstream(ws).map((x) => x.id),
      [artifact.id],
    );

    // A chat-scoped artifact follows its chat into a Workstream.
    const mine = await service.write(outsider, { title: "Own", kind: "markdown", content: "x" });
    assert.equal(service.followChatIntoWorkstream(["outsider"], "ws-1"), 1);
    assert.equal(service.get(mine.artifact.id).workstreamId, "ws-1");
  });

  it("publishes a file by path: html pages get images inlined, sources stay as written", async () => {
    const { dir, service, chat } = setup();
    const a = chat("a");
    const shot = join(dir, "shot.png");
    writeFileSync(shot, PNG);
    const page = join(dir, "report.html");
    writeFileSync(page, `<h1>Report</h1><img src="${shot}">`);
    const { artifact, version } = await service.write(a, { title: "Report", path: page });
    assert.equal(artifact.kind, "html", "kind from the file name");
    const rendered = readFileSync(service.getPagePath(artifact.id, version), "utf8");
    assert.match(rendered, /relay-html-render-theme/);
    assert.ok(rendered.includes("data:image/png;base64,"), "images inlined in the page");
    const read = service.read(a, artifact);
    assert.equal(read.content, `<h1>Report</h1><img src="${shot}">`, "read returns the source");
    assert.equal(read.version.sourcePath, page);

    // Later edits to the file don't change the stored version.
    writeFileSync(page, "<h1>Changed</h1>");
    assert.match(service.read(a, artifact).content, /Report/);

    const bin = join(dir, "data.md");
    writeFileSync(bin, Buffer.from([0x23, 0x00, 0x01]));
    for (const [path, pattern] of [
      ["relative.md", /absolute/],
      [join(dir, "missing.md"), /No file/],
      [dir, /not a file/],
      [bin, /not a text file/],
    ]) {
      await assert.rejects(
        service.write(a, { title: "Bad", kind: "markdown", path }),
        (e) => e.code === "invalid_request" && pattern.test(e.message),
        path,
      );
    }
    const broken = join(dir, "broken.html");
    writeFileSync(broken, `<img src="${join(dir, "gone.png")}">`);
    await assert.rejects(
      service.write(a, { title: "Broken", path: broken }),
      (e) => e.code === "invalid_request" && /gone\.png/.test(e.message),
    );
    await assert.rejects(
      service.write(a, { title: "Both", kind: "markdown", path: page, content: "x" }),
      (e) => e.code === "invalid_request",
    );
  });

  it("pages long sources by cursor", async () => {
    const { service, chat } = setup();
    const a = chat("a");
    const content = "x".repeat(70_000);
    const { artifact } = await service.write(a, { title: "Big", kind: "markdown", content });
    const first = service.read(a, artifact);
    assert.equal(first.content.length, 60_000);
    assert.equal(first.next, "60000");
    const rest = service.read(a, artifact, { cursor: first.next });
    assert.equal(rest.content.length, 10_000);
    assert.equal(rest.next, undefined);
    assert.throws(
      () => service.read(a, artifact, { cursor: "nope" }),
      (e) => e.code === "invalid_request",
    );
  });

  it("deletes a chat's own chat-scoped artifacts, never a Workstream's", async () => {
    const { dir, service, chat, workstreams } = setup();
    const a = chat("a");
    const own = await service.write(a, { title: "Own", kind: "markdown", content: "x" });
    workstreams.set("a", { id: "ws-1", accountId: "default", name: "W" });
    const shared = await service.write(a, { title: "Shared", kind: "markdown", content: "x" });
    assert.equal(service.deleteChatArtifacts("a"), 1);
    assert.equal(service.get(own.artifact.id), null);
    assert.equal(existsSync(join(dir, "artifacts", own.artifact.id)), false);
    assert.ok(service.get(shared.artifact.id));
  });
});

describe("artifact tools on a real manager", () => {
  it("write, read, list, chat_read items, the routes, and purge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-artifact-manager-"));
    const manager = new InstanceManager(
      resolveConfig({
        logger: noopLogger,
        dbPath: join(dir, "sessions.db"),
        providerDirs: { claude: join(dir, ".claude"), codex: join(dir, ".codex") },
        workingDirectory: dir,
      }),
    );
    const events = [];
    const changes = [];
    manager.on("instance:system_event", (id, message) => events.push({ id, message }));
    manager.on("artifacts:changed", (id) => changes.push(id));
    const server = createRelayMcpServer("test");
    const call = async (callerId, name, args) => {
      const response = await handleMcpPayload(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        server,
        { host: manager.getOrchestrationHost(), callerId },
      );
      return response.result;
    };
    try {
      const info = manager.createInstance({ workingDirectory: dir });
      const other = manager.createInstance({ workingDirectory: dir });
      const listed = await handleMcpPayload(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        server,
        { host: manager.getOrchestrationHost(), callerId: info.id },
      );
      const names = listed.result.tools.map((tool) => tool.name);
      for (const name of ["artifact_write", "artifact_read", "artifact_list"]) {
        assert.ok(names.includes(name), name);
      }

      const source = join(dir, "dash.html");
      writeFileSync(source, "<h1>Dash</h1>");
      const created = await call(info.id, "artifact_write", {
        title: "Dashboard",
        path: source,
        description: "Weekly numbers",
        note: "first cut",
      });
      assert.equal(created.isError, undefined, JSON.stringify(created));
      const { artifact: link, version } = created.structuredContent;
      assert.match(link, /^relay:\/\/artifact\/[a-f0-9-]{36}$/);
      assert.equal(version, 1);
      const id = parseArtifactReference(link).id;

      const entry = manager.instances.get(info.id).history.at(-1).message;
      assert.equal(entry.event, ARTIFACT_EVENT);
      assert.deepEqual(entry.payload, {
        artifactId: id,
        version: 1,
        title: "Dashboard",
        kind: "html",
        note: "first cut",
        created: true,
      });
      assert.equal(events.length, 1);
      assert.deepEqual(changes, [id]);
      assert.deepEqual(
        manager.db.getSessionEvents(info.id).map((row) => row.event),
        [ARTIFACT_EVENT],
        "persisted so it replays",
      );

      const stale = await call(info.id, "artifact_write", {
        artifact: link,
        content: "<h1>v2</h1>",
        baseVersion: 1,
      });
      assert.equal(stale.structuredContent.version, 2);
      const conflict = await call(info.id, "artifact_write", {
        artifact: link,
        content: "<h1>v3</h1>",
        baseVersion: 1,
      });
      assert.equal(conflict.isError, true);
      assert.equal(conflict.structuredContent.error.code, "artifact_conflict");
      const denied = await call(other.id, "artifact_write", { artifact: link, content: "x" });
      assert.equal(denied.structuredContent.error.code, "artifact_not_writable");

      const read = await call(other.id, "artifact_read", { artifact: `${link}@1` });
      assert.equal(read.isError, undefined);
      assert.equal(read.structuredContent.content, "<h1>Dash</h1>");
      assert.equal(read.structuredContent.latestVersion, 2);
      assert.equal(read.structuredContent.versions[0].by, `relay://chat/${info.id}`);

      const list = await call(info.id, "artifact_list", {});
      assert.deepEqual(
        list.structuredContent.artifacts.map((a) => [a.link, a.version, a.description]),
        [[link, 2, "Weekly numbers"]],
      );
      assert.equal((await call(other.id, "artifact_list", {})).structuredContent.total, 0);

      const chatRead = await call(other.id, "chat_read", { chatId: info.id });
      const items = chatRead.structuredContent.items.filter((item) => item.role === "artifact");
      assert.equal(items.length, 2);
      assert.equal(items[0].link, link);
      assert.match(items[0].text, /Created html artifact "Dashboard" \(version 1\)/);
      assert.match(items[0].text, /Weekly numbers/);

      const hono = new Hono();
      registerArtifactRoutes(hono, { instanceManager: manager });
      const page = await hono.request(`/api/artifacts/${id}/versions/1/page`);
      assert.equal(page.status, 200);
      assert.equal(
        page.headers.get("content-security-policy"),
        HTML_RENDER_CONTENT_SECURITY_POLICY,
      );
      assert.equal(page.headers.get("x-content-type-options"), "nosniff");
      assert.match(await page.text(), /<h1>Dash<\/h1>/);
      const src = await hono.request(`/api/artifacts/${id}/versions/2/source?download=1`);
      assert.equal(src.status, 200);
      assert.match(src.headers.get("content-type"), /^text\/plain/);
      assert.match(src.headers.get("content-security-policy"), /^sandbox /);
      assert.match(src.headers.get("content-disposition"), /Dashboard-v2\.html/);
      assert.equal(await src.text(), "<h1>v2</h1>");
      for (const bad of [
        `/api/artifacts/${id}/versions/3/page`,
        `/api/artifacts/${id}/versions/0/source`,
        `/api/artifacts/${ID}/versions/1/page`,
        `/api/artifacts/..%2F..%2Fsessions.db/versions/1/source`,
      ]) {
        assert.equal((await hono.request(bad)).status, 404, bad);
      }
      const detail = await (await hono.request(`/api/artifacts/${id}`)).json();
      assert.equal(detail.artifact.latestVersion, 2);
      assert.equal(detail.versions.length, 2);
      const scoped = await (await hono.request(`/api/artifacts?instanceId=${info.id}`)).json();
      assert.equal(scoped.artifacts.length, 1);

      // Moving into a Workstream, then purging the chat keeps it.
      const workstream = {
        id: "ws-1",
        accountId: "default",
        name: "W",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      };
      manager.sessionDb.insertWorkstream(workstream);
      const moved = await hono.request(`/api/artifacts/${id}/workstream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workstreamId: "ws-1" }),
      });
      assert.equal(moved.status, 200);
      assert.equal((await moved.json()).artifact.workstreamId, "ws-1");

      const own = await call(info.id, "artifact_write", {
        title: "Notes",
        kind: "markdown",
        content: "# hi",
      });
      const ownId = parseArtifactReference(own.structuredContent.artifact).id;
      manager.removeInstance(info.id, { purge: true });
      assert.equal(manager.artifacts.get(ownId), null, "purge deletes chat-scoped artifacts");
      assert.ok(manager.artifacts.get(id), "Workstream artifacts outlive the chat");
      assert.equal(existsSync(join(dir, "artifacts", ownId)), false);
    } finally {
      manager.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a chat joining a Workstream brings its artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-artifact-follow-"));
    mkdirSync(join(dir, "x"));
    const manager = new InstanceManager(
      resolveConfig({
        logger: noopLogger,
        dbPath: join(dir, "sessions.db"),
        providerDirs: { claude: join(dir, ".claude"), codex: join(dir, ".codex") },
        workingDirectory: dir,
      }),
    );
    try {
      const info = manager.createInstance({ workingDirectory: dir });
      const { artifact } = await manager.writeArtifact(info.id, {
        title: "Doc",
        kind: "markdown",
        content: "x",
      });
      manager.sessionDb.insertWorkstream({
        id: "ws-2",
        accountId: "default",
        name: "W",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      });
      manager.sessionDb.setChatWorkstream(info.id, "ws-2", "manual", 2);
      assert.equal(manager.moveChatArtifactsIntoWorkstream(info.id, "ws-2"), 1);
      assert.equal(manager.artifacts.get(artifact.id).workstreamId, "ws-2");
    } finally {
      manager.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("chat_read artifact items", () => {
  it("summarizes each artifact write with its link", () => {
    const view = buildChatView(
      [
        {
          timestamp: 1,
          message: {
            type: "system_event",
            event: ARTIFACT_EVENT,
            payload: { artifactId: ID, version: 3, title: "Plan", kind: "markdown", note: "tidy" },
          },
        },
      ],
      { describeArtifact: () => "What we'll do" },
    );
    assert.equal(view.items.length, 1);
    assert.equal(view.items[0].role, "artifact");
    assert.equal(view.items[0].link, `relay://artifact/${ID}`);
    assert.equal(
      view.items[0].text,
      `Revised markdown artifact "Plan" (version 3): relay://artifact/${ID}@3\nWhat we'll do\nNote: tidy`,
    );
  });
});
