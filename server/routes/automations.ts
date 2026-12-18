import type { Hono } from "hono";
import {
  AutomationError,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from "#core/automation-manager.js";
import { listWorktrees } from "#core/git.js";
import { DEFAULT_ACCOUNT_ID, type AutomationKind } from "#core/types.js";
import { readJsonBody } from "#server/hono-utils.js";
import type { AppEnv, HttpDeps } from "#server/route-types.js";

function toErrorResponse(err: unknown): { status: number; body: { error: string; code?: string } } {
  if (err instanceof AutomationError) {
    return { status: err.httpStatus, body: { error: err.message, code: err.code } };
  }
  return {
    status: 400,
    body: { error: err instanceof Error ? err.message : "Automation request failed" },
  };
}

export function registerAutomationRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  const { instanceManager } = deps;
  const getManager = () => deps.automationManager ?? instanceManager.automationManager;

  /**
   * Strict account scoping (P1-9): omitted/empty normalizes to default account,
   * while an explicit unknown account ID fails closed with 400.
   */
  const parseAccountId = (
    raw: unknown,
  ): { ok: true; accountId: string } | { ok: false; error: string } => {
    if (raw === undefined || raw === null || raw === "") {
      return { ok: true, accountId: DEFAULT_ACCOUNT_ID };
    }
    if (typeof raw !== "string") {
      return { ok: false, error: "accountId must be a string." };
    }
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, accountId: DEFAULT_ACCOUNT_ID };
    if (!instanceManager.hasAccount(trimmed)) {
      return { ok: false, error: `Unknown account "${trimmed}".` };
    }
    return { ok: true, accountId: trimmed };
  };

  app.get("/api/automations", (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const projectId = c.req.query("projectId") || undefined;
    const kindParam = c.req.query("kind");
    if (kindParam && kindParam !== "project" && kindParam !== "followup") {
      return c.json({ error: "kind must be 'project' or 'followup'." }, 400);
    }
    const kind = (kindParam || undefined) as AutomationKind | undefined;
    const automations = manager.listAutomations({ accountId: parsed.accountId, projectId, kind });
    const budget = manager.getDailyBudgetStatus(parsed.accountId);
    return c.json({ automations, budget });
  });

  app.get("/api/automations/checkouts", async (c) => {
    const projectId = c.req.query("projectId");
    if (!projectId) return c.json({ error: "projectId is required" }, 400);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const project = instanceManager.projectManager.getProject(projectId);
    const members = project?.accountIds?.length ? project.accountIds : [DEFAULT_ACCOUNT_ID];
    if (!project || !members.includes(parsed.accountId)) {
      return c.json({ error: "Project not found" }, 404);
    }
    const worktrees = await listWorktrees(project.directory).catch(() => []);
    const checkouts = [
      { path: project.directory, branch: project.targetBranch ?? "main", isMain: true },
      ...worktrees
        .filter((wt) => wt.path !== project.directory)
        .map((wt) => ({ path: wt.path, branch: wt.branch || "detached", isMain: false })),
    ];
    return c.json({ checkouts });
  });

  app.post("/api/automations", async (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    try {
      const body = await readJsonBody<CreateAutomationInput>(c);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ error: "Request body must be a JSON object." }, 400);
      }
      const parsed = parseAccountId(body.accountId ?? c.req.query("accountId"));
      if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
      const automation = await manager.createAutomation(
        { ...body, accountId: parsed.accountId },
        { source: "user", accountId: parsed.accountId },
      );
      return c.json({ automation }, 201);
    } catch (err) {
      const { status, body } = toErrorResponse(err);
      return c.json(body, status as 400);
    }
  });

  app.get("/api/automations/:id", (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const detail = manager.getAutomationDetail(c.req.param("id"), {
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    if (!detail || detail.automation.accountId !== parsed.accountId) {
      return c.json({ error: "Automation not found" }, 404);
    }
    return c.json(detail);
  });

  app.patch("/api/automations/:id", async (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    try {
      const body = await readJsonBody<UpdateAutomationInput & { accountId?: string }>(c);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ error: "Request body must be a JSON object." }, 400);
      }
      const parsed = parseAccountId(body.accountId ?? c.req.query("accountId"));
      if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
      const automation = await manager.updateAutomation(c.req.param("id"), body, {
        source: "user",
        accountId: parsed.accountId,
      });
      return c.json({ automation });
    } catch (err) {
      const { status, body } = toErrorResponse(err);
      return c.json(body, status as 400);
    }
  });

  app.delete("/api/automations/:id", async (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const deleted = await manager.deleteAutomation(c.req.param("id"), {
      source: "user",
      accountId: parsed.accountId,
    });
    if (!deleted) return c.json({ error: "Automation not found" }, 404);
    return c.json({ ok: true });
  });

  app.get("/api/automations/:id/runs", (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const detail = manager.getAutomationDetail(c.req.param("id"), {
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    if (!detail || detail.automation.accountId !== parsed.accountId) {
      return c.json({ error: "Automation not found" }, 404);
    }
    return c.json({ runs: detail.runs, total: detail.totalRuns });
  });

  app.post("/api/automations/:id/run", async (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    try {
      const parsed = parseAccountId(c.req.query("accountId"));
      if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
      const run = await manager.triggerManualRun(c.req.param("id"), {
        source: "user",
        accountId: parsed.accountId,
      });
      return c.json({ run }, 201);
    } catch (err) {
      const { status, body } = toErrorResponse(err);
      return c.json(body, status as 400);
    }
  });

  app.post("/api/automations/:id/runs/:runId/cancel", async (c) => {
    const manager = getManager();
    if (!manager) return c.json({ error: "Automations are not available" }, 503);
    const parsed = parseAccountId(c.req.query("accountId"));
    if (!parsed.ok) return c.json({ error: parsed.error, code: "invalid_account" }, 400);
    const run = await manager.cancelRun(c.req.param("id"), c.req.param("runId"), {
      source: "user",
      accountId: parsed.accountId,
    });
    if (!run) return c.json({ error: "Run not found" }, 404);
    return c.json({ run });
  });
}
