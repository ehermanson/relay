import { AppWindow, Undo2 } from "lucide-react";
import { SidebarToggle, ViewHeader, ViewHeaderTitle } from "@/components/ui/view-header";
import { useChatById } from "@/hooks/use-chat-by-id";
import { closeChatPopout, popOutChatPath } from "@/hooks/use-chat-popouts";

/**
 * What a full window shows for a chat that is in its own window: the chat
 * lives in one place at a time, so its composer can't be typed into twice.
 */
export function PoppedOutChat({
  chatId,
  projectId,
  compact,
}: {
  chatId: string;
  projectId: string;
  /** In a split pane, which has its own header. */
  compact?: boolean;
}) {
  const instance = useChatById(chatId);
  const name = instance?.name ?? "Chat";
  const showWindow = () =>
    popOutChatPath(
      `/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}`,
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!compact && (
        <ViewHeader>
          <SidebarToggle />
          <ViewHeaderTitle>
            <h1 className="truncate text-sm font-semibold tracking-tight text-text-bright">
              {name}
            </h1>
          </ViewHeaderTitle>
        </ViewHeader>
      )}
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-10">
        <div className="flex w-full max-w-md flex-col items-center text-center">
          <AppWindow size={28} className="mb-4 text-muted" />
          <p className="text-[0.875rem] font-medium text-text-bright">
            This chat is in its own window
          </p>
          <p className="mt-1 text-[0.75rem] text-muted">
            Close that window or bring the chat back to continue here.
          </p>
          <div className="mt-5 flex items-center gap-2">
            <button
              type="button"
              onClick={showWindow}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-text transition-colors hover:bg-surface-hover"
            >
              <AppWindow size={13} />
              Show window
            </button>
            <button
              type="button"
              onClick={() => closeChatPopout(chatId)}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/90"
            >
              <Undo2 size={13} />
              Bring back here
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
