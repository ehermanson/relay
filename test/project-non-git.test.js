// Isolate worktrees/git env even when this file is run directly with `node --test`.
import "./test-env.js";
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionDB } from "../dist/server/core/db.js";
import { noopLogger } from "../dist/server/core/logger.js";
import { ProjectManager } from "../dist/server/core/project-manager.js";

describe("non-git project folders", () => {
  const cleanup = [];
  afterEach(() => {
    while (cleanup.length) {
      const entry = cleanup.pop();
      if (typeof entry === "function") entry();
      else rmSync(entry, { recursive: true, force: true });
    }
  });

  function setup() {
    const tmp = mkdtempSync(join(tmpdir(), "relay-non-git-"));
    cleanup.push(tmp);
    const db = new SessionDB(join(tmp, "sessions.db"), noopLogger);
    cleanup.push(() => db.close());
    const manager = new ProjectManager(db, noopLogger);
    const folder = join(tmp, "notes");
    mkdirSync(folder);
    return { tmp, db, manager, folder };
  }

  it("refuses a plain folder unless registration is explicit", () => {
    const { manager, folder } = setup();
    assert.throws(() => manager.addProject(folder), /Not a git repository/);

    const project = manager.addProject(folder, { allowNonGit: true });
    assert.equal(project.directory, realpathSync(folder));
    assert.equal(project.repoRoot, null);
    assert.equal(project.targetBranch, null);
    assert.equal(project.name, "notes");

    // Registering again returns the same project.
    assert.equal(manager.addProject(folder, { allowNonGit: true }).id, project.id);
  });

  it("refuses a file even when non-git folders are allowed", () => {
    const { manager, tmp } = setup();
    const file = join(tmp, "file.txt");
    writeFileSync(file, "x");
    assert.throws(() => manager.addProject(file, { allowNonGit: true }), /Not a directory/);
  });

  it("refreshGitInfo follows the folder gaining and losing git", async () => {
    const { manager, folder } = setup();
    const project = manager.addProject(folder, { allowNonGit: true });

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: folder });
    const gained = await manager.refreshGitInfo(project.id);
    assert.equal(realpathSync(gained.repoRoot), realpathSync(folder));

    rmSync(join(folder, ".git"), { recursive: true, force: true });
    const lost = await manager.refreshGitInfo(project.id);
    assert.equal(lost.repoRoot, null);
    assert.equal(lost.remoteUrl, null);
  });

  it("resolves symlinks before deciding git-ness", () => {
    const { manager, tmp, folder } = setup();
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    // A link inside the repo to an unrelated plain folder registers the folder.
    symlinkSync(folder, join(repo, "notes-link"));
    const plain = manager.addProject(join(repo, "notes-link"), { allowNonGit: true });
    assert.equal(plain.directory, realpathSync(folder));
    assert.equal(plain.repoRoot, null);
    // A link outside any repo pointing at a repo registers the repo.
    symlinkSync(repo, join(tmp, "repo-link"));
    const git = manager.addProject(join(tmp, "repo-link"));
    assert.equal(realpathSync(git.repoRoot), realpathSync(repo));
  });

  it("assigns existing sessions recorded under another spelling of the folder", () => {
    const { db, manager, tmp, folder } = setup();
    const alias = join(tmp, "notes-alias");
    symlinkSync(folder, alias);
    db.upsert(sessionRow("alias", alias));
    db.upsert(sessionRow("sub", join(folder, "sub")));
    const project = manager.addProject(folder, { allowNonGit: true });
    assert.equal(db.getBySessionId("session-alias")?.project_id, project.id);
    assert.notEqual(db.getBySessionId("session-sub")?.project_id, project.id);
  });

  it("session-history recovery never registers a plain folder", () => {
    const { db, manager, folder } = setup();
    db.upsert(sessionRow("s1", folder));
    assert.equal(manager.recoverProjectsFromSessionDirectories(), 0);
    assert.equal(manager.listProjects().length, 0);
  });
});

function sessionRow(suffix, directory) {
  return {
    session_id: `session-${suffix}`,
    instance_id: `instance-${suffix}`,
    provider_name: "claude",
    name: "Session",
    working_directory: directory,
    jsonl_path: join(directory, `${suffix}.jsonl`),
    created_at: Date.now(),
    last_activity_at: Date.now(),
    type: "external",
    archived: 0,
    custom_title: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    summary: null,
    first_prompt: null,
    git_branch: null,
    message_count: 1,
    allowed_tools: "[]",
    worktree_path: null,
    original_directory: null,
    parent_session_id: null,
    preferred_model: null,
    reasoning_budget: null,
    runtime_mode: null,
    last_message_text: null,
    last_message_from: null,
    last_message_at: null,
    git_info_branch: null,
    git_info_is_worktree: null,
    project_id: null,
    model: null,
  };
}
