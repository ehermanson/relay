# Artifacts

Status (2026-12-04): phases 1 (Core) and 2 (Workstreams) built, uncommitted, plus the folder window on the Workstream page (last section). Phases 3 and 4 not started. See Decisions and Deviations at the end.

## Problem

An agent's durable output (a report, a dashboard, a design doc, a mockup) today is either a file on disk the user has to go and open, or an `html_render` page pinned to one message in one chat. Neither has a name, versions, a home, or a way for another chat to find it. Every vendor is building this (Claude artifacts, Antigravity artifacts, ChatGPT Canvas and its replacement), each inside its own product. Relay's version works across providers: a Codex chat can read and revise what a Claude chat made.

Not an integration with any provider's own artifacts. Relay owns the concept, the storage and the tools.

## Shape

An **Artifact** is a named, versioned document that Relay owns, addressed as `relay://artifact/<id>`.

- **Kinds**: `html` (page, chart, dashboard, mockup) and `markdown` (document). Nothing else in v1.
- **Versions**: every write is a new immutable version. The link without a version means the latest; `relay://artifact/<id>@3` pins one.
- **Provenance**: each version records the chat, provider, model and time that wrote it.
- **`html_render` stays** for "show this once in the chat". An artifact is "keep this". Same sandbox, theme tokens and image inlining for both.

## Scope and access

| Artifact made in          | Belongs to     | Who can write                       |
| ------------------------- | -------------- | ----------------------------------- |
| A chat in a Workstream    | the Workstream | any member chat, any provider       |
| A chat with no Workstream | the chat       | that chat and its delegation family |

- **Reading is account-wide, like `chat_read`**: any chat in the same account can read an artifact it has a link to. Another account's artifact reads as `artifact_not_found`.
- **Listing is scoped**: by default a chat lists its own, its delegation family's and its Workstream's artifacts.
- A chat-scoped artifact can be moved into a Workstream (UI action); when its chat joins a Workstream, its artifacts follow.
- A delegated child belongs through its parent (`resolveWorkstream` already walks this).
- Read-only asides get no Relay tools, so they can't read or write artifacts. Accepted for v1.

## Tools

On Relay's MCP server, so every provider gets them. Typed errors like the other tools.

```jsonc
artifact_write({
  artifact?: "relay://artifact/<id>", // omit to create
  title, kind: "html" | "markdown",
  description?: "one line: what this is for", // shown in lists and context blocks
  content?: "...",          // inline, or
  path?: "/abs/path/file",  // publish a file from disk (snapshot)
  note?: "what changed"     // version note
}) → { artifact, version, link }

artifact_read({ artifact, version?, cursor? })
  → { title, kind, description, version, versions: [{ n, at, by, note }], content, next? }

artifact_list({ scope?: "default" | "chat" | "workstream", query? })
  → [{ link, title, kind, description, version, updatedAt, updatedBy }]
```

- **Publish by path is the main route.** Agents edit files well and re-emit 50 KB tool arguments badly. The agent keeps the source wherever it wants (a Workstream folder's `reports/`, the repo, tmp), edits it with its own tools, and publishes; Relay snapshots it.
- **`artifact_read` returns the source the agent wrote**, never the stored render. An HTML version keeps two files: the source as written (local image paths intact) and the rendered page (theme injected, images inlined as data URLs). Returning the render would hand the reader megabytes of base64.
- Large content pages by cursor; HTML reads may offer a text-only extraction later if sources prove too noisy.
- Only `artifact_write` is a candidate for `alwaysLoad`; decide after measuring how often agents miss it.

## How chats find and reference artifacts

**Agents:**

- **Workstream context block**: `relay_workstream` gains an artifact list (title, link, description, last updated; capped). A new chat on any provider knows the status report exists before its first turn. Same delivery limits as the block today (Codex gets it on `thread/start` only).
- **Links**: an agent cites an artifact by its link in prose, in `chat_send`, in a `delegate_task` brief, or in a `ui_render` view (new `artifact` reference node; links allow `relay://artifact`).
- **Guidance**: one line in `RELAY_ORCHESTRATION_INSTRUCTIONS`: given an artifact link, read it before answering about it (mirrors the chat-link rule). Mind the ~4 KB Codex limit.
- **`chat_read`** returns each artifact a chat wrote as an item with its link and description, so reading a chat reveals what it produced.

**Users:**

- **Chips**: `relay://artifact/<id>` in chat markdown renders as a chip with the kind icon and the live title (extend `remarkChatLinks` / `ChatLinkChip` pattern); clicking opens the viewer.
- **Composer `@` menu** lists artifacts in scope and inserts the link. The composer value stays literal markdown; Relay does not inline the content. The agent reads it with `artifact_read`.
- **"Ask about this"** in the viewer quotes the selection plus the link into the chat's composer (the aside draft-quote path). Never sends by itself.
- **⌘K** lists artifacts as results.

## Storage

- Files: `<db dir>/artifacts/<artifactId>/v<n>.source.<ext>` and, for HTML, `v<n>.html` (rendered).
- SQLite (idempotent `CREATE TABLE IF NOT EXISTS`, no schema bump):
  - `artifacts(id, account_id, workstream_id NULL, instance_id, title, kind, description, latest_version, created_at, updated_at, archived_at NULL)`
  - `artifact_versions(artifact_id, n, instance_id, provider, model, note, source_path NULL, bytes, created_at)`
- A write appends a system event to the writing chat's `session_events` (like `html_render`), which is what renders the card and survives replay. Codex code-mode calls work for the same reason.
- Deleting a chat never deletes a Workstream artifact. Deleting a chat deletes its own chat-scoped artifacts (confirm in the dialog).
- The user's Workstream directory is still never written by Relay. "Export to folder" can come later as an explicit action.

## UI

- **Card in chat**: compact (kind icon, title, `v3`, note), not the full page. Opens the viewer.
- **Viewer**: a sidecar tab on desktop (the four registration points in `docs/architecture/delegated-agents.md`), full screen on phones. Version switcher, open in new tab, copy link, download source.
- **Workstream folder**: artifact count and a short list; the deferred Workstream home (phase 3 of `plans/workstreams.md`) leads with them.
- Prototype on `/sandbox` first.

## Phases

1. **Core**: storage, three tools, card, viewer, links and chips, `chat_read` items. Chat scope only.
2. **Workstreams**: Workstream scope, context-block list, folder listing, move action, `@` menu, ⌘K.
3. **Comments**: comment on an artifact (whole or selection) → the user's own message into the owning chat, derived server-side like `ui_render` answers. HTML selection needs a postMessage bridge in the injected bootstrap.
4. **Live data**: a data file beside the page (`artifact_data`) that a chat can update without a new page version. The page never gets tool or API access.

Later, unscheduled: share links through the tunnel, diff between versions, export to folder.

## Not doing

- A React/bundler runtime or templates. One self-contained page, as `html_render`.
- Per-artifact storage APIs callable from the page.
- Hosting MCP Apps (`ui://`) or bridging to provider artifacts.
- Turning `ui_render` views into artifacts.

## Decisions

1. **Name.** "Artifact" stays the Relay term. Claude Code's native `Artifact`, `ArtifactComments`, `ArtifactData` and `ArtifactCheck` are in `disallowedTools` for every Relay-managed Claude session (`CLAUDE_NATIVE_ARTIFACT_TOOLS`). The Antigravity `input.artifact` flag is unchanged: it is internal to that driver and never meets these artifacts.
2. Workstream membership is enough to write that Workstream's artifacts.
3. Optional `baseVersion`; a stale one is refused as `artifact_conflict`.
4. Every version is kept, no cap.

## Deviations (as built)

- **Viewer scrolls instead of fitting.** The artifact page frame gets `relay-scroll=1` in its fragment, so the bootstrap leaves the page scrolling inside the panel. Artifacts therefore don't refuse viewport-height units the way `html_render` does.
- **Phones use the existing sidecar overlay**, not a separate full-screen view.
- **Delete chat archives** (as today), which keeps its artifacts, like `html_render` pages. Only a purge deletes a chat's chat-scoped artifacts; Workstream artifacts outlive their author.
- **Scopes for `artifact_list`**: `chat` = artifacts of the caller's delegation family (whatever their Workstream); `workstream` = the Workstream's; default = both.
- **Joining a Workstream moves the chat's artifacts** (and its delegated children's) into it; there is also an explicit Move to workstream action.
- **A Workstream with artifacts but no folder** now gets the context block (artifact list only, no folder access).
- New error code `artifact_not_writable`; new WS message `artifacts_changed` (clients refetch).
- REST routes (`/api/artifacts…`) are the user's own surface under cookie auth and are not account-filtered per request; account scoping is enforced in the MCP tools (another account's artifact reads as `artifact_not_found`).
- Home import (desktop) copies imported chats' and Workstreams' artifacts.
- `artifact_write` is not `alwaysLoad`; only the instructions mention it.

## Artifacts and the Workstream folder (decided and built 2026-12-04)

A Workstream with a linked folder has two places for documents: Relay-stored artifacts and files in the folder. Built: the "window onto the folder" candidate, read-only.

- The folder stays a real directory the user owns, for scripts, skills, even whole applications. Relay never writes, creates or moves anything in it.
- Relay is a window onto its **documents**: every `.md`/`.markdown`/`.html`/`.htm` file (hidden directories and `node_modules` skipped, symlinks not followed, capped) shows on the Workstream page next to the Workstream's artifacts, newest first, rendered and openable. No second copy, no versions: a folder file is shown live as it is now.
- Which files count: all Markdown and HTML, not only "published" ones. The STATUS (else README) file is the page's lead.
- Folder HTML is served in the artifact sandbox with the theme bootstrap; relative assets don't load, so only self-contained pages render fully.
- The agent context block lists the folder's documents (path and title), so agents know what is there.
- Not built (out of scope): `relay://` links or `artifact_read` for folder files, writing artifacts into the folder, snapshots or versions of folder files. Chats with no folder keep Relay-stored artifacts only.
- Rejected, unchanged: moving the folder's contents into Relay's storage.
- Still open: whether agents put reports in the folder or in artifacts after real use, and whether folder files should become linkable/citable like artifacts.
