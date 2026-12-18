# Automations

Built-in scheduled workflows (**Automations**) and one-shot in-chat reminders (**Follow-ups**) running across every configured Provider (Claude, Codex, Antigravity).

## Domain Model & Storage

- Tables `automations` and `automation_runs` live in SQLite (`server/core/db.ts`), created idempotently with no schema-version bump and never cascaded from the rebuildable `sessions` table.
- Automations are **account-scoped** (`account_id`, matching Workstreams and Artifacts) and bound to a registered **Project** (`project_id`).
- Two discriminated kinds:
  - `kind: "project"` — standing Automations (`cron`, `interval`, or `once`) that execute in a **fresh Chat per run**, using the Project's main Checkout or an existing verified linked Checkout. Continuity across runs is achieved by linking a **Workstream**.
  - `kind: "followup"` — one-shot reminders targeting the creating Chat (`target_instance_id`), delivered as a `[Relay scheduled follow-up]` agent note.
- `InstanceInfo.automation` persists only `{ automationId, runId }` in `runtimePayload`; live fields (`automationName`, `runStatus`, `outcome`, `headline`, `surfacedAt`) are always hydrated from `automation_runs`.
- `importFromDatabase` imports automations **paused** (`enabled = 0`, `next_run_at = NULL`) so two Relay homes never double-fire. Project removal pauses its automations; chat purge nulls `automation_runs.instance_id` (UI shows _"Chat expired"_) and pauses dependent follow-ups.

## Schedule Math (`server/core/automation-schedule.ts`)

- Browser-safe module shared with the UI via `@shared/automation-schedule`, wrapping pinned `croner` (`legacyMode: true`) behind a pure adapter with structured presets (`interval`, `daily`, `weekdays`, `weekly`, `once`, `cron`) and IANA timezone/DST support.
- Strictly 5-field POSIX cron. Minimum spacing is checked across the next 25 occurrences (catching tight lists/ranges like `0,2 * * * *`).
- Cadence floors: **5m** for UI-created recurring automations, **15m** for agent-created recurring automations, **1m** delay for one-shot follow-ups.

## Scheduler & Execution (`server/core/automation-manager.ts`, `server/core/instance-manager.ts`)

- **Atomic claim**: due occurrences claim `(automation_id, scheduled_for)` (enforced by a partial unique index for non-manual runs) and advance `next_run_at` in one `BEGIN IMMEDIATE` transaction before provider I/O.
- **At-most-once restart recovery**: automation-owned turns are excluded from `processing-at-shutdown.json` on both write and read. On startup, orphaned `running` runs become `interrupted` (surfaced with 1-click Retry; does not count toward the failure breaker). Only never-dispatched `queued` runs within their catch-up window auto-recover.
- **Quiescence & sleep/wake**: `getRuntimeStatus().pendingCount` includes in-flight admissions (never capacity-waiting jobs), and `quiesceIfIdle()` synchronously sets an update hold gate. `Relay.reconcile()` (desktop `powerMonitor` resume) and wall-clock jump detection stagger post-wake catch-ups.
- **Process slot release**: `InstanceManager` exposes narrow execution hooks (`startAutomationFreshRun`, `dispatchAutomationFollowup`, `cancelAutomationTurn`, `releaseIdleAutomationProcess`). When a fresh run completes cleanly without needing input, its provider process is stopped once resumable so idle runs never exhaust `maxProcesses`.
- **Capacity, overlap, timeouts & circuit breaker**:
  - Overlap is `skip` only. Global concurrency cap defaults to 2 active processing runs (an **admission cap** on starting new runs, per-checkout serialized; answering pending input resumes the user's already-running chat immediately). Capacity exhaustion (`MaxProcessesError`) keeps the run queued and retries up to 30m without tripping the breaker.
  - Default active timeout is **60m** (configurable up to 4h); runs waiting on `pendingPermission`/`pendingTool`/`pendingPlan` pause their active clock, release the automation concurrency slot, surface immediately, and auto-cancel after **24h** unanswered.
  - 5 consecutive execution failures auto-pause the automation with `paused_reason`. Missing checkout, removed project, or lost provider login pauses immediately (fail-closed — never falls back to default account or main checkout).
  - Account-wide daily scheduled run budget defaults to **300/day** (manual runs and follow-ups exempt; notifies once per day when hit).

## Quiet-by-Default Inbox, Notifications & Retention

- Fresh runs stay out of the active Inbox, Projects sidebar, mobile Home, unread badges, and `useSidebarNavigationController` auto-navigation while `automation.surfacedAt` is absent (`app/src/lib/automations.ts`). Never uses `doneAt`.
- A run permanently surfaces when: `outcome === "attention"`, run fails or is interrupted, session needs user input, `pushPolicy === "always"`, or a user sends a message or pins the chat.
- Unreported clean completions default to **`attention`** with a fallback headline (never silently dropped).
- `PushNotifications` skips adding fresh project automation turns to `awaiting` and delivers automation alerts via `notifyAutomation(...)`. Push policy (`attention` | `always` | `off`) only controls push delivery — errors and input prompts always surface in the Inbox.
- Hourly retention purges unsurfaced quiet run Chats older than **14 days** or beyond the latest **50 quiet runs per automation**, strictly exempting Chats with Artifacts, pins, active status, or human messages. Terminal `automation_runs` rows are pruned after 90 days.

## In-Chat Relay MCP Tools (`server/core/orchestration/tools.ts`)

- Four tools: `automation_list`, `automation_create` (discriminated `kind: "project" | "followup"`, active immediately), `automation_update`, and `automation_report` (infers active `runId` from caller credentials).
- Guardrails enforced server-side:
  - Refuse `plan` mode; enforce `resolveChildRuntimeMode` ceiling at create, update, and dispatch.
  - Block delegated children, asides, reviews, external chats, and Claude read-only sessions (`READ_ONLY_DISALLOWED_TOOLS`).
  - During an active automation turn, block `delegate_task`, `chat_create`, `chat_send`, `task_cancel`, and `automation_create`; `automation_update` may only self-pause its own automation (`enabled: false`).
  - Per-chat creation/reschedule rate limit (5/hr) and 50 active automations/account.
  - Agent creation emits a durable `system_event` (`automation_created`) rendered as an inline card with schedule, access mode, and 1-click Pause/Delete. `relay://automation/<id>` links render as interactive chips in markdown.
