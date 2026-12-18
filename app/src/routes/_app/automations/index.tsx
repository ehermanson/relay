import { lazy } from "react";
import { createFileRoute } from "@tanstack/react-router";

const AutomationsPage = lazy(() =>
  import("@/pages/automations-page").then((m) => ({ default: m.AutomationsPage })),
);

export const Route = createFileRoute("/_app/automations/")({
  component: AutomationsPage,
});
