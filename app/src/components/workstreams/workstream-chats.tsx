/**
 * The Workstream page's chats: active first (`compareChatListOrder`), each row
 * decidable without opening it (the mobile Home rule: what needs the user, or
 * that it is running, then the last message), done chats behind a disclosure.
 */

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, Pin } from "lucide-react";
import { findProviderModelLabel } from "@shared/provider-catalog";
import { Collapsible } from "@/components/ui/collapsible";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { ProviderLogo } from "@/components/ui/provider-logo";
import { StatusDot } from "@/components/ui/status-dot";
import { getAttentionLabel, type InboxEntry } from "@/lib/inbox";
import { homeActivity } from "@/lib/mobile-home";
import { getInstanceChatRoute } from "@/lib/project-route";
import { deriveInstanceStatusPresentation, formatTimeAgo } from "@/lib/utils";
import type { WorkstreamPageChats } from "@/lib/workstreams";

const SECTION_HEADING = "text-[0.6875rem] font-semibold uppercase tracking-wider text-muted";

function WorkstreamChatRow({ entry }: { entry: InboxEntry }) {
  const chat = entry.instance;
  const route = getInstanceChatRoute(chat);
  const modelId = chat.providerStatus?.effectiveModel ?? chat.stats?.model ?? chat.preferredModel;
  const modelLabel = modelId ? (findProviderModelLabel(chat.provider, modelId) ?? modelId) : null;
  const { attention, running } = homeActivity([chat]);
  const reason = attention > 0 ? getAttentionLabel(chat) : null;
  const preview = chat.lastMessage?.text.trim();
  return (
    <Link
      to={route.to}
      params={route.params}
      className="flex min-h-14 items-center gap-3 px-3 py-2.5 transition-colors hover:bg-surface-hover"
    >
      <span className="relative shrink-0">
        <ProjectAvatar iconPath={entry.iconPath} name={entry.projectName} size={24} />
        <span className="absolute -bottom-0.5 -right-0.5 flex rounded-full bg-surface p-[2px]">
          <StatusDot variant={deriveInstanceStatusPresentation(chat).variant} size={6} />
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-[0.8125rem] font-medium text-text">
            {chat.name}
          </span>
          {entry.pinned && <Pin size={10} className="shrink-0 fill-current text-muted" />}
        </span>
        {(reason || running > 0 || preview) && (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted">
            {reason ? (
              <span className="shrink-0 font-medium text-warning">{reason}</span>
            ) : (
              running > 0 && <span className="shrink-0 text-accent">Running</span>
            )}
            {preview && (
              <span className="min-w-0 truncate">
                {chat.lastMessage?.from === "user" && <span className="text-muted/70">You: </span>}
                {preview}
              </span>
            )}
          </span>
        )}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-[0.625rem] text-muted">
        {entry.recencyAt > 0 && <span>{formatTimeAgo(entry.recencyAt)}</span>}
        <span className="flex max-w-[9rem] items-center gap-1">
          <span role="img" aria-label={`${chat.provider} provider`} className="shrink-0">
            <ProviderLogo provider={chat.provider} className="h-3 w-3" />
          </span>
          {modelLabel && <span className="truncate max-[768px]:hidden">{modelLabel}</span>}
        </span>
      </span>
    </Link>
  );
}

export function WorkstreamChats({ chats }: { chats: WorkstreamPageChats }) {
  const [doneOpen, setDoneOpen] = useState(false);
  const total = chats.active.length + chats.done.length;
  return (
    <section>
      <h2 className={`${SECTION_HEADING} mb-2`}>
        Chats
        {total > 0 && (
          <span className="ml-1.5 font-normal normal-case tracking-normal text-muted/60">
            {total}
          </span>
        )}
      </h2>
      {total === 0 ? (
        <p className="text-[0.8125rem] text-muted">
          No chats yet. Start one with New chat, or add a chat from its menu.
        </p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border/70 bg-surface-raised">
          {chats.active.length > 0 && (
            <div className="divide-y divide-border/50">
              {chats.active.map((entry) => (
                <WorkstreamChatRow key={entry.id} entry={entry} />
              ))}
            </div>
          )}
          {chats.done.length > 0 && (
            <Collapsible.Root open={doneOpen} onOpenChange={setDoneOpen}>
              <Collapsible.Trigger
                className={`flex w-full items-center gap-1 px-3 py-2 text-left text-[0.75rem] text-muted transition-colors hover:bg-surface-hover hover:text-text max-[768px]:min-h-11 ${
                  chats.active.length > 0 ? "border-t border-border/50" : ""
                }`}
              >
                {doneOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                Done
                <span className="text-muted/60">{chats.done.length}</span>
              </Collapsible.Trigger>
              <Collapsible.Content>
                <div className="divide-y divide-border/50 border-t border-border/50 opacity-80">
                  {chats.done.map((entry) => (
                    <WorkstreamChatRow key={entry.id} entry={entry} />
                  ))}
                </div>
              </Collapsible.Content>
            </Collapsible.Root>
          )}
        </div>
      )}
    </section>
  );
}
