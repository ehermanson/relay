import { Link } from "@tanstack/react-router";
import { Clock } from "lucide-react";
import type { InstanceInfo } from "@shared/types";

/**
 * Breadcrumb at the top of a Chat created by an Automation run, linking back
 * to `/automations/$automationId`. Renders identically on desktop and mobile.
 */
export function AutomationRunBanner({ instance }: { instance: Pick<InstanceInfo, "automation"> }) {
  const auto = instance.automation;
  if (!auto) return null;
  const label = auto.automationName || "Automation";

  return (
    <div
      role="note"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-panel/40 px-4 py-1.5 text-[0.75rem] text-muted max-[768px]:px-3"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Clock size={13} className="shrink-0 text-accent" />
        <span className="min-w-0 truncate">
          Automation run ·{" "}
          <Link
            to="/automations/$automationId"
            params={{ automationId: auto.automationId }}
            className="font-medium text-text hover:underline max-[768px]:inline-flex max-[768px]:min-h-10 max-[768px]:items-center"
          >
            {label}
          </Link>
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {auto.outcome && (
          <span
            className={`rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              auto.outcome === "error"
                ? "bg-danger/15 text-danger"
                : auto.outcome === "attention"
                  ? "bg-warning/15 text-warning"
                  : "bg-surface-hover text-muted"
            }`}
          >
            {auto.outcome === "quiet"
              ? "Quiet"
              : auto.outcome === "attention"
                ? "Needs attention"
                : "Error"}
          </span>
        )}
      </div>
    </div>
  );
}
