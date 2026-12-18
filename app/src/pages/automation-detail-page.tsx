import { useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  Clock,
  ExternalLink,
  Pause,
  Pencil,
  Play,
  PlayCircle,
  RotateCcw,
  Square,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { formatAutomationSchedule } from "@shared/automation-schedule";
import { SidebarToggle, ViewHeader } from "@/components/ui/view-header";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { AutomationFormDialog } from "@/components/automations/automation-form-dialog";
import { ArtifactLinkChip } from "@/components/artifacts/artifact-link-chip";
import { useAutomationDetail, useAutomationMutations } from "@/hooks/use-automations";

function formatTime(ms: number | null | undefined, tz?: string): string {
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(tz ? { timeZone: tz } : {}),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function formatDuration(start?: number | null, end?: number | null): string {
  if (!start || !end) return "—";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

export function AutomationDetailPage() {
  const { automationId } = useParams({ strict: false }) as { automationId: string };
  const navigate = useNavigate();
  const [editOpen, setEditOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const limit = 25;

  const { data, isLoading } = useAutomationDetail(automationId, { limit, offset });
  const { update, remove, runNow, cancelRun } = useAutomationMutations();

  const auto = data?.automation;
  const runs = data?.runs ?? [];
  const totalRuns = data?.totalRuns ?? 0;

  if (isLoading) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        <ViewHeader>
          <SidebarToggle />
          <span className="text-[0.875rem] font-medium text-text-bright">Automation</span>
        </ViewHeader>
        <div className="flex flex-1 items-center justify-center">
          <Spinner size={20} />
        </div>
      </div>
    );
  }

  if (!auto) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        <ViewHeader>
          <SidebarToggle />
          <Link
            to="/automations"
            className="inline-flex items-center gap-1.5 text-[0.875rem] font-medium text-muted hover:text-text"
          >
            <ArrowLeft size={14} />
            Automations
          </Link>
        </ViewHeader>
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[0.875rem] text-muted">
          This automation was deleted or belongs to another account.
        </div>
      </div>
    );
  }

  const scheduleText = formatAutomationSchedule({
    scheduleKind: auto.scheduleKind,
    cronExpr: auto.cronExpr,
    intervalMs: auto.intervalMs,
    runAt: auto.runAt,
    timezone: auto.timezone,
    preset: auto.schedulePreset,
  });

  const handleToggle = async () => {
    try {
      await update.mutateAsync({ id: auto.id, patch: { enabled: !auto.enabled } });
      toast.success(auto.enabled ? "Automation paused" : "Automation resumed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update automation");
    }
  };

  const handleRunNow = async () => {
    try {
      await runNow.mutateAsync(auto.id);
      toast.success(`Started "${auto.name}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to run automation");
    }
  };

  const handleDelete = async () => {
    try {
      await remove.mutateAsync(auto.id);
      toast.success("Automation deleted");
      void navigate({ to: "/automations" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete automation");
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      await cancelRun.mutateAsync({ automationId: auto.id, runId });
      toast.success("Run cancelled");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to cancel run");
    }
  };

  const projectSlug = auto.projectSlug ?? auto.projectId;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <ViewHeader>
        <SidebarToggle />
        <Link
          to="/automations"
          className="inline-flex shrink-0 items-center gap-1 text-[0.8125rem] text-muted hover:text-text"
        >
          <ArrowLeft size={14} />
          Automations
        </Link>
        <span className="text-muted/40">/</span>
        <h1 className="min-w-0 flex-1 truncate text-[0.9375rem] font-semibold text-text-bright">
          {auto.name}
        </h1>
        <div className="flex shrink-0 items-center gap-1.5">
          {auto.kind === "project" && (
            <>
              <Button
                size="sm"
                onClick={handleRunNow}
                disabled={runNow.isPending || auto.activeRunCount > 0}
              >
                <PlayCircle size={14} />
                Run now
              </Button>
              <Button size="sm" variant="ghost" onClick={handleToggle} disabled={update.isPending}>
                {auto.enabled ? <Pause size={14} /> : <Play size={14} />}
                {auto.enabled ? "Pause" : "Resume"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditOpen(true)}>
                <Pencil size={14} />
                Edit
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" onClick={handleDelete} disabled={remove.isPending}>
            <Trash2 size={14} className="text-muted hover:text-danger" />
          </Button>
        </div>
      </ViewHeader>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-5">
          {auto.pausedReason && !auto.enabled && (
            <div className="flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-[0.8125rem] text-warning">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">Paused automatically</p>
                <p>{auto.pausedReason}</p>
              </div>
            </div>
          )}

          {/* Configuration summary */}
          <div className="rounded-xl border border-border/60 bg-surface-raised/40 p-4">
            <div className="grid grid-cols-2 gap-3 text-[0.8125rem] sm:grid-cols-4">
              <div>
                <div className="text-[0.6875rem] uppercase tracking-wider text-muted">Status</div>
                <div className="mt-0.5 font-medium text-text">
                  {auto.enabled ? "Active" : "Paused"}
                </div>
              </div>
              <div>
                <div className="text-[0.6875rem] uppercase tracking-wider text-muted">Schedule</div>
                <div className="mt-0.5 font-medium text-text">{scheduleText}</div>
              </div>
              <div>
                <div className="text-[0.6875rem] uppercase tracking-wider text-muted">Next run</div>
                <div className="mt-0.5 font-medium text-text">
                  {auto.enabled ? formatTime(auto.nextRunAt, auto.timezone) : "Paused"}
                </div>
              </div>
              <div>
                <div className="text-[0.6875rem] uppercase tracking-wider text-muted">Runtime</div>
                <div className="mt-0.5 font-medium text-text">
                  {auto.provider ?? "Default"} · {auto.runtimeMode}
                </div>
              </div>
            </div>

            <div className="mt-4 border-t border-border/40 pt-3">
              <div className="text-[0.6875rem] uppercase tracking-wider text-muted">Prompt</div>
              <pre className="mt-1 whitespace-pre-wrap font-sans text-[0.8125rem] text-text/90">
                {auto.prompt}
              </pre>
            </div>
          </div>

          {/* Run history */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-[0.875rem] font-semibold text-text-bright">
                Run history ({totalRuns})
              </h2>
            </div>

            {runs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/60 px-6 py-8 text-center text-[0.8125rem] text-muted">
                <Clock size={18} className="mx-auto mb-1.5 text-muted/60" />
                No runs recorded yet.
              </div>
            ) : (
              <div className="divide-y divide-border/40 rounded-xl border border-border/60 bg-surface-raised/30">
                {runs.map((run) => {
                  const isActive = run.status === "running" || run.status === "queued";
                  const canRetry =
                    auto.kind === "project" &&
                    (run.status === "failed" || run.status === "interrupted");
                  return (
                    <div
                      key={run.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[0.8125rem]"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[0.75rem] font-medium ${
                              isActive
                                ? "bg-accent/15 text-accent"
                                : run.status === "failed" || run.status === "interrupted"
                                  ? "bg-danger/15 text-danger"
                                  : run.outcome === "attention"
                                    ? "bg-warning/15 text-warning"
                                    : run.status === "completed"
                                      ? "bg-success/15 text-success"
                                      : "bg-surface-hover text-muted"
                            }`}
                          >
                            {run.status === "completed" && run.outcome
                              ? run.outcome === "quiet"
                                ? "Completed · Quiet"
                                : "Completed · Attention"
                              : run.status}
                          </span>
                          <span className="text-[0.75rem] text-muted">
                            {run.trigger} ·{" "}
                            {formatTime(run.startedAt ?? run.scheduledFor, auto.timezone)}
                          </span>
                          {run.startedAt && run.endedAt && (
                            <span className="text-[0.75rem] text-muted">
                              ({formatDuration(run.startedAt, run.endedAt)})
                            </span>
                          )}
                        </div>
                        {run.headline && <p className="text-text/90">{run.headline}</p>}
                        {run.error && run.error !== run.headline && (
                          <p className="text-[0.75rem] text-danger">{run.error}</p>
                        )}
                        {run.artifactId && (
                          <div className="pt-0.5">
                            <ArtifactLinkChip
                              artifact={{ id: run.artifactId }}
                              className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-surface px-2 py-0.5 text-[0.75rem] text-text hover:border-accent"
                            />
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isActive && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleCancelRun(run.id)}
                            disabled={cancelRun.isPending}
                          >
                            <Square size={12} />
                            Cancel
                          </Button>
                        )}
                        {canRetry && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={handleRunNow}
                            disabled={runNow.isPending || auto.activeRunCount > 0}
                          >
                            <RotateCcw size={12} />
                            Retry
                          </Button>
                        )}
                        {run.instanceId ? (
                          <Link
                            to="/projects/$projectId/chats/$chatId"
                            params={{ projectId: projectSlug, chatId: run.instanceId }}
                            className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-surface px-2.5 py-1 text-[0.75rem] font-medium text-text transition-colors hover:border-accent hover:text-accent"
                          >
                            Open chat
                            <ExternalLink size={11} />
                          </Link>
                        ) : (
                          run.status === "completed" && (
                            <span className="text-[0.75rem] text-muted">Chat expired</span>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {totalRuns > limit && (
              <div className="flex items-center justify-between pt-2 text-[0.75rem] text-muted">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - limit))}
                >
                  Newer
                </Button>
                <span>
                  Showing {offset + 1}–{Math.min(offset + runs.length, totalRuns)} of {totalRuns}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={offset + limit >= totalRuns}
                  onClick={() => setOffset(offset + limit)}
                >
                  Older
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>

      {auto.kind === "project" && (
        <AutomationFormDialog open={editOpen} onOpenChange={setEditOpen} editing={auto} />
      )}
    </div>
  );
}
