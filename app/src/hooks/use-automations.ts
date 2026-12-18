/**
 * Automation queries and live WS invalidation.
 * Every query key starts with `"automations"`, so `automations_changed` and
 * `connected` refresh them all automatically.
 */

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useWSMethods } from "@/context/websocket-context";
import { useActiveAccount } from "@/hooks/use-active-account";
import {
  cancelAutomationRunApi,
  createAutomationApi,
  deleteAutomationApi,
  fetchAutomationCheckouts,
  fetchAutomationDetail,
  fetchAutomations,
  triggerAutomationRunApi,
  updateAutomationApi,
  type CreateAutomationPayload,
  type UpdateAutomationPayload,
} from "@/lib/api";
import type { AutomationKind } from "@shared/types";

export function useAutomations(options?: { projectId?: string; kind?: AutomationKind }) {
  const { accountIdParam } = useActiveAccount();
  return useQuery({
    queryKey: [
      "automations",
      "list",
      accountIdParam ?? "default",
      options?.projectId ?? "all",
      options?.kind ?? "all",
    ] as const,
    queryFn: () =>
      fetchAutomations({
        accountId: accountIdParam,
        projectId: options?.projectId,
        kind: options?.kind,
      }),
    staleTime: 15_000,
  });
}

export function useAutomationDetail(
  id: string | undefined,
  options?: { limit?: number; offset?: number },
) {
  const { accountIdParam } = useActiveAccount();
  return useQuery({
    queryKey: [
      "automations",
      "detail",
      id ?? "",
      accountIdParam ?? "default",
      options?.limit ?? 50,
      options?.offset ?? 0,
    ] as const,
    queryFn: () =>
      fetchAutomationDetail(id!, {
        accountId: accountIdParam,
        limit: options?.limit,
        offset: options?.offset,
      }),
    enabled: !!id,
    staleTime: 10_000,
  });
}

export function useAutomationCheckouts(projectId: string | undefined) {
  const { accountIdParam } = useActiveAccount();
  return useQuery({
    queryKey: ["automations", "checkouts", projectId ?? "", accountIdParam ?? "default"] as const,
    queryFn: () => fetchAutomationCheckouts(projectId!, accountIdParam),
    enabled: !!projectId,
    staleTime: 30_000,
  });
}

export function useAutomationMutations() {
  const queryClient = useQueryClient();
  const { accountIdParam } = useActiveAccount();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["automations"] });

  const create = useMutation({
    mutationFn: (payload: CreateAutomationPayload) =>
      createAutomationApi({ ...payload, accountId: payload.accountId ?? accountIdParam }),
    onSuccess: invalidate,
  });

  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateAutomationPayload }) =>
      updateAutomationApi(id, patch, accountIdParam),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: (id: string) => deleteAutomationApi(id, accountIdParam),
    onSuccess: invalidate,
  });

  const runNow = useMutation({
    mutationFn: (id: string) => triggerAutomationRunApi(id, accountIdParam),
    onSuccess: invalidate,
  });

  const cancelRun = useMutation({
    mutationFn: ({ automationId, runId }: { automationId: string; runId: string }) =>
      cancelAutomationRunApi(automationId, runId, accountIdParam),
    onSuccess: invalidate,
  });

  return { create, update, remove, runNow, cancelRun };
}

/** Invalidate automation queries when the server broadcasts `automations_changed` or reconnects. */
export function useAutomationChangeSubscription(): void {
  const queryClient = useQueryClient();
  const { addMessageHandler } = useWSMethods();
  useEffect(
    () =>
      addMessageHandler((message) => {
        if (message.type === "automations_changed" || message.type === "connected") {
          void queryClient.invalidateQueries({ queryKey: ["automations"] });
        }
      }),
    [addMessageHandler, queryClient],
  );
}
