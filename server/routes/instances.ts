import { readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { HTML_RENDER_CONTENT_SECURITY_POLICY } from "#core/html-render.js";
import { isUiViewId, UiViewAnswerError } from "#core/ui-render.js";
import { McpToolError } from "#core/orchestration/mcp-protocol.js";
import {
  commitAll,
  getWorktreeStatus,
  gitFetch,
  gitPull,
  gitPush,
  isWorktreeDirty,
} from "#core/git.js";
import {
  AsideUnavailableError,
  ChatReadOnlyError,
  MaxProcessesError,
  ProviderUnavailableInAccountError,
} from "#core/instance-manager.js";
import type { ProviderKind, ProviderModelOptions, ProviderRuntimeMode } from "#core/types.js";
import { readJsonBody } from "#server/hono-utils.js";
import { gitErrorResponse, gitResultStatus } from "#server/git-http.js";
import type { AppEnv, HttpDeps } from "#server/route-types.js";

export function registerInstanceRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  const { instanceManager } = deps;
  // A chat's git reads and actions follow the worktree its agent moved into,
  // the same place its branch label comes from.
  const gitDir = (instance: { id: string; workingDirectory: string }): string =>
    instanceManager.getGitDirectory(instance.id) ?? instance.workingDirectory;

  app.get("/api/instances", (c) => {
    return c.json(instanceManager.listInstances());
  });

  app.post("/api/instances", async (c) => {
    try {
      const body = await readJsonBody<{
        provider?: ProviderKind;
        name?: string;
        workingDirectory?: string;
        runtimeMode?: ProviderRuntimeMode;
        resumeSessionId?: string;
        model?: string;
        modelOptions?: ProviderModelOptions;
        parentSessionId?: string;
        review?: import("#core/types.js").ReviewSessionInfo;
        accountId?: string;
      }>(c);
      const info = instanceManager.createInstance({
        provider: body.provider,
        name: body.name,
        workingDirectory: body.workingDirectory,
        runtimeMode: body.runtimeMode,
        resumeSessionId: body.resumeSessionId,
        model: body.model,
        modelOptions: body.modelOptions,
        parentSessionId: body.parentSessionId,
        review: body.review,
        accountId: body.accountId,
      });
      return c.json(info, 201);
    } catch (err) {
      if (err instanceof MaxProcessesError) {
        return c.json({ error: err.message, code: "max_processes", limit: err.limit }, 400);
      }
      if (err instanceof ProviderUnavailableInAccountError) {
        return c.json(
          { error: err.message, code: err.code, provider: err.provider, accountId: err.accountId },
          409,
        );
      }
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to create instance" },
        400,
      );
    }
  });

  // Fork a chat into a read-only aside ("btw") thread. The client sends the
  // question to the returned instance like any other message.
  app.post("/api/instances/:id/aside", (c) => {
    try {
      return c.json(instanceManager.createAside(c.req.param("id")), 201);
    } catch (err) {
      if (err instanceof MaxProcessesError) {
        return c.json({ error: err.message, code: "max_processes", limit: err.limit }, 400);
      }
      if (err instanceof AsideUnavailableError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      return c.json({ error: err instanceof Error ? err.message : "Failed to start aside" }, 400);
    }
  });

  app.get("/api/instances/:id/summary", (c) => {
    const summary = instanceManager.getChatSummary(c.req.param("id"));
    if (!summary) {
      return c.json({ error: "Instance not found" }, 404);
    }
    return c.json(summary);
  });

  // The user answered an agent's `ui_render` view (a button or a choice).
  app.post("/api/instances/:id/ui-views/:viewId/answer", async (c) => {
    const viewId = c.req.param("viewId");
    if (!isUiViewId(viewId)) return c.json({ error: "Invalid view" }, 400);
    let body: { actionId?: unknown; values?: unknown };
    try {
      body = await readJsonBody<{ actionId?: unknown; values?: unknown }>(c);
    } catch {
      return c.json({ error: "Invalid answer" }, 400);
    }
    if (typeof body.actionId !== "string" || !body.actionId) {
      return c.json({ error: "Invalid answer" }, 400);
    }
    try {
      await instanceManager.answerUiView(c.req.param("id"), viewId, body.actionId, body.values);
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof UiViewAnswerError) return c.json({ error: err.message }, err.status);
      if (err instanceof ChatReadOnlyError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      return c.json({ error: err instanceof Error ? err.message : "Failed to send" }, 500);
    }
  });

  app.post("/api/instances/:id/pinned", async (c) => {
    try {
      const body = await readJsonBody<{ pinned?: boolean }>(c);
      const updated = await instanceManager.setInstancePinned(
        c.req.param("id"),
        body.pinned === true,
      );
      if (!updated) {
        return c.json({ error: "Instance not found" }, 404);
      }
      return c.json({ success: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to pin chat" }, 400);
    }
  });

  app.post("/api/instances/:id/done", async (c) => {
    try {
      const body = await readJsonBody<{ done?: unknown }>(c);
      // Strict: a malformed `done` must not silently clear the marker.
      if (typeof body.done !== "boolean") {
        return c.json({ error: "done must be a boolean" }, 400);
      }
      const updated = await instanceManager.setInstanceDone(c.req.param("id"), body.done);
      if (!updated) {
        return c.json({ error: "Instance not found" }, 404);
      }
      return c.json({ success: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to update chat" }, 400);
    }
  });

  // Stop a Relay-delegated task from its card. The delegating chat is woken
  // with the cancellation, since it ended its turn expecting a result.
  app.post("/api/delegated-tasks/:taskId/cancel", (c) => {
    const taskId = c.req.param("taskId");
    const task = instanceManager.getDelegatedTask(taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);
    if (task.status !== "running") return c.json({ error: "Task is not running" }, 409);
    const cancelled = instanceManager.cancelDelegatedTask(taskId, "stopped by the user", {
      notifyParent: true,
    });
    return c.json({ task: cancelled });
  });

  // A delegated task the user starts from a chat (Code Review). Its result is
  // held for the user and reaches the chat only through the release route.
  app.post("/api/instances/:id/delegated-tasks", async (c) => {
    try {
      const body = await readJsonBody<Record<string, unknown>>(c);
      if (typeof body.task !== "string" || !body.task.trim()) {
        return c.json({ error: "task is required" }, 400);
      }
      const optionalString = (key: string): string | undefined | null => {
        const value = body[key];
        if (value === undefined || value === null) return undefined;
        return typeof value === "string" ? value : null;
      };
      const fields = ["title", "role", "provider", "model", "runtimeMode", "clientRequestId"];
      const invalid = fields.find((key) => optionalString(key) === null);
      if (invalid) return c.json({ error: `${invalid} must be a string` }, 400);
      const modelOptions = body.modelOptions;
      if (
        modelOptions !== undefined &&
        modelOptions !== null &&
        (typeof modelOptions !== "object" || Array.isArray(modelOptions))
      ) {
        return c.json({ error: "modelOptions must be an object" }, 400);
      }
      // Provider, model and mode are checked by `delegateTask` (availability
      // in the chat's account, the source chat's mode ceiling).
      const task = await instanceManager.delegateTask(
        c.req.param("id"),
        {
          task: body.task,
          title: optionalString("title") ?? undefined,
          role: optionalString("role") ?? undefined,
          provider: (optionalString("provider") ?? undefined) as ProviderKind | undefined,
          model: optionalString("model") ?? undefined,
          runtimeMode: (optionalString("runtimeMode") ?? undefined) as
            | ProviderRuntimeMode
            | undefined,
          clientRequestId: optionalString("clientRequestId") ?? undefined,
        },
        {
          heldForUser: true,
          modelOptions: (modelOptions ?? undefined) as ProviderModelOptions | undefined,
        },
      );
      return c.json({ task });
    } catch (err) {
      if (err instanceof MaxProcessesError) {
        // Same shape as chat creation, so the UI opens the capacity dialog.
        return c.json({ error: err.message, code: "max_processes", limit: err.limit }, 503);
      }
      return delegatedTaskErrorResponse(c, err);
    }
  });

  // "Send to chat": hand a held result to the chat that started the task.
  app.post("/api/delegated-tasks/:taskId/release", async (c) => {
    try {
      const task = await instanceManager.releaseDelegatedTask(c.req.param("taskId"));
      return c.json({ task });
    } catch (err) {
      return delegatedTaskErrorResponse(c, err);
    }
  });

  // Bulk done, used by the inbox's "sweep stale chats" action. The client sends
  // explicit ids rather than a cutoff because it is the side that knows each
  // chat's true recency (last activity *or* last transcript message).
  app.post("/api/instances/done-bulk", async (c) => {
    try {
      const body = await readJsonBody<{ instanceIds?: unknown; done?: unknown }>(c);
      if (typeof body.done !== "boolean") {
        return c.json({ error: "done must be a boolean" }, 400);
      }
      if (
        !Array.isArray(body.instanceIds) ||
        body.instanceIds.some((id) => typeof id !== "string")
      ) {
        return c.json({ error: "instanceIds must be an array of strings" }, 400);
      }
      const updated = instanceManager.setInstancesDone(body.instanceIds as string[], body.done);
      return c.json({ success: true, updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to update chats" }, 400);
    }
  });

  app.delete("/api/instances/:id", (c) => {
    const removed = instanceManager.removeInstance(c.req.param("id"));
    if (removed) {
      return c.json({ success: true });
    }
    return c.json({ error: "Instance not found" }, 404);
  });

  app.post("/api/instances/:id/merge", async (c) => {
    try {
      const { targetBranch } = await instanceManager.mergeInstance(c.req.param("id"));
      return c.json({ success: true, targetBranch });
    } catch (err) {
      const { body, status } = gitErrorResponse(err, "Failed to merge");
      return c.json(body, status);
    }
  });

  app.get("/api/instances/:id/history", (c) => {
    try {
      return c.json(instanceManager.getHistory(c.req.param("id")));
    } catch {
      return c.json({ error: "Instance not found" }, 404);
    }
  });

  // Delegated agents known for a chat (live + replayed), keyed by Relay agent key.
  app.get("/api/instances/:id/agents", (c) => {
    try {
      return c.json({ agents: instanceManager.getAgents(c.req.param("id")) });
    } catch {
      return c.json({ error: "Instance not found" }, 404);
    }
  });

  // Small metadata lookup for collapsed agent surfaces.
  app.get("/api/instances/:id/agents/:agentId/model", (c) => {
    const model = instanceManager.readAgentModel(c.req.param("id"), c.req.param("agentId"));
    return c.json({ model: model ?? null });
  });

  // A delegated agent's detailed transcript, read from disk on demand. The
  // `:agentId` is the Relay key (AgentInfo.agentId); the manager resolves the
  // provider-native id. Never boots or resumes a session.
  app.get("/api/instances/:id/agents/:agentId/history", async (c) => {
    const history = await instanceManager.readAgentHistory(
      c.req.param("id"),
      c.req.param("agentId"),
    );
    if (!history) {
      return c.json({ error: "Agent history not available" }, 404);
    }
    return c.json({ history });
  });

  // A page an agent showed with `html_render`. Sandboxed by its CSP even when
  // opened directly in a tab, so it never runs with Relay's origin.
  app.get("/api/html-renders/:instanceId/:renderId", async (c) => {
    const path = instanceManager.getHtmlRenderPath(
      c.req.param("instanceId"),
      c.req.param("renderId"),
    );
    if (!path) return c.json({ error: "Page not found" }, 404);
    try {
      return new Response(await readFile(path), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": HTML_RENDER_CONTENT_SECURITY_POLICY,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          // A stored page never changes.
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    } catch {
      return c.json({ error: "Page not found" }, 404);
    }
  });

  app.get("/api/instances/:id/diff", async (c) => {
    const id = c.req.param("id");
    const diff = await instanceManager.getInstanceDiff(id, c.req.query("path"));
    if (diff === null) {
      return c.json({ error: "Instance not found or not a git repo" }, 404);
    }
    return c.json({ diff, roots: instanceManager.getInstanceDiffRoots(id) });
  });

  app.post("/api/instances/:id/git/commit", async (c) => {
    const instance = instanceManager.getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    try {
      const body = await readJsonBody<{ message?: string }>(c);
      const dir = gitDir(instance);
      if (!(await isWorktreeDirty(dir))) {
        return c.json({ success: false, error: "Nothing to commit — working tree is clean" }, 400);
      }
      const result = await commitAll(dir, body.message || "Commit via Relay");
      return c.json(result, gitResultStatus(result));
    } catch (err) {
      const { body, status } = gitErrorResponse(err, "Failed to commit");
      return c.json(body, status);
    }
  });

  app.get("/api/instances/:id/git/status", async (c) => {
    const instance = instanceManager.getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    try {
      const status = await getWorktreeStatus(gitDir(instance));

      return c.json({ ...status, reviewableDiff: status.dirty });
    } catch (err) {
      const { body, status } = gitErrorResponse(err, "Failed to read git status");
      return c.json(body, status);
    }
  });

  app.post("/api/instances/:id/git/push", async (c) => {
    const instance = instanceManager.getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    try {
      const body = await readJsonBody<{
        branch?: string;
        setUpstream?: boolean;
        commitMessage?: string;
      }>(c);
      const dirty = await isWorktreeDirty(gitDir(instance));
      const commitMessage = body.commitMessage?.trim();
      if (dirty && !commitMessage) {
        return c.json(
          { success: false, error: "Commit or stash uncommitted changes before pushing" },
          400,
        );
      }
      if (dirty && commitMessage) {
        const commitResult = await commitAll(gitDir(instance), commitMessage);
        if (!commitResult.success) {
          return c.json(commitResult, gitResultStatus(commitResult));
        }
      }
      const result = await gitPush(
        gitDir(instance),
        body.branch || instance.gitInfo?.branch || instance.gitBranch,
        body.setUpstream,
      );
      return c.json(result, gitResultStatus(result));
    } catch (err) {
      const { body, status } = gitErrorResponse(err, "Failed to push");
      return c.json(body, status);
    }
  });

  app.post("/api/instances/:id/git/fetch", async (c) => {
    const instance = instanceManager.getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    const result = await gitFetch(gitDir(instance));
    return c.json(result, gitResultStatus(result));
  });

  app.post("/api/instances/:id/git/pull", async (c) => {
    const instance = instanceManager.getInstance(c.req.param("id"));
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    const body = await readJsonBody<{ rebase?: boolean }>(c).catch(
      () => ({}) as { rebase?: boolean },
    );
    const result = await gitPull(gitDir(instance), { rebase: body.rebase === true });
    return c.json(result, gitResultStatus(result));
  });
}

const DELEGATED_TASK_ERROR_STATUS: Record<string, 400 | 404 | 409 | 503> = {
  task_not_found: 404,
  chat_not_found: 404,
  parent_not_active: 409,
  task_running: 409,
  mode_escalation_denied: 409,
  provider_unavailable: 409,
  provider_unavailable_in_account: 409,
  model_unavailable: 409,
  capacity: 503,
  relay_restarting: 503,
};

function delegatedTaskErrorResponse(
  c: { json: (body: unknown, status: 400 | 404 | 409 | 500 | 503) => Response },
  err: unknown,
): Response {
  if (err instanceof McpToolError) {
    return c.json(
      { error: err.message, code: err.code },
      DELEGATED_TASK_ERROR_STATUS[err.code] ?? 400,
    );
  }
  return c.json({ error: err instanceof Error ? err.message : "Request failed" }, 500);
}
