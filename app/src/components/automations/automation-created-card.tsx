import { Link } from "@tanstack/react-router";
import { Clock, Pause, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { AutomationEventReference } from "@shared/types";
import { formatAutomationSchedule } from "@shared/automation-schedule";
import { useAutomationDetail, useAutomationMutations } from "@/hooks/use-automations";

function formatNextRun(ms: number | null): string {
  if (!ms) return "Paused";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

/**
 * Conspicuous inline card emitted into the creating chat when an agent
 * creates an Automation or scheduled follow-up, with 1-click Pause / Delete.
 */
export function AutomationCreatedCard({ automation }: { automation: AutomationEventReference }) {
  const { data } = useAutomationDetail(automation.automationId, { limit: 1 });
  const { update, remove } = useAutomationMutations();
  const live = data?.automation;
  const isDeleted = data === undefined ? false : !live;
  const enabled = live ? live.enabled : true;
  const nextRunAt = live ? live.nextRunAt : automation.nextRunAt;
  const isFollowup = automation.kind === "followup";
  const displaySchedule = live
    ? formatAutomationSchedule({
        scheduleKind: live.scheduleKind,
        cronExpr: live.cronExpr,
        intervalMs: live.intervalMs,
        runAt: live.runAt,
        timezone: live.timezone,
        preset: live.schedulePreset,
      })
    : automation.scheduleSummary;
  const displayMode = live ? live.runtimeMode : automation.runtimeMode;
  const displayCheckout = live
    ? (live.checkoutPath ?? automation.checkoutPath)
    : automation.checkoutPath;

  const handleToggle = async () => {
    try {
      await update.mutateAsync({ id: automation.automationId, patch: { enabled: !enabled } });
      toast.success(enabled ? "Automation paused" : "Automation resumed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update automation");
    }
  };

  const handleDelete = async () => {
    try {
      await remove.mutateAsync(automation.automationId);
      toast.success(isFollowup ? "Follow-up cancelled" : "Automation deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete automation");
    }
  };

  return (
    <div className="my-2 rounded-xl border border-border/60 bg-surface-raised/60 px-3.5 py-2.5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Clock
            size={15}
            className={enabled && !isDeleted ? "text-accent shrink-0" : "text-muted shrink-0"}
          />
          <Link
            to="/automations/$automationId"
            params={{ automationId: automation.automationId }}
            className="truncate font-medium text-text hover:text-accent hover:underline"
          >
            {live?.name ?? automation.name}
          </Link>
          <span className="rounded-full bg-surface-hover px-2 py-0.5 text-xs text-muted">
            {isFollowup ? "Follow-up" : "Automation"}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-xs ${
              isDeleted
                ? "bg-surface-hover text-muted"
                : enabled
                  ? "bg-accent/15 text-accent"
                  : "bg-warning/15 text-warning"
            }`}
          >
            {isDeleted ? "Deleted" : enabled ? "Active" : "Paused"}
          </span>
        </div>
        {!isDeleted && (
          <div className="flex items-center gap-1.5">
            {!isFollowup && (
              <button
                type="button"
                onClick={handleToggle}
                disabled={update.isPending}
                className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-surface px-2 py-1 text-xs font-medium text-text transition-colors hover:bg-surface-hover disabled:opacity-50"
              >
                {enabled ? <Pause size={11} /> : <Play size={11} />}
                {enabled ? "Pause" : "Resume"}
              </button>
            )}
            <button
              type="button"
              onClick={handleDelete}
              disabled={remove.isPending}
              className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-surface px-2 py-1 text-xs font-medium text-muted transition-colors hover:border-danger/50 hover:text-danger disabled:opacity-50"
            >
              <Trash2 size={11} />
              {isFollowup ? "Cancel" : "Delete"}
            </button>
          </div>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        <span>{displaySchedule}</span>
        {nextRunAt && !isDeleted && <span>Next: {formatNextRun(nextRunAt)}</span>}
        <span>Access: {displayMode}</span>
        {displayCheckout && (
          <span className="truncate font-mono" title={displayCheckout}>
            {displayCheckout.split("/").pop()}
          </span>
        )}
        {isDeleted && <span className="italic">(historical snapshot)</span>}
      </div>
    </div>
  );
}
