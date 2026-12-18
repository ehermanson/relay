import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useActionToasts } from "@/context/action-toast-context";
import { useWSMethods, useWSState } from "@/context/websocket-context";
import { fetchProjectIcons } from "@/lib/api";
import { getInstanceProjectRouteId, getProjectName } from "@/lib/project-route";
import { useActiveAccount } from "@/hooks/use-active-account";
import { useProjectNavigationModel } from "@/hooks/use-project-navigation-model";
import { findDelegationRoot, isDelegatedChildInstance } from "@/lib/delegation";
import { isUnsurfacedAutomationRun } from "@/lib/automations";
import type { InstanceInfo, Project } from "@shared/types";

export interface SidebarNavigationEntry {
  dir: string;
  project?: Project;
  projectId: string;
  name: string;
  groupInstances: InstanceInfo[];
  iconPath?: string;
  hasActivity: boolean;
  isActiveProject: boolean;
  loading: boolean;
}

export function useSidebarNavigationController() {
  const navigate = useNavigate();
  const { send } = useWSMethods();
  const { instances } = useWSState();
  const { trackInstanceCreate } = useActionToasts();
  const { accountIdParam } = useActiveAccount();
  const navigation = useProjectNavigationModel();
  const { chatId: currentChatId, projectId: currentProjectId } = useParams({
    strict: false,
  }) as {
    chatId?: string;
    projectId?: string;
  };

  const { data: projectIcons = {} } = useQuery({
    queryKey: ["projectIcons"],
    queryFn: fetchProjectIcons,
  });
  const prevInstanceIds = useRef(new Set<string>());
  const pendingCreate = useRef(false);
  const queryClient = useQueryClient();

  useEffect(() => {
    const currentIds = new Set(instances.map((instance) => instance.id));
    if (pendingCreate.current && prevInstanceIds.current.size > 0) {
      for (const instance of instances) {
        // An agent's delegated child or background automation run appearing meanwhile is not the user's new chat.
        if (
          !prevInstanceIds.current.has(instance.id) &&
          !instance.external &&
          !isDelegatedChildInstance(instance) &&
          !instance.automation
        ) {
          pendingCreate.current = false;
          // A chat started inside a Workstream became a member on the server.
          void queryClient.invalidateQueries({ queryKey: ["workstreams"] });
          navigate({
            to: "/projects/$projectId/chats/$chatId",
            params: { projectId: getInstanceProjectRouteId(instance), chatId: instance.id },
          });
          break;
        }
      }
    }
    prevInstanceIds.current = currentIds;
  }, [instances, navigate, queryClient]);

  const projectEntries: SidebarNavigationEntry[] = navigation.groups.map(
    ([dir, groupInstances]) => {
      const project = navigation.projectByDir.get(dir);
      // URL identifier: prefer slug, then UUID (legacy), then directory basename.
      const projectId = project?.slug ?? project?.id ?? getProjectName(dir);
      return {
        dir,
        project,
        projectId,
        name: project?.name ?? getProjectName(dir),
        groupInstances,
        iconPath: projectIcons[dir],
        hasActivity: groupInstances.some(
          (instance) => instance.status === "processing" && !isUnsurfacedAutomationRun(instance),
        ),
        isActiveProject: currentProjectId === projectId,
        loading: project?.id ? (navigation.chatsLoadingByProjectId[project.id] ?? false) : false,
      };
    },
  );

  const createNewChat = (dir: string, options?: { workstreamId?: string }) => {
    pendingCreate.current = true;
    trackInstanceCreate(dir);
    // New chats bind to the active account (undefined below two accounts).
    send({
      type: "create_instance",
      workingDirectory: dir,
      accountId: accountIdParam,
      workstreamId: options?.workstreamId,
    });
  };

  // A delegated child has no row of its own; while one is open, its nearest
  // non-delegated ancestor's row is the selected one.
  const currentChat = currentChatId
    ? instances.find((instance) => instance.id === currentChatId)
    : undefined;
  const selectedChatId =
    currentChat && isDelegatedChildInstance(currentChat)
      ? findDelegationRoot(currentChat, new Map(instances.map((i) => [i.id, i]))).id
      : currentChatId;

  return {
    ...navigation,
    currentChatId: selectedChatId,
    currentProjectId,
    projectEntries,
    projectIcons,
    createNewChat,
  };
}
