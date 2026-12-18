import { lazy } from "react";
import { createFileRoute } from "@tanstack/react-router";

const AutomationDetailPage = lazy(() =>
  import("@/pages/automation-detail-page").then((m) => ({ default: m.AutomationDetailPage })),
);

export const Route = createFileRoute("/_app/automations/$automationId")({
  component: AutomationDetailPage,
});
