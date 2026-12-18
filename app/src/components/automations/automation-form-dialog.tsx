import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Calendar, Clock } from "lucide-react";
import { toast } from "sonner";
import type {
  Automation,
  AutomationPushPolicy,
  AutomationSchedulePreset,
  ProviderKind,
  ProviderRuntimeMode,
} from "@shared/types";
import {
  DEFAULT_AUTOMATION_TIMEOUT_MS,
  USER_MIN_RECURRING_INTERVAL_MS,
  formatLocalDateTimeInTimezone,
  getHostTimezone,
  parseLocalDateTimeInTimezone,
  presetToSchedule,
  previewNextRuns,
  validateAutomationSchedule,
} from "@shared/automation-schedule";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAvailableProviders } from "@/hooks/use-available-providers";
import { useProviderModels } from "@/hooks/use-provider-models";
import { useProjectsQuery } from "@/hooks/use-projects-query";
import { useWorkstreams } from "@/hooks/use-workstreams";
import { useAutomationCheckouts, useAutomationMutations } from "@/hooks/use-automations";

const DAYS = [
  { value: 0, label: "Sun" },
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
];

type PresetMode = "daily" | "weekdays" | "weekly" | "interval" | "once" | "cron";

function inferPresetMode(existing?: Automation | null): PresetMode {
  if (!existing) return "daily";
  if (existing.schedulePreset) return existing.schedulePreset.kind;
  if (existing.scheduleKind === "interval") return "interval";
  if (existing.scheduleKind === "once") return "once";
  return "cron";
}

function toDatetimeLocalValue(ms: number, timezone: string): string {
  return formatLocalDateTimeInTimezone(ms, timezone);
}

export function AutomationFormDialog({
  open,
  onOpenChange,
  editing,
  defaultProjectId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: Automation | null;
  defaultProjectId?: string;
}) {
  const { data: projects = [] } = useProjectsQuery();
  const { providers } = useAvailableProviders();
  const { workstreams } = useWorkstreams();
  const { create, update } = useAutomationMutations();

  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [projectId, setProjectId] = useState("");
  const [checkoutPath, setCheckoutPath] = useState<string>("");
  const [workstreamId, setWorkstreamId] = useState<string>("");
  const [presetMode, setPresetMode] = useState<PresetMode>("daily");
  const [hour, setHour] = useState(9);
  const [minute, setMinute] = useState(0);
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 3, 5]);
  const [everyMinutes, setEveryMinutes] = useState(60);
  const [onceLocal, setOnceLocal] = useState(() =>
    toDatetimeLocalValue(Date.now() + 3_600_000, getHostTimezone()),
  );
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [timezone, setTimezone] = useState(() => getHostTimezone());
  const [provider, setProvider] = useState<ProviderKind>("claude");
  const [model, setModel] = useState<string>("");
  const [runtimeMode, setRuntimeMode] = useState<ProviderRuntimeMode>("full-access");
  const [pushPolicy, setPushPolicy] = useState<AutomationPushPolicy>("attention");
  const [timeoutMinutes, setTimeoutMinutes] = useState(
    Math.round(DEFAULT_AUTOMATION_TIMEOUT_MS / 60_000),
  );
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    if (editing) {
      setName(editing.name);
      setPrompt(editing.prompt);
      setProjectId(editing.projectId);
      setCheckoutPath(editing.checkoutPath ?? "");
      setWorkstreamId(editing.workstreamId ?? "");
      setPresetMode(inferPresetMode(editing));
      const p = editing.schedulePreset;
      if (p && (p.kind === "daily" || p.kind === "weekdays" || p.kind === "weekly")) {
        setHour(p.hour);
        setMinute(p.minute);
        if (p.kind === "weekly") setDaysOfWeek(p.daysOfWeek);
      }
      const tz = editing.timezone || getHostTimezone();
      if (editing.intervalMs) setEveryMinutes(Math.max(5, Math.round(editing.intervalMs / 60_000)));
      if (editing.runAt) setOnceLocal(toDatetimeLocalValue(editing.runAt, tz));
      if (editing.cronExpr) setCronExpr(editing.cronExpr);
      setTimezone(tz);
      setProvider(editing.provider ?? providers[0]?.provider ?? "claude");
      setModel(editing.model ?? "");
      setRuntimeMode(editing.runtimeMode);
      setPushPolicy(editing.pushPolicy);
      setTimeoutMinutes(Math.round(editing.timeoutMs / 60_000));
    } else {
      setName("");
      setPrompt("");
      setProjectId(defaultProjectId || projects[0]?.id || "");
      setCheckoutPath("");
      setWorkstreamId("");
      setPresetMode("daily");
      setHour(9);
      setMinute(0);
      setDaysOfWeek([1, 3, 5]);
      setEveryMinutes(60);
      const tz = getHostTimezone();
      setOnceLocal(toDatetimeLocalValue(Date.now() + 3_600_000, tz));
      setCronExpr("0 9 * * 1-5");
      setTimezone(tz);
      const firstProvider = providers[0]?.provider ?? "claude";
      setProvider(firstProvider);
      setModel("");
      setRuntimeMode("full-access");
      setPushPolicy("attention");
      setTimeoutMinutes(Math.round(DEFAULT_AUTOMATION_TIMEOUT_MS / 60_000));
    }
  }, [open, editing, defaultProjectId, projects, providers]);

  const { availableProviderModels, capabilities } = useProviderModels(provider);
  const { data: checkouts = [] } = useAutomationCheckouts(projectId || undefined);

  const offeredModes = useMemo(() => {
    const raw = Object.keys(capabilities.runtimeModes ?? {}) as ProviderRuntimeMode[];
    const filtered = raw.filter((m) => m !== "plan");
    return filtered.length > 0
      ? filtered
      : (["approval-required", "full-access"] as ProviderRuntimeMode[]);
  }, [capabilities.runtimeModes]);

  useEffect(() => {
    if (!offeredModes.includes(runtimeMode)) {
      // Never silently escalate an unsupported mode to `full-access`; step down to a narrower mode.
      const saferFallback =
        offeredModes.find((m) => m === "auto" || m === "writes-only") ??
        offeredModes.find((m) => m === "approval-required") ??
        offeredModes[0];
      if (saferFallback) setRuntimeMode(saferFallback);
    }
  }, [offeredModes, runtimeMode]);

  const schedulePresetResult:
    | { ok: true; preset: AutomationSchedulePreset }
    | { ok: false; error: string } = useMemo(() => {
    switch (presetMode) {
      case "interval":
        return { ok: true, preset: { kind: "interval", everyMinutes } };
      case "daily":
        return { ok: true, preset: { kind: "daily", hour, minute } };
      case "weekdays":
        return { ok: true, preset: { kind: "weekdays", hour, minute } };
      case "weekly":
        return { ok: true, preset: { kind: "weekly", daysOfWeek, hour, minute } };
      case "once": {
        const parsed = parseLocalDateTimeInTimezone(
          onceLocal,
          timezone.trim() || getHostTimezone(),
        );
        if (parsed === null) {
          return {
            ok: false,
            error: "Enter a valid date and time in the selected timezone.",
          };
        }
        return { ok: true, preset: { kind: "once", runAt: parsed } };
      }
      case "cron":
        return { ok: true, preset: { kind: "cron", expr: cronExpr } };
    }
  }, [presetMode, everyMinutes, hour, minute, daysOfWeek, onceLocal, cronExpr, timezone]);

  const schedulePreview = useMemo(() => {
    if (!schedulePresetResult.ok) {
      return { error: schedulePresetResult.error, runs: [] as number[] };
    }
    const converted = presetToSchedule(schedulePresetResult.preset, timezone);
    if (!converted.ok) return { error: converted.error, runs: [] as number[] };
    const validated = validateAutomationSchedule(converted.spec, {
      kind: "project",
      minIntervalMs: USER_MIN_RECURRING_INTERVAL_MS,
      allowPastOnce: Boolean(editing && !editing.enabled),
    });
    if (!validated.ok) return { error: validated.error, runs: [] as number[] };
    return {
      error: null,
      runs: previewNextRuns(validated.spec, 3),
    };
  }, [schedulePresetResult, timezone, editing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    if (!schedulePresetResult.ok || schedulePreview.error) {
      setSubmitError(schedulePreview.error ?? "Invalid schedule.");
      return;
    }
    try {
      const common = {
        name: name.trim(),
        prompt: prompt.trim(),
        workstreamId: workstreamId || null,
        schedulePreset: schedulePresetResult.preset,
        timezone: timezone.trim() || getHostTimezone(),
        provider,
        model: model || null,
        runtimeMode,
        checkoutPath: checkoutPath || null,
        pushPolicy,
        timeoutMs: Math.max(1, Math.min(240, timeoutMinutes)) * 60_000,
      };
      if (editing) {
        await update.mutateAsync({ id: editing.id, patch: common });
        toast.success("Automation updated");
      } else {
        if (!projectId) {
          setSubmitError("Select a project.");
          return;
        }
        await create.mutateAsync({ ...common, projectId, kind: "project" });
        toast.success("Automation created");
      }
      onOpenChange(false);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Failed to save automation");
    }
  };

  const toggleDay = (day: number) => {
    setDaysOfWeek((prev) =>
      prev.includes(day)
        ? prev.length > 1
          ? prev.filter((d) => d !== day)
          : prev
        : [...prev, day].sort(),
    );
  };

  const isBusy = create.isPending || update.isPending;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="max-w-xl" className="max-h-[90vh] overflow-y-auto p-5">
        <Dialog.Header>
          <Dialog.Title>{editing ? "Edit Automation" : "New Automation"}</Dialog.Title>
          <Dialog.Close />
        </Dialog.Header>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-sm">
          <div>
            <label className="mb-1 block text-xs font-medium text-muted">Name</label>
            <input
              type="text"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Daily PR triage"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">Project</label>
              <select
                value={projectId}
                disabled={Boolean(editing)}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  setCheckoutPath("");
                }}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none disabled:opacity-60"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-muted">Checkout</label>
              <select
                value={checkoutPath}
                onChange={(e) => setCheckoutPath(e.target.value)}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
              >
                <option value="">Main checkout</option>
                {checkouts
                  .filter((c) => !c.isMain)
                  .map((c) => (
                    <option key={c.path} value={c.path}>
                      Worktree: {c.branch} ({c.path.split("/").pop()})
                    </option>
                  ))}
              </select>
            </div>
          </div>

          {workstreams.length > 0 && (
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">
                Workstream (optional — shares README, STATUS & artifacts across runs)
              </label>
              <select
                value={workstreamId}
                onChange={(e) => setWorkstreamId(e.target.value)}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
              >
                <option value="">None</option>
                {workstreams
                  .filter((w) => w.status !== "done")
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </select>
            </div>
          )}

          <div>
            <label className="mb-1 block text-xs font-medium text-muted">
              Instructions / Prompt
            </label>
            <textarea
              required
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="What should the agent inspect, review, or publish on each run?"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
            />
          </div>

          {/* Schedule section */}
          <div className="space-y-3 rounded-xl border border-border/60 bg-surface-raised/40 p-3.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
              <Calendar size={12} />
              Schedule
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["daily", "Daily"],
                  ["weekdays", "Weekdays"],
                  ["weekly", "Weekly"],
                  ["interval", "Interval"],
                  ["once", "One-shot"],
                  ["cron", "Cron"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPresetMode(mode)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    presetMode === mode
                      ? "bg-accent text-on-accent"
                      : "bg-surface text-muted hover:bg-surface-hover hover:text-text"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {(presetMode === "daily" || presetMode === "weekdays" || presetMode === "weekly") && (
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <label className="text-xs text-muted">Time</label>
                  <input
                    type="time"
                    value={`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`}
                    onChange={(e) => {
                      const [h, m] = e.target.value.split(":").map(Number);
                      if (Number.isInteger(h)) setHour(h);
                      if (Number.isInteger(m)) setMinute(m);
                    }}
                    className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm text-text"
                  />
                </div>
                {presetMode === "weekly" && (
                  <div className="flex flex-wrap gap-1">
                    {DAYS.map((d) => (
                      <button
                        key={d.value}
                        type="button"
                        onClick={() => toggleDay(d.value)}
                        className={`rounded-md px-2 py-1 text-xs font-medium ${
                          daysOfWeek.includes(d.value)
                            ? "bg-accent/20 text-accent"
                            : "bg-surface text-muted hover:text-text"
                        }`}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {presetMode === "interval" && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted">Every</span>
                <input
                  type="number"
                  min={5}
                  max={525600}
                  value={everyMinutes}
                  onChange={(e) => setEveryMinutes(Math.max(5, Number(e.target.value) || 5))}
                  className="w-24 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm text-text"
                />
                <span className="text-xs text-muted">minutes (min 5)</span>
              </div>
            )}

            {presetMode === "once" && (
              <input
                type="datetime-local"
                value={onceLocal}
                onChange={(e) => setOnceLocal(e.target.value)}
                className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm text-text"
              />
            )}

            {presetMode === "cron" && (
              <div>
                <input
                  type="text"
                  value={cronExpr}
                  onChange={(e) => setCronExpr(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  className="w-full rounded-lg border border-border bg-surface px-3 py-1.5 font-mono text-sm text-text"
                />
                <p className="mt-1 text-xs text-muted">
                  5-field POSIX cron: minute hour day month weekday
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5">
                <label className="text-muted">Timezone</label>
                <input
                  type="text"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="w-44 rounded-md border border-border bg-surface px-2 py-1 text-xs text-text"
                />
              </div>
            </div>

            {schedulePreview.error ? (
              <p className="text-xs text-danger">{schedulePreview.error}</p>
            ) : (
              schedulePreview.runs.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                  <Clock size={12} className="shrink-0" />
                  <span>Next:</span>
                  {schedulePreview.runs.map((ts, idx) => (
                    <span key={ts} className="rounded bg-surface px-1.5 py-0.5 text-text/90">
                      {new Intl.DateTimeFormat(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                        timeZone: timezone,
                      }).format(new Date(ts))}
                      {idx < schedulePreview.runs.length - 1 ? "" : ""}
                    </span>
                  ))}
                </div>
              )
            )}
          </div>

          {/* Provider / Model / Mode */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">Provider</label>
              <select
                value={provider}
                onChange={(e) => {
                  setProvider(e.target.value as ProviderKind);
                  setModel("");
                }}
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm text-text"
              >
                {providers.map((p) => (
                  <option key={p.provider} value={p.provider}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">Model</label>
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm text-text"
              >
                <option value="">Provider default</option>
                {availableProviderModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">Access mode</label>
              <select
                value={runtimeMode}
                onChange={(e) => setRuntimeMode(e.target.value as ProviderRuntimeMode)}
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm text-text"
              >
                {offeredModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {capabilities.runtimeModes?.[mode]?.label ?? mode}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {runtimeMode === "approval-required" && (
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>
                In <strong>approval-required</strong> mode, unattended runs will pause and notify
                you at the first tool prompt requiring approval (auto-cancels after 24h unanswered).
              </span>
            </div>
          )}

          {/* Notifications & Timeout */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">
                Push notifications
              </label>
              <select
                value={pushPolicy}
                onChange={(e) => setPushPolicy(e.target.value as AutomationPushPolicy)}
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm text-text"
              >
                <option value="attention">When attention needed or error</option>
                <option value="always">Every run</option>
                <option value="off">Push off (errors still surface in Inbox)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-muted">
                Active timeout (minutes, max 240)
              </label>
              <input
                type="number"
                min={1}
                max={240}
                value={timeoutMinutes}
                onChange={(e) =>
                  setTimeoutMinutes(Math.max(1, Math.min(240, Number(e.target.value) || 60)))
                }
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text"
              />
            </div>
          </div>

          {submitError && <p className="text-xs text-danger">{submitError}</p>}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isBusy || Boolean(schedulePreview.error)}>
              {isBusy ? "Saving…" : editing ? "Save changes" : "Create automation"}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
