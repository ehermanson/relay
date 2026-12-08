import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Shapes } from "lucide-react";
import { toast } from "sonner";
import type { ArtifactSummary } from "@shared/artifacts";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { ArtifactViewer, type ArtifactMoveTarget } from "@/components/artifacts/artifact-viewer";
import { Spinner } from "@/components/ui/spinner";
import { chatArtifactsQueryOptions } from "@/hooks/use-artifacts";
import { useWorkstreams } from "@/hooks/use-workstreams";
import { moveArtifactToWorkstream } from "@/lib/api";
import { formatTimeAgo } from "@/lib/utils";
import { useArtifactViewerStore } from "@/stores/artifact-viewer-store";

/**
 * The Artifacts tab: the artifacts this chat works with (its own, its
 * delegation family's, its Workstream's), or the one a chip or card opened.
 */
export function ArtifactsSidecarPanel({ instanceId }: { instanceId: string }) {
  const selection = useArtifactViewerStore((s) => s.selection);
  const select = useArtifactViewerStore((s) => s.select);
  const { data: artifacts, isLoading } = useQuery(chatArtifactsQueryOptions(instanceId));
  const { workstreams, workstreamFor } = useWorkstreams();
  const queryClient = useQueryClient();

  // Phase 2: a chat-scoped artifact can move into a Workstream. Offer this
  // chat's own Workstream first, then the other active ones.
  const own = workstreamFor(instanceId);
  const moveTargets: ArtifactMoveTarget[] = [
    ...(own ? [own] : []),
    ...workstreams.filter((ws) => ws.status !== "done" && ws.id !== own?.id),
  ].map((ws) => ({ id: ws.id, name: ws.name }));

  const handleMove = (artifact: ArtifactSummary, workstreamId: string) => {
    moveArtifactToWorkstream(artifact.id, workstreamId)
      .then(() => {
        toast.success("Moved to the workstream");
        void queryClient.invalidateQueries({ queryKey: ["artifacts"] });
      })
      .catch((err: unknown) =>
        toast.error(err instanceof Error ? err.message : "Couldn't move the artifact"),
      );
  };

  if (selection) {
    return (
      <ArtifactViewer
        artifact={selection}
        onBack={() => select(null)}
        onSelectVersion={(version) => select({ id: selection.id, ...(version ? { version } : {}) })}
        moveTargets={moveTargets}
        onMoveToWorkstream={handleMove}
      />
    );
  }
  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={16} />
      </div>
    );
  }
  return <ArtifactList artifacts={artifacts ?? []} onOpen={(id) => select({ id })} />;
}

export function ArtifactList({
  artifacts,
  onOpen,
}: {
  artifacts: ArtifactSummary[];
  onOpen: (artifactId: string) => void;
}) {
  if (artifacts.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[0.8125rem] text-muted">
        <Shapes size={18} />
        <p>
          No artifacts yet. Ask an agent to keep a report, dashboard or doc as an artifact, and it
          shows up here.
        </p>
      </div>
    );
  }
  return (
    <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
      {artifacts.map((artifact) => (
        <li key={artifact.id}>
          <button
            type="button"
            onClick={() => onOpen(artifact.id)}
            className="flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left transition-colors hover:bg-surface-hover max-[768px]:min-h-12"
          >
            <ArtifactKindIcon
              kind={artifact.kind}
              size={14}
              className="mt-0.5 shrink-0 text-accent"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="truncate text-[0.8125rem] text-text">{artifact.title}</span>
                <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted">
                  v{artifact.latestVersion}
                </span>
              </span>
              {artifact.description && (
                <span className="line-clamp-2 text-[0.6875rem] text-muted">
                  {artifact.description}
                </span>
              )}
              <span className="text-[0.625rem] text-muted">
                {artifact.workstreamId ? "Workstream · " : ""}
                {formatTimeAgo(artifact.updatedAt)}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
