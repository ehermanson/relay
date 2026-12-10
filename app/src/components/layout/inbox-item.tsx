/**
 * A single chat row in the inbox sidebar.
 *
 * Three lines: project + recency, the chat title, then either what changed
 * (a request waiting on you, an error, work in progress, an unread reply) or,
 * when nothing did, the context needed to tell chats apart once projects are
 * no longer grouping them (branch, provider, model). Rows with news also get
 * a bold title, so they stand apart from chats you've already read.
 */

import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  GitBranch,
  Loader2,
  MoreVertical,
  Pin,
  Terminal,
  XCircle,
} from "lucide-react";
import { Menu } from "@/components/ui/menu";
import { Badge } from "@/components/ui/badge";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { ProviderLogo } from "@/components/ui/provider-logo";
import { dotClassToTextColor } from "@/components/ui/session-indicator";
import { TerminalRunningIndicator } from "@/components/ui/terminal-running-indicator";
import { Tooltip } from "@/components/ui/tooltip";
import { findProviderModelLabel } from "@shared/provider-catalog";
import type { TerminalScope } from "@shared/types";
import { useSidebarActions } from "@/context/sidebar-actions-context";
import { getInstanceProjectRouteId } from "@/lib/project-route";
import { ChatActionsMenuContent } from "./chat-actions-menu";
import { ChatWorkstreamLabel } from "@/components/workstreams/workstream-chip";
import {
  deriveInstanceStatusPresentation,
  formatTimeAgo,
  getChatBranch,
  getChatSortTimestamp,
} from "@/lib/utils";
import { useUnreadStore, selectHasUnread } from "@/stores/unread-store";
import { getChatRowStatus, type ChatRowStatus, type InboxEntry } from "@/lib/inbox";

/**
 * The model this chat is actually running, preferring what the provider last
 * reported over what the user picked. Never falls back to a project or global
 * default — showing a model a chat has never used would be a lie.
 */
function resolveModelLabel(entry: InboxEntry): string | null {
  const { instance } = entry;
  const modelId =
    instance.providerStatus?.effectiveModel ?? instance.stats?.model ?? instance.preferredModel;
  if (!modelId) return null;
  return findProviderModelLabel(instance.provider, modelId) ?? modelId;
}

/**
 * The row's single identity + status anchor: the project's favicon with a
 * terminal badge on its corner for external chats. Managed chats carry no
 * badge: their status is spelled out on the row's status line.
 *
 * Collapses what used to be two columns (status dot / terminal glyph, then a
 * folder icon beside the project name) into one, so a row carries one glyph
 * per line instead of stacking three on the first. Quiet rows — not working,
 * not failed, already read — desaturate so live and unread chats are the only color in
 * the column; hover and selection restore the favicon, so the row you're
 * pointing at or reading always shows its true colors.
 */
export function InboxAvatar({
  entry,
  unread,
  isActive,
  size = 18,
  tooltip,
  className = "mt-0.5",
}: {
  entry: InboxEntry;
  unread: boolean;
  isActive: boolean;
  size?: number;
  /** Defaults to the status label; the collapsed rail passes a full summary. */
  tooltip?: React.ReactNode;
  className?: string;
}) {
  const { instance } = entry;
  const status = deriveInstanceStatusPresentation(instance);
  // Color means "look here": working, failed, or a reply you haven't seen.
  // An idle chat you've already read is quiet even while its process is warm —
  // a live process is an implementation detail, not news.
  const isLive = status.variant === "active" || status.variant === "error";
  const quiet = !isLive && !unread && !isActive;
  const badgeColor = unread || isLive ? dotClassToTextColor(status.dotClass) : "text-muted/50";
  const pulse = status.dotClass.includes("animate-pulse-dot") ? "animate-pulse-dot" : "";

  return (
    <Tooltip content={tooltip ?? status.label} side="right">
      <span
        className={`relative flex shrink-0 items-center justify-center ${className}`}
        style={{ height: size, width: size }}
      >
        <ProjectAvatar
          iconPath={entry.iconPath}
          name={entry.projectName}
          size={size}
          className={`rounded-[3px] transition-[filter,opacity] duration-200 ${
            quiet ? "opacity-70 grayscale group-hover:opacity-100 group-hover:grayscale-0" : ""
          }`}
          fallbackClassName="text-muted/70"
        />
        {instance.external ? (
          <Terminal
            size={9}
            strokeWidth={2.5}
            className={`absolute -bottom-1 -right-1 rounded-[2px] bg-surface ${badgeColor} ${pulse}`}
          />
        ) : null}
      </span>
    </Tooltip>
  );
}

interface InboxItemProps {
  entry: InboxEntry;
  isActive: boolean;
  /** Currently active chatId — used to offer "Open in split view". */
  activeChatId?: string;
  /** Inside a Workstream folder the label would repeat the folder's name. */
  hideWorkstream?: boolean;
}

export function InboxItem({ entry, isActive, activeChatId, hideWorkstream }: InboxItemProps) {
  const { instance } = entry;
  const actions = useSidebarActions();
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // Mirror the scope the chat view uses to open terminals.
  const terminalScope: TerminalScope = { type: "instance", instanceId: instance.id };

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const startEditing = () => {
    setEditValue(instance.name);
    setEditing(true);
  };

  const commitEdit = () => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== instance.name) {
      actions.renameInstance(instance.id, trimmed);
    }
    setEditing(false);
  };

  const handleEditKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") commitEdit();
    else if (e.key === "Escape") setEditing(false);
  };

  const unread = useUnreadStore((s) => selectHasUnread(s, instance.id, instance.lastActivityAt));
  const rowStatus = getChatRowStatus(instance, unread);
  const recencyAt = getChatSortTimestamp(instance);
  const modelLabel = resolveModelLabel(entry);
  const branch = getChatBranch(instance);

  return (
    <Link
      to="/projects/$projectId/chats/$chatId"
      params={{ projectId: getInstanceProjectRouteId(instance), chatId: instance.id }}
      data-chat-id={instance.id}
      onClick={(e: React.MouseEvent) => {
        if (editing) e.preventDefault();
      }}
      className={`group relative flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2.5 transition-all duration-150 ${
        isActive ? "bg-accent-dim text-accent" : "text-text hover:bg-surface-hover"
      } ${entry.done ? "opacity-60 hover:opacity-100" : ""}`}
    >
      <InboxAvatar entry={entry} unread={unread} isActive={isActive} />

      <div className="min-w-0 flex-1">
        {/* Line 1 — project. Reserves room on the right for the timestamp/menu,
            which is anchored to this line's band; lines 2–3 below get full width. */}
        <div className="flex min-w-0 items-center gap-1 pr-10 text-[0.6875rem] leading-tight text-muted">
          <span className="max-w-[55%] shrink-0 truncate font-medium text-muted/80">
            {entry.projectName}
          </span>
          {!hideWorkstream && <ChatWorkstreamLabel instanceId={instance.id} />}
        </div>

        {/* Line 2 — chat title */}
        {editing ? (
          <input
            ref={inputRef}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            onKeyDown={handleEditKeyDown}
            onBlur={commitEdit}
            onClick={(e) => e.stopPropagation()}
            className="mt-1 w-full rounded border border-border bg-surface px-1.5 py-1 text-[0.8125rem] font-medium leading-snug text-text-bright outline-none focus:border-accent"
          />
        ) : (
          <div className="mt-1 flex min-w-0 items-center gap-1.5">
            <div
              className={`min-w-0 truncate text-[0.8125rem] leading-snug ${
                isActive
                  ? "font-semibold text-accent"
                  : rowStatus
                    ? "font-semibold text-text-bright"
                    : "font-medium text-text/80"
              }`}
            >
              {instance.name}
            </div>
            {instance.pinned ? (
              <Pin size={10} className="shrink-0 fill-current text-muted" />
            ) : null}
            {instance.review ? (
              <Badge size="xs" variant={isActive ? "accent" : "default"}>
                Review
              </Badge>
            ) : null}
            <TerminalRunningIndicator scope={terminalScope} active={isActive} />
          </div>
        )}

        {/* Line 3 — what changed, or branch · provider · model when nothing did */}
        {!editing && rowStatus && <ChatStatusLine status={rowStatus} />}
        {!editing && !rowStatus && (
          <div className="mt-1 flex min-w-0 items-center gap-1 text-[0.6875rem] leading-tight text-muted/70">
            {branch && (
              <>
                <GitBranch size={9} strokeWidth={2.5} className="shrink-0" />
                <span className="min-w-0 truncate">{branch}</span>
                <span className="shrink-0 text-muted/40">·</span>
              </>
            )}
            <ProviderLogo provider={instance.provider} className="h-2.5 w-2.5 shrink-0" />
            {modelLabel && <span className="shrink-0 truncate">{modelLabel}</span>}
          </div>
        )}
      </div>

      {/*
        Timestamp (default) ↔ menu trigger (hover). Anchored absolutely to the
        top-right corner — the line-1 band — rather than a flex column, so the
        title and branch lines below span the full row width instead of
        reserving the timestamp's column. The menu fades in over the timestamp,
        matching the projects-mode row; shared CSS classes keep touch behavior
        consistent (menu always shown, timestamp hidden).
      */}
      {/* bottom-2.5 stretches the band to the full row height — the visible
          glyph stays on line 1 (items-start) but the tap area doesn't stop there. */}
      {!editing && (
        <span className="sidebar-slot-has-menu absolute bottom-2.5 right-2.5 top-2.5 flex w-10 items-start justify-end">
          {recencyAt > 0 && (
            <span
              className={`sidebar-timestamp-fade text-[0.625rem] leading-none ${
                rowStatus?.kind === "unread" ? "font-semibold text-accent" : "text-muted/50"
              } transition-opacity duration-150 group-hover:opacity-0${
                menuOpen ? " !opacity-0" : ""
              }`}
            >
              {formatTimeAgo(recencyAt)}
            </span>
          )}

          {menuOpen ? (
            <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <Menu.Trigger
                onClick={(e: React.MouseEvent) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                className="absolute inset-0 flex items-start justify-end rounded text-muted hover:!text-text"
              >
                <MoreVertical size={15} />
              </Menu.Trigger>
              <ChatActionsMenuContent
                instance={instance}
                activeChatId={activeChatId}
                onRename={startEditing}
              />
            </Menu.Root>
          ) : (
            <button
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMenuOpen(true);
              }}
              className="sidebar-menu-trigger absolute inset-0 flex items-start justify-end rounded text-muted/60 opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:!text-text"
            >
              <MoreVertical size={15} />
            </button>
          )}
        </span>
      )}
    </Link>
  );
}

const STATUS_TONE: Record<ChatRowStatus["kind"], string> = {
  attention: "text-warning",
  error: "text-error",
  working: "text-text",
  unread: "text-accent",
};

/** Line 3 when something changed: an icon and a word for it, in its tone. */
function ChatStatusLine({ status }: { status: ChatRowStatus }) {
  const tone = STATUS_TONE[status.kind];
  return (
    <div className="mt-1 flex min-w-0 items-center gap-1 text-[0.6875rem] leading-tight">
      {status.kind === "attention" && (
        <AlertCircle size={10} strokeWidth={2.5} className={`shrink-0 ${tone}`} />
      )}
      {status.kind === "error" && (
        <XCircle size={10} strokeWidth={2.5} className={`shrink-0 ${tone}`} />
      )}
      {status.kind === "working" && (
        <Loader2 size={10} strokeWidth={2.5} className={`shrink-0 animate-spin ${tone}`} />
      )}
      {status.kind === "unread" && (
        <span className="h-[6px] w-[6px] shrink-0 rounded-full bg-accent" aria-hidden />
      )}
      <span className={`shrink-0 ${tone} ${status.kind === "working" ? "" : "font-semibold"}`}>
        {status.label}
      </span>
      {status.kind === "unread" && status.preview && (
        <span className="min-w-0 truncate text-muted/70">· {status.preview}</span>
      )}
    </div>
  );
}
