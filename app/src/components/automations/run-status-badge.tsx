import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";

type BadgeVariant = "default" | "accent" | "warning" | "error" | "success";

function runStatusVariant(status: string, outcome?: string | null): BadgeVariant {
  if (status === "running" || status === "queued") return "accent";
  if (status === "failed" || status === "interrupted" || outcome === "error") return "error";
  if (outcome === "attention") return "warning";
  if (status === "completed") return "success";
  return "default";
}

export function RunStatusBadge({
  status,
  outcome,
  children,
}: {
  status: string;
  outcome?: string | null;
  children: ReactNode;
}) {
  return <Badge variant={runStatusVariant(status, outcome)}>{children}</Badge>;
}
