import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { constants, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  DEFAULT_ACCOUNT_ID,
  type Workstream,
  type WorkstreamStatus,
  type WorkstreamsSnapshot,
} from "#core/types.js";
import {
  HTML_RENDER_CONTENT_SECURITY_POLICY,
  injectHtmlRenderBootstrap,
} from "#core/html-render.js";
import { inlineLocalImages } from "#core/html-render-images.js";
import { WORKSTREAM_DOCUMENT_MAX_BYTES } from "#core/workstream-documents.js";
import { resolveWorkstreamDocument, scanWorkstreamFolder } from "#core/workstream-folder.js";
import { readJsonBody } from "#server/hono-utils.js";
import type { AppEnv, HttpDeps } from "#server/route-types.js";

const MAX_NAME_LENGTH = 80;
const STATUSES: WorkstreamStatus[] = ["active", "paused", "done"];

function readName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name && name.length <= MAX_NAME_LENGTH ? name : null;
}

/**
 * Resolve a folder the user typed (`~` allowed) to the real directory it names.
 * Returns an error message when it isn't an existing directory.
 */
function resolveFolder(value: unknown): { path: string } | { error: string } {
  if (typeof value !== "string" || !value.trim()) return { error: "Folder path is required" };
  const typed = value.trim();
  const expanded =
    typed === "~" ? homedir() : typed.startsWith("~/") ? resolve(homedir(), typed.slice(2)) : typed;
  if (!isAbsolute(expanded)) return { error: "Use an absolute path, or one starting with ~" };
  try {
    const real = realpathSync(expanded);
    if (!statSync(real).isDirectory()) return { error: "That path is not a folder" };
    return { path: real };
  } catch {
    return { error: "That folder does not exist" };
  }
}

/**
 * Workstreams: long-lived, account-scoped chat groupings (`plans/workstreams.md`).
 * A Workstream may link a directory (`folderPath`): member chats then get its
 * README and STATUS and access to it when their session starts.
 */
export function registerWorkstreamRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  const { instanceManager } = deps;
  const db = () => instanceManager.sessionDb;

  // Absent or unknown ids are the default account, like every account-scoped route.
  const resolveAccountId = (raw: unknown): string => {
    if (typeof raw !== "string" || !raw) return DEFAULT_ACCOUNT_ID;
    return instanceManager.accounts.list().some((account) => account.id === raw)
      ? raw
      : DEFAULT_ACCOUNT_ID;
  };

  const snapshot = (accountId: string): WorkstreamsSnapshot => ({
    workstreams: db().listWorkstreams(accountId),
    members: db().listWorkstreamMembers(accountId),
  });

  app.get("/api/workstreams", (c) => c.json(snapshot(resolveAccountId(c.req.query("accountId")))));

  app.post("/api/workstreams", async (c) => {
    try {
      const body = await readJsonBody<{ name?: unknown; accountId?: unknown }>(c);
      const name = readName(body.name);
      if (!name) return c.json({ error: `Name must be 1-${MAX_NAME_LENGTH} characters` }, 400);
      const now = Date.now();
      const workstream: Workstream = {
        id: randomUUID(),
        accountId: resolveAccountId(body.accountId),
        name,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      db().insertWorkstream(workstream);
      return c.json({ workstream });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to create" }, 400);
    }
  });

  app.patch("/api/workstreams/:id", async (c) => {
    try {
      const body = await readJsonBody<{
        name?: unknown;
        status?: unknown;
        folderPath?: unknown;
      }>(c);
      const patch: { name?: string; status?: WorkstreamStatus; folderPath?: string | null } = {};
      // `null` unlinks the folder; a string links the directory it names.
      if (body.folderPath === null) {
        patch.folderPath = null;
      } else if (body.folderPath !== undefined) {
        const folder = resolveFolder(body.folderPath);
        if ("error" in folder) return c.json({ error: folder.error }, 400);
        patch.folderPath = folder.path;
      }
      if (body.name !== undefined) {
        const name = readName(body.name);
        if (!name) return c.json({ error: `Name must be 1-${MAX_NAME_LENGTH} characters` }, 400);
        patch.name = name;
      }
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status as WorkstreamStatus)) {
          return c.json({ error: "Invalid status" }, 400);
        }
        patch.status = body.status as WorkstreamStatus;
      }
      const workstream = db().updateWorkstream(c.req.param("id"), patch, Date.now());
      if (!workstream) return c.json({ error: "Workstream not found" }, 404);
      // A new folder (or none, or done) changes what an unused session should start with.
      if (patch.folderPath !== undefined || patch.status !== undefined) {
        await instanceManager.refreshUnusedSessionsInWorkstream(workstream.id);
      }
      return c.json({ workstream });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to update" }, 400);
    }
  });

  // The linked folder's documents (Markdown and HTML), read-only. No folder
  // (or a folder that is gone) is an empty list, not an error.
  app.get("/api/workstreams/:id/documents", (c) => {
    const workstream = db().getWorkstream(c.req.param("id"));
    if (!workstream) return c.json({ error: "Workstream not found" }, 404);
    return c.json(scanWorkstreamFolder(workstream.folderPath));
  });

  // One document. Markdown as plain text; HTML as a page in the same
  // opaque-origin sandbox as artifact pages. The path must resolve (realpath)
  // inside the folder's real path; everything else is a 404.
  app.get("/api/workstreams/:id/documents/file", async (c) => {
    const workstream = db().getWorkstream(c.req.param("id"));
    if (!workstream) return c.json({ error: "Workstream not found" }, 404);
    const doc = resolveWorkstreamDocument(workstream.folderPath, c.req.query("path"));
    if (!doc) return c.json({ error: "Document not found" }, 404);
    if (doc.size > WORKSTREAM_DOCUMENT_MAX_BYTES) {
      return c.json({ error: "Document is too large to show" }, 413);
    }
    const bytes = await readBounded(doc.realPath, WORKSTREAM_DOCUMENT_MAX_BYTES);
    if (!bytes) return c.json({ error: "Document not found" }, 404);
    const headers = {
      "Content-Security-Policy": HTML_RENDER_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // A live file: always re-read.
      "Cache-Control": "no-store",
      "Last-Modified": new Date(doc.mtime).toUTCString(),
    };
    if (doc.kind === "markdown") {
      return new Response(new Uint8Array(bytes), {
        headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    // Themed and sized like an artifact page. Absolute-path images are inlined
    // when they all resolve; relative assets (./style.css, img/a.png) don't
    // load, since the page is served from an API URL, not from the folder.
    let html = bytes.toString("utf8");
    html = await inlineLocalImages(html).catch(() => html);
    return new Response(injectHtmlRenderBootstrap(html), {
      headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
    });
  });

  app.delete("/api/workstreams/:id", (c) => {
    if (!db().deleteWorkstream(c.req.param("id"))) {
      return c.json({ error: "Workstream not found" }, 404);
    }
    instanceManager.emit("artifacts:changed", "*");
    return c.json({ success: true });
  });

  // Put a chat in one workstream, or none (`workstreamId: null`). Works for
  // chats with no live instance: membership is keyed by chat id alone.
  app.post("/api/instances/:id/workstream", async (c) => {
    try {
      const body = await readJsonBody<{ workstreamId?: unknown }>(c);
      const workstreamId = body.workstreamId;
      if (workstreamId !== null && typeof workstreamId !== "string") {
        return c.json({ error: "workstreamId must be a string or null" }, 400);
      }
      if (workstreamId && !db().getWorkstream(workstreamId)) {
        return c.json({ error: "Workstream not found" }, 404);
      }
      db().setChatWorkstream(c.req.param("id"), workstreamId, "manual", Date.now());
      // Its chat-scoped artifacts follow it into the Workstream.
      if (workstreamId)
        instanceManager.moveChatArtifactsIntoWorkstream(c.req.param("id"), workstreamId);
      else instanceManager.emit("artifacts:changed", "*");
      // A chat that hasn't been sent anything yet restarts its unused session,
      // so its first turn already has (or no longer has) the Workstream.
      await instanceManager.refreshUnusedSessionWorkstream(c.req.param("id"));
      return c.json({ success: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to update" }, 400);
    }
  });
}

/** Read at most `limit` bytes (a file that grew after `stat` is cut, not trusted). */
async function readBounded(path: string, limit: number): Promise<Buffer | null> {
  let handle;
  try {
    // The path is already real; O_NOFOLLOW refuses a symlink swapped in since.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(limit);
    let length = 0;
    while (length < limit) {
      const { bytesRead } = await handle.read(buffer, length, limit - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}
