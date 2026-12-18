import "./test-env.js";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveConfig } from "../dist/server/config.js";
import { AuthManager } from "../dist/server/auth.js";
import { InstanceManager } from "../dist/server/core/instance-manager.js";
import { AutomationManager } from "../dist/server/core/automation-manager.js";
import { createRequestHandler } from "../dist/server/http.js";
import { noopLogger } from "../dist/server/core/logger.js";

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe("Automations HTTP API", () => {
  it("supports CRUD, pause/resume, checkouts, and run history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-auto-http-"));
    const repoDir = join(dir, "demo-project");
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

    const handler = createRequestHandler(config, auth, im, () => 0, {
      automationManager: am,
    });
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // Initial list
      const initial = await jsonFetch(`${base}/api/automations`);
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.body.automations, []);
      assert.equal(initial.body.budget.limit, 300);

      // Checkouts endpoint
      const checkouts = await jsonFetch(
        `${base}/api/automations/checkouts?projectId=${project.id}`,
      );
      assert.equal(checkouts.status, 200);
      assert.equal(checkouts.body.checkouts.length >= 1, true);
      assert.equal(checkouts.body.checkouts[0].isMain, true);

      // Create
      const created = await jsonFetch(`${base}/api/automations`, {
        method: "POST",
        body: JSON.stringify({
          projectId: project.id,
          name: "Daily PR review",
          prompt: "Review open PRs",
          schedulePreset: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
          runtimeMode: "full-access",
        }),
      });
      assert.equal(created.status, 201);
      const id = created.body.automation.id;
      assert.ok(id);
      assert.equal(created.body.automation.cronExpr, "0 9 * * *");

      // Pause via PATCH
      const paused = await jsonFetch(`${base}/api/automations/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(paused.status, 200);
      assert.equal(paused.body.automation.enabled, false);
      assert.equal(paused.body.automation.nextRunAt, null);

      // Detail & runs
      const detail = await jsonFetch(`${base}/api/automations/${id}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.automation.id, id);
      assert.deepEqual(detail.body.runs, []);

      // Delete (archive)
      const deleted = await jsonFetch(`${base}/api/automations/${id}`, { method: "DELETE" });
      assert.equal(deleted.status, 200);
      const afterDelete = await jsonFetch(`${base}/api/automations`);
      assert.deepEqual(afterDelete.body.automations, []);
    } finally {
      am.stop();
      im.stopAll();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
