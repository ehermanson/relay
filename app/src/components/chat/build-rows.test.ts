import { act, renderHook } from "@testing-library/react";
import { useInstanceMessages } from "@/hooks/use-instance-messages";
import { expect, it } from "vitest";
import type { ChatItem } from "@/lib/chat-types";
import { buildRows, createRowBuilder } from "./build-rows";

it("reuses the unchanged prefix while streaming and rebuilds on timestamp or earlier changes", () => {
  const build = createRowBuilder();
  const prefix: ChatItem[] = [
    { kind: "user", text: "hello", timestamp: 1000 },
    {
      kind: "activity-group",
      activities: [{ type: "activity", activity: "tool_use", description: "read" }],
    },
  ];
  const first = build([...prefix, { kind: "assistant", text: "a", timestamp: 2000 }]);
  const next: ChatItem[] = [
    ...prefix,
    { kind: "assistant", text: "abc", timestamp: 2000, aborted: true },
  ];
  const streamed = build(next);
  expect(streamed).toEqual(buildRows(next));
  expect(streamed[1]).toBe(first[1]);
  expect(first.at(-1)).toMatchObject({ text: "a" });
  for (const items of [
    [...prefix, { kind: "assistant", text: "abc", timestamp: 9000 }],
    [{ kind: "user", text: "different" }, ...next.slice(1)],
    [...prefix, { kind: "thinking-block", text: "..." }],
    [...prefix, { kind: "thinking-block", text: "more" }],
    [],
  ] satisfies ChatItem[][])
    expect(build(items)).toEqual(buildRows(items));
});

it("matches a full rebuild after each event in a seeded mixed stream", () => {
  const build = createRowBuilder();
  const { result, unmount } = renderHook(() => useInstanceMessages());
  const instanceId = "row-builder-stream";
  act(() => result.current.setInstanceId(instanceId));
  let seed = 137;
  for (let eventSequence = 1; eventSequence <= 120; eventSequence++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const choice = seed % 10;
    const text = String(seed);
    act(() => {
      const common = { instanceId, eventSequence };
      result.current.handleMessage(
        instanceId,
        choice === 0
          ? { ...common, type: "user", text }
          : choice === 1
            ? {
                ...common,
                type: "activity",
                activity: "tool_use",
                description: "read",
                toolUseId: text,
              }
            : {
                ...common,
                type: "output",
                text: choice < 4 ? "" : text,
                thinking: choice < 4 ? text : undefined,
                isWaiting: choice === 9,
              },
      );
    });
    const items = result.current.items;
    expect(build(items)).toEqual(buildRows(items));
  }
  unmount();
});
