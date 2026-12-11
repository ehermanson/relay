import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerEditor } from "./composer-editor";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function paste(text: string) {
  const onChange = vi.fn();
  const { getByRole } = render(
    <ComposerEditor value="" placeholder="Message" onChange={onChange} />,
  );
  const editor = getByRole("textbox");
  await act(async () => editor.focus());

  // Lexical checks the event class. jsdom doesn't provide a clipboard.
  class ClipboardEvent extends Event {
    clipboardData = { getData: (type: string) => (type === "text/plain" ? text : "") };
  }
  vi.stubGlobal("ClipboardEvent", ClipboardEvent);
  await act(async () => {
    fireEvent(editor, new ClipboardEvent("paste", { bubbles: true, cancelable: true }));
  });
  expect(onChange).toHaveBeenLastCalledWith(text, text.length);
  return editor;
}

it("pastes Markdown with bold text immediately after bullet and quote markers", async () => {
  const text = "# Notes\n\n- **bold** and `code`\n> **quoted**\n".repeat(100);
  const editor = await paste(text);
  expect(editor.querySelectorAll('[data-composer-line~="bullet"]')).toHaveLength(100);
  expect(editor.querySelectorAll('[data-composer-line~="quote"]')).toHaveLength(100);
  expect(editor.querySelectorAll("strong")).toHaveLength(300);
});

it("preserves the entire paste above the Markdown decoration limit", async () => {
  const text = ("- **bold** " + "x".repeat(500) + "\n\n").repeat(60);
  const editor = await paste(text);
  expect(editor.querySelector("strong")).toBeNull();
});
