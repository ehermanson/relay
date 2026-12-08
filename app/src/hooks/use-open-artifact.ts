import { useCallback } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { artifactPageUrl, artifactSourceUrl, type ArtifactSummary } from "@shared/artifacts";
import { useOptionalWSState } from "@/context/websocket-context";
import { getInstanceChatRoute } from "@/lib/project-route";
import { openArtifact } from "@/stores/artifact-viewer-store";

/**
 * Open an artifact from outside a chat's own surfaces (sidebar folders, ⌘K):
 * in the open chat's viewer when a chat is on screen, on the Workstream's page
 * when that page is on screen and the artifact is its own, otherwise in the chat
 * that made it, otherwise as a page in a new tab.
 */
export function useOpenArtifact(): (artifact: ArtifactSummary) => void {
  const navigate = useNavigate();
  const { chatId, workstreamId } = useParams({ strict: false }) as {
    chatId?: string;
    workstreamId?: string;
  };
  const instances = useOptionalWSState()?.instances;
  return useCallback(
    (artifact: ArtifactSummary) => {
      if (chatId) {
        openArtifact({ id: artifact.id });
        return;
      }
      // On a Workstream's page, its own artifacts open in place.
      if (workstreamId && artifact.workstreamId === workstreamId) {
        void navigate({
          to: "/workstreams/$workstreamId",
          params: { workstreamId },
          search: { artifact: artifact.id },
        });
        return;
      }
      const author = instances?.find((instance) => instance.id === artifact.instanceId);
      if (author) {
        const route = getInstanceChatRoute(author);
        openArtifact({ id: artifact.id }, { forChat: author.id });
        void navigate({ to: route.to, params: route.params });
        return;
      }
      const url =
        artifact.kind === "html"
          ? artifactPageUrl(artifact.id, artifact.latestVersion)
          : artifactSourceUrl(artifact.id, artifact.latestVersion);
      window.open(url, "_blank", "noopener,noreferrer");
    },
    [chatId, workstreamId, instances, navigate],
  );
}
