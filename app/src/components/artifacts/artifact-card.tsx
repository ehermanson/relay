import { ChevronRight } from "lucide-react";
import type { ArtifactEventReference } from "@shared/artifacts";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { openArtifact } from "@/stores/artifact-viewer-store";

/**
 * An artifact version an agent wrote, in the chat: compact (kind icon, title,
 * version, note), never the page itself. Opens that version in the viewer.
 */
export function ArtifactCard({ artifact }: { artifact: ArtifactEventReference }) {
  return (
    <div className="py-1">
      <button
        type="button"
        onClick={() => openArtifact({ id: artifact.artifactId, version: artifact.version })}
        className="group flex w-full max-w-[28rem] items-center gap-2.5 rounded-lg border border-border/70 bg-surface-raised px-3 py-2 text-left shadow-(--shadow-surface) transition-colors hover:border-border hover:bg-surface-hover max-[768px]:min-h-12"
        aria-label={`Open artifact ${artifact.title}, version ${artifact.version}`}
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent-dim text-accent">
          <ArtifactKindIcon kind={artifact.kind} size={14} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-[0.8125rem] font-medium text-text-bright">
              {artifact.title}
            </span>
            <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted">
              v{artifact.version}
            </span>
          </span>
          <span className="truncate text-[0.6875rem] text-muted">
            {artifact.note ??
              (artifact.created ? "New artifact" : `Revised ${kindLabel(artifact.kind)}`)}
          </span>
        </span>
        <ChevronRight
          size={14}
          className="shrink-0 text-muted transition-colors group-hover:text-text"
        />
      </button>
    </div>
  );
}

function kindLabel(kind: ArtifactEventReference["kind"]): string {
  return kind === "html" ? "page" : "document";
}
