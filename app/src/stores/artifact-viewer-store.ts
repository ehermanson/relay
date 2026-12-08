/**
 * Which artifact the Artifacts sidecar tab shows. Global (one viewer), not
 * persisted: a chip or card click selects one and opens the tab.
 */
import { create } from "zustand";
import type { ArtifactRef } from "@shared/artifacts";
import { useSidecarStore } from "@/stores/sidecar-store";

interface ArtifactViewerState {
  /** The artifact shown; null = the list. `version` absent = the latest. */
  selection: ArtifactRef | null;
  /**
   * The chat the selection was opened for, when it was opened from outside
   * that chat (a sidebar folder navigates there first). Arriving in that chat
   * keeps the selection; arriving in any other chat clears it.
   */
  openedFor: string | null;
  select: (ref: ArtifactRef | null, openedFor?: string) => void;
}

export const useArtifactViewerStore = create<ArtifactViewerState>()((set) => ({
  selection: null,
  openedFor: null,
  select: (selection, openedFor) => set({ selection, openedFor: openedFor ?? null }),
}));

/** Show an artifact in the Artifacts tab (and the sidecar overlay on phones). */
export function openArtifact(ref: ArtifactRef, options: { forChat?: string } = {}): void {
  useArtifactViewerStore.getState().select(ref, options.forChat);
  const sidecar = useSidecarStore.getState();
  if (!sidecar.chatOpen || sidecar.chatTab !== "artifacts") sidecar.selectTab("artifacts");
  if (typeof window !== "undefined" && window.matchMedia?.("(max-width: 768px)").matches) {
    sidecar.setMobileOpen(true);
  }
}

/** A chat view mounted or switched: keep a selection opened for it, drop any other. */
export function resetArtifactViewerFor(chatId: string | null | undefined): void {
  const { openedFor, select } = useArtifactViewerStore.getState();
  if (openedFor && openedFor === chatId) return;
  select(null);
}
