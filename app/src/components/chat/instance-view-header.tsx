import { InstanceHeader } from "@/components/chat/instance-header";
import { useInstanceViewContext } from "@/components/chat/instance-view-context";
import { countActiveAgents, findRequestAgentId } from "@/lib/agents";
import { getPopoutPath } from "@/lib/desktop";

export function InstanceViewHeader() {
  const { shared, actions } = useInstanceViewContext();

  if (shared.compact) {
    return null;
  }

  return (
    <InstanceHeader
      instance={shared.instance}
      isMobile={shared.isMobile}
      activeTab={shared.effectiveTab ?? shared.activeTab}
      isOpen={shared.isSidecarOpen}
      tasksCount={shared.tasksCount}
      filesCount={shared.filesCount}
      agentsCount={countActiveAgents(
        shared.agents,
        findRequestAgentId(shared.instance.pendingPermission, shared.agents),
      )}
      hasAgentsContent={shared.hasAgentsContent}
      hasPlanContent={shared.hasPlanContent}
      hasReviewContent={shared.hasReviewContent}
      asideCount={shared.attachedAsides.length}
      canStartAside={shared.canStartAside}
      onOpenAside={actions.openAside}
      artifactsCount={shared.artifactsCount}
      hasArtifactsContent={shared.hasArtifactsContent}
      hasStats={shared.hasStats}
      sidecarContentCount={shared.sidecarContentCount}
      loadingSidecarActions={shared.isLoadingSession}
      onSelectTab={(tab) => {
        // A fallback panel can be visible while another tab is remembered.
        if (shared.showDesktopSidecar && shared.effectiveTab === tab) actions.closeSidecar();
        else actions.selectTab(tab);
      }}
      onOpenDebug={() => actions.setShowDebugPaste(true)}
      onDelete={() => actions.setConfirmDelete(true)}
      onOpenMobileSidecar={() => actions.setSidecarMobileOpen(true)}
      onSplit={getPopoutPath() ? undefined : actions.navigateToSplitPicker}
      onRename={actions.handleRename}
      onToggleTerminal={actions.handleToggleTerminal}
      terminalOpen={shared.showTerminalPanel || shared.isTerminalCollapsed}
    />
  );
}
