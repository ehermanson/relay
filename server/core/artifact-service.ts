/**
 * Artifact storage and policy (`plans/artifacts.md`). Rows live in SQLite
 * (`artifacts`, `artifact_versions`); every version keeps its source as
 * written (`v<n>.source.<ext>`) and, for HTML, the rendered page (`v<n>.html`:
 * theme and bootstrap injected, local images inlined) under
 * `<db dir>/artifacts/<id>/`.
 *
 * Scope: an artifact made in a Workstream member chat belongs to the
 * Workstream (any member may write it); otherwise it belongs to its chat and
 * that chat's delegation family. Reading is account-wide: any chat in the
 * account can read an artifact it has a link to, and another account's
 * artifact reads as `artifact_not_found`.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  ARTIFACT_MAX_DESCRIPTION_LENGTH,
  ARTIFACT_MAX_NOTE_LENGTH,
  ARTIFACT_MAX_SOURCE_BYTES,
  ARTIFACT_MAX_TITLE_LENGTH,
  ARTIFACT_READ_PAGE_CHARS,
  artifactKindFromPath,
  artifactSourceExtension,
  isArtifactId,
  type ArtifactKind,
  type ArtifactRef,
  type ArtifactSummary,
  type ArtifactVersionInfo,
} from "#core/artifacts.js";
import type { SessionDB } from "#core/db.js";
import { HtmlRenderImageError, inlineLocalImages } from "#core/html-render-images.js";
import { injectHtmlRenderBootstrap } from "#core/html-render.js";
import { McpToolError } from "#core/orchestration/mcp-protocol.js";
import type { InstanceInfo, Workstream } from "#core/types.js";

export interface ArtifactServiceHooks {
  /** A chat, live or persisted. */
  getChat(instanceId: string): InstanceInfo | undefined;
  /** Owning account of a chat, normalized. */
  accountIdOf(chat: Pick<InstanceInfo, "accountId">): string;
  /** The Workstream a chat belongs to (a delegated child through its parent). */
  workstreamOf(instanceId: string): Workstream | null;
}

export interface ArtifactWriteInput {
  /** Existing artifact to add a version to; omit to create. */
  artifact?: ArtifactRef;
  title?: string;
  kind?: ArtifactKind;
  description?: string;
  content?: string;
  path?: string;
  note?: string;
  /** Refuse the write unless this is still the latest version. */
  baseVersion?: number;
}

export interface ArtifactWriteResult {
  artifact: ArtifactSummary;
  version: number;
  created: boolean;
}

export type ArtifactListScope = "default" | "chat" | "workstream";

export interface ArtifactReadResult {
  artifact: ArtifactSummary;
  version: ArtifactVersionInfo;
  versions: ArtifactVersionInfo[];
  content: string;
  /** Offset of the returned content within the source. */
  offset: number;
  totalChars: number;
  /** Cursor for the rest, when the source didn't fit. */
  next?: string;
}

/** Delegation chains are short; this only stops a corrupt cycle. */
const MAX_FAMILY_DEPTH = 12;

export class ArtifactService {
  private readonly db: SessionDB;
  private readonly root: string;
  private readonly hooks: ArtifactServiceHooks;

  constructor(db: SessionDB, root: string, hooks: ArtifactServiceHooks) {
    this.db = db;
    this.root = root;
    this.hooks = hooks;
  }

  // ── Scope ──────────────────────────────────────────────────────────

  /** The top of a chat's delegation family (the chat itself when it has no parent). */
  familyRootOf(instanceId: string): string {
    let current = instanceId;
    for (let depth = 0; depth < MAX_FAMILY_DEPTH; depth++) {
      const parent = this.hooks.getChat(current)?.delegation?.parentInstanceId;
      if (!parent) break;
      current = parent;
    }
    return current;
  }

  /** Can this chat add versions to this artifact? */
  canWrite(instanceId: string, artifact: ArtifactSummary): boolean {
    if (artifact.workstreamId) {
      return this.hooks.workstreamOf(instanceId)?.id === artifact.workstreamId;
    }
    return this.familyRootOf(instanceId) === this.familyRootOf(artifact.instanceId);
  }

  /**
   * Artifacts a chat works with: its delegation family's (`chat`), its
   * Workstream's (`workstream`), or both (`default`). Newest first.
   */
  listForChat(instanceId: string, scope: ArtifactListScope = "default"): ArtifactSummary[] {
    const chat = this.hooks.getChat(instanceId);
    if (!chat) return [];
    const accountId = this.hooks.accountIdOf(chat);
    const root = this.familyRootOf(instanceId);
    const workstreamId = this.hooks.workstreamOf(instanceId)?.id;
    const roots = new Map<string, string>();
    const rootOf = (id: string) => {
      let value = roots.get(id);
      if (value === undefined) {
        value = this.familyRootOf(id);
        roots.set(id, value);
      }
      return value;
    };
    return this.db.listArtifacts(accountId).filter((artifact) => {
      const inWorkstream = !!workstreamId && artifact.workstreamId === workstreamId;
      if (scope === "workstream") return inWorkstream;
      const inFamily = rootOf(artifact.instanceId) === root;
      return scope === "chat" ? inFamily : inFamily || inWorkstream;
    });
  }

  /** A Workstream's artifacts, newest first. */
  listForWorkstream(workstream: Pick<Workstream, "id" | "accountId">): ArtifactSummary[] {
    return this.db
      .listArtifacts(workstream.accountId)
      .filter((artifact) => artifact.workstreamId === workstream.id);
  }

  get(id: string): ArtifactSummary | null {
    return isArtifactId(id) ? this.db.getArtifact(id) : null;
  }

  versions(id: string): ArtifactVersionInfo[] {
    return this.db.listArtifactVersions(id);
  }

  /** An artifact as `callerId` sees it: another account's reads as missing. */
  private requireVisible(callerId: string, id: string): ArtifactSummary {
    const caller = this.requireCaller(callerId);
    const artifact = this.get(id);
    if (!artifact || artifact.accountId !== this.hooks.accountIdOf(caller)) {
      throw new McpToolError("artifact_not_found", `No artifact ${id} in this account.`);
    }
    return artifact;
  }

  private requireCaller(callerId: string): InstanceInfo {
    const caller = this.hooks.getChat(callerId);
    if (!caller) throw new McpToolError("caller_not_found", "The calling chat no longer exists.");
    return caller;
  }

  // ── Files ──────────────────────────────────────────────────────────

  private dirOf(id: string): string {
    return join(this.root, id);
  }

  private sourceFile(id: string, n: number, kind: ArtifactKind): string {
    return join(this.dirOf(id), `v${n}.source.${artifactSourceExtension(kind)}`);
  }

  private pageFile(id: string, n: number): string {
    return join(this.dirOf(id), `v${n}.html`);
  }

  /** The rendered page of an HTML version, or null when ids are malformed or it's gone. */
  getPagePath(id: string, n: number): string | null {
    const artifact = this.get(id);
    if (!artifact || artifact.kind !== "html" || !validVersion(artifact, n)) return null;
    const path = this.pageFile(id, n);
    return existsSync(path) ? path : null;
  }

  /** The source of a version as written, or null. */
  getSourcePath(id: string, n: number): string | null {
    const artifact = this.get(id);
    if (!artifact || !validVersion(artifact, n)) return null;
    const path = this.sourceFile(id, n, artifact.kind);
    return existsSync(path) ? path : null;
  }

  // ── Write ──────────────────────────────────────────────────────────

  async write(callerId: string, input: ArtifactWriteInput): Promise<ArtifactWriteResult> {
    const caller = this.requireCaller(callerId);
    const accountId = this.hooks.accountIdOf(caller);
    let existing = input.artifact ? this.requireVisible(callerId, input.artifact.id) : undefined;
    if (existing && !this.canWrite(callerId, existing)) {
      throw new McpToolError(
        "artifact_not_writable",
        existing.workstreamId
          ? "This artifact belongs to a workstream this chat is not in. Read it, and create your own artifact if you need one."
          : "This artifact belongs to another chat. Read it, and create your own artifact if you need one.",
      );
    }
    checkBaseVersion(existing, input.baseVersion);

    if (input.path !== undefined && input.content !== undefined) {
      throw new McpToolError("invalid_request", "Pass either content or path, not both.");
    }
    if (input.path === undefined && input.content === undefined) {
      throw new McpToolError("invalid_request", "Pass content, or path to publish a file.");
    }
    const kind =
      input.kind ??
      existing?.kind ??
      (input.path !== undefined ? artifactKindFromPath(input.path) : undefined);
    if (!kind) {
      throw new McpToolError("invalid_request", "kind is required ('html' or 'markdown').");
    }
    if (existing && kind !== existing.kind) {
      throw new McpToolError(
        "invalid_request",
        `This artifact is ${existing.kind}; its kind can't change. Create a new artifact instead.`,
      );
    }
    const title = (input.title ?? existing?.title)?.slice(0, ARTIFACT_MAX_TITLE_LENGTH);
    if (!title) throw new McpToolError("invalid_request", "title is required.");

    const source =
      input.path !== undefined ? await readSourceFile(input.path) : (input.content ?? "");
    if (!source.trim()) throw new McpToolError("invalid_request", "The content is empty.");
    const bytes = Buffer.byteLength(source, "utf8");
    if (bytes > ARTIFACT_MAX_SOURCE_BYTES) {
      throw new McpToolError(
        "invalid_request",
        `The source is ${Math.ceil(bytes / 1024)} KB; the limit is ${ARTIFACT_MAX_SOURCE_BYTES / 1024} KB. Load large data or images from a URL or local image paths instead.`,
      );
    }
    let page: string | undefined;
    if (kind === "html") {
      try {
        page = injectHtmlRenderBootstrap(await inlineLocalImages(source));
      } catch (error) {
        if (error instanceof HtmlRenderImageError) {
          throw new McpToolError("invalid_request", error.message);
        }
        throw error;
      }
    }

    // Synchronous from here: no other write can land between the version
    // check and the insert. Re-read, since files were read above.
    if (!this.hooks.getChat(callerId)) {
      throw new McpToolError("caller_not_found", "The calling chat no longer exists.");
    }
    if (existing) {
      existing = this.get(existing.id) ?? undefined;
      if (!existing) throw new McpToolError("artifact_not_found", "The artifact was deleted.");
      checkBaseVersion(existing, input.baseVersion);
    }
    const now = Date.now();
    const id = existing?.id ?? randomUUID();
    const n = (existing?.latestVersion ?? 0) + 1;
    const workstreamId = existing ? existing.workstreamId : this.hooks.workstreamOf(callerId)?.id;
    const description =
      input.description === undefined
        ? existing?.description
        : input.description.slice(0, ARTIFACT_MAX_DESCRIPTION_LENGTH) || undefined;
    const model =
      caller.providerStatus?.effectiveModel ?? caller.stats?.model ?? caller.preferredModel;
    const note = input.note?.slice(0, ARTIFACT_MAX_NOTE_LENGTH);

    const files = [this.sourceFile(id, n, kind)];
    mkdirSync(this.dirOf(id), { recursive: true });
    try {
      writeFileSync(files[0]!, source, "utf8");
      if (page !== undefined) {
        files.push(this.pageFile(id, n));
        writeFileSync(files[1]!, page, "utf8");
      }
      this.db.insertArtifactVersion(
        {
          id,
          accountId: existing?.accountId ?? accountId,
          ...(workstreamId ? { workstreamId } : {}),
          instanceId: existing?.instanceId ?? callerId,
          title,
          kind,
          ...(description ? { description } : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        },
        {
          n,
          instanceId: callerId,
          ...(caller.provider ? { provider: caller.provider } : {}),
          ...(model ? { model } : {}),
          ...(note ? { note } : {}),
          ...(input.path !== undefined ? { sourcePath: input.path } : {}),
          bytes,
          createdAt: now,
        },
      );
    } catch (error) {
      for (const file of files) rmSync(file, { force: true });
      throw error;
    }
    const artifact = this.get(id);
    if (!artifact) throw new Error(`Artifact ${id} vanished after write`);
    return { artifact, version: n, created: !existing };
  }

  // ── Read ───────────────────────────────────────────────────────────

  read(
    callerId: string,
    ref: ArtifactRef,
    options: { version?: number; cursor?: string } = {},
  ): ArtifactReadResult {
    const artifact = this.requireVisible(callerId, ref.id);
    const n = options.version ?? ref.version ?? artifact.latestVersion;
    if (!validVersion(artifact, n)) {
      throw new McpToolError(
        "artifact_not_found",
        `Artifact ${artifact.id} has versions 1-${artifact.latestVersion}; there is no version ${n}.`,
      );
    }
    const versions = this.versions(artifact.id);
    const version = versions.find((entry) => entry.n === n);
    let text: string;
    try {
      text = readFileSync(this.sourceFile(artifact.id, n, artifact.kind), "utf8");
    } catch {
      throw new McpToolError("artifact_not_found", `Version ${n} of this artifact is missing.`);
    }
    let offset = 0;
    if (options.cursor !== undefined) {
      const parsed = /^\d{1,10}$/.test(options.cursor) ? Number(options.cursor) : NaN;
      if (!Number.isFinite(parsed) || parsed > text.length) {
        throw new McpToolError("invalid_request", "cursor must be a next from artifact_read.");
      }
      offset = parsed;
    }
    const end = Math.min(text.length, offset + ARTIFACT_READ_PAGE_CHARS);
    return {
      artifact,
      version: version ?? { n, instanceId: artifact.instanceId, bytes: 0, createdAt: 0 },
      versions,
      content: text.slice(offset, end),
      offset,
      totalChars: text.length,
      ...(end < text.length ? { next: String(end) } : {}),
    };
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  /** A chat is being purged: its own chat-scoped artifacts go with it. */
  deleteChatArtifacts(instanceId: string): number {
    const owned = this.db
      .listArtifactsByInstances([instanceId])
      .filter((artifact) => !artifact.workstreamId);
    this.db.deleteArtifacts(owned.map((artifact) => artifact.id));
    for (const artifact of owned) {
      rmSync(this.dirOf(artifact.id), { recursive: true, force: true });
    }
    return owned.length;
  }

  /**
   * A chat joined a Workstream: the chat-scoped artifacts of the chat and
   * its delegated children follow it there.
   */
  followChatIntoWorkstream(instanceIds: string[], workstreamId: string): number {
    return this.db.moveChatArtifactsToWorkstream(instanceIds, workstreamId);
  }

  /** Move a chat-scoped artifact into a Workstream of its account. */
  moveToWorkstream(id: string, workstream: Pick<Workstream, "id" | "accountId">): boolean {
    const artifact = this.get(id);
    if (!artifact || artifact.accountId !== workstream.accountId) return false;
    return this.db.setArtifactWorkstream(id, workstream.id);
  }
}

function validVersion(artifact: ArtifactSummary, n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= artifact.latestVersion;
}

function checkBaseVersion(existing: ArtifactSummary | undefined, baseVersion?: number): void {
  if (baseVersion === undefined) return;
  if (!existing) {
    throw new McpToolError("invalid_request", "baseVersion only applies to an existing artifact.");
  }
  if (existing.latestVersion !== baseVersion) {
    throw new McpToolError(
      "artifact_conflict",
      `Version ${existing.latestVersion} was written after version ${baseVersion}. Read the latest with artifact_read, merge your change, and write again with baseVersion ${existing.latestVersion}.`,
    );
  }
}

/**
 * Snapshot the one file the agent named: a regular text file, read once.
 * Directories, devices and FIFOs are refused (a FIFO would block the read).
 */
async function readSourceFile(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw new McpToolError("invalid_request", "path must be absolute.");
  }
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new McpToolError("invalid_request", `No file at ${path}.`);
  }
  const info = await stat(real).catch(() => undefined);
  if (!info?.isFile()) throw new McpToolError("invalid_request", `${path} is not a file.`);
  if (info.size > ARTIFACT_MAX_SOURCE_BYTES) {
    throw new McpToolError(
      "invalid_request",
      `${path} is ${Math.ceil(info.size / 1024)} KB; the limit is ${ARTIFACT_MAX_SOURCE_BYTES / 1024} KB.`,
    );
  }
  const handle = await open(real, "r");
  let buffer: Buffer;
  try {
    // Read at most the limit + 1 byte, in case the file grew since stat.
    const chunk = Buffer.alloc(ARTIFACT_MAX_SOURCE_BYTES + 1);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    buffer = chunk.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  if (buffer.length > ARTIFACT_MAX_SOURCE_BYTES) {
    throw new McpToolError("invalid_request", `${path} is over the size limit.`);
  }
  if (buffer.includes(0)) throw new McpToolError("invalid_request", `${path} is not a text file.`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new McpToolError("invalid_request", `${path} is not UTF-8 text.`);
  }
}
