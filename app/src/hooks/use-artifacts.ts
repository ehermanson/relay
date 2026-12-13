/**
 * Artifact queries. Every key starts with "artifacts", so the server's
 * `artifacts_changed` broadcast (and a chat's own `artifact` event) refresh
 * them all; module-level query functions keep chat render scopes out of the
 * query cache (see `chat-query-options.ts`).
 */
import { useEffect } from "react";
import {
  queryOptions,
  useQuery,
  useQueryClient,
  type QueryFunctionContext,
} from "@tanstack/react-query";
import { useWSMethods } from "@/context/websocket-context";
import { fetchArtifact, fetchArtifacts, fetchArtifactSource } from "@/lib/api";

function queryChatArtifacts({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "chat", string]>) {
  return fetchArtifacts({ instanceId: queryKey[2] });
}
function queryWorkstreamArtifacts({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "workstream", string]>) {
  return fetchArtifacts({ workstreamId: queryKey[2] });
}
function queryAccountArtifacts({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "account", string]>) {
  return fetchArtifacts({ accountId: queryKey[2] === "default" ? undefined : queryKey[2] });
}
function queryArtifact({ queryKey }: QueryFunctionContext<readonly ["artifacts", "one", string]>) {
  return fetchArtifact(queryKey[2]);
}
function querySource({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "source", string, number]>) {
  return fetchArtifactSource(queryKey[2], queryKey[3]);
}

export function chatArtifactsQueryOptions(instanceId: string) {
  return queryOptions({
    queryKey: ["artifacts", "chat", instanceId] as const,
    queryFn: queryChatArtifacts,
    staleTime: 30_000,
  });
}

export function workstreamArtifactsQueryOptions(workstreamId: string) {
  return queryOptions({
    queryKey: ["artifacts", "workstream", workstreamId] as const,
    queryFn: queryWorkstreamArtifacts,
    staleTime: 30_000,
  });
}

export function accountArtifactsQueryOptions(accountId: string | undefined) {
  return queryOptions({
    queryKey: ["artifacts", "account", accountId ?? "default"] as const,
    queryFn: queryAccountArtifacts,
    staleTime: 30_000,
  });
}

export function artifactQueryOptions(id: string) {
  return queryOptions({
    queryKey: ["artifacts", "one", id] as const,
    queryFn: queryArtifact,
    staleTime: 30_000,
  });
}

/** A version's source never changes. */
export function artifactSourceQueryOptions(id: string, version: number) {
  return queryOptions({
    queryKey: ["artifacts", "source", id, version] as const,
    queryFn: querySource,
    staleTime: Infinity,
  });
}

export function useChatArtifacts(instanceId: string | undefined) {
  return useQuery({
    ...chatArtifactsQueryOptions(instanceId ?? ""),
    enabled: !!instanceId,
  });
}

export function useArtifact(id: string | undefined) {
  return useQuery({ ...artifactQueryOptions(id ?? ""), enabled: !!id });
}

/** Refresh artifact queries when any artifact changes on the server. */
export function useArtifactChangeSubscription(): void {
  const queryClient = useQueryClient();
  const { addMessageHandler } = useWSMethods();
  useEffect(
    () =>
      addMessageHandler((message) => {
        // A reconnect may have missed changes to the chat's Workstream.
        if (message.type === "artifacts_changed" || message.type === "connected") {
          void queryClient.invalidateQueries({
            queryKey: ["artifacts"],
            predicate: (query) => query.queryKey[1] !== "source",
          });
        }
      }),
    [addMessageHandler, queryClient],
  );
}
