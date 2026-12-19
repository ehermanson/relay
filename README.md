# Relay

Relay gives you a browser UI for the coding agents already running on your machine.

Run Relay on your dev machine, open it from your laptop or phone, and keep up with your local agent chats without staying in the terminal the whole time.

- Watch Claude Code, Codex and Antigravity (Gemini) chats in one place
- Pick up terminal-started chats from the web UI
- Organize work by project and chat
- Start new chats, switch models, and manage runtime settings
- Review tasks, plans, docs, and project stats alongside the chat
- Reach the same Relay server locally, over Tailscale, or through a tunnel

### Chats

<img src="relay.png" alt="Relay chat view" width="800" />

## What Relay Is

Relay is a control panel for local coding agents.

It does not give you model access by itself. You still need the provider tools installed on your machine. Relay sits on top of them and gives you a cleaner way to see chats, resume work, and manage projects.

Right now, the main supported providers are:

- Claude Code
- Codex CLI
- Antigravity CLI (`agy`): Gemini and the other models your Google account offers

## A Few Terms

- **Project**: a local codebase you add to Relay
- **Chat**: one conversation with an agent
- **Worktree**: a linked git checkout of a project; chats running in one show up under that project

## What You Can Do

- Add existing git repos as projects, or create a new project from Relay
- Start a new chat in a project
- See chats that were started in the terminal and take them over from the UI
- Use built-in git actions like branch switch, fetch, pull, and push
- Let one chat delegate tasks to other chats, across providers, and follow them from the parent chat
- Schedule recurring project **Automations** (daily triage, PR reviews, log checks, weekly reports) and one-shot in-chat follow-ups from the **Automations** view or directly from any chat; quiet runs stay out of your Inbox while runs needing attention surface with notifications
- Change provider, model, reasoning level, and runtime mode when the provider supports it
- Attach photos, documents, and videos to chats; videos support inline playback and files up to 100 MB (playback depends on browser codec support). Agents receive videos as local file attachments.
- Keep drafting during a connection interruption. Messages sent while disconnected are saved with attachments on this device and delivered when Relay reconnects while the app is open. If delivery is uncertain, Relay asks you to check the chat before retrying.
- Enable background notifications in **Settings → General** for chats that finish or need input. On iPhone and iPad, install Relay to the Home Screen first; browser push also requires a secure connection.
- Respond to approval requests and other agent prompts from the browser
- Follow delegated work: subagents show up as collapsed cards where they were spawned (name, model when known, status, result) and in an Agents sidecar. Its badge counts queued and running agents plus those requesting your input. Finished agents stay available in the panel. Agent-to-agent reports are never shown as your own messages.
- Start a Code Review of a branch or of the files changed in a chat. It runs as a delegated child of the chat while you keep working, and its findings reach the chat only when you click Send to chat
- Take a tangent ("btw") in an aside: a read-only fork of the chat that sees its full context, lives in the sidecar, and never adds to the main conversation (`/btw <message>` in the composer)
- Browse project tasks, plans, installed skills and plugins (per provider), docs, and usage stats
- Set global defaults and project-specific instructions
- See which MCP servers are available to a chat and manage supported Provider-global or project-scoped MCP configuration
- Update an installed Relay build from the settings screen
- Open Relay on another device with a QR code, Tailscale address, or tunnel

## Quick Start

### Install

```bash
curl -fsSL https://raw.githubusercontent.com/ehermanson/relay/main/install.sh | bash
relay start
```

Then open `http://localhost:7777`.

The install script clones Relay to `~/.relay/app`, builds it, and links the `relay` command into `~/.local/bin`.

To update later, you can either:

- run the install command again, or
- use **Settings -> General -> Relay Updates** in the UI to update and restart in place

### Manual install

```bash
git clone git@github.com:ehermanson/relay.git
cd relay
pnpm install
pnpm build
pnpm start
```

## Login and Remote Access

Relay can run in open mode or with a shared password.

```bash
# Open mode
relay start

# Password-protected
relay start --password "your-secret"
```

You can also set the password with `RELAY_PASSWORD`.

If you want to open Relay from another device, there are three common options:

- `localhost` for the same machine
- Tailscale for private access across your devices
- `--tunnel` to expose the same Relay server through `cloudflared`

If you use a tunnel, set a password.

The UI also has an **Open On Phone** flow in settings. It can show a QR code, give you a better device-friendly URL, and generate a one-time pairing code when password auth is on.

### Permanent remote URL

A named Cloudflare tunnel gives this machine a permanent HTTPS address, such as
`https://relay.example.com`. It works from other networks while the machine is awake
and Relay is running. You need a domain managed by Cloudflare and `cloudflared`
installed on this machine.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), create a named tunnel
   under **Networking → Tunnels**.
2. Add a **Published application** route for your hostname, with service URL
   `http://localhost:7777` (or the port you use for Relay). Cloudflare manages the
   hostname and HTTPS certificate; no router port forwarding is needed.
3. Save the tunnel's **connector token** in a private local text file. Use the token
   for this tunnel, not a Cloudflare account API token. Do not paste it into a chat.
4. Import the file and start Relay:

```bash
relay tunnel configure --url https://relay.example.com --token-file /path/to/token-file
relay start --password "your-secret"
```

Relay copies the credential into its state directory with owner-only permissions.
After a successful import, you can delete the original token file. Configuration
lives in `RELAY_HOME` (`~/.relay` by default); it is local machine state, not a Project
file. Later `relay start` launches the saved tunnel automatically and reconnects if
its connector exits. **Settings → General → Open On Phone** includes the configured
URL and can generate a QR code with a one-time pairing code.

```bash
relay tunnel status      # show saved URL; does not check connectivity
relay start --no-tunnel   # skip all tunnels for this run
relay tunnel disable     # remove saved settings and imported credential
```

Restart Relay after configuring or disabling a named tunnel. Disabling it locally
does not delete its hostname or tunnel from Cloudflare. If you change Relay's port,
update the published route's service URL in Cloudflare too. A configured address is
not a connectivity check: confirm the published route reaches Relay before using it
from your phone. Local password login protects the UI, API, and WebSocket through
the same HTTPS origin.

Without saved configuration, `relay start --tunnel` still creates a temporary
`trycloudflare.com` URL. The phone flow includes that URL once it is discovered;
it can change after a connector restart. Dev mode does not start tunnels.

## Everyday Flow

1. Start Relay.
2. Add a project.
3. Start a chat, or open a chat Relay discovered from your terminal.
4. Use the project pages for tasks, plans, skills, docs, and project-level settings.

## How It Works

Relay runs on your machine next to your coding agents.

It can start and manage its own chats, and it can also discover chats that were started outside Relay in a terminal. The browser UI talks to that same local Relay server, whether you open it on the same machine or from another device.

```text
                  your dev machine

  terminal chats         Relay server          browser UI
  claude / codex   <->   manages chats   <->   laptop / phone / tablet
                              |
                              v
                    projects / git / tasks / plans
```

Relay keeps chat history on disk, uses SQLite as local app state, and loads full chat detail when you open it.

```text
new chat in Relay
  -> Relay starts provider session
  -> provider writes transcript on disk
  -> Relay tracks it and streams updates to the UI

chat started in terminal
  -> Relay discovers it
  -> UI can observe it
  -> you can take it over from the browser if you want
```

## Project Features

Each project can have:

- Chats
- Tasks stored as readable Markdown files in `.relay/tasks/`, with each worktree keeping its own copy
- Plans collected from chats
- Project instructions
- Default provider and model settings
- README and project-doc visibility in the UI
- Usage stats grouped by provider and model

Relay keeps history on disk and lazily loads the full chat state when you open it, so the sidebar stays fast even with a larger project.

## Tasks, offline and in worktrees

The Project Tasks tab shows the project’s main checkout. Task files travel with code in Git; agents can use them without a running Relay server or network connection.

```bash
relay tasks list --ready --json
relay tasks show <id>
relay tasks update <id> --status in_progress
relay tasks update <id> --status done
relay tasks validate
relay tasks format --check
relay tasks archive --days 30
```

Run commands from the intended worktree. Each task is `.relay/tasks/<id>.md`, with YAML metadata and a Markdown description. Discussion lives separately in `.relay/task-discussion/`. Done and cancelled tasks move to tracked `.relay/tasks/archive/` when maintenance runs; `list --include-archived` includes history and `show` resolves archived IDs. Cancellation does not satisfy blockers. Delete only tasks with no incoming references.

For an existing snapshot, run `relay tasks migrate --dry-run`, then `relay tasks migrate --apply` and review the changes in Git. Existing task IDs and links are preserved, including legacy readable slug IDs. Old branches must rebase through the migration before editing tasks. Direct Markdown edits are supported; `pnpm tasks:check` validates this repository’s task graph and formatting.

Task-only automation can publish accepted work without a PR under the provider-watch instructions. Code changes still go through code review. Two worktrees can independently pick up the same task; Git resolves their overlapping task edits when the branches merge.

## Provider Features

Relay asks each provider what it supports and shows the right controls from that.

Depending on the provider, you may see support for:

- Model selection
- Reasoning level
- Runtime mode
- Fast mode
- Approval requests
- User-input prompts
- Session resume
- MCP discovery and management (transport and scope vary by provider)

## Requirements

- Node.js 22+
- `pnpm`
- At least one supported provider installed and signed in

Helpful extras:

- Tailscale for private remote access
- `cloudflared` if you want a public tunnel

## Configuration

Common environment variables:

| Variable             | Default                               | What it does                                                                                                                 |
| -------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_PASSWORD`     | unset                                 | Turns on login                                                                                                               |
| `RELAY_HOME`         | `~/.relay`                            | Relay state directory (`pnpm dev` defaults to `~/.relay-develop`)                                                            |
| `RELAY_PUSH_CONTACT` | `https://github.com/ehermanson/relay` | Contact (`mailto:` or `https:`) sent to push services with notifications                                                     |
| `PORT`               | `7777`                                | Server port                                                                                                                  |
| `WORKING_DIR`        | current directory                     | Default working directory                                                                                                    |
| `MAX_PROCESSES`      | `15`                                  | Max managed chats                                                                                                            |
| `TUNNEL`             | `false`                               | Starts a Cloudflare tunnel                                                                                                   |
| `CLAUDE_CONFIG_DIR`  | `~/.claude`                           | Claude Code config dir Relay uses for the default account. More logins: add an account in Settings → Providers → Accounts    |
| `CLAUDE_DIR`         | `$CLAUDE_CONFIG_DIR`                  | Relay-only override of the Claude data directory                                                                             |
| `CODEX_HOME`         | `~/.codex`                            | Codex home (login, config, rollouts) Relay runs and indexes by default. More logins: add their homes as accounts in Settings |
| `CODEX_DIR`          | `$CODEX_HOME`                         | Relay-only override of the Codex home                                                                                        |
| `GEMINI_HOME`        | `~/.gemini`                           | Antigravity CLI home (login, settings, conversations under `antigravity-cli/`) Relay runs and indexes                        |
| `ANTIGRAVITY_DIR`    | `$GEMINI_HOME`                        | Relay-only override of the Antigravity home                                                                                  |
| `DB_PATH`            | `~/.relay/sessions.db`                | Relay SQLite path                                                                                                            |
| `SESSION_FILE`       | `~/.relay/sessions.json`              | Auth session file                                                                                                            |

## Development

```bash
pnpm install
pnpm dev
```

Useful commands:

```bash
pnpm build
pnpm build:server
pnpm typecheck
pnpm test
```

`pnpm dev` runs the server from TypeScript source and the app with Vite. It does not auto-restart the server on file changes; press `r` in the dev process when you want a manual restart.

## Limits

- Relay is not a hosted service
- Relay does not replace provider login or setup
- Auth is single-password, not multi-user
- Data stays on the machine running Relay

### Native desktop application

Relay also runs in an Electron shell with integrated native chrome, menus, Project folder selection, file actions, notifications, attention badges, multiple windows, background tray operation, optional global shortcut, and launch at login. Run `pnpm desktop` to launch or `pnpm desktop:pack` to build a native app. Desktop uses isolated `~/.relay-desktop` state and reuses the existing React UI and provider backend. Closing its window keeps agents running by default; Quit Relay shuts down its owned backend. Settings can attach to an existing CLI server for shared settings and phone access. The existing Update UI supports native release upgrades and source-launch git/build upgrades with idle restart checks and failure recovery; signed release credentials are required to activate binary updates. See [desktop setup and architecture](desktop/README.md).
