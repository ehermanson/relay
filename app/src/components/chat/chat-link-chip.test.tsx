import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent } from "./markdown-content";

describe("chat link chips in markdown", () => {
  it("chips bare and labelled chat links, and a code span that is only a link", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={
          "See relay://chat/abc-1 and [the review](relay://chat/def). `relay://chat/xyz` `cd relay://chat/xyz`"
        }
      />,
    );
    // Outside the app's providers no chat resolves, so chips render inert.
    expect(html).toContain("Unknown chat");
    expect(html).toContain("the review");
    expect(html).not.toContain("<code>relay://chat/xyz</code>");
    expect(html).toContain("<code>cd relay://chat/xyz</code>");
    // The bare link and the code-span link; the labelled one shows its label.
    expect(html.match(/Unknown chat/g)).toHaveLength(2);
    expect(html).not.toContain('href="relay://');
  });
});
