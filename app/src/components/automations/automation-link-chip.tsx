import { useContext } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Clock } from "lucide-react";
import { useAutomationDetail } from "@/hooks/use-automations";

/**
 * A `relay://automation/<id>` link chip: clock icon and live automation name,
 * navigating directly to `/automations/$automationId`. Outside app providers
 * (bare markdown in unit tests) it renders inert.
 */
export function AutomationLinkChip({
  automationId,
  label,
  className,
}: {
  automationId: string;
  label?: string;
  className: string;
}) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return (
      <span className={className}>
        <Clock size={12} className="h-3 w-3 shrink-0 text-muted" />
        <span className="max-w-[16rem] truncate">{label ?? "Automation"}</span>
      </span>
    );
  }
  return <LiveAutomationLinkChip automationId={automationId} label={label} className={className} />;
}

function LiveAutomationLinkChip({
  automationId,
  label,
  className,
}: {
  automationId: string;
  label?: string;
  className: string;
}) {
  const { data, isLoading } = useAutomationDetail(automationId, { limit: 1 });
  const summary = data?.automation;
  if (!summary) {
    return (
      <span className={className} title={isLoading ? undefined : "Automation not available"}>
        <Clock size={12} className="h-3 w-3 shrink-0 text-muted" />
        <span className="max-w-[16rem] truncate">
          {label ?? (isLoading ? "Automation" : "Deleted automation")}
        </span>
      </span>
    );
  }

  return (
    <Link
      to="/automations/$automationId"
      params={{ automationId: summary.id }}
      className={`${className} cursor-pointer`}
      title={summary.enabled ? `${summary.name} (active)` : `${summary.name} (paused)`}
    >
      <Clock
        size={12}
        className={`h-3 w-3 shrink-0 ${summary.enabled ? "text-accent" : "text-muted"}`}
      />
      <span className="max-w-[16rem] truncate">{label ?? summary.name}</span>
    </Link>
  );
}
