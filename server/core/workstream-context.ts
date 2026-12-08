/**
 * What a chat in a directory-linked Workstream is told at session start: where
 * the effort's folder is, and the two files that say what the effort is and
 * where it stands. See `plans/workstreams.md`.
 *
 * The folder belongs to the user. Relay reads it and never writes to it; how
 * progress is recorded there is whatever the folder's own README says.
 */

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { relayArtifactLink, type ArtifactSummary } from "#core/artifacts.js";
import type { ProviderContextBlock, Workstream } from "#core/types.js";
import { findWorkstreamFolderFile } from "#core/workstream-documents.js";
import { listWorkstreamDocumentsForContext } from "#core/workstream-folder.js";

export const WORKSTREAM_BLOCK_KIND = "relay_workstream";

/** Inline caps. Past them the agent gets the head of the file and its path. */
const README_LIMIT = 12_000;
const STATUS_LIMIT = 6_000;
/** Artifacts listed in the block; the rest are a pointer to `artifact_list`. */
const ARTIFACT_LIMIT = 20;
/** Folder documents listed in the block, and the most text that list may take. */
const DOCUMENT_LIMIT = 40;
const DOCUMENT_SECTION_LIMIT = 4_000;

/** True when `path` is a directory that exists right now. */
export function isUsableWorkstreamFolder(path: string | undefined): path is string {
  if (!path) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readHead(path: string, limit: number): { text: string; truncated: boolean } | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    fd = openSync(path, "r");
    // A few spare bytes so a cut never lands inside a multi-byte character.
    const buffer = Buffer.alloc(Math.min(size, limit + 4));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const truncated = size > limit;
    return { text: truncated ? text.slice(0, limit) : text, truncated };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function section(folder: string, file: string | undefined, limit: number): string | undefined {
  if (!file) return undefined;
  const path = join(folder, file);
  const head = readHead(path, limit);
  if (!head || !head.text.trim()) return undefined;
  const note = head.truncated ? `\n\n[Cut off here. The rest is in ${path}]` : "";
  return `### ${file}\n\n${head.text.trim()}${note}`;
}

/** The Workstream's artifacts, newest first, as a list the agent can cite and read. */
function artifactSection(artifacts: ArtifactSummary[]): string | undefined {
  if (artifacts.length === 0) return undefined;
  const lines = artifacts.slice(0, ARTIFACT_LIMIT).map((artifact) => {
    const updated = new Date(artifact.updatedAt).toISOString().slice(0, 10);
    const description = artifact.description ? ` — ${artifact.description}` : "";
    return `- ${artifact.title} (${artifact.kind}, v${artifact.latestVersion}, updated ${updated}): ${relayArtifactLink(artifact.id)}${description}`;
  });
  const more =
    artifacts.length > ARTIFACT_LIMIT
      ? `\n\n${artifacts.length - ARTIFACT_LIMIT} more: artifact_list with scope "workstream".`
      : "";
  return (
    [
      "### Artifacts",
      "",
      "Documents this workstream keeps in Relay. Read one with artifact_read before relying on it; revise it with artifact_write (any chat in the workstream may).",
      "",
      ...lines,
    ].join("\n") + more
  );
}

/**
 * The folder's Markdown and HTML documents as a table of contents (relative
 * paths and titles, newest first), so an agent knows what is there before it
 * looks. Capped by count and by text.
 */
function documentSection(folder: string): string | undefined {
  const { lines, total, truncated } = listWorkstreamDocumentsForContext(folder, DOCUMENT_LIMIT);
  if (lines.length === 0) return undefined;
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > DOCUMENT_SECTION_LIMIT) break;
    kept.push(line);
    length += line.length + 1;
  }
  const more =
    total > kept.length || truncated
      ? "\n\nMore documents are in the folder than are listed here."
      : "";
  return (
    [
      "### Documents in the folder",
      "",
      "Markdown and HTML files in the folder, newest first, relative to it. The user sees these on the workstream's page in Relay.",
      "",
      ...kept,
    ].join("\n") + more
  );
}

/**
 * The bootstrap block for a chat in `workstream`, or undefined when it has
 * neither a usable folder nor artifacts. Read fresh at every session start,
 * so a resumed chat sees the current STATUS and artifact list rather than
 * the ones from when it began.
 */
export function buildWorkstreamContextBlock(
  workstream: Workstream,
  artifacts: ArtifactSummary[] = [],
): ProviderContextBlock | undefined {
  const folder = isUsableWorkstreamFolder(workstream.folderPath)
    ? workstream.folderPath
    : undefined;
  const artifactList = artifactSection(artifacts);
  if (!folder && !artifactList) return undefined;

  let readme: string | undefined;
  let status: string | undefined;
  let documents: string | undefined;
  if (folder) {
    documents = documentSection(folder);
    let names: string[] = [];
    try {
      names = readdirSync(folder);
    } catch {
      // Unreadable folder: the agent still learns where it is.
    }
    readme = section(folder, findWorkstreamFolderFile(names, "readme"), README_LIMIT);
    status = section(folder, findWorkstreamFolderFile(names, "status"), STATUS_LIMIT);
  }

  const intro = [
    `This chat is part of the workstream "${workstream.name}", a long-running effort that spans many chats.`,
    ...(folder
      ? [
          `Its working folder is ${folder}. You can read and write files there; it is outside this chat's project directory and is not part of the repository.`,
          "The folder is the effort's shared memory. Read what you need from it before starting, and follow its README for how it is organised and how progress is recorded.",
          "Update its files when the state of the work changes in a way a later chat would need to know (a decision, a finished milestone, a changed plan) or when the user asks. Do not update them after every turn.",
          readme || status
            ? "Its README and STATUS as of the start of this session follow."
            : "It has no README or STATUS file yet.",
        ]
      : [
          "Artifacts you write with artifact_write belong to the workstream, so its other chats can find them.",
        ]),
  ].join("\n");

  return {
    key: "relay-workstream",
    kind: WORKSTREAM_BLOCK_KIND,
    title: `Workstream: ${workstream.name}`,
    ...(folder ? { source: folder } : {}),
    text: [intro, readme, status, documents, artifactList].filter(Boolean).join("\n\n"),
  };
}
