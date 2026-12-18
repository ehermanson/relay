import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, Clock, Info, Pause, Play, Plus, PlayCircle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { AutomationSummary } from "@shared/types";
import { formatAutomationSchedule } from "@shared/automation-schedule";
import { SidebarToggle, ViewHeader } from "@/components/ui/view-header";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { AutomationFormDialog } from "@/components/automations/automation-form-dialog";
import { useAutomations, useAutomationMutations } from "@/hooks/use-automations";
import { useProjectsQuery } from "@/hooks/use-projects-query";
import { getDesktop } from "@/lib/desktop";

function formatTimestamp(ms: number | null | undefined, tz?: string): string {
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

function statusPillClass(status: string, outcome?: string | null): string {
  if (status === "running" || status === "queued") return "bg-accent/15 text-accent";
  if (status === "failed" || status === "interrupted" || outcome === "error") {
    return "bg-danger/15 text-danger";
  }
  if (outcome === "attention") return "bg-warning/15 text-warning";
  if (status === "completed") return "bg-success/15 text-success";
  return "bg-surface-hover text-muted";
}

export function AutomationsPage() {
  const desktop = getDesktop();
  const { data: desktopPrefs } = useQuery({
    queryKey: ["desktop-preferences"],
    queryFn: () => desktop!.getPreferences(),
    enabled: !!desktop,
    staleTime: Infinity,
  });

  const [tab, setTab] = useState<"project" | "followup">("project");
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AutomationSummary | null>(null);

  const { data: projects = [] } = useProjectsQuery();
  const { data, isLoading } = useAutomations({
    projectId: projectFilter || undefined,
  });
  const { update, remove, runNow } = useAutomationMutations();

  const items = useMemo(
    () => (data?.automations ?? []).filter((a) => a.kind === tab),
    [data?.automations, tab],
  );
  const projectCount = useMemo(
    () => (data?.automations ?? []).filter((a) => a.kind === "project").length,
    [data?.automations],
  );
  const followupCount = useMemo(
    () => (data?.automations ?? []).filter((a) => a.kind === "followup").length,
    [data?.automations],
  );
  const budget = data?.budget;
  const keepRunningOff = Boolean(desktop && desktopPrefs && !desktopPrefs.closeToTray);

  const handleToggle = async (auto: AutomationSummary) => {
    try {
      await update.mutateAsync({ id: auto.id, patch: { enabled: !auto.enabled } });
      toast.success(auto.enabled ? `Paused "${auto.name}"` : `Resumed "${auto.name}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update automation");
    }
  };

  const handleRunNow = async (auto: AutomationSummary) => {
    try {
      await runNow.mutateAsync(auto.id);
      toast.success(`Started "${auto.name}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to run automation");
    }
  };

  const handleDelete = async (auto: AutomationSummary) => {
    try {
      await remove.mutateAsync(auto.id);
      toast.success(auto.kind === "followup" ? "Follow-up cancelled" : `Deleted "${auto.name}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete automation");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <ViewHeader>
        <SidebarToggle />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Clock size={15} className="shrink-0 text-accent" />
          <h1 className="truncate text-[0.9375rem] font-semibold text-text-bright">Automations</h1>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setEditing(null);
            setFormOpen(true);
          }}
        >
          <Plus size={14} />
          New automation
        </Button>
      </ViewHeader>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-4">
          {/* Honest desktop & awake notice */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/50 bg-panel/40 px-3.5 py-2.5 text-[0.75rem] text-muted">
            <div className="flex items-center gap-2">
              <Info size={14} className="shrink-0 text-accent" />
              <span>
                Automations run while Relay is running and this machine is awake. Missed runs catch
                up once when your machine wakes.
              </span>
            </div>
            {budget && (
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 font-medium ${
                  budget.exhausted ? "bg-warning/15 text-warning" : "bg-surface text-muted"
                }`}
              >
                Today: {budget.used} / {budget.limit} runs
              </span>
            )}
          </div>

          {keepRunningOff && (
            <div className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-[0.8125rem] text-warning">
              <AlertTriangle size={15} className="shrink-0" />
              <span>
                <strong>Keep running when closed</strong> is off in Desktop Settings — closing the
                Relay window will pause scheduled automations.
              </span>
            </div>
          )}

          {budget?.exhausted && (
            <div className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-[0.8125rem] text-warning">
              <AlertTriangle size={15} className="shrink-0" />
              <span>
                Daily scheduled run budget ({budget.limit}/day) reached. Manual runs and follow-ups
                still work; scheduled runs resume tomorrow.
              </span>
            </div>
          )}

          {/* Filter & tab bar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              className="flex rounded-lg border border-border bg-surface/60 p-0.5 text-[0.8125rem]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "project"}
                onClick={() => setTab("project")}
                className={`rounded-md px-3 py-1 font-medium transition-colors ${
                  tab === "project"
                    ? "bg-surface-hover text-text-bright shadow-sm"
                    : "text-muted hover:text-text"
                }`}
              >
                Standing ({projectCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "followup"}
                onClick={() => setTab("followup")}
                className={`rounded-md px-3 py-1 font-medium transition-colors ${
                  tab === "followup"
                    ? "bg-surface-hover text-text-bright shadow-sm"
                    : "text-muted hover:text-text"
                }`}
              >
                Follow-ups ({followupCount})
              </button>
            </div>

            {projects.length > 1 && (
              <select
                aria-label="Filter by project"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[0.8125rem] text-text"
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* List */}
          {isLoading ? (
            <div className="flex justify-center py-12">
              <Spinner size={20} />
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 px-6 py-12 text-center">
              <Clock size={24} className="mx-auto mb-2 text-muted/60" />
              <p className="text-[0.875rem] font-medium text-text">
                {tab === "project" ? "No automations yet" : "No scheduled follow-ups"}
              </p>
              <p className="mx-auto mt-1 max-w-md text-[0.8125rem] text-muted">
                {tab === "project"
                  ? "Schedule recurring PR reviews, daily triage, log checks, or weekly reports — or ask an agent in any chat to create one for you."
                  : 'Ask an agent in any chat to check back later (e.g. "check CI in 20 minutes") to schedule a one-shot follow-up.'}
              </p>
              {tab === "project" && (
                <Button
                  size="sm"
                  className="mt-4"
                  onClick={() => {
                    setEditing(null);
                    setFormOpen(true);
                  }}
                >
                  <Plus size={14} />
                  Create your first automation
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {items.map((auto) => {
                const scheduleText = formatAutomationSchedule({
                  scheduleKind: auto.scheduleKind,
                  cronExpr: auto.cronExpr,
                  intervalMs: auto.intervalMs,
                  runAt: auto.runAt,
                  timezone: auto.timezone,
                  preset: auto.schedulePreset,
                });
                const latest = auto.latestRun;
                return (
                  <div
                    key={auto.id}
                    className="rounded-xl border border-border/60 bg-surface-raised/40 p-4 transition-colors hover:border-border"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to="/automations/$automationId"
                            params={{ automationId: auto.id }}
                            className="truncate text-[0.9375rem] font-semibold text-text-bright hover:text-accent hover:underline"
                          >
                            {auto.name}
                          </Link>
                          {auto.projectName && (
                            <span className="rounded-full bg-surface px-2 py-0.5 text-[0.75rem] text-muted">
                              {auto.projectName}
                            </span>
                          )}
                          <span
                            className={`rounded-full px-2 py-0.5 text-[0.75rem] font-medium ${
                              auto.enabled
                                ? "bg-accent/15 text-accent"
                                : "bg-surface-hover text-muted"
                            }`}
                          >
                            {auto.enabled ? "Active" : "Paused"}
                          </span>
                          {latest && (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[0.75rem] font-medium ${statusPillClass(latest.status, latest.outcome)}`}
                            >
                              {latest.status === "completed" && latest.outcome
                                ? latest.outcome === "quiet"
                                  ? "Last: Quiet"
                                  : "Last: Attention"
                                : `Last: ${latest.status}`}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.75rem] text-muted">
                          <span>{scheduleText}</span>
                          {auto.enabled && auto.nextRunAt && (
                            <span>Next: {formatTimestamp(auto.nextRunAt, auto.timezone)}</span>
                          )}
                          <span>
                            {auto.provider ?? "Default provider"} · {auto.runtimeMode}
                          </span>
                        </div>

                        {auto.pausedReason && !auto.enabled && (
                          <p className="flex items-center gap-1.5 text-[0.75rem] text-warning">
                            <AlertTriangle size={12} className="shrink-0" />
                            {auto.pausedReason}
                          </p>
                        )}

                        {latest?.headline && (
                          <p className="truncate text-[0.8125rem] text-text/80">
                            {latest.headline}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {auto.kind === "project" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={runNow.isPending || auto.activeRunCount > 0}
                            onClick={() => handleRunNow(auto)}
                            title="Run now"
                          >
                            <PlayCircle size={14} />
                            Run
                          </Button>
                        )}
                        {auto.kind === "project" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={update.isPending}
                            onClick={() => handleToggle(auto)}
                            title={auto.enabled ? "Pause" : "Resume"}
                          >
                            {auto.enabled ? <Pause size={14} /> : <Play size={14} />}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={remove.isPending}
                          onClick={() => handleDelete(auto)}
                          title={auto.kind === "followup" ? "Cancel follow-up" : "Delete"}
                        >
                          <Trash2 size={14} className="text-muted hover:text-danger" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <AutomationFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        editing={editing}
        defaultProjectId={projectFilter || undefined}
      />
    </div>
  );
}
