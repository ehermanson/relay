/**
 * Reading a Workstream's linked folder for the Workstream page: which of its
 * files are documents (Markdown, HTML), and serving one of them. Read-only by
 * construction: nothing here opens a file for writing, creates or moves one.
 *
 * Security is load-bearing: a requested path is resolved with `realpath` and
 * refused unless it lands inside the folder's own real path (no `..`, no
 * symlink escapes), is a regular file and is a document.
 */

import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ArtifactKind } from "#core/artifacts.js";
import {
  WORKSTREAM_DOCUMENT_MAX_BYTES,
  WORKSTREAM_DOCUMENT_MAX_DEPTH,
  WORKSTREAM_DOCUMENT_MAX_FILES,
  WORKSTREAM_FOLDER_MAX_ENTRIES,
  extractWorkstreamDocumentMeta,
  findWorkstreamFolderFile,
  workstreamDocumentKind,
  type WorkstreamDocument,
  type WorkstreamDocumentsResponse,
  type WorkstreamFolderEntry,
} from "#core/workstream-documents.js";

/** Bytes read from each document for its title and description. */
const META_HEAD_BYTES = 16 * 1024;
/** Top-level "other" entries reported. */
const OTHERS_LIMIT = 50;

/** Directories never entered: hidden ones and dependency trees. */
function isSkippedName(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

function readHead(path: string, limit: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(limit);
    const read = readSync(fd, buffer, 0, limit, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function realFolderOf(folder: string): string | undefined {
  try {
    const real = realpathSync(folder);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function describe(realPath: string, relPath: string, kind: ArtifactKind): WorkstreamDocument {
  const info = lstatSync(realPath);
  const meta = extractWorkstreamDocumentMeta(
    readHead(realPath, META_HEAD_BYTES),
    kind,
    basename(relPath),
  );
  return {
    path: relPath,
    kind,
    ...meta,
    mtime: info.mtimeMs,
    size: info.size,
    ...(info.size > WORKSTREAM_DOCUMENT_MAX_BYTES ? { tooLarge: true } : {}),
  };
}

const EMPTY_RESPONSE = (folderPath: string | null): WorkstreamDocumentsResponse => ({
  folderPath,
  documents: [],
  truncated: false,
  others: [],
});

/**
 * The folder's documents, newest first, plus its overview file and a summary
 * of the top-level entries that aren't documents. Bounded by depth, documents
 * listed and entries visited; symlinks are never followed.
 */
export function scanWorkstreamFolder(folder: string | undefined): WorkstreamDocumentsResponse {
  if (!folder) return EMPTY_RESPONSE(null);
  const root = realFolderOf(folder);
  if (!root) return { ...EMPTY_RESPONSE(folder), folderMissing: true };

  const documents: WorkstreamDocument[] = [];
  let truncated = false;
  let visited = 0;
  // Per top-level directory: files seen and whether any was a document.
  const topLevel = new Map<string, { files: number; docs: number; capped: boolean }>();
  const topFiles: string[] = [];
  let topNames: string[] = [];

  const walk = (dir: string, rel: string, depth: number, top: string | undefined) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    if (depth === 0) topNames = entries.map((entry) => entry.name);
    for (const entry of entries) {
      if (isSkippedName(entry.name)) continue;
      if (visited >= WORKSTREAM_FOLDER_MAX_ENTRIES) {
        truncated = true;
        if (top) topLevel.get(top)!.capped = true;
        return;
      }
      visited++;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childPath = join(dir, entry.name);
      // Symlinks (to files or directories) are never followed or listed.
      if (entry.isDirectory()) {
        const owner = top ?? entry.name;
        if (!top) topLevel.set(entry.name, { files: 0, docs: 0, capped: false });
        if (depth + 1 >= WORKSTREAM_DOCUMENT_MAX_DEPTH) {
          truncated = true;
          topLevel.get(owner)!.capped = true;
          continue;
        }
        walk(childPath, childRel, depth + 1, owner);
        continue;
      }
      if (!entry.isFile()) continue;
      if (top) topLevel.get(top)!.files++;
      else topFiles.push(entry.name);
      const kind = workstreamDocumentKind(entry.name);
      if (!kind) continue;
      if (documents.length >= WORKSTREAM_DOCUMENT_MAX_FILES) {
        truncated = true;
        continue;
      }
      try {
        documents.push(describe(childPath, childRel, kind));
        if (top) topLevel.get(top)!.docs++;
      } catch {
        // Vanished between readdir and stat: not listed.
      }
    }
  };
  walk(root, "", 0, undefined);

  documents.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));

  // The same STATUS-then-README lookup as the agent context block.
  const overviewName =
    findWorkstreamFolderFile(topNames, "status") ?? findWorkstreamFolderFile(topNames, "readme");
  let overview: WorkstreamDocument | undefined;
  if (overviewName) {
    overview = documents.find((doc) => doc.path === overviewName);
    if (!overview) {
      try {
        const path = join(root, overviewName);
        if (lstatSync(path).isFile()) {
          overview = describe(path, overviewName, "markdown");
          // An extensionless STATUS is still a card.
          documents.push(overview);
          documents.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
        }
      } catch {
        // Not a regular file: no overview.
      }
    }
  }

  const others: WorkstreamFolderEntry[] = [];
  for (const [name, counts] of topLevel) {
    if (counts.docs > 0) continue;
    others.push({
      name,
      kind: "directory",
      files: counts.files,
      ...(counts.capped ? { filesCapped: true } : {}),
    });
  }
  for (const name of topFiles) {
    if (workstreamDocumentKind(name) || name === overviewName) continue;
    others.push({ name, kind: "file" });
  }

  return {
    folderPath: folder,
    documents,
    truncated,
    ...(overview ? { overview } : {}),
    others: others.slice(0, OTHERS_LIMIT),
  };
}

export interface ResolvedWorkstreamDocument {
  realPath: string;
  kind: ArtifactKind;
  size: number;
  mtime: number;
}

/**
 * Resolve `relPath` inside `folder` to a document Relay may serve, or null.
 * Refuses absolute paths, anything whose real path leaves the folder's real
 * path, hidden or `node_modules` segments, non-regular files and non-documents.
 * The top-level STATUS/README overview file is served as Markdown whatever
 * its extension (it may be `STATUS` or `status.txt`).
 */
export function resolveWorkstreamDocument(
  folder: string | undefined,
  relPath: unknown,
): ResolvedWorkstreamDocument | null {
  if (!folder || typeof relPath !== "string" || !relPath || relPath.length > 1024) return null;
  if (relPath.includes("\0") || isAbsolute(relPath)) return null;
  const root = realFolderOf(folder);
  if (!root) return null;
  const segments = relPath.split(/[\\/]+/);
  if (segments.some((segment) => !segment || segment === ".." || isSkippedName(segment))) {
    return null;
  }

  let real: string;
  try {
    real = realpathSync(join(root, ...segments));
  } catch {
    return null;
  }
  if (!real.startsWith(root + sep)) return null;
  const realRel = relative(root, real);
  if (realRel.split(sep).some((segment) => segment === ".." || isSkippedName(segment))) {
    return null;
  }

  let info;
  try {
    info = lstatSync(real);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;

  let kind = workstreamDocumentKind(real);
  if (!kind && dirname(real) === root) {
    const name = basename(real);
    const names = [name];
    if (findWorkstreamFolderFile(names, "status") || findWorkstreamFolderFile(names, "readme")) {
      kind = "markdown";
    }
  }
  if (!kind) return null;
  return { realPath: real, kind, size: info.size, mtime: info.mtimeMs };
}

/** Documents for the agent context block: relative paths and titles, newest first. */
export function listWorkstreamDocumentsForContext(
  folder: string,
  limit: number,
): { lines: string[]; total: number; truncated: boolean } {
  const scan = scanWorkstreamFolder(folder);
  const lines = scan.documents.slice(0, limit).map((doc) => {
    const stem = basename(doc.path).replace(/\.[^.]+$/, "");
    return doc.title && doc.title !== stem ? `- ${doc.path} — ${doc.title}` : `- ${doc.path}`;
  });
  return { lines, total: scan.documents.length, truncated: scan.truncated };
}
