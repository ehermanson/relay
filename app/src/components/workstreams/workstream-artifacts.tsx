import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ArtifactSummary } from "@shared/artifacts";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { Collapsible } from "@/components/ui/collapsible";
import { workstreamArtifactsQueryOptions } from "@/hooks/use-artifacts";
import { useOpenArtifact } from "@/hooks/use-open-artifact";

/** Artifacts shown in a folder before "Show all". */
const FOLDER_ARTIFACT_LIMIT = 5;

/**
 * A Workstream folder's artifacts: a count and a short list (`useOpenArtifact`
 * decides where one opens).
 */
export function WorkstreamArtifacts({ workstreamId }: { workstreamId: string }) {
  const { data: artifacts = [] } = useQuery(workstreamArtifactsQueryOptions(workstreamId));
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  if (artifacts.length === 0) return null;
  const visible = showAll ? artifacts : artifacts.slice(0, FOLDER_ARTIFACT_LIMIT);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <Collapsible.Trigger className="flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-left text-[0.6875rem] text-muted/70 transition-colors hover:text-muted max-[768px]:min-h-10">
        {open ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        Artifacts
        <span className="text-muted/40">{artifacts.length}</span>
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div className="space-y-0.5">
          {visible.map((artifact) => (
            <FolderArtifactRow key={artifact.id} artifact={artifact} />
          ))}
          {!showAll && artifacts.length > FOLDER_ARTIFACT_LIMIT && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="flex w-full items-center gap-1 rounded-md px-2.5 py-1.5 text-left text-xs text-muted transition-colors hover:bg-surface-hover hover:text-accent"
            >
              Show all ({artifacts.length - FOLDER_ARTIFACT_LIMIT} more)
              <ChevronDown size={10} strokeWidth={2.5} />
            </button>
          )}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

function FolderArtifactRow({ artifact }: { artifact: ArtifactSummary }) {
  const open = useOpenArtifact();
  return (
    <button
      type="button"
      onClick={() => open(artifact)}
      title={artifact.description ?? artifact.title}
      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-surface-hover max-[768px]:min-h-10"
    >
      <ArtifactKindIcon kind={artifact.kind} size={12} className="shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate text-xs text-text">{artifact.title}</span>
      <span className="shrink-0 text-[0.625rem] tabular-nums text-muted/50">
        v{artifact.latestVersion}
      </span>
    </button>
  );
}
