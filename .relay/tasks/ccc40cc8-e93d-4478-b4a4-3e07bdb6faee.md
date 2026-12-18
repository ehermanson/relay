---
version: 2
id: "ccc40cc8-e93d-4478-b4a4-3e07bdb6faee"
title: "Anthropic SDK 1.15.0–1.17.0: surface new error codes in Relay error handling"
status: "cancelled"
priority: 1
type: "task"
tags:
  - "provider-watch"
  - "claude"
  - "bucket-0"
parent: null
blockedBy: []
createdAt: "2026-12-07T14:18:35.200Z"
updatedAt: "2026-12-18T23:47:36.499Z"
closedAt: "2026-12-18T23:47:36.499Z"
---
Anthropic SDK versions 1.15.0–1.17.0 (all in the upgrade path from Relay's current 0.109.0 baseline) added new API error codes that Relay should recognize and surface to users:

- `unconfirmed_api_key` and related requester error codes (1.15.0): when an API key is unconfirmed
- `storage_not_ready` (1.16.0): storage service not yet ready
- `organization_url_fetch_disabled` (1.17.0): the organization has disabled URL fetching

Without handling, these surface as generic errors with no actionable message. Scope: extend the error classification in Relay's `@anthropic-ai/sdk` error handling (used for `get_usage` and any direct SDK calls) to map the new codes to user-facing copy when they appear in the chat error state.

This builds on the existing error-code task for 1.10.0–1.12.0 (task 9be18bad). Tackle together during the SDK upgrade.

Source key: anthropic-sdk/1.15.0+1.16.0+1.17.0/new-error-codes
Changelog: https://github.com/anthropics/anthropic-sdk-typescript/blob/main/CHANGELOG.md
