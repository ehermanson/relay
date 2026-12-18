import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { InstanceInfo } from "@shared/types";
import {
  isUnsurfacedAutomationRun,
  parseAutomationLinkHref,
  splitAutomationLinks,
} from "./automations";
import { buildInboxEntries } from "./inbox";
import { MarkdownContent } from "@/components/chat/markdown-content";

function makeChat(overrides: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    id: overrides.id ?? "chat-1",
    provider: "claude",
    name: overrides.name ?? "Test chat",
    workingDirectory: "/repo",
    status: "idle",
    createdAt: 1000,
    lastActivityAt: 2000,
    ...overrides,
  };
}

describe("automations frontend helpers", () => {
  it("parses and splits relay://automation/<id> links", () => {
    expect(parseAutomationLinkHref("relay://automation/abc-123")).toBe("abc-123");
    expect(parseAutomationLinkHref("relay://automation/abc-123/")).toBe("abc-123");
    expect(parseAutomationLinkHref("relay://automation/")).toBeNull();
    expect(parseAutomationLinkHref("relay://chat/abc-123")).toBeNull();

    expect(
      splitAutomationLinks("Created relay://automation/auto-1, and relay://automation/auto-2."),
    ).toEqual([
      { kind: "text", text: "Created " },
      { kind: "automation", href: "relay://automation/auto-1" },
      { kind: "text", text: ", and " },
      { kind: "automation", href: "relay://automation/auto-2" },
      { kind: "text", text: "." },
    ]);
  });

  it("hides unsurfaced automation runs from inbox while showing surfaced runs", () => {
    const quietRun = makeChat({
      id: "quiet-run",
      automation: { automationId: "a1", runId: "r1", outcome: "quiet" },
    });
    const surfacedRun = makeChat({
      id: "surfaced-run",
      automation: {
        automationId: "a1",
        runId: "r2",
        outcome: "attention",
        surfacedAt: 5000,
      },
    });
    const normalChat = makeChat({ id: "normal" });

    expect(isUnsurfacedAutomationRun(quietRun)).toBe(true);
    expect(isUnsurfacedAutomationRun(surfacedRun)).toBe(false);
    expect(isUnsurfacedAutomationRun(normalChat)).toBe(false);

    const entries = buildInboxEntries([
      {
        dir: "/repo",
        name: "demo",
        projectId: "demo",
        groupInstances: [quietRun, surfacedRun, normalChat],
      },
    ]);
    expect(entries.map((e) => e.instance.id).sort()).toEqual(["normal", "surfaced-run"]);
  });

  it("renders bare and backtick-wrapped relay://automation/<id> references as chips", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={
          "Scheduled relay://automation/auto-1 and [Daily triage](relay://automation/auto-2). `relay://automation/auto-3` `open relay://automation/auto-3`"
        }
      />,
    );
    expect(html).toContain("Automation");
    expect(html).toContain("Daily triage");
    expect(html).not.toContain("<code>relay://automation/auto-3</code>");
    expect(html).toContain("<code>open relay://automation/auto-3</code>");
  });
});
