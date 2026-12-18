import type {
  AsideSessionInfo,
  ChatAutomation,
  ProviderContextBlock,
  ChatDelegation,
  ReviewSessionInfo,
  ProviderSessionBootstrap,
  ProviderSessionContext,
} from "#core/types.js";

export const TASK_CONTEXT_BLOCK_KIND = "task_guidance";
export const CUSTOM_INSTRUCTIONS_BLOCK_KIND = "custom_instructions";
export const RUNTIME_CONTEXT_PREFIX = "Runtime context for this turn:";

/** Kept for recognizing bootstrap prompts recorded before task files moved to Markdown. */
export const LEGACY_TASK_CONTEXT_MSG =
  "This project tracks tasks in .relay/tasks.json (Relay-managed snapshot JSON). " +
  "Do not create a task for every request. Create a task only when explicitly asked, pick up an existing task when explicitly asked or when the request clearly matches one, and otherwise just do the work without creating a new task. Ask if unsure whether a request should map to a task. " +
  "Fields: id (8-char hex), title, description (markdown), status (open|in_progress|done), " +
  "priority (0-4), type (epic|task|bug), tags (string[]), parent (nullable task ID), " +
  "blockedBy (task ID[]), createdAt, updatedAt (ISO timestamps). " +
  "Blocked status is auto-derived from unresolved blockedBy refs. " +
  "When asked to pick up a task (e.g. 'pick up task a1b2c3d4'), read .relay/tasks.json to find it.";

export const TASK_CONTEXT_MSG =
  "This project tracks tasks as Markdown files under .relay/tasks/. " +
  "Do not create a task for every request. Create a task only when explicitly asked, pick up an existing task when explicitly asked or when the request clearly matches one, and otherwise just do the work without creating a new task. Ask if unsure whether a request should map to a task. " +
  "Use `relay tasks` commands from the current working directory to list, inspect, create, update, comment on, validate, and archive tasks so edits follow the shared validation and concurrency rules. " +
  "Task IDs may be legacy IDs or UUIDs. Stored statuses are open, in_progress, done, and cancelled; blocked is derived from unresolved blockers. " +
  "When asked to pick up work, use `relay tasks list --ready --json`, choose priority 0 before higher numbers, inspect it with `relay tasks show <id>`, and update it through the CLI.";

const TASK_CONTEXT_FOLLOWUP =
  "Do not mention, restate, or acknowledge the task-tracking guidance unless the user directly asks about tasks.";

function renderBlocks(
  title: string,
  blocks: ProviderContextBlock[],
  preface?: string,
): string | undefined {
  if (blocks.length === 0) return undefined;
  const sections = blocks.map((block) => {
    const header = block.source ? `## ${block.title} (${block.source})` : `## ${block.title}`;
    return `${header}\n${block.text.trim()}`;
  });
  return [title, preface, ...sections].filter(Boolean).join("\n\n");
}

export function buildSessionBootstrapContext(options: {
  customInstructionBlocks?: ProviderContextBlock[];
  relayInstructionBlocks?: ProviderContextBlock[];
  includeTaskContext?: boolean;
}): ProviderSessionBootstrap | undefined {
  const customInstructionBlocks = options.customInstructionBlocks ?? [];
  const relayInstructionBlocks = options.relayInstructionBlocks ?? [];
  const taskBlocks: ProviderContextBlock[] = options.includeTaskContext
    ? [
        {
          key: "task-files-guidance",
          kind: TASK_CONTEXT_BLOCK_KIND,
          title: "Task tracking guidance",
          source: ".relay/tasks/",
          text: `${TASK_CONTEXT_MSG}\n\n${TASK_CONTEXT_FOLLOWUP}`,
        },
      ]
    : [];

  const relayBlocks = [...relayInstructionBlocks, ...taskBlocks];
  const blocks = [...customInstructionBlocks, ...relayBlocks];
  if (blocks.length === 0) return undefined;

  return {
    blocks,
    baseInstructions: renderBlocks(
      "Follow the project and user instructions below. These override Relay defaults when they conflict.",
      customInstructionBlocks,
    ),
    developerInstructions: renderBlocks("Relay-specific session guidance:", relayBlocks),
  };
}

/**
 * Add one Relay block to a bootstrap that may not exist yet. For context that
 * is decided where the session is created rather than where the bootstrap is
 * first built (a chat's Workstream), so it reaches resumed sessions too.
 */
export function withRelayBootstrapBlock(
  bootstrap: ProviderSessionBootstrap | undefined,
  block: ProviderContextBlock,
): ProviderSessionBootstrap {
  const rendered = `## ${block.title}${block.source ? ` (${block.source})` : ""}\n${block.text.trim()}`;
  return {
    ...bootstrap,
    blocks: [...(bootstrap?.blocks ?? []), block],
    developerInstructions: bootstrap?.developerInstructions
      ? `${bootstrap.developerInstructions}\n\n${rendered}`
      : `Relay-specific session guidance:\n\n${rendered}`,
  };
}

/**
 * Remove the Relay block of `kind` added by `withRelayBootstrapBlock`, so a
 * session restarted with different context doesn't carry the old block twice.
 */
export function withoutRelayBootstrapBlock(
  bootstrap: ProviderSessionBootstrap | undefined,
  kind: string,
): ProviderSessionBootstrap | undefined {
  if (!bootstrap) return undefined;
  const removed = bootstrap.blocks.filter((block) => block.kind === kind);
  if (removed.length === 0) return bootstrap;
  let developerInstructions = bootstrap.developerInstructions;
  for (const block of removed) {
    const rendered = `## ${block.title}${block.source ? ` (${block.source})` : ""}\n${block.text.trim()}`;
    developerInstructions = developerInstructions
      ?.replace(`\n\n${rendered}`, "")
      .replace(`Relay-specific session guidance:\n\n${rendered}`, "");
  }
  const blocks = bootstrap.blocks.filter((block) => block.kind !== kind);
  if (blocks.length === 0) return undefined;
  return {
    ...bootstrap,
    blocks,
    ...(developerInstructions ? { developerInstructions } : { developerInstructions: undefined }),
  };
}

export function getSessionContextFromRuntimePayload(
  runtimePayload: Record<string, unknown> | undefined,
): ProviderSessionContext | undefined {
  const value = runtimePayload?.sessionContext;
  if (!value || typeof value !== "object") return undefined;
  return value as ProviderSessionContext;
}

export function getReviewSessionFromRuntimePayload(
  runtimePayload: Record<string, unknown> | undefined,
): ReviewSessionInfo | undefined {
  const value = runtimePayload?.review;
  if (!value || typeof value !== "object") return undefined;
  const review = value as ReviewSessionInfo;
  if (!review.sourceName || (review.scope !== "session-files" && review.scope !== "branch")) {
    return undefined;
  }
  return {
    ...review,
    filePaths: Array.isArray(review.filePaths)
      ? review.filePaths.filter((path): path is string => typeof path === "string")
      : undefined,
  };
}

export function getDelegationFromRuntimePayload(
  runtimePayload: Record<string, unknown> | undefined,
): ChatDelegation | undefined {
  const value = runtimePayload?.delegation;
  if (!value || typeof value !== "object") return undefined;
  const { parentInstanceId, taskId, role } = value as Partial<ChatDelegation>;
  if (typeof parentInstanceId !== "string" || typeof taskId !== "string") return undefined;
  return { parentInstanceId, taskId, ...(typeof role === "string" && role ? { role } : {}) };
}

export function getAutomationFromRuntimePayload(
  runtimePayload: Record<string, unknown> | undefined,
): ChatAutomation | undefined {
  const value = runtimePayload?.automation;
  if (!value || typeof value !== "object") return undefined;
  const { automationId, runId, surfacedAt, humanInteracted } = value as Partial<ChatAutomation>;
  if (typeof automationId !== "string" || !automationId) return undefined;
  if (typeof runId !== "string" || !runId) return undefined;
  return {
    automationId,
    runId,
    ...(typeof surfacedAt === "number" ? { surfacedAt } : {}),
    ...(humanInteracted === true ? { humanInteracted: true } : {}),
  };
}

export function getAsideSessionFromRuntimePayload(
  runtimePayload: Record<string, unknown> | undefined,
): AsideSessionInfo | undefined {
  const value = runtimePayload?.aside;
  if (!value || typeof value !== "object") return undefined;
  const aside = value as Partial<AsideSessionInfo>;
  if (typeof aside.sourceInstanceId !== "string" || !aside.sourceInstanceId) return undefined;
  if (typeof aside.forkedAt !== "number") return undefined;
  return {
    sourceInstanceId: aside.sourceInstanceId,
    sourceSessionId: typeof aside.sourceSessionId === "string" ? aside.sourceSessionId : undefined,
    sourceName: typeof aside.sourceName === "string" ? aside.sourceName : "",
    forkedAt: aside.forkedAt,
  };
}

/**
 * Instructions every aside turn carries, wrapped around the user's message by
 * `buildAsidePrompt` (never the system prompt, which would invalidate the
 * forked conversation's prompt cache).
 */
export const ASIDE_INSTRUCTIONS = [
  "This is an aside: the user is asking a side question about the conversation above, in a separate thread that the main conversation will never see.",
  "Answer the question directly and concisely. Do not continue or resume the main task, and do not modify files — this thread is read-only. You may use read-only tools (reading files, searching, inspecting git) when they help answer.",
].join("\n");

export function hasSessionBootstrapBlock(
  context: ProviderSessionContext | undefined,
  kind: string,
): boolean {
  return !!context?.bootstrap?.blocks.some((block) => block.kind === kind);
}
