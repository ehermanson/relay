# AGENTS.md — Relay

## Rules

- **Docs**: When a change alters behavior described in `docs/architecture/`, update that file in the same change, because stale docs mislead the next agent. Add to this file only rules that apply across areas, each with its reason: it loads into every session on every provider, and Codex reads only the first 32 KiB. Update `README.md` when setup or user-facing features change.
- **Plan mode**: Make the plan extremely concise. Sacrifice grammar for the sake of concision. At the end of each plan, give a list of unresolved questions to answer, if any.
- **Workflow**: For anything beyond a trivial fix, create or pick up a task before starting work (this overrides Relay's generic "only when asked" default). Tasks live in `.relay/tasks/<id>.md` in the current checkout (main or a linked worktree). Prefer `relay tasks` for validated offline writes; set `in_progress` when starting and `done` when finished. Never edit a different checkout's task to track this checkout's work.

## Ubiquitous Language

Use `UBIQUITOUS_LANGUAGE.md` as the canonical glossary for domain terminology in user-facing language, docs, UI copy, issue discussion, and agent responses.

High-risk distinctions:

- **Project** = top-level codebase
- **Chat** = user-facing conversation
- **Managed session** / **External session** = runtime behind a chat
- **Delegated task** / **child chat** = work a chat hands to another chat through Relay orchestration

## Project Overview

Relay is a bridge between remote devices and local AI coding agents. It manages multiple agent processes, discovers external sessions, and serves a React web UI.

- `app/` — React UI (the product)
- `server/` — HTTP, WebSocket, auth, tunnel + `server/core/` (engine: managers, types, providers)
- `cli/` — CLI wiring
- `desktop/` — Electron shell

## Architecture Philosophy

In the backend, Relay manages providers (Claude, Codex, Antigravity) through a provider-driver registry (`server/core/provider-registry.ts`): each provider declares its capabilities and owns session creation, model lookup, transcript parsing, external-session discovery, and managed-session recovery behind the shared `ProviderSession`/`ProviderRuntimeBinding` contract. The UI asks the server for available providers (`GET /api/providers`) and provider-scoped model metadata plus capabilities (`GET /api/provider-models`), then shows or hides controls from that metadata.

**Key architectural invariants:**

- Relay is multi-provider. Never assume a behavior is Claude-only or Codex-only without checking the provider contract and the sibling driver(s). For provider-facing changes, either update every affected provider path or document why the behavior is genuinely provider-specific.
- `ProviderCapabilities` is the single source of truth for what controls the UI should render — never hardcode provider-specific logic in the UI.
- SQLite has two distinct roles: `sessions` is a rebuildable Claude transcript index, while `managed_sessions` is the source of truth for managed-session provider bindings and restore metadata.
- JSONL files on disk are the canonical transcript source — the DB is a cache/index that can be rebuilt by scanning `~/.claude/projects/`.
- Core (`server/core/`) must never import from server; server imports from core; UI imports from core via `@shared` alias.
- Session targeting after first response always uses `--resume <sessionId>`, never `--continue` (which picks the most-recently-modified session in CWD — wrong with concurrent sessions).

## Cross-cutting rules

Each rule is detailed in the linked doc.

- Git never runs synchronously on a request, WebSocket or manager path: use `runGit` (`server/core/git-runner.ts`), and wrap mutations in `withRepoLock`, because a hung git would freeze the server and agents share checkouts. → `git.md`
- Spawn and read provider state only through the shared resolvers (`resolveClaudeConfigDir` + `buildClaudeSpawnEnv`, `resolveCodexHomeDir` + `buildCodexSpawnEnv`), never raw `process.env` or `join(homedir(), ".claude")`, because Accounts switch logins by directory. → `accounts.md`, `codex.md`
- Messages attributed to an agent (`agentId`) never enter the main stream or change the chat's processing state; otherwise a background child keeps its parent "processing" forever. → `delegated-agents.md`
- List order uses `getChatSortTimestamp`; done/revive and staleness use `getChatRecencyTimestamp`. Child and delegate updates never bump `lastActivityAt`, which would revive done parents. → `navigation.md`
- New SQLite tables and columns are idempotent (`CREATE TABLE IF NOT EXISTS`, guarded `ALTER`) with no schema bump, and old stored data must keep working, because existing installs upgrade in place on the same database. → `projects-and-tasks.md`
- Credentials (tunnel tokens, per-chat MCP tokens) never go into argv, task files, settings, or API responses. → `remote-access.md`, `orchestration.md`
- On mobile, use the rem type scale (never px text sizes), `--app-top-inset` for the top edge, and never auto-focus the composer on touch (it raises the keyboard). → `mobile.md`
- Every page header starts with `SidebarToggle`, since a hidden sidebar has no other way back. → `navigation.md`

## Architecture docs

Read the doc for the area you're changing before you change it. All live in `docs/architecture/`:

| File                    | Covers                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.md`          | External session discovery, chat titles, agent-entered worktrees, tool result previews, version advisories, rate limits, token totals, plan review, model discovery and options, MCP discovery |
| `codex.md`              | Codex spawning, code-mode activities, app directives, command labels, multi-agent items                                                                                                        |
| `antigravity.md`        | Antigravity (`agy`) provider over ACP                                                                                                                                                          |
| `accounts.md`           | Claude config dir, Accounts (one login per provider), account scoping                                                                                                                          |
| `delegated-agents.md`   | Subagent contract, agent cards, Agents sidecar, adding a sidecar tab                                                                                                                           |
| `orchestration.md`      | Relay's MCP server: delegation, Code Review, spin-offs, `chat_send`/`chat_wait`, `html_render`, `ui_render`, Artifacts                                                                         |
| `automations.md`        | Scheduled Automations & one-shot follow-ups: scheduler, `croner`, restart recovery, quiet Inbox, MCP tools & guardrails                                                                        |
| `chat-view.md`          | Lazy hydration, chat rail, link chips, aside chats, chat memory retention                                                                                                                      |
| `composer.md`           | Composer markdown, attachments, offline drafts, outbox, push                                                                                                                                   |
| `mobile.md`             | iOS top-edge blur, iOS keyboard, native mobile composer, type scale and touch targets                                                                                                          |
| `navigation.md`         | Entry screens, project view, sidebar layouts, done chats, global settings, search                                                                                                              |
| `workstreams.md`        | Workstreams, linked folders, Workstream page                                                                                                                                                   |
| `git.md`                | Git runner, repo status, changed-file attribution                                                                                                                                              |
| `projects-and-tasks.md` | Project settings, plain-folder projects, DB schema, task tracking                                                                                                                              |
| `desktop.md`            | Electron shell, local mode, pop-outs, lifecycle and updates                                                                                                                                    |
| `remote-access.md`      | Named and quick tunnels                                                                                                                                                                        |
| `server.md`             | Package exports, config hierarchy                                                                                                                                                              |

## Tech Stack

- **Runtime**: Node.js 22+, ESM only (`"type": "module"`), native TS execution in dev
- **Language**: TypeScript (strict mode)
- **Server**: `node:http` host server + Hono for HTTP routing + `ws` for WebSockets
- **UI**: React 19 + Vite + Tailwind CSS v4 + React Router
- **Tests**: Node.js built-in test runner (`node --test`)

## Build & Test

```bash
pnpm build          # tsc + vite build
pnpm build:server   # tsc only
pnpm build:app      # UI typecheck + vite build
pnpm typecheck      # server + UI TypeScript checks
pnpm test           # node --test test/*.test.js
pnpm dev            # server from TS source (no tsc) + vite dev
```

Always `pnpm build:server` before `pnpm test` — tests import from `dist/`.

Tests must never write to the real `~/.relay`. Every test file imports `test/test-env.js`, which redirects `RELAY_WORKTREE_BASE` to a temp dir and hardens the git env, so running a single file with `node --test` is also isolated. As a backstop, `getWorktreeBase()` falls back to a temp dir whenever `NODE_TEST_CONTEXT` is set. New test files should start with `import "./test-env.js";`.

`pnpm ci-check` runs the full CI gate locally in order (`build → typecheck → lint → task checks → test → desktop:test`; build first so tests see fresh `dist/`). The Husky `pre-push` hook runs it **against the pushed commit, never the working tree**: `scripts/check-commit.sh <sha>` checks the commit out into a temporary worktree (sharing `node_modules`, so a lockfile change still needs a real install first) and runs `pnpm ci-check` there. A partial commit of a dirty tree can depend on untracked files and pass in place while failing in CI; this also leaves the main checkout's `dist/` and dev server untouched. The hook skips docs-only pushes (`*.md`, `*.txt`, `docs/`, …); task Markdown still runs `pnpm tasks:check`. Don't bypass it with `--no-verify`: that is how broken commits reached CI before.

### Dev Mode

`pnpm dev` runs the server directly from TypeScript source via Node's native type stripping (`--conditions=relay-dev` remaps `#` imports to `.ts` files). No `tsc --watch`, no `dist/` dependency, no auto-restart. Press `r` to manually restart the server. This way agents modifying server files don't trigger restarts mid-operation.

Dev state is isolated: `pnpm dev` defaults `RELAY_HOME` to `~/.relay-develop` (override by setting `RELAY_HOME`), so a dev server never shares `sessions.db`, `provider-state.json`, or worktrees with a production install using `~/.relay`. Two servers writing the same home causes last-writer-wins state clobbering and schema-version DB rebuild ping-pong.

## Import Aliases

Server + CLI use Node.js native subpath imports (`#` prefix):

- `#core/foo.js` → `server/core/foo.ts` (compile) / `dist/server/core/foo.js` (runtime)
- `#server/foo.js` → `server/foo.ts` (compile) / `dist/server/foo.js` (runtime)
- `#cli/foo.js` → `cli/foo.ts` (compile) / `dist/cli/foo.js` (runtime)

App uses Vite resolve.alias: `@/*` → `app/src/*`, `@shared/*` → `server/core/*`.

## Common Pitfalls

- **`#` imports**: All imports in `server/` and `cli/` use `#core/` or `#server/` aliases. No relative path navigation (`../`).
- **`.js` extensions**: All `#` imports must use `.js` extensions (ESM + NodeNext resolution).
- **Build before test**: Tests import from `dist/`, not source. A stale build = confusing test failures.
- **`import.meta.dirname`**: `server/http.ts` detects whether it's running from source or `dist/` to compute the project root. Avoid hardcoded `../..` traversals — use the `projectRoot` constant instead.
- **No parameter properties**: Node's native TS type stripping doesn't support `constructor(private x: T)` syntax. Use explicit field declarations + assignment instead. (This is what enables `pnpm dev` to run without tsc.)
