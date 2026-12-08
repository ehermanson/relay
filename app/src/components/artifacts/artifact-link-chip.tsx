import { useContext } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { Shapes } from "lucide-react";
import type { ArtifactRef } from "@shared/artifacts";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { artifactQueryOptions } from "@/hooks/use-artifacts";
import { openArtifact } from "@/stores/artifact-viewer-store";

/**
 * A `relay://artifact/<id>` link: the kind icon and the artifact's live
 * title, opening it in the viewer. An author-written label wins. Outside the
 * app's providers (bare markdown in tests) it renders inert.
 */
export function ArtifactLinkChip({
  artifact,
  label,
  className,
}: {
  artifact: ArtifactRef;
  label?: string;
  className: string;
}) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return (
      <span className={className}>
        <Shapes size={12} className="h-3 w-3 shrink-0 text-muted" />
        <span className="max-w-[16rem] truncate">{label ?? "Artifact"}</span>
      </span>
    );
  }
  return <LiveArtifactLinkChip artifact={artifact} label={label} className={className} />;
}

function LiveArtifactLinkChip({
  artifact,
  label,
  className,
}: {
  artifact: ArtifactRef;
  label?: string;
  className: string;
}) {
  const { data, isLoading } = useQuery(artifactQueryOptions(artifact.id));
  const summary = data?.artifact;
  if (!summary) {
    return (
      <span className={className} title={isLoading ? undefined : "Artifact not available"}>
        <Shapes size={12} className="h-3 w-3 shrink-0 text-muted" />
        <span className="max-w-[16rem] truncate">
          {label ?? (isLoading ? "Artifact" : "Unknown artifact")}
        </span>
      </span>
    );
  }
  const version = artifact.version ? ` · v${artifact.version}` : "";
  return (
    <button
      type="button"
      onClick={() => openArtifact(artifact)}
      className={`${className} cursor-pointer`}
      title={summary.description ?? summary.title}
    >
      <ArtifactKindIcon kind={summary.kind} className="h-3 w-3 shrink-0 text-accent" />
      <span className="max-w-[16rem] truncate">
        {label ?? summary.title}
        {version}
      </span>
    </button>
  );
}
