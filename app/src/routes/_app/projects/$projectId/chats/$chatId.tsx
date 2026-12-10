import { createFileRoute, useParams, useSearch } from "@tanstack/react-router";
import { InstanceView } from "@/components/chat/instance-view";
import { PoppedOutChat } from "@/components/chat/popped-out-chat";
import { SplitChatView } from "@/components/chat/split-chat-view";
import { usePopoutState } from "@/hooks/use-chat-popouts";
import { useMediaQuery } from "@/hooks/use-media-query";
import { getPopoutPath } from "@/lib/desktop";
import { validateChatSearch } from "@/routes/_app/projects/$projectId/chats/-search";

function ChatRoute() {
  const { split } = useSearch({ from: "/_app/projects/$projectId/chats/$chatId" });
  const { projectId, chatId } = useParams({ from: "/_app/projects/$projectId/chats/$chatId" });
  const isMobile = useMediaQuery("(max-width: 768px)");
  const poppedOut = usePopoutState();

  // A pop-out shows its one chat, never a split.
  if (getPopoutPath()) return <InstanceView />;

  // Until the shell says which chats are popped out, a full window shows
  // nothing rather than a second, editable copy of one.
  if (!poppedOut) return <div className="flex-1" />;

  if (split && !isMobile) {
    return <SplitChatView splitId={split} />;
  }

  if (poppedOut.has(chatId)) {
    return <PoppedOutChat chatId={chatId} projectId={projectId} />;
  }

  return <InstanceView />;
}

export const Route = createFileRoute("/_app/projects/$projectId/chats/$chatId")({
  component: ChatRoute,
  validateSearch: validateChatSearch,
});
