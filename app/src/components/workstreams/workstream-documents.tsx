/**
 * The Workstream page's documents: the STATUS (else README) lead, one grid of
 * Relay-stored artifacts and folder files, and the line naming what else the
 * folder holds. Folder files are read live from the user's directory; Relay
 * never writes to it.
 */

import { useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import type { ArtifactSummary } from "@shared/artifacts";
import { workstreamDocumentDirectory, type WorkstreamDocument } from "@shared/workstream-documents";
import type { Workstream } from "@shared/types";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { MarkdownContent } from "@/components/chat/markdown-content";
import { workstreamDocumentTextQueryOptions } from "@/hooks/use-workstream-documents";
import { formatTimeAgo } from "@/lib/utils";
import { summarizeFolderOthers, type WorkstreamPageDocument } from "@/lib/workstreams";
import type { WorkstreamFolderEntry } from "@shared/workstream-documents";
import { useWorkstreamUiStore } from "@/stores/workstream-ui-store";

export type OpenWorkstreamDocument = (
  target: { kind: "folder"; path: string } | { kind: "artifact"; id: string },
) => void;

const SECTION_HEADING = "text-[0.6875rem] font-semibold uppercase tracking-wider text-muted";

/** A file's name as the folder spells it (`STATUS.md`). */
function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

export function WorkstreamOverviewLead({
  workstream,
  overview,
  onOpen,
}: {
  workstream: Workstream;
  overview: WorkstreamDocument;
  onOpen: OpenWorkstreamDocument;
}) {
  const { data: text, isError } = useQuery(
    workstreamDocumentTextQueryOptions(workstream.id, overview.path),
  );
  const open = () => onOpen({ kind: "folder", path: overview.path });
  return (
    <section
      role="button"
      tabIndex={0}
      aria-label={`Open ${fileName(overview.path)}`}
      onClick={(event) => {
        // Links inside the document keep working.
        if ((event.target as HTMLElement).closest("a")) return;
        open();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      }}
      className="group relative cursor-pointer rounded-xl border border-border/70 bg-surface-raised px-5 pb-4 pt-3 shadow-(--shadow-surface) transition-colors hover:border-border max-[768px]:px-4"
    >
      <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted">
        <span className="font-medium text-text">{fileName(overview.path)}</span>
        <span className="text-muted/50">·</span>
        <span>Folder</span>
        <span className="text-muted/50">·</span>
        <span>updated {formatTimeAgo(overview.mtime)}</span>
        <span className="ml-auto shrink-0 text-accent opacity-0 transition-opacity group-hover:opacity-100 max-[768px]:opacity-100">
          Open
        </span>
      </div>
      {/* Clipped: the full document is one click away. */}
      <div className="relative max-h-72 overflow-hidden max-[768px]:max-h-56">
        {text !== undefined ? (
          <MarkdownContent text={text} />
        ) : isError ? (
          <p className="py-2 text-[0.8125rem] text-muted">Couldn't read this file.</p>
        ) : (
          <div className="h-24" />
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface-raised to-transparent"
        />
      </div>
    </section>
  );
}

/** Shown in place of the lead when there is no folder, or no STATUS/README in it. */
export function WorkstreamOverviewHint({ workstream }: { workstream: Workstream }) {
  const openDialog = useWorkstreamUiStore((s) => s.openDialog);
  if (workstream.folderPath) {
    return (
      <p className="text-[0.8125rem] text-muted">
        Add a STATUS.md or README.md to the folder and it shows here as the overview.
      </p>
    );
  }
  return (
    <p className="text-[0.8125rem] text-muted">
      <button
        type="button"
        onClick={() => openDialog({ kind: "folder", workstream })}
        className="text-accent hover:underline max-[768px]:min-h-10"
      >
        Link a folder
      </button>{" "}
      to add an overview: its STATUS file shows here, and its Markdown and HTML files show as
      documents.
    </p>
  );
}

function SourceTag({ children }: { children: React.ReactNode }) {
  return (
    <span className="shrink-0 rounded bg-surface-hover px-1.5 py-px text-[0.625rem] font-medium text-muted">
      {children}
    </span>
  );
}

function DocumentCard({
  item,
  chatName,
  onOpen,
}: {
  item: WorkstreamPageDocument;
  chatName: (instanceId: string | undefined) => string | undefined;
  onOpen: OpenWorkstreamDocument;
}) {
  let kind: ArtifactSummary["kind"];
  let title: string;
  let description: string | undefined;
  let who: string | undefined;
  let tag: string;
  if (item.source === "artifact") {
    const { artifact } = item;
    kind = artifact.kind;
    title = artifact.title;
    description = artifact.description;
    who = chatName(artifact.updatedBy ?? artifact.instanceId);
    tag = `Artifact · v${artifact.latestVersion}`;
  } else {
    const { document } = item;
    kind = document.kind;
    title = document.title;
    description = document.description;
    const dir = workstreamDocumentDirectory(document.path);
    tag = dir ? `Folder · ${dir}` : "Folder";
  }
  return (
    <button
      type="button"
      onClick={() =>
        onOpen(
          item.source === "artifact"
            ? { kind: "artifact", id: item.artifact.id }
            : { kind: "folder", path: item.document.path },
        )
      }
      title={item.source === "folder" ? item.document.path : title}
      className="flex min-h-[6.5rem] min-w-0 flex-col gap-1.5 rounded-xl border border-border/70 bg-surface-raised p-3 text-left shadow-(--shadow-surface) transition-colors hover:border-border hover:bg-surface-hover"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-dim text-accent">
          <ArtifactKindIcon kind={kind} size={13} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-text-bright">
          {title}
        </span>
      </span>
      <span className="line-clamp-2 min-h-[2lh] text-[0.75rem] leading-snug text-muted">
        {description ?? (item.source === "folder" ? item.document.path : "")}
      </span>
      <span className="mt-auto flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted">
        <span className="min-w-0 flex-1 truncate">
          {who ? `${who} · ` : ""}
          {formatTimeAgo(item.updatedAt)}
        </span>
        <SourceTag>{tag}</SourceTag>
      </span>
    </button>
  );
}

export function WorkstreamDocumentGrid({
  items,
  chatName,
  onOpen,
  truncated,
  others,
  folderLinked,
}: {
  items: WorkstreamPageDocument[];
  chatName: (instanceId: string | undefined) => string | undefined;
  onOpen: OpenWorkstreamDocument;
  truncated: boolean;
  others: WorkstreamFolderEntry[];
  folderLinked: boolean;
}) {
  const summary = summarizeFolderOthers(others);
  return (
    <section>
      <h2 className={`${SECTION_HEADING} mb-2`}>
        Documents and artifacts
        {items.length > 0 && (
          <span className="ml-1.5 font-normal normal-case tracking-normal text-muted/60">
            {items.length}
          </span>
        )}
      </h2>
      {items.length === 0 ? (
        <p className="text-[0.8125rem] text-muted">
          {folderLinked
            ? "No Markdown or HTML files in the folder yet, and no artifacts."
            : "No artifacts yet. Ask an agent in one of these chats to keep a report or doc as an artifact."}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((item) => (
            <DocumentCard key={item.key} item={item} chatName={chatName} onOpen={onOpen} />
          ))}
        </div>
      )}
      {folderLinked && (summary.items.length > 0 || truncated) && (
        <p className="mt-2.5 flex flex-wrap items-baseline gap-x-1 text-[0.75rem] leading-relaxed text-muted">
          <FolderOpen size={12} className="shrink-0 translate-y-0.5 text-muted/70" />
          {summary.items.length > 0 && (
            <>
              <span>Also in the folder, not shown as documents:</span>
              {summary.items.map((entry, index) => (
                <span key={entry.name}>
                  <code className="rounded bg-surface-hover px-1 font-mono text-[0.6875rem] text-text">
                    {entry.name}
                  </code>
                  {entry.detail ? ` (${entry.detail})` : ""}
                  {index < summary.items.length - 1 || summary.more > 0 ? "," : "."}
                </span>
              ))}
              {summary.more > 0 && <span>and {summary.more} more.</span>}
            </>
          )}
          {truncated && (
            <span>Part of the folder wasn't scanned (too deep or too many files).</span>
          )}
        </p>
      )}
    </section>
  );
}
