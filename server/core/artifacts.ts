/**
 * Artifacts: named, versioned documents (HTML pages and Markdown docs) that
 * Relay owns, addressed as `relay://artifact/<id>` (`@<n>` pins a version).
 * Agents on any provider write and read them through Relay's MCP server
 * (`artifact_write`, `artifact_read`, `artifact_list`). See `plans/artifacts.md`.
 *
 * fs-free and shared with the UI (`@shared/artifacts`). Storage, policy and
 * rendering live in `artifact-service.ts`.
 */

export type ArtifactKind = "html" | "markdown";
export const ARTIFACT_KINDS: readonly ArtifactKind[] = ["html", "markdown"];

/** `SystemEventMessage.event` (and `session_events.event`) for a version a chat wrote. */
export const ARTIFACT_EVENT = "artifact";

export const ARTIFACT_MAX_TITLE_LENGTH = 200;
export const ARTIFACT_MAX_DESCRIPTION_LENGTH = 300;
export const ARTIFACT_MAX_NOTE_LENGTH = 500;
/** The source as written. A rendered HTML page may be larger (inlined images). */
export const ARTIFACT_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
/** Characters of source one `artifact_read` returns; `next` continues. */
export const ARTIFACT_READ_PAGE_CHARS = 60_000;

/** Where an artifact belongs: a Workstream, or the chat (and its delegation family) that made it. */
export type ArtifactScope = "chat" | "workstream";

export interface ArtifactSummary {
  id: string;
  accountId: string;
  /** Set when the artifact belongs to a Workstream; otherwise it belongs to its chat. */
  workstreamId?: string;
  /** The chat that created it. */
  instanceId: string;
  title: string;
  kind: ArtifactKind;
  description?: string;
  latestVersion: number;
  createdAt: number;
  updatedAt: number;
  /** The chat that wrote the latest version. */
  updatedBy?: string;
}

export interface ArtifactVersionInfo {
  n: number;
  /** The chat that wrote it. */
  instanceId: string;
  provider?: string;
  model?: string;
  note?: string;
  /** The file it was published from, when published by path. */
  sourcePath?: string;
  /** Size of the source. */
  bytes: number;
  createdAt: number;
}

/** What an `artifact` system event carries; the content lives in the artifact store. */
export interface ArtifactEventReference {
  artifactId: string;
  version: number;
  title: string;
  kind: ArtifactKind;
  note?: string;
  /** True for the write that created the artifact. */
  created?: boolean;
}

const ARTIFACT_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ARTIFACT_LINK_PREFIX = "relay://artifact/";

export function isArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_PATTERN.test(value);
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
  return value === "html" || value === "markdown";
}

/** The link agents and chat markdown use; without a version it means the latest. */
export function relayArtifactLink(artifactId: string, version?: number): string {
  return `${ARTIFACT_LINK_PREFIX}${artifactId}${version ? `@${version}` : ""}`;
}

export interface ArtifactRef {
  id: string;
  version?: number;
}

/**
 * Accepts `relay://artifact/<id>`, `relay://artifact/<id>@<n>`, or a bare id
 * (optionally `@<n>`). Returns null for anything else.
 */
export function parseArtifactReference(value: string): ArtifactRef | null {
  let rest = value.trim().replace(/^<|>$/g, "");
  if (rest.startsWith(ARTIFACT_LINK_PREFIX)) rest = rest.slice(ARTIFACT_LINK_PREFIX.length);
  const match = /^([a-f0-9-]{36})(?:@(\d{1,9}))?\/?$/i.exec(rest);
  if (!match || !isArtifactId(match[1]!.toLowerCase())) return null;
  const version = match[2] ? Number(match[2]) : undefined;
  if (version !== undefined && version < 1) return null;
  return { id: match[1]!.toLowerCase(), ...(version ? { version } : {}) };
}

/** A bare artifact link inside prose. */
const ARTIFACT_LINK_RE =
  /relay:\/\/artifact\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?:@\d{1,9})?/g;

export type ArtifactLinkSegment =
  | { kind: "text"; text: string }
  | { kind: "artifact"; href: string };

/** Split prose into text and bare artifact links, in order. */
export function splitArtifactLinks(text: string): ArtifactLinkSegment[] {
  const segments: ArtifactLinkSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(ARTIFACT_LINK_RE)) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ kind: "text", text: text.slice(last, start) });
    segments.push({ kind: "artifact", href: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

/** The chat link in an artifact href, or null for any other href. */
export function parseArtifactLinkHref(href: string): ArtifactRef | null {
  return href.startsWith(ARTIFACT_LINK_PREFIX) ? parseArtifactReference(href) : null;
}

/** Reads a reference from a system event payload; anything malformed is dropped. */
export function readArtifactEventReference(payload: unknown): ArtifactEventReference | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { artifactId, version, title, kind, note, created } = payload as Record<string, unknown>;
  if (!isArtifactId(artifactId) || !isArtifactKind(kind)) return undefined;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
  return {
    artifactId,
    version,
    kind,
    title:
      (typeof title === "string" ? title.trim().slice(0, ARTIFACT_MAX_TITLE_LENGTH) : "") ||
      "Artifact",
    ...(typeof note === "string" && note.trim()
      ? { note: note.trim().slice(0, ARTIFACT_MAX_NOTE_LENGTH) }
      : {}),
    ...(created === true ? { created: true } : {}),
  };
}

/** Infer a kind from a file name: `.html`/`.htm` or `.md`/`.markdown`. */
export function artifactKindFromPath(path: string): ArtifactKind | undefined {
  const lower = path.toLowerCase();
  if (/\.(?:html?|xhtml)$/.test(lower)) return "html";
  if (/\.(?:md|markdown|mdx)$/.test(lower)) return "markdown";
  return undefined;
}

export function artifactSourceExtension(kind: ArtifactKind): string {
  return kind === "html" ? "html" : "md";
}

// ── URLs (same-origin, cookie-authenticated) ────────────────────────

export function artifactApiUrl(artifactId: string): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}`;
}

/** The rendered HTML page, served sandboxed. */
export function artifactPageUrl(artifactId: string, version: number): string {
  return `${artifactApiUrl(artifactId)}/versions/${version}/page`;
}

/** The source as written (plain text; `?download=1` to save it). */
export function artifactSourceUrl(artifactId: string, version: number, download = false): string {
  return `${artifactApiUrl(artifactId)}/versions/${version}/source${download ? "?download=1" : ""}`;
}

// ── Agent guidance ──────────────────────────────────────────────────

export const ARTIFACT_WRITE_TOOL_DESCRIPTION = [
  "Create or revise an artifact: a named, versioned HTML page or Markdown document that Relay keeps, so the user and other chats (any provider) can find, read and revise it. Use it for durable output (a report, dashboard, design doc, mockup); use html_render for something shown once.",
  "Prefer path: keep the source in a file you edit with your own tools and publish it; Relay snapshots the file. content sends it inline instead.",
  "Omit artifact to create one; pass its link to add a version. Pass baseVersion (the version you read) to refuse the write if someone else wrote a newer one.",
  "HTML pages follow html_render's rules (self-contained, theme CSS variables, local images by absolute path are embedded) but are shown in a scrolling viewer, so any height works.",
  "Cite the returned link (relay://artifact/<id>) in your reply; Relay shows it as a chip.",
].join(" ");

export const ARTIFACT_READ_TOOL_DESCRIPTION =
  "Read an artifact (relay://artifact/<id>, optionally @<n> for a version): its metadata, version history, and the source as written. Long sources are paged: pass the returned next as cursor.";

export const ARTIFACT_LIST_TOOL_DESCRIPTION =
  "List artifacts you can revise: by default your chat's, its delegation family's and its workstream's. scope 'chat' or 'workstream' narrows it.";
