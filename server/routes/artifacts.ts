import type { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { artifactSourceExtension, isArtifactId, type ArtifactSummary } from "#core/artifacts.js";
import { HTML_RENDER_CONTENT_SECURITY_POLICY } from "#core/html-render.js";
import { DEFAULT_ACCOUNT_ID } from "#core/types.js";
import { readJsonBody } from "#server/hono-utils.js";
import type { AppEnv, HttpDeps } from "#server/route-types.js";

/**
 * Artifacts (`plans/artifacts.md`): the user's read surface (cookie auth, like
 * every route) plus the move-to-Workstream action. Agents write through the
 * MCP tools. Stored pages and sources are served with the same sandbox CSP as
 * `html_render` pages, so they never run with Relay's origin.
 */
export function registerArtifactRoutes(app: Hono<AppEnv>, deps: Pick<HttpDeps, "instanceManager">) {
  const { instanceManager } = deps;
  const artifacts = () => instanceManager.artifacts;

  const resolveAccountId = (raw: unknown): string => {
    if (typeof raw !== "string" || !raw) return DEFAULT_ACCOUNT_ID;
    return instanceManager.accounts.list().some((account) => account.id === raw)
      ? raw
      : DEFAULT_ACCOUNT_ID;
  };

  // `?instanceId=` → the chat's scope (its family's and its Workstream's);
  // `?workstreamId=` → one Workstream's; otherwise the whole account's.
  app.get("/api/artifacts", (c) => {
    const instanceId = c.req.query("instanceId");
    const workstreamId = c.req.query("workstreamId");
    let list: ArtifactSummary[];
    if (instanceId) {
      list = artifacts().listForChat(instanceId);
    } else if (workstreamId) {
      const workstream = instanceManager.sessionDb.getWorkstream(workstreamId);
      list = workstream ? artifacts().listForWorkstream(workstream) : [];
    } else {
      list = instanceManager.sessionDb.listArtifacts(resolveAccountId(c.req.query("accountId")));
    }
    return c.json({ artifacts: list });
  });

  app.get("/api/artifacts/:id", (c) => {
    const artifact = artifacts().get(c.req.param("id"));
    if (!artifact) return c.json({ error: "Artifact not found" }, 404);
    return c.json({ artifact, versions: artifacts().versions(artifact.id) });
  });

  const versionOf = (raw: string): number => (/^\d{1,9}$/.test(raw) ? Number(raw) : NaN);

  app.get("/api/artifacts/:id/versions/:n/page", async (c) => {
    const path = artifacts().getPagePath(c.req.param("id"), versionOf(c.req.param("n")));
    if (!path) return c.json({ error: "Page not found" }, 404);
    try {
      return new Response(await readFile(path), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": HTML_RENDER_CONTENT_SECURITY_POLICY,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          // A version never changes.
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    } catch {
      return c.json({ error: "Page not found" }, 404);
    }
  });

  app.get("/api/artifacts/:id/versions/:n/source", async (c) => {
    const id = c.req.param("id");
    const n = versionOf(c.req.param("n"));
    const artifact = artifacts().get(id);
    const path = artifacts().getSourcePath(id, n);
    if (!artifact || !path) return c.json({ error: "Source not found" }, 404);
    const download = c.req.query("download") === "1";
    const filename = `${safeFileName(artifact.title)}-v${n}.${artifactSourceExtension(artifact.kind)}`;
    try {
      return new Response(await readFile(path), {
        headers: {
          // Plain text even for HTML: the source is shown, never run.
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Security-Policy": HTML_RENDER_CONTENT_SECURITY_POLICY,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "private, max-age=31536000, immutable",
          ...(download
            ? {
                "Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
              }
            : {}),
        },
      });
    } catch {
      return c.json({ error: "Source not found" }, 404);
    }
  });

  // Move an artifact into a Workstream of its account.
  app.post("/api/artifacts/:id/workstream", async (c) => {
    try {
      const id = c.req.param("id");
      if (!isArtifactId(id)) return c.json({ error: "Artifact not found" }, 404);
      const body = await readJsonBody<{ workstreamId?: unknown }>(c);
      if (typeof body.workstreamId !== "string") {
        return c.json({ error: "workstreamId is required" }, 400);
      }
      const workstream = instanceManager.sessionDb.getWorkstream(body.workstreamId);
      if (!workstream) return c.json({ error: "Workstream not found" }, 404);
      if (!instanceManager.moveArtifactToWorkstream(id, workstream)) {
        return c.json({ error: "Artifact not found" }, 404);
      }
      return c.json({ artifact: artifacts().get(id) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to move" }, 400);
    }
  });
}

function safeFileName(title: string): string {
  return (
    title
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "artifact"
  );
}
