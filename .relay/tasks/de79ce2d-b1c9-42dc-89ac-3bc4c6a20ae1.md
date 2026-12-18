---
version: 2
id: "de79ce2d-b1c9-42dc-89ac-3bc4c6a20ae1"
title: "Anthropic SDK 1.19.0: async_tools capability on sessions — assess for ProviderCapabilities"
status: "cancelled"
priority: 2
type: "task"
tags:
  - "provider-watch"
  - "claude"
  - "bucket-2"
parent: null
blockedBy: []
createdAt: "2026-12-14T14:12:04.848Z"
updatedAt: "2026-12-18T23:47:37.827Z"
closedAt: "2026-12-18T23:47:37.827Z"
---
Anthropic SDK 1.19.0 introduced an `async_tools` option on API sessions/deployments and a corresponding `capabilities.async_tools` field on the response. This allows tools to run asynchronously rather than blocking the response stream.

**What Relay could do:** If the Claude Agent SDK surfaces `async_tools` capability to Relay (via `ProviderCapabilities` or session options), Relay should expose it as a session capability flag and potentially a UI control. This follows the pattern of other SDK-level capability additions (e.g. `perTaskStopAffordance`).

**Scope:** Verify whether the `@anthropic-ai/claude-agent-sdk` (which wraps `@anthropic-ai/sdk`) exposes `async_tools` as a session creation option. If yes, add a `supportsAsyncTools` flag to `ProviderCapabilities`, wire it through the Claude driver, and decide if a UI affordance makes sense. If the Agent SDK doesn't expose it yet, note as blocked on upstream SDK surfacing.

**Capability-shaped addition** — near-mechanical once the Agent SDK surfaces the flag.

Source key: claude/anthropic-sdk-1.19.0/async-tools-capability

Ref: @anthropic-ai/sdk 1.19.0 release notes
