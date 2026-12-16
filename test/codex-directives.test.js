import "./test-env.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CodexDirectiveStreamFilter,
  splitCodexBrowserComplete,
} from "../dist/server/core/providers/codex-directives.js";
import { convertCodexTranscriptEntry } from "../dist/server/core/providers/codex-transcript.js";

describe("splitCodexBrowserComplete", () => {
  it("turns a standalone directive into a completed Browser activity", () => {
    const split = splitCodexBrowserComplete(
      '::browser-complete{title="Opened Apple sign-in page"}',
      "m1",
    );
    assert.equal(split.rest, "");
    assert.deepEqual(
      split.activities.map((a) => [a.activity, a.tool, a.description, a.toolUseId]),
      [
        ["tool_use", "Browser", "Opened Apple sign-in page", "browser-complete:m1"],
        ["tool_result", "Browser", "Opened Apple sign-in page", "browser-complete:m1"],
      ],
    );
  });

  it("keeps text after the directive and unescapes the title", () => {
    const split = splitCodexBrowserComplete(
      '::browser-complete{title="Said \\"hi\\""}\nThe checks passed.',
    );
    assert.equal(split.activities[0].description, 'Said "hi"');
    assert.equal(split.rest, "The checks passed.");
  });

  it("ignores text that merely mentions a directive", () => {
    assert.equal(splitCodexBrowserComplete("Use `::browser-complete{...}` when done"), null);
    assert.equal(splitCodexBrowserComplete("::after { content: '' }"), null);
  });
});

describe("CodexDirectiveStreamFilter", () => {
  const run = (deltas) => {
    const filter = new CodexDirectiveStreamFilter();
    let text = "";
    const activities = [];
    for (const delta of deltas) {
      const out = filter.push("m1", delta);
      activities.push(...out.activities);
      text += out.rest;
    }
    text += filter.finish("m1");
    return { text, activities };
  };

  it("converts a directive split across deltas", () => {
    const { text, activities } = run(["::brow", 'ser-complete{title="Stopped ', 'browser work"}']);
    assert.equal(text, "");
    assert.equal(activities.length, 2);
    assert.equal(activities[0].description, "Stopped browser work");
  });

  it("passes ordinary text through unchanged", () => {
    assert.deepEqual(run([":", ":after is a CSS ", "pseudo-element"]), {
      text: "::after is a CSS pseudo-element",
      activities: [],
    });
    assert.deepEqual(run(["Hello", " world"]), { text: "Hello world", activities: [] });
  });

  it("releases an unterminated directive when the message completes", () => {
    const { text, activities } = run(['::browser-complete{title="cut']);
    assert.equal(text, '::browser-complete{title="cut');
    assert.equal(activities.length, 0);
  });
});

describe("Codex replay of browser-complete", () => {
  it("emits a Browser activity instead of assistant text", () => {
    const ctx = {
      pendingCalls: new Map(),
      tasks: new Map(),
      files: new Map(),
      cwd: "/tmp",
      stats: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
    };
    const results = convertCodexTranscriptEntry(
      {
        type: "event_msg",
        timestamp: "2026-12-15T01:11:49.098Z",
        payload: {
          type: "item_completed",
          item: {
            type: "AgentMessage",
            id: "msg_1",
            content: [
              {
                type: "Text",
                text: '::browser-complete{title="Checked App Store Connect access"}',
              },
            ],
            phase: "commentary",
          },
        },
      },
      ctx,
    );
    assert.deepEqual(
      results.map((r) => [r.message.type, r.message.activity, r.message.description]),
      [
        ["activity", "tool_use", "Checked App Store Connect access"],
        ["activity", "tool_result", "Checked App Store Connect access"],
      ],
    );
  });
});
