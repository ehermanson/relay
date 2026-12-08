import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { MarkdownContent } from "@/components/chat/markdown-content";

const ID = "a1111111-2222-4333-8444-555566667777";

describe("artifact link chips in markdown", () => {
  it("chips bare and labelled artifact links, and a code span that is only a link", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={`Plan: relay://artifact/${ID}@2 and [the doc](relay://artifact/${ID}), next to relay://chat/abc. \`relay://artifact/${ID}@1\` \`open relay://artifact/${ID}\``}
      />,
    );
    // Outside the app's providers nothing resolves, so chips render inert.
    expect(html).toContain(">Artifact<");
    expect(html).toContain("the doc");
    expect(html).toContain("Unknown chat");
    expect(html).not.toContain(`<code>relay://artifact/${ID}@1</code>`);
    expect(html).toContain(`<code>open relay://artifact/${ID}</code>`);
    expect(html.match(/>Artifact</g)).toHaveLength(2);
    expect(html).not.toContain('href="relay://');
  });

  it("shows the live title and pinned version from the query cache", () => {
    const client = new QueryClient();
    client.setQueryData(["artifacts", "one", ID], {
      artifact: {
        id: ID,
        accountId: "default",
        instanceId: "chat",
        title: "Launch plan",
        kind: "markdown",
        latestVersion: 3,
        createdAt: 1,
        updatedAt: 1,
      },
      versions: [],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MarkdownContent text={`See relay://artifact/${ID}@2.`} />
      </QueryClientProvider>,
    );
    expect(html).toContain("Launch plan · v2");
    expect(html).toContain("<button");
  });
});
