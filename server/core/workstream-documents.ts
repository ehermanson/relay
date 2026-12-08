/**
 * A Workstream's folder documents: the Markdown and HTML files in its linked
 * directory, shown in Relay beside its artifacts (the Workstream page). Relay
 * is a read-only window onto them: no copy, no versions, never a write.
 *
 * Pure and fs-free, shared with the UI as `@shared/workstream-documents`. The
 * scan and the path checks live in `workstream-folder.ts`.
 */

import type { ArtifactKind } from "#core/artifacts.js";

/** Only these are documents. Everything else in the folder is left alone. */
export const WORKSTREAM_DOCUMENT_EXTENSIONS = [".md", ".markdown", ".html", ".htm"] as const;

/** Listing caps. The scan reports `truncated` when one of them cut it short. */
export const WORKSTREAM_DOCUMENT_MAX_DEPTH = 4;
export const WORKSTREAM_DOCUMENT_MAX_FILES = 200;
/** Directory entries visited in one scan, documents or not. */
export const WORKSTREAM_FOLDER_MAX_ENTRIES = 5_000;
/** Larger files are listed but not served. */
export const WORKSTREAM_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

const TITLE_LIMIT = 120;
const DESCRIPTION_LIMIT = 180;

export interface WorkstreamDocument {
  /** Path relative to the folder, `/`-separated. */
  path: string;
  kind: ArtifactKind;
  title: string;
  description?: string;
  mtime: number;
  size: number;
  /** Over `WORKSTREAM_DOCUMENT_MAX_BYTES`: listed, never served. */
  tooLarge?: boolean;
}

/** A top-level entry of the folder that isn't a document (scripts, skills, apps…). */
export interface WorkstreamFolderEntry {
  name: string;
  kind: "directory" | "file";
  /** Regular files under a directory (capped; `filesCapped` when the count stopped early). */
  files?: number;
  filesCapped?: boolean;
}

export interface WorkstreamDocumentsResponse {
  /** The linked folder, or null when the Workstream has none (or it is gone). */
  folderPath: string | null;
  /** Set when a folder is linked but can't be read right now. */
  folderMissing?: boolean;
  documents: WorkstreamDocument[];
  /** A cap (depth, file count, entries visited) cut the listing short. */
  truncated: boolean;
  /** The STATUS file, else README (same lookup as the agent context block). */
  overview?: WorkstreamDocument;
  /** Top-level entries not shown as documents, for the "Also in the folder" line. */
  others: WorkstreamFolderEntry[];
}

/** The document kind of a file name, or undefined when it isn't a document. */
export function workstreamDocumentKind(path: string): ArtifactKind | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  return undefined;
}

/**
 * The STATUS/README lookup shared by the agent context block and the page:
 * `status.md`, `status`, `status.markdown`, `status.txt`, any case.
 */
export function findWorkstreamFolderFile(
  names: readonly string[],
  stem: "readme" | "status",
): string | undefined {
  const wanted = [`${stem}.md`, stem, `${stem}.markdown`, `${stem}.txt`];
  for (const candidate of wanted) {
    const match = names.find((name) => name.toLowerCase() === candidate);
    if (match) return match;
  }
  return undefined;
}

// ── Titles and descriptions ─────────────────────────────────────────

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  const cut = flat.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** Inline Markdown down to its words: links keep their text, markers go. */
function plainMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_](\S(?:.*?\S)?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim();
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : match;
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function plainHtml(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]+>/g, " "));
}

function fileStem(fileName: string): string {
  const base = fileName.split("/").pop() ?? fileName;
  return base.replace(/\.(?:md|markdown|html?|txt)$/i, "") || base;
}

function markdownMeta(text: string): { title?: string; description?: string } {
  let body = text.replace(/^﻿/, "");
  let title: string | undefined;
  let description: string | undefined;
  // YAML front matter: its title/description win.
  const front = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n/.exec(body);
  if (front) {
    const field = (name: string) => {
      const match = new RegExp(`^${name}:\\s*(.+)$`, "mi").exec(front[1]);
      return match ? match[1].trim().replace(/^(["'])(.*)\1$/, "$2") : undefined;
    };
    title = field("title");
    description = field("description");
    body = body.slice(front[0].length);
  }

  const lines = body.split(/\r?\n/);
  let inFence = false;
  let paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      if (paragraph.length) break;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      if (paragraph.length) break;
      if (!title) title = plainMarkdown(heading[1]);
      continue;
    }
    if (!trimmed) {
      if (paragraph.length) break;
      continue;
    }
    // Setext underline, rules, tables, HTML, lists and quotes aren't a lead paragraph.
    if (/^(=+|-+|\*{3,}|_{3,})$/.test(trimmed) || /^[|<]/.test(trimmed)) {
      if (paragraph.length) break;
      continue;
    }
    if (/^([-*+]|\d+[.)])\s/.test(trimmed) || trimmed.startsWith(">")) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(trimmed);
  }
  if (!description && paragraph.length) description = plainMarkdown(paragraph.join(" "));
  return { title, description };
}

function htmlMeta(text: string): { title?: string; description?: string } {
  // Scripts and styles never hold the title or a paragraph.
  const markup = text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(markup);
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(markup);
  const metaTag =
    /<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i.exec(markup)?.[0] ??
    /<meta\b[^>]*property\s*=\s*["']og:description["'][^>]*>/i.exec(markup)?.[0];
  const metaContent = metaTag ? /content\s*=\s*(["'])([\s\S]*?)\1/i.exec(metaTag)?.[2] : undefined;
  const firstParagraph = /<p\b[^>]*>([\s\S]*?)<\/p\s*>/i.exec(markup);
  return {
    title: plainHtml(titleTag?.[1] ?? h1?.[1] ?? "").trim() || undefined,
    description:
      (metaContent ? decodeEntities(metaContent) : undefined) ??
      (firstParagraph ? plainHtml(firstParagraph[1]) : undefined),
  };
}

/**
 * A document's title (front matter / first heading, `<title>` / `<h1>`, else
 * the file name) and a one-line description (front matter / first paragraph,
 * meta description / first `<p>`). `text` may be just the head of the file.
 */
export function extractWorkstreamDocumentMeta(
  text: string,
  kind: ArtifactKind,
  fileName: string,
): { title: string; description?: string } {
  const meta = kind === "html" ? htmlMeta(text) : markdownMeta(text);
  const title = clip(meta.title || fileStem(fileName), TITLE_LIMIT) || fileStem(fileName);
  const description = meta.description ? clip(meta.description, DESCRIPTION_LIMIT) : undefined;
  return { title, ...(description ? { description } : {}) };
}

// ── URLs (same-origin, cookie-authenticated) ────────────────────────

export function workstreamDocumentsUrl(workstreamId: string): string {
  return `/api/workstreams/${encodeURIComponent(workstreamId)}/documents`;
}

/** One document: Markdown as plain text, HTML as a sandboxed page. */
export function workstreamDocumentFileUrl(workstreamId: string, path: string): string {
  return `${workstreamDocumentsUrl(workstreamId)}/file?path=${encodeURIComponent(path)}`;
}

/** The folder part of a document path (`tickets/`), or "" at the top. */
export function workstreamDocumentDirectory(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : `${path.slice(0, at)}/`;
}
