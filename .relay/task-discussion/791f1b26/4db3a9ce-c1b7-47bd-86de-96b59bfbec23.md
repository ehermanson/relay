---
version: 2
id: "4db3a9ce-c1b7-47bd-86de-96b59bfbec23"
taskId: "791f1b26"
author: null
replyTo: null
createdAt: "2026-12-09T14:19:59.126Z"
---
Re-evaluated 2026-12-09: SDK constraint resolved (0.3.273 ≥ 0.3.198), but the core design decision remains open: claude-sdk.ts does not call setMcpServers — MCP servers are configured via CLI (claude mcp add) and read at startup. Implementing this requires deciding whether Relay should explicitly call setMcpServers at session start and how to reconcile with the CLI-managed server list. Kickback stands.
