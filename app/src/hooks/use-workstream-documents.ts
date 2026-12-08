/**
 * A Workstream folder's documents and one document's text. Keys start with
 * "artifacts" so the server's `artifacts_changed` broadcast refreshes them
 * along with the Workstream's artifacts; there is no folder watcher, so they
 * also refetch on window focus. Module-level query functions, like the other
 * artifact queries (see `chat-query-options.ts`).
 */
import { queryOptions, type QueryFunctionContext } from "@tanstack/react-query";
import { fetchWorkstreamDocuments, fetchWorkstreamDocumentText } from "@/lib/api";

function queryDocuments({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "workstream-documents", string]>) {
  return fetchWorkstreamDocuments(queryKey[2]);
}

function queryDocumentText({
  queryKey,
}: QueryFunctionContext<readonly ["artifacts", "workstream-document-text", string, string]>) {
  return fetchWorkstreamDocumentText(queryKey[2], queryKey[3]);
}

export function workstreamDocumentsQueryOptions(workstreamId: string) {
  return queryOptions({
    queryKey: ["artifacts", "workstream-documents", workstreamId] as const,
    queryFn: queryDocuments,
    staleTime: 5_000,
    refetchOnWindowFocus: true,
  });
}

/** A live file: short-lived cache, refetched on focus. */
export function workstreamDocumentTextQueryOptions(workstreamId: string, path: string) {
  return queryOptions({
    queryKey: ["artifacts", "workstream-document-text", workstreamId, path] as const,
    queryFn: queryDocumentText,
    staleTime: 5_000,
    refetchOnWindowFocus: true,
  });
}
