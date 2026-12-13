import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentInfo, ProviderRequest } from "@shared/types";
import { Sidecar } from "./sidecar";

vi.mock("@/hooks/use-agent-model", () => ({ useAgentModelLabel: () => null }));
vi.mock("./agent-detail", () => ({ AgentDetail: () => null }));

it("keeps the Agents tab, summary and rows in sync through a request and completion", () => {
  const panel = (status: AgentInfo["status"], pendingRequest?: ProviderRequest) => (
    <Sidecar
      tasks={null}
      files={null}
      workingDirectory="/repo"
      tabs={["agents"]}
      activeTab="agents"
      agents={{
        a: { agentId: "a", name: "Explorer", status },
        b: { agentId: "b", name: "Reviewer", status: "completed" },
      }}
      pendingRequest={pendingRequest}
    />
  );
  const view = render(panel("running"));
  const tab = () => view.getByRole("button", { name: /^Agents/ }).textContent;
  expect(tab()).toBe("Agents1");
  view.rerender(panel("waiting"));
  expect(tab()).toBe("Agents");
  expect(view.getByText("Waiting")).toBeTruthy();
  expect(view.queryByText(/needs input/i)).toBeNull();
  view.rerender(panel("waiting", { relayAgentId: "a" } as ProviderRequest));
  expect(tab()).toBe("Agents1");
  expect(view.getByText("Needs input")).toBeTruthy();
  expect(view.getByText("needs input").parentElement?.textContent).toBe("1needs input");
  view.rerender(panel("completed"));
  expect(tab()).toBe("Agents");
  expect(view.getAllByText("Done")).toHaveLength(2);
  expect(view.getByText("done").parentElement?.textContent).toBe("2done");
  view.unmount();
});
