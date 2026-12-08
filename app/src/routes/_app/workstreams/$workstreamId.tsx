import { lazy } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { validateWorkstreamSearch } from "@/routes/_app/workstreams/-search";

const WorkstreamPage = lazy(() =>
  import("@/pages/workstream-page").then((m) => ({ default: m.WorkstreamPage })),
);

export const Route = createFileRoute("/_app/workstreams/$workstreamId")({
  component: WorkstreamPage,
  validateSearch: validateWorkstreamSearch,
});
