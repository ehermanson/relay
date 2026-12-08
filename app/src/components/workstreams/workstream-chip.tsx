/**
 * The mark a chat carries when it belongs to a Workstream: a coloured dot and
 * the Workstream's name. Colour is identity only (keyed by id), never status.
 */

import { Link, useNavigate } from "@tanstack/react-router";
import { useSidebarLayout } from "@/hooks/use-global-settings";
import { useWorkstreams } from "@/hooks/use-workstreams";
import { getWorkstreamAccent } from "@/lib/workstreams";
import { useWorkstreamUiStore } from "@/stores/workstream-ui-store";
import type { Workstream } from "@shared/types";

export function WorkstreamDot({
  workstream,
  className = "",
}: {
  workstream: Pick<Workstream, "id">;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={`h-1.5 w-1.5 shrink-0 rounded-full ${getWorkstreamAccent(workstream).dot} ${className}`}
    />
  );
}

/** Inline label for dense rows: dot + name in the accent colour, no chip chrome. */
export function WorkstreamLabel({ workstream }: { workstream: Workstream }) {
  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1 ${getWorkstreamAccent(workstream).text}`}
    >
      <WorkstreamDot workstream={workstream} />
      <span className="min-w-0 truncate">{workstream.name}</span>
    </span>
  );
}

/** A chat row's Workstream label, or nothing when the chat has none. */
export function ChatWorkstreamLabel({ instanceId }: { instanceId: string }) {
  const { workstreamFor } = useWorkstreams();
  const workstream = workstreamFor(instanceId);
  if (!workstream) return null;
  return (
    <>
      <span className="shrink-0 text-muted/40">·</span>
      <WorkstreamLabel workstream={workstream} />
    </>
  );
}

/**
 * A Projects-layout row's Workstream label on its own line, or nothing. It
 * opens the Workstream's page; the row around it is itself a link, so this is
 * a button that navigates rather than a nested anchor.
 */
export function ChatWorkstreamLine({ instanceId }: { instanceId: string }) {
  const { workstreamFor } = useWorkstreams();
  const navigate = useNavigate();
  const workstream = workstreamFor(instanceId);
  if (!workstream) return null;
  return (
    <div className="mt-0.5 flex min-w-0 text-[0.6875rem] leading-tight">
      <span
        role="link"
        tabIndex={0}
        title={`Open ${workstream.name}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void navigate({
            to: "/workstreams/$workstreamId",
            params: { workstreamId: workstream.id },
          });
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          event.stopPropagation();
          void navigate({
            to: "/workstreams/$workstreamId",
            params: { workstreamId: workstream.id },
          });
        }}
        className="min-w-0 cursor-pointer hover:underline"
      >
        <WorkstreamLabel workstream={workstream} />
      </span>
    </div>
  );
}

/**
 * Chat-header chip: opens the Workstream's page, the way back from one of its
 * chats. In the Inbox layout it also reveals the Workstream's sidebar folder.
 */
export function ChatWorkstreamChip({ instanceId }: { instanceId: string }) {
  const { workstreamFor } = useWorkstreams();
  const reveal = useWorkstreamUiStore((s) => s.reveal);
  const hasFolders = useSidebarLayout() === "inbox";
  const workstream = workstreamFor(instanceId);
  if (!workstream) return null;
  const accent = getWorkstreamAccent(workstream);
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId: workstream.id }}
      onClick={() => {
        if (hasFolders) reveal(workstream.id);
      }}
      title={`Open workstream: ${workstream.name}`}
      className={`inline-flex min-w-0 max-w-[12rem] shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-[0.6875rem] font-medium transition-opacity hover:opacity-80 max-[768px]:min-h-8 ${accent.softBg} ${accent.text}`}
    >
      <WorkstreamDot workstream={workstream} />
      <span className="min-w-0 truncate">{workstream.name}</span>
    </Link>
  );
}
