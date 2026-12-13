import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { MessageHandler } from "./use-web-socket";
import {
  artifactSourceQueryOptions,
  chatArtifactsQueryOptions,
  useArtifactChangeSubscription,
} from "./use-artifacts";

const addMessageHandler = vi.fn<(handler: MessageHandler) => () => void>(() => () => {});
vi.mock("@/context/websocket-context", () => ({
  useWSMethods: () => ({ addMessageHandler }),
}));

it("refreshes the artifact list after reconnect without expiring versioned sources", () => {
  const client = new QueryClient();
  const list = chatArtifactsQueryOptions("chat").queryKey;
  const source = artifactSourceQueryOptions("chart", 1).queryKey;
  client.setQueryData(list, []);
  client.setQueryData(source, "saved");
  const view = renderHook(useArtifactChangeSubscription, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const onMessage = addMessageHandler.mock.calls.at(-1)![0];
  act(() => onMessage({ type: "connected" }));
  expect(client.getQueryState(list)?.isInvalidated).toBe(true);
  expect(client.getQueryState(source)?.isInvalidated).toBe(false);
  view.unmount();
  client.clear();
});
