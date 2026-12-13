import "./test-env.js";
/**
 * The Workstream page's window onto a linked folder: which files are
 * documents, the path checks that keep reads inside the folder, the routes
 * that serve them, the context block's table of contents, and restarting an
 * unused session when its chat joins or leaves a Workstream.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { execSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequestHandler } from "../dist/server/http.js";
import { AuthManager } from "../dist/server/auth.js";
import { InstanceManager } from "../dist/server/core/instance-manager.js";
import { resolveConfig } from "../dist/server/config.js";
import {
  extractWorkstreamDocumentMeta,
  workstreamDocumentKind,
} from "../dist/server/core/workstream-documents.js";
import {
  resolveWorkstreamDocument,
  scanWorkstreamFolder,
} from "../dist/server/core/workstream-folder.js";
import { buildWorkstreamContextBlock } from "../dist/server/core/workstream-context.js";
import {
  withRelayBootstrapBlock,
  withoutRelayBootstrapBlock,
} from "../dist/server/core/session-context.js";

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * A folder like a real effort's: documents at the top and in tickets/, a
 * scripts/ directory with no documents, a hidden directory, node_modules, a
 * symlink to a file outside and one to a directory outside.
 */
function makeEffortFolder() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "relay-ws-docs-")));
  const folder = join(base, "effort");
  const outside = join(base, "outside");
  mkdirSync(join(folder, "tickets", "deep", "deeper", "deepest"), { recursive: true });
  mkdirSync(join(folder, "scripts"));
  mkdirSync(join(folder, ".claude", "skills"), { recursive: true });
  mkdirSync(join(folder, "node_modules", "pkg"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.md"), "# Secret\n\nNot for Relay.");
  writeFileSync(join(outside, "secret.txt"), "password");

  writeFileSync(join(folder, "README.md"), "# GraphQL perf\n\nHow this effort works.");
  writeFileSync(join(folder, "STATUS.md"), "# Status\n\nPhase two: **batching** resolvers.");
  writeFileSync(
    join(folder, "report.html"),
    "<!doctype html><html><head><title>Impact report</title></head><body><p>Latency down 30%.</p></body></html>",
  );
  writeFileSync(join(folder, "tickets", "PERF-12.md"), "# PERF-12 spike\n\nWhy N+1 happens.");
  writeFileSync(join(folder, "tickets", "deep", "deeper", "deepest", "buried.md"), "# Buried");
  writeFileSync(join(folder, "scripts", "run.sh"), "echo hi");
  writeFileSync(join(folder, "scripts", "load.py"), "print(1)");
  writeFileSync(join(folder, "notes.txt"), "plain text");
  writeFileSync(join(folder, ".claude", "skills", "SKILL.md"), "# Hidden skill");
  writeFileSync(join(folder, "node_modules", "pkg", "README.md"), "# pkg");
  symlinkSync(join(outside, "secret.md"), join(folder, "linked.md"));
  symlinkSync(outside, join(folder, "linked-dir"));
  // Distinct times so newest-first ordering is observable.
  const at = (name, seconds) =>
    utimesSync(join(folder, name), new Date(seconds * 1000), new Date(seconds * 1000));
  at("README.md", 1_000);
  at("STATUS.md", 3_000);
  at("report.html", 2_000);
  at("tickets/PERF-12.md", 4_000);
  return { base, folder, outside };
}

describe("folder document metadata", () => {
  it("knows which files are documents", () => {
    assert.equal(workstreamDocumentKind("a.md"), "markdown");
    assert.equal(workstreamDocumentKind("A.MARKDOWN"), "markdown");
    assert.equal(workstreamDocumentKind("x/page.htm"), "html");
    assert.equal(workstreamDocumentKind("page.html"), "html");
    for (const other of ["a.mdx", "a.txt", "run.sh", "README", "a.md.bak"]) {
      assert.equal(workstreamDocumentKind(other), undefined, other);
    }
  });

  it("takes a Markdown title from front matter or the first heading", () => {
    assert.deepEqual(
      extractWorkstreamDocumentMeta(
        "# Decisions\n\nWe chose [DataLoader](https://x) over `custom` caching.\nSecond line.\n\nLater.",
        "markdown",
        "DECISIONS.md",
      ),
      { title: "Decisions", description: "We chose DataLoader over custom caching. Second line." },
    );
    assert.deepEqual(
      extractWorkstreamDocumentMeta(
        '---\ntitle: "Backlog"\ndescription: Next up\n---\n# Ignored\n',
        "markdown",
        "b.md",
      ),
      { title: "Backlog", description: "Next up" },
    );
    // No heading: the file name; lists and code aren't a description.
    assert.deepEqual(
      extractWorkstreamDocumentMeta("- one\n- two\n\n```\ncode\n```\n", "markdown", "x/todo.md"),
      { title: "todo" },
    );
  });

  it("takes an HTML title from <title> or <h1> and the description from meta or <p>", () => {
    assert.deepEqual(
      extractWorkstreamDocumentMeta(
        '<title>Q3 &amp; Q4</title><meta name="description" content="Numbers"><p>Body</p>',
        "html",
        "r.html",
      ),
      { title: "Q3 & Q4", description: "Numbers" },
    );
    assert.deepEqual(
      extractWorkstreamDocumentMeta(
        "<script>document.title='no'</script><h1>Dash<b>board</b></h1><p>Live <i>numbers</i></p>",
        "html",
        "d.html",
      ),
      { title: "Dash board", description: "Live numbers" },
    );
  });

  it("clips a long description to one line", () => {
    const meta = extractWorkstreamDocumentMeta(`# T\n\n${"word ".repeat(100)}`, "markdown", "t.md");
    assert.ok(meta.description.length <= 180);
    assert.ok(meta.description.endsWith("…"));
  });
});

describe("scanning a workstream folder", () => {
  let paths;
  beforeEach(() => {
    paths = makeEffortFolder();
  });
  afterEach(() => rmSync(paths.base, { recursive: true, force: true }));

  it("lists Markdown and HTML documents newest first, never following symlinks", () => {
    const scan = scanWorkstreamFolder(paths.folder);
    assert.equal(scan.folderPath, paths.folder);
    assert.deepEqual(
      scan.documents.map((doc) => doc.path),
      ["tickets/PERF-12.md", "STATUS.md", "report.html", "README.md"],
    );
    const report = scan.documents.find((doc) => doc.path === "report.html");
    assert.equal(report.kind, "html");
    assert.equal(report.title, "Impact report");
    assert.equal(report.description, "Latency down 30%.");
    assert.equal(typeof report.mtime, "number");
    // tickets/deep/deeper/deepest is past the depth cap.
    assert.equal(scan.truncated, true);
  });

  it("picks STATUS as the overview, else README", () => {
    assert.equal(scanWorkstreamFolder(paths.folder).overview.path, "STATUS.md");
    rmSync(join(paths.folder, "STATUS.md"));
    assert.equal(scanWorkstreamFolder(paths.folder).overview.path, "README.md");
    rmSync(join(paths.folder, "README.md"));
    assert.equal(scanWorkstreamFolder(paths.folder).overview, undefined);
  });

  it("lists an extensionless STATUS as the overview and as a card", () => {
    rmSync(join(paths.folder, "STATUS.md"));
    writeFileSync(join(paths.folder, "STATUS"), "# Where we are\n\nGood.");
    const scan = scanWorkstreamFolder(paths.folder);
    assert.equal(scan.overview.path, "STATUS");
    assert.equal(scan.overview.kind, "markdown");
    assert.ok(scan.documents.some((doc) => doc.path === "STATUS"));
  });

  it("summarises the other top-level entries", () => {
    const { others } = scanWorkstreamFolder(paths.folder);
    assert.deepEqual(others, [
      { name: "scripts", kind: "directory", files: 2 },
      { name: "notes.txt", kind: "file" },
    ]);
  });

  it("reports no folder, and a folder that is gone", () => {
    assert.deepEqual(scanWorkstreamFolder(undefined), {
      folderPath: null,
      documents: [],
      truncated: false,
      others: [],
    });
    const missing = scanWorkstreamFolder(join(paths.base, "nope"));
    assert.equal(missing.folderMissing, true);
    assert.deepEqual(missing.documents, []);
  });

  it("caps the number of documents listed", () => {
    for (let i = 0; i < 205; i++) writeFileSync(join(paths.folder, `n${i}.md`), `# ${i}`);
    const scan = scanWorkstreamFolder(paths.folder);
    // 200 listed, plus the overview, which is always a card.
    assert.equal(scan.documents.length, 201);
    assert.ok(scan.documents.some((doc) => doc.path === "STATUS.md"));
    assert.equal(scan.truncated, true);
  });

  it("only ever reads: the folder is unchanged after a scan", () => {
    const before = readdirSync(paths.folder, { recursive: true }).sort();
    const mtime = statSync(paths.folder).mtimeMs;
    scanWorkstreamFolder(paths.folder);
    resolveWorkstreamDocument(paths.folder, "README.md");
    assert.deepEqual(readdirSync(paths.folder, { recursive: true }).sort(), before);
    assert.equal(statSync(paths.folder).mtimeMs, mtime);
  });
});

describe("resolving a folder document", () => {
  let paths;
  beforeEach(() => {
    paths = makeEffortFolder();
  });
  afterEach(() => rmSync(paths.base, { recursive: true, force: true }));

  it("resolves documents inside the folder", () => {
    const doc = resolveWorkstreamDocument(paths.folder, "tickets/PERF-12.md");
    assert.equal(doc.realPath, join(paths.folder, "tickets", "PERF-12.md"));
    assert.equal(doc.kind, "markdown");
    assert.equal(resolveWorkstreamDocument(paths.folder, "report.html").kind, "html");
  });

  it("refuses escapes, hidden paths, non-documents and junk", () => {
    const refused = [
      "../outside/secret.md",
      "tickets/../../outside/secret.md",
      "linked.md", // symlink to a file outside
      "linked-dir/secret.md", // through a symlinked directory
      join(paths.outside, "secret.md"), // absolute
      ".claude/skills/SKILL.md",
      "node_modules/pkg/README.md",
      "scripts/run.sh",
      "notes.txt",
      "tickets", // a directory
      "missing.md",
      "",
      "a\0b.md",
      undefined,
      42,
    ];
    for (const path of refused) {
      assert.equal(resolveWorkstreamDocument(paths.folder, path), null, String(path));
    }
  });

  it("refuses a symlink inside the folder even to a document inside it", () => {
    // Its real path is inside, so it resolves to the real file, never the link.
    symlinkSync(join(paths.folder, "README.md"), join(paths.folder, "alias.md"));
    const doc = resolveWorkstreamDocument(paths.folder, "alias.md");
    assert.equal(doc.realPath, join(paths.folder, "README.md"));
  });

  it("serves the overview file as Markdown whatever its extension", () => {
    writeFileSync(join(paths.folder, "status.txt"), "plain status");
    rmSync(join(paths.folder, "STATUS.md"));
    assert.equal(resolveWorkstreamDocument(paths.folder, "status.txt").kind, "markdown");
    // Only at the top: a status.txt elsewhere is not a document.
    writeFileSync(join(paths.folder, "tickets", "status.txt"), "x");
    assert.equal(resolveWorkstreamDocument(paths.folder, "tickets/status.txt"), null);
  });

  it("needs a folder", () => {
    assert.equal(resolveWorkstreamDocument(undefined, "README.md"), null);
    assert.equal(resolveWorkstreamDocument(join(paths.base, "nope"), "README.md"), null);
  });
});

describe("context block table of contents", () => {
  let paths;
  beforeEach(() => {
    paths = makeEffortFolder();
  });
  afterEach(() => rmSync(paths.base, { recursive: true, force: true }));

  it("lists the folder's documents with their titles", () => {
    const block = buildWorkstreamContextBlock({
      id: "w",
      accountId: "default",
      name: "GraphQL",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      folderPath: paths.folder,
    });
    assert.match(block.text, /### Documents in the folder/);
    assert.match(block.text, /- tickets\/PERF-12\.md — PERF-12 spike/);
    assert.match(block.text, /- report\.html — Impact report/);
    assert.doesNotMatch(block.text, /secret|SKILL|node_modules/);
    // The depth cap truncated the scan, and the block says so.
    assert.match(block.text, /More documents are in the folder/);
  });

  it("keeps the list within its size", () => {
    for (let i = 0; i < 120; i++) {
      writeFileSync(join(paths.folder, `${"long-name-".repeat(8)}${i}.md`), `# ${"T".repeat(100)}`);
    }
    const block = buildWorkstreamContextBlock({
      id: "w",
      accountId: "default",
      name: "GraphQL",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      folderPath: paths.folder,
    });
    const section = block.text.split("### Documents in the folder")[1];
    assert.ok(section.length < 4_600, String(section.length));
    assert.ok((section.match(/^- /gm) ?? []).length <= 40);
  });
});

describe("removing a Relay bootstrap block", () => {
  const block = {
    key: "k",
    kind: "relay_workstream",
    title: "Workstream: A",
    source: "/x",
    text: "Body",
  };
  const other = { key: "o", kind: "task_guidance", title: "Tasks", text: "Use tasks" };

  it("drops the block and its rendered instructions", () => {
    const base = {
      blocks: [other],
      developerInstructions: "Relay-specific session guidance:\n\n## Tasks\nUse tasks",
    };
    const added = withRelayBootstrapBlock(base, block);
    assert.deepEqual(withoutRelayBootstrapBlock(added, "relay_workstream"), base);
  });

  it("returns nothing when only the block was there", () => {
    const added = withRelayBootstrapBlock(undefined, block);
    assert.equal(withoutRelayBootstrapBlock(added, "relay_workstream"), undefined);
    assert.equal(withoutRelayBootstrapBlock(undefined, "relay_workstream"), undefined);
  });
});

// ── Routes ─────────────────────────────────────────────────────────────

function request(server, method, path, options = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        let parsed = body;
        try {
          parsed = JSON.parse(body);
        } catch {
          // Not JSON: a served document.
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: body });
      });
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(JSON.stringify(options.body));
    req.end();
  });
}

class FakeProviderSession extends EventEmitter {
  constructor(options) {
    super();
    this.provider = options?.provider ?? "claude";
    this.options = options;
    this.bootstrapContext = options?.bootstrapContext;
    this.isProcessing = false;
    this.closed = false;
    this.stats = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  }
  send() {}
  interrupt() {}
  close() {
    this.closed = true;
  }
  setModel() {}
  addAllowedTool() {}
  setRuntimeMode() {}
  setSessionId() {}
  getRuntimeBinding() {
    return { provider: this.provider };
  }
  respondToRequest() {
    return false;
  }
}

describe("workstream document routes and unused sessions", () => {
  let server;
  let manager;
  let tempDir;
  let cookie;
  let paths;
  let sessions;

  const call = (method, path, body) =>
    request(server, method, path, { headers: { Cookie: cookie }, body });

  beforeEach((_, done) => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "relay-ws-doc-routes-")));
    paths = makeEffortFolder();
    const projectDir = join(tempDir, "repo");
    mkdirSync(projectDir);
    execSync("git init", { cwd: projectDir, stdio: "pipe" });
    const config = resolveConfig({
      password: "testpass",
      logger: noopLogger,
      maxProcesses: 10,
      serveUI: false,
      rateLimitMax: 1000,
      rateLimitWindow: 60_000,
      dbPath: join(tempDir, "sessions.db"),
      providerDirs: { claude: join(tempDir, ".claude"), codex: join(tempDir, ".codex") },
      workingDirectory: projectDir,
    });
    const auth = new AuthManager(config);
    manager = new InstanceManager(config);
    manager.projectManager.addProject(projectDir);
    sessions = [];
    // The real Workstream wiring, then a fake session in place of a provider.
    manager.createProviderSession = (_cfg, options) => {
      const session = new FakeProviderSession(manager.withWorkstreamSessionOptions(options));
      sessions.push(session);
      return session;
    };
    const handler = createRequestHandler(config, auth, manager, undefined, {
      getProviderModels: async () => [],
      getProviderCapabilities: () => ({}),
      getAvailableProviders: () => [],
      getOpenTargets: async (p) => ({ path: p, preferredTargetId: null, targets: [] }),
      openNativePath: async () => {},
    });
    cookie = `session=${auth.createSession().id}`;
    server = http.createServer(handler);
    server.listen(0, done);
  });

  afterEach((_, done) => {
    manager.stopAll();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(paths.base, { recursive: true, force: true });
    server.close(done);
  });

  async function linkedWorkstream() {
    const { id } = (await call("POST", "/api/workstreams", { name: "GraphQL" })).body.workstream;
    await call("PATCH", `/api/workstreams/${id}`, { folderPath: paths.folder });
    return id;
  }

  it("requires authentication and an existing workstream", async () => {
    const id = await linkedWorkstream();
    assert.equal((await request(server, "GET", `/api/workstreams/${id}/documents`)).status, 401);
    assert.equal(
      (await request(server, "GET", `/api/workstreams/${id}/documents/file?path=README.md`)).status,
      401,
    );
    assert.equal((await call("GET", "/api/workstreams/missing/documents")).status, 404);
    assert.equal(
      (await call("GET", "/api/workstreams/missing/documents/file?path=README.md")).status,
      404,
    );
  });

  it("lists the folder's documents, and nothing without a folder", async () => {
    const id = await linkedWorkstream();
    const listed = await call("GET", `/api/workstreams/${id}/documents`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.folderPath, paths.folder);
    assert.equal(listed.body.overview.path, "STATUS.md");
    assert.ok(listed.body.documents.some((doc) => doc.path === "tickets/PERF-12.md"));

    await call("PATCH", `/api/workstreams/${id}`, { folderPath: null });
    const none = await call("GET", `/api/workstreams/${id}/documents`);
    assert.deepEqual(none.body, { folderPath: null, documents: [], truncated: false, others: [] });
  });

  it("serves Markdown as text and HTML as a sandboxed page", async () => {
    const id = await linkedWorkstream();
    const md = await call("GET", `/api/workstreams/${id}/documents/file?path=STATUS.md`);
    assert.equal(md.status, 200);
    assert.match(md.headers["content-type"], /^text\/plain/);
    assert.equal(md.headers["x-content-type-options"], "nosniff");
    assert.match(md.headers["content-security-policy"], /sandbox allow-scripts/);
    assert.doesNotMatch(md.headers["content-security-policy"], /allow-same-origin/);
    assert.equal(md.raw, "# Status\n\nPhase two: **batching** resolvers.");

    const html = await call("GET", `/api/workstreams/${id}/documents/file?path=report.html`);
    assert.equal(html.status, 200);
    assert.match(html.headers["content-type"], /^text\/html/);
    assert.match(html.headers["content-security-policy"], /sandbox allow-scripts/);
    assert.doesNotMatch(html.headers["content-security-policy"], /allow-same-origin/);
    assert.equal(html.headers["x-content-type-options"], "nosniff");
    assert.match(html.raw, /Latency down 30%/);
    // Themed and sized like artifact pages.
    assert.match(html.raw, /relay-html-render/);
  });

  it("refuses paths outside the folder and non-documents", async () => {
    const id = await linkedWorkstream();
    for (const path of [
      "../outside/secret.md",
      "linked.md",
      "linked-dir/secret.md",
      join(paths.outside, "secret.md"),
      "scripts/run.sh",
      ".claude/skills/SKILL.md",
    ]) {
      const res = await call(
        "GET",
        `/api/workstreams/${id}/documents/file?path=${encodeURIComponent(path)}`,
      );
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(res.raw, /Not for Relay|password|echo hi/);
    }
    assert.equal((await call("GET", `/api/workstreams/${id}/documents/file`)).status, 404);
  });

  it("refreshes artifact scope even when membership changes move no artifacts", async () => {
    const id = await linkedWorkstream();
    const chat = manager.createInstance({ provider: "claude" });
    const updates = [];
    manager.on("artifacts:changed", (scope) => updates.push(scope));
    const url = `/api/instances/${chat.id}/workstream`;
    await call("POST", url, { workstreamId: id });
    await call("POST", url, { workstreamId: null });
    await call("POST", url, { workstreamId: id });
    await call("DELETE", `/api/workstreams/${id}`);
    assert.deepEqual(updates, ["*", "*", "*", "*"]);
  });

  it("restarts an unused session when its chat joins or leaves a workstream", async () => {
    const id = await linkedWorkstream();
    const chat = manager.createInstance({ provider: "claude" });
    const first = sessions.at(-1);
    assert.equal(first.options.additionalDirectories, undefined);

    await call("POST", `/api/instances/${chat.id}/workstream`, { workstreamId: id });
    const joined = sessions.at(-1);
    assert.notEqual(joined, first);
    assert.equal(first.closed, true);
    assert.deepEqual(joined.options.additionalDirectories, [paths.folder]);
    const block = joined.bootstrapContext.blocks.find((b) => b.kind === "relay_workstream");
    assert.match(block.text, /Phase two/);
    assert.equal(manager.instances.get(chat.id).process, joined);
    // The chat records what its session was given (the context panel reads this).
    assert.ok(
      manager
        .getInstance(chat.id)
        .sessionContext.bootstrap.blocks.some((b) => b.kind === "relay_workstream"),
    );

    await call("POST", `/api/instances/${chat.id}/workstream`, { workstreamId: null });
    const left = sessions.at(-1);
    assert.notEqual(left, joined);
    assert.equal(left.options.additionalDirectories, undefined);
    assert.ok(
      !(left.bootstrapContext?.blocks ?? []).some((b) => b.kind === "relay_workstream"),
      "no stale workstream block",
    );
    assert.ok(
      !(manager.getInstance(chat.id).sessionContext?.bootstrap?.blocks ?? []).some(
        (b) => b.kind === "relay_workstream",
      ),
    );
  });

  it("restarts unused member sessions when the folder is linked", async () => {
    const { id } = (await call("POST", "/api/workstreams", { name: "A" })).body.workstream;
    const chat = manager.createInstance({ provider: "claude", workstreamId: id });
    const before = sessions.at(-1);
    assert.equal(before.options.additionalDirectories, undefined);
    await call("PATCH", `/api/workstreams/${id}`, { folderPath: paths.folder });
    assert.notEqual(manager.instances.get(chat.id).process, before);
    assert.deepEqual(sessions.at(-1).options.additionalDirectories, [paths.folder]);
  });

  it("leaves a chat that already has a conversation alone", async () => {
    const id = await linkedWorkstream();
    const chat = manager.createInstance({ provider: "claude" });
    const instance = manager.instances.get(chat.id);
    instance.sessionId = "s-1";
    instance.info.sessionId = "s-1";
    const session = instance.process;
    const count = sessions.length;
    await call("POST", `/api/instances/${chat.id}/workstream`, { workstreamId: id });
    assert.equal(instance.process, session);
    assert.equal(sessions.length, count);
    assert.equal(session.closed, false);
  });
});
