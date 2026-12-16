/**
 * Codex app directives in assistant text.
 *
 * Codex Desktop renders some leaf directives (remark-directive syntax,
 * `::name{attr="…"}`) as UI instead of prose. The only one the model emits in
 * ordinary chats is the bundled browser plugin's completion marker: a standalone
 * commentary message containing only `::browser-complete{title="<headline>"}`,
 * written when a stretch of browser work ends (e.g. "Opened Apple sign-in page",
 * "Stopped browser work"). Shown as text it reads as noise and, with no
 * separator, glues onto the next message.
 *
 * Relay turns it into a completed `Browser` activity (a tool_use + tool_result
 * pair), so it renders as a quiet row in the activity stream. Live streaming and
 * transcript replay share these helpers.
 */

import type { ActivityMessage } from "#core/types.js";

const BROWSER_COMPLETE_PREFIX = "::browser-complete{";
/** A message may only *start* with the directive; anything after it is kept as text. */
const BROWSER_COMPLETE_RE =
  /^\s*::browser-complete\{\s*title\s*=\s*"((?:[^"\\\n]|\\.)*)"\s*\}[ \t]*\n*/;
/** Give up holding back a stream that hasn't closed the directive by now. */
const MAX_DIRECTIVE_LENGTH = 400;

export interface CodexDirectiveSplit {
  activities: ActivityMessage[];
  rest: string;
}

function unescapeTitle(value: string): string {
  return value.replace(/\\(.)/g, "$1").trim();
}

export function buildBrowserCompleteActivities(title: string, id?: string): ActivityMessage[] {
  const label = title || "Finished browser work";
  const toolUseId = id ? `browser-complete:${id}` : undefined;
  return [
    {
      type: "activity",
      activity: "tool_use",
      tool: "Browser",
      toolUseId,
      description: label,
    },
    {
      type: "activity",
      activity: "tool_result",
      tool: "Browser",
      toolUseId,
      description: label,
    },
  ];
}

/**
 * Split a leading `::browser-complete{title="…"}` off a complete message.
 * Returns null when the text doesn't start with one.
 */
export function splitCodexBrowserComplete(text: string, id?: string): CodexDirectiveSplit | null {
  const match = BROWSER_COMPLETE_RE.exec(text);
  if (!match) return null;
  return {
    activities: buildBrowserCompleteActivities(unescapeTitle(match[1]), id),
    rest: text.slice(match[0].length),
  };
}

/**
 * Per-message streaming filter. Holds back the start of each agent message only
 * while it could still be a directive, then either converts it or releases the
 * held text unchanged.
 */
export class CodexDirectiveStreamFilter {
  private readonly pending = new Map<string, string>();
  private readonly decided = new Set<string>();

  push(itemId: string, delta: string): CodexDirectiveSplit {
    if (this.decided.has(itemId)) return { activities: [], rest: delta };
    const buffer = (this.pending.get(itemId) ?? "") + delta;
    const head = buffer.trimStart();

    if (head.length < BROWSER_COMPLETE_PREFIX.length && BROWSER_COMPLETE_PREFIX.startsWith(head)) {
      this.pending.set(itemId, buffer);
      return { activities: [], rest: "" };
    }
    if (head.startsWith(BROWSER_COMPLETE_PREFIX)) {
      const split = splitCodexBrowserComplete(buffer, itemId);
      if (split) {
        this.release(itemId);
        return split;
      }
      if (!head.includes("\n") && head.length < MAX_DIRECTIVE_LENGTH) {
        this.pending.set(itemId, buffer);
        return { activities: [], rest: "" };
      }
    }
    this.release(itemId);
    return { activities: [], rest: buffer };
  }

  /** The message completed: release anything still held back. */
  finish(itemId: string): string {
    const held = this.pending.get(itemId) ?? "";
    this.pending.delete(itemId);
    this.decided.delete(itemId);
    return held;
  }

  /** The turn ended: release everything still held back, in arrival order. */
  finishAll(): string {
    const held = [...this.pending.values()].join("");
    this.pending.clear();
    this.decided.clear();
    return held;
  }

  private release(itemId: string): void {
    this.pending.delete(itemId);
    this.decided.add(itemId);
  }
}
