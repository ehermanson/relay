/**
 * A Workstream's page: everything in it in one view. Its overview (the linked
 * folder's STATUS, else README), its documents (Relay-stored artifacts and
 * the folder's Markdown and HTML files, read live and never written) and its
 * chats. A document opens full-panel in place, kept in the URL (`?doc=` for a
 * folder file, `?artifact=&v=` for an artifact) so back and links work.
 *
 * Workstreams are account-scoped and span Projects, so the page lives at
 * `/workstreams/:id`, not under `/projects/`.
 */

import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { ChevronLeft, MoreHorizontal, Plus } from "lucide-react";
import type { Workstream } from "@shared/types";
import { ArtifactViewer } from "@/components/artifacts/artifact-viewer";
import { NewChatMenu } from "@/components/layout/new-chat-menu";
import { SidebarToggle, ViewHeader } from "@/components/ui/view-header";
import { Spinner } from "@/components/ui/spinner";
import { WorkstreamChats } from "@/components/workstreams/workstream-chats";
import { WorkstreamFolderDocumentView } from "@/components/workstreams/workstream-document-view";
import {
  WorkstreamDocumentGrid,
  WorkstreamOverviewHint,
  WorkstreamOverviewLead,
  type OpenWorkstreamDocument,
} from "@/components/workstreams/workstream-documents";
import { WorkstreamActionsMenu } from "@/components/workstreams/workstreams-section";
import { workstreamArtifactsQueryOptions } from "@/hooks/use-artifacts";
import { useInboxNavigationModel } from "@/hooks/use-inbox-navigation-model";
import { workstreamDocumentsQueryOptions } from "@/hooks/use-workstream-documents";
import { useWorkstreams } from "@/hooks/use-workstreams";
import type { InboxProjectOption } from "@/lib/inbox";
import {
  buildWorkstreamPageChats,
  getWorkstreamAccent,
  mergeWorkstreamDocuments,
  type WorkstreamPageChats,
} from "@/lib/workstreams";
import type { WorkstreamRouteSearch } from "@/routes/_app/workstreams/-search";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function WorkstreamPage() {
  const { workstreamId } = useParams({ strict: false }) as { workstreamId: string };
  const search = useSearch({ strict: false }) as WorkstreamRouteSearch;
  const navigate = useNavigate();
  const { byId, members, loaded } = useWorkstreams();
  const workstream = byId.get(workstreamId);

  const setSearch = useCallback(
    (next: WorkstreamRouteSearch) =>
      void navigate({
        to: "/workstreams/$workstreamId",
        params: { workstreamId },
        search: next,
      }),
    [navigate, workstreamId],
  );

  if (!workstream) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ViewHeader>
          <SidebarToggle />
          <span className="text-[0.875rem] font-medium text-text-bright">Workstream</span>
        </ViewHeader>
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[0.8125rem] text-muted">
          {loaded ? (
            <p>This workstream was deleted, or belongs to another account.</p>
          ) : (
            <Spinner size={16} />
          )}
        </div>
      </div>
    );
  }

  return (
    <WorkstreamPageBody
      workstream={workstream}
      members={members}
      search={search}
      setSearch={setSearch}
    />
  );
}

function WorkstreamPageBody({
  workstream,
  members,
  search,
  setSearch,
}: {
  workstream: Workstream;
  members: Readonly<Record<string, string>>;
  search: WorkstreamRouteSearch;
  setSearch: (next: WorkstreamRouteSearch) => void;
}) {
  const { allEntries, projectOptions, createNewChat } = useInboxNavigationModel(null);
  const { data: folder } = useQuery(workstreamDocumentsQueryOptions(workstream.id));
  const { data: artifacts = [] } = useQuery(workstreamArtifactsQueryOptions(workstream.id));

  const chats = useMemo(
    () => buildWorkstreamPageChats(workstream.id, members, allEntries),
    [workstream.id, members, allEntries],
  );
  const documents = useMemo(
    () => mergeWorkstreamDocuments(artifacts, folder?.documents ?? []),
    [artifacts, folder?.documents],
  );
  const chatNames = useMemo(
    () => new Map(allEntries.map((entry) => [entry.instance.id, entry.instance.name])),
    [allEntries],
  );
  const chatName = useCallback(
    (id: string | undefined) => (id ? chatNames.get(id) : undefined),
    [chatNames],
  );

  // Projects this Workstream's chats already use come first in New chat.
  const newChatOptions = useMemo(() => {
    const uses = new Map<string, number>();
    for (const entry of [...chats.active, ...chats.done]) {
      uses.set(entry.dir, (uses.get(entry.dir) ?? 0) + 1);
    }
    return [...projectOptions].sort((a, b) => (uses.get(b.dir) ?? 0) - (uses.get(a.dir) ?? 0));
  }, [projectOptions, chats]);

  const open: OpenWorkstreamDocument = (target) =>
    setSearch(target.kind === "folder" ? { doc: target.path } : { artifact: target.id });
  const back = () => setSearch({});

  const docOpen = !!(search.doc || search.artifact);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkstreamHeader
        workstream={workstream}
        projectOptions={newChatOptions}
        onCreate={(dir) => createNewChat(dir, { workstreamId: workstream.id })}
        onBack={docOpen ? back : undefined}
      />
      {search.artifact ? (
        <div className="min-h-0 flex-1">
          <ArtifactViewer
            artifact={{ id: search.artifact, ...(search.v ? { version: search.v } : {}) }}
            onSelectVersion={(version) =>
              setSearch({ artifact: search.artifact, ...(version ? { v: version } : {}) })
            }
          />
        </div>
      ) : search.doc ? (
        <div className="min-h-0 flex-1">
          <WorkstreamFolderDocumentView
            workstreamId={workstream.id}
            path={search.doc}
            document={folder?.documents.find((doc) => doc.path === search.doc)}
            folderPath={folder?.folderPath}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-5xl flex-col gap-6 px-6 pb-10 pt-4 max-[768px]:gap-5 max-[768px]:px-3 max-[768px]:pt-3">
            <WorkstreamMeta
              chats={chats}
              documentCount={documents.length}
              folderPath={folder?.folderPath ?? workstream.folderPath}
              folderMissing={folder?.folderMissing}
            />
            {folder?.overview ? (
              <WorkstreamOverviewLead
                workstream={workstream}
                overview={folder.overview}
                onOpen={open}
              />
            ) : (
              folder && <WorkstreamOverviewHint workstream={workstream} />
            )}
            <WorkstreamDocumentGrid
              items={documents}
              chatName={chatName}
              onOpen={open}
              truncated={!!folder?.truncated}
              others={folder?.others ?? []}
              folderLinked={!!folder?.folderPath && !folder.folderMissing}
            />
            <WorkstreamChats chats={chats} />
          </div>
        </div>
      )}
    </div>
  );
}

function WorkstreamHeader({
  workstream,
  projectOptions,
  onCreate,
  onBack,
}: {
  workstream: Workstream;
  projectOptions: InboxProjectOption[];
  onCreate: (dir: string) => void;
  /** Set while a document is open: the header becomes the way back. */
  onBack?: () => void;
}) {
  const accent = getWorkstreamAccent(workstream);
  return (
    <ViewHeader>
      <SidebarToggle />
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          aria-label={`Back to ${workstream.name}`}
          className="-ml-1 flex min-w-0 items-center gap-1 rounded-md px-1 py-1 text-[0.875rem] font-medium text-text-bright transition-colors hover:bg-surface-hover max-[768px]:min-h-10"
        >
          <ChevronLeft size={16} className="shrink-0 text-muted" />
          <span className={`h-3 w-3 shrink-0 rounded-[3px] ${accent.dot}`} />
          <span className="min-w-0 truncate">{workstream.name}</span>
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-2">
          <span className={`h-3.5 w-3.5 shrink-0 rounded-[4px] ${accent.dot}`} />
          <span className="min-w-0 truncate text-[0.9375rem] font-semibold text-text-bright">
            {workstream.name}
          </span>
          {workstream.status === "done" && (
            <span className="shrink-0 rounded bg-surface-hover px-1.5 py-px text-[0.625rem] font-medium text-muted">
              Done
            </span>
          )}
        </span>
      )}
      <span className="flex-1" />
      <WorkstreamActionsMenu
        workstream={workstream}
        icon={<MoreHorizontal size={16} />}
        triggerClassName="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-hover hover:text-text max-[768px]:h-10 max-[768px]:w-10"
      />
      {projectOptions.length > 0 && (
        <NewChatMenu
          projectOptions={projectOptions}
          soleTarget={projectOptions.length === 1 ? projectOptions[0].dir : null}
          onCreate={onCreate}
          icon={
            <>
              <Plus size={14} strokeWidth={2.5} />
              <span className="max-[480px]:hidden">New chat</span>
            </>
          }
          label={`New chat in ${workstream.name}`}
          tooltipSide="bottom"
          align="end"
          triggerClassName="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[0.75rem] font-medium text-white shadow-sm transition-colors hover:bg-accent-hover max-[768px]:h-10 max-[768px]:px-3"
        />
      )}
    </ViewHeader>
  );
}

function WorkstreamMeta({
  chats,
  documentCount,
  folderPath,
  folderMissing,
}: {
  chats: WorkstreamPageChats;
  documentCount: number;
  folderPath?: string | null;
  folderMissing?: boolean;
}) {
  const parts: React.ReactNode[] = [
    <span key="chats">{plural(chats.active.length, "active chat")}</span>,
  ];
  if (chats.attention > 0) {
    parts.push(
      <span key="attention" className="font-medium text-warning">
        {chats.attention} {chats.attention === 1 ? "needs" : "need"} you
      </span>,
    );
  } else if (chats.running > 0) {
    parts.push(
      <span key="running" className="text-accent">
        {chats.running} running
      </span>,
    );
  }
  parts.push(<span key="docs">{plural(documentCount, "document")}</span>);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.75rem] text-muted">
      {parts.map((part, index) => (
        <span key={index} className="flex items-center gap-1.5">
          {index > 0 && <span className="text-muted/40">·</span>}
          {part}
        </span>
      ))}
      {folderPath && (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="text-muted/40">·</span>
          <span
            className={`min-w-0 truncate font-mono text-[0.6875rem] ${folderMissing ? "text-warning" : ""}`}
            title={folderMissing ? `${folderPath} (not found)` : folderPath}
          >
            {folderPath}
            {folderMissing ? " (not found)" : ""}
          </span>
        </span>
      )}
    </div>
  );
}
