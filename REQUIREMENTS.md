# AgentDeck requirements

AgentDeck combines Quota Nexus 1.2.10, Frenemy 2.0.0 with Snitch 0.1.1,
Notifier 0.3.1, and Codex Accounts Manager 0.1.22 into one VS Code extension
with a companion runtime. Supported providers are **Antigravity**, **Claude
Code**, **Codex**, **GitHub Copilot**, **Cursor**, and **Kimi**. Users can
see quotas and live jobs in one place, switch between multiple accounts
(Codex, Claude Code, Antigravity), delegate work across supported agents, and
receive desktop and sound alerts while VS Code is closed.

## Architecture and packaging

- **Version floor**: Target **Node.js `>=20`** and **VS Code `^1.96.0`**.
- **Packaging**: Ship one VSIX for the sidebar, status bar, commands, settings,
  notification history, and diagnostics. Ship the companion Node.js runtime from
  the same repository and provide a standalone installer for terminal users.
- **Runtime ownership & stable launcher**: Keep hooks, OS notification
  delivery, stdio MCP servers, CLI wrappers, durable jobs, and worker
  supervision in the runtime. Register hooks and MCP entries through a stable
  per-user launcher so VSIX and runtime upgrades preserve registered paths.
- **VSIX → runtime sync & clean uninstall**: Detect bundled vs. installed
  runtime version mismatches on activation and update the companion runtime
  atomically behind the stable per-user launcher without changing registered
  hook/MCP paths. Provide a clean uninstall command that removes
  AgentDeck-owned hooks and MCP entries without touching unrelated user configs.
- **Shared runtime state (`~/.agentdeck/`, honoring `AGENTDECK_HOME`)**: Store
  notification settings (mute, sound, focus suppression, min duration),
  notification history, shared quota cache/coordination metadata, and
  CLI-accessible account switching state under `~/.agentdeck/` so settings and
  history stay identical whether VS Code is open, closed, or running across
  multiple windows.
- **Multi-window VS Code safety**: Coordinate/lock writes to shared state,
  deduplicate API polling across multiple open windows (via shared cache TTL or
  leader lock), and prevent duplicate alerts across windows.
- **Modularity & OS support**: Keep provider collectors and adapters modular.
  Share normalized event types and local readers where the inputs overlap. Keep
  shared code independent of VS Code. Support Windows, macOS, and Linux,
  including Windows paths with spaces and native executable and command shims.
- **Settings & state migration**: Store AgentDeck settings under `agentDeck.*`,
  preserve `~/.fleet` (and `FLEET_DIR`), and support optional non-destructive
  first-run import of existing `quotaNexus.*` settings and quota history.

## Provider × capability matrix

| Provider | Quotas & Context | Usage Limit Resets | Multi-Account | Live Jobs & Subagents | Delegation / MCP | Notifications & Hooks |
| --- | --- | --- | --- | --- | --- | --- |
| **Antigravity** | Local server quotas, `agy` hub discovery, transcript context + 10-conv dropdown | — | Yes (switch & sign-in) | `AgyFeed` + hooks | `agy` MCP adapter + CLI | Global/workspace hooks + alerts |
| **Claude Code** | Local logs + opt-in OAuth usage limits | Yes (grants + dropdown) | Yes (`.credentials.json` switch + auto-switch) | Hooks (`SubagentStart`/`Stop`) | `claude` MCP adapter + durable jobs | Full Claude hooks + alerts |
| **Codex** | Local rollout logs + context | Yes (opt-in grants + dropdown) | Yes (`auth.json` switch, OAuth/import, auto-switch) | Hooks + forked-rollout subagents | `codex` MCP adapter + durable jobs | Codex hooks + JSON stdout contract |
| **GitHub Copilot** | GitHub sign-in / `gh` / local config quota | — | — | `Snitch` Copilot branding | Bidirectional `copilot` MCP (piped stdin) + durable jobs | Best-effort MCP `notify` tool |
| **Cursor** | Status / hook-derived state (graceful if no quota API) | — | — | Hooks + live session rows | — (unless CLI added) | First-class Cursor `hooks.json` adapter + alerts |
| **Kimi** | Status / hook-derived state (graceful if no quota API) | — | — | Hooks + live session rows | `kimi` MCP adapter + durable jobs | First-class Kimi config adapter + alerts |

## UI and VS Code integration (Option B — Single Tabbed Webview)

- Use one Activity Bar container (`AgentDeck`) hosting a single tabbed webview
  with top tabs: **`Quotas`**, **`Live`** (with active count badge),
  **`Alerts`**, and **`Relay`**, plus header quick actions (Refresh, Mute/Sound,
  Mask emails, Settings), a compact pinned bottom alert/status strip, and footer
  utilities (`Updated ... · Copy summary · Diagnostics`).
- **`Quotas` tab**:
  - Expanded cards with usage bars, vertical pace ticks, `% used` / `% left`
    toggle, `Resets in` countdowns, **Usage limit resets** (between Usage
    limits and Context on Codex and Claude Code, showing the soonest-expiring
    reset grant + dropdown of all available resets with local expiration
    date/time and timezone, hiding cleanly when none exist), **Context** bar +
    10-conversation dropdown, and a quick **account switcher** in the header for
    multi-account providers (Codex, Claude Code, Antigravity), plus an
    account-manager drawer/view to inspect all saved accounts' quotas
    side-by-side, switch, add/import, lock against auto-switch, remove, and
    backup/restore.
  - Collapsed cards retaining compact 2-column mini progress bars with pace
    ticks and rich hover tooltips (used %, reset time, window elapsed %, burn
    rate, and pace forecast).
  - Compact provider rows for **Cursor** and **Kimi** reflecting available
    status/limits.
- **`Live` tab**:
  - Snitch-style live feed with provider filter chips (`All`, `Codex`, `Claude`,
    `Antigravity`, `Copilot`, `Cursor`, `Kimi`), real chat titles (derived from
    the first user prompt rather than workspace folder names), nested/grouped
    subagent tracking, amber active highlight, and expandable detail drawer
    (`LAST ACTION`, `BEFORE THAT` timeline trail, `STARTED`, `PROJECT`,
    `Remove this row`).
- **`Alerts` tab**: Sound, mute, focus-suppression, and minimum-duration
  controls plus filterable notification history across all 6 providers.
- **Scheduled quota reset alerts**: When a supported provider reports the
  next reset for a 5-hour or weekly usage window, AgentDeck must request a
  desktop popup at that time, including while VS Code is closed and the
  companion runtime is running. Respect desktop opt-in, mute, sound, focus
  suppression, and a quota reset category toggle. Show which window reached
  its scheduled reset and avoid duplicate alerts across windows and restarts.
  Use the latest observed reset time. A scheduled reset is separate from
  grant redemption and does not confirm the provider refreshed the balance.
- **`Relay` tab**: Frenemy cross-agent delegation status, MCP adapter health,
  and durable async job inspection/management.
- **Status Bar**: Unified status bar with threshold warning colors, rich
  markdown hover tooltip (ASCII bars, burn-rate pace forecasts, reset times,
  quick actions), live active-agent indicator, mute indicator, and Quota
  Nexus's optional second status bar item for Context Window
  (`agentDeck.contextWindow.display`).

## Multi-account management (Codex, Claude Code, Antigravity)

- **Codex** (informed by `Codex Accounts Manager 0.1.22`): Save/import multiple
  Codex accounts (`auth.json` under `~/.codex` / `CODEX_HOME`, OAuth sign-in or
  import current `auth.json`), atomic active-account switching, per-account
  quota & reset inspection (`Refresh All`), optional background token refresh
  before expiry, opt-in **auto-switch** when active 5-hour or weekly remaining
  quota drops below threshold (with temporary lock duration), optional
  Codex/ChatGPT desktop app restart handling (`off` / `manual` / `auto`), and
  backup/restore.
- **Claude Code**: Save/import multiple Claude Code accounts (atomic switching
  of `.credentials.json` under `~/.claude` / `CLAUDE_CONFIG_DIR` or platform
  profile snapshots), per-account quota/reset visibility (respecting
  usage-limits opt-in), opt-in auto-switch with lock duration, and
  backup/restore.
- **Antigravity**: Carry over Quota Nexus's multi-account switching (`Switch
  Antigravity Account`, `Sign In With Another Antigravity Account`), per-account
  quota visibility, and unified switcher UI.
- **Credential safety**: Keep account secrets isolated per provider (VS Code
  `SecretStorage` and/or owner-only restricted local vault files under
  `~/.agentdeck/` with atomic writes and backups). Never emit raw tokens in
  shared events, diagnostics, or logs.

## Features to carry forward

| Capability | Requirements |
| --- | --- |
| Quotas and context | Preserve Quota Nexus coverage for Antigravity (including `agy` hub discovery, transcript context, and 10-conversation dropdown), Claude Code, Codex, and GitHub Copilot. Show available usage, limits, context, window reset times, usage limit reset grants/vouchers (Codex opt-in and Claude Code), unified collapsed bars with pace ticks and tooltips, and quota history. Preserve provider opt-ins and quota alerts. |
| Live jobs | Show Frenemy relay jobs, native agent activity and subagents where observable (including Antigravity `AgyFeed`, Codex forked-rollout subagents, Claude `SubagentStart`/`SubagentStop`), and shell jobs. Use real chat titles for Antigravity, Codex, and Claude Code. Preserve status, progress, and heartbeats. Read existing local job records under `~/.fleet`, honor `FLEET_DIR`, and retain Codex and Antigravity log readers to fill gaps in hook coverage. |
| Delegation | Keep Frenemy's supported CLI routes, stdio MCP adapters (including bidirectional GitHub Copilot with piped stdin), per-call `model` and `reasoning_effort` overrides, and durable async job execution across all 5 CLI adapters (`codex`, `claude`, `agy`, `copilot`, and `kimi`, upgrading Kimi from sync-only to durable parity). Preserve existing job data and worker isolation when porting the runtime. |
| Notifications | Preserve desktop popups, sound, mute, focus suppression, minimum-duration settings, and history. Support completion, failure, and requests for input where the provider exposes those signals. Keep Cursor's and Kimi's adapters and Copilot's best-effort MCP notify tool. Label inferred idle events as such. |

Keep provider credentials inside their owning adapters. Keep raw credentials,
full prompts, and transcripts out of shared events and routine logs; short,
truncated, locally derived display titles are allowed for live job cards and
conversation dropdowns (with optional masking/opt-out). Report missing or
unsupported provider capabilities in diagnostics.

## Long-running / no-kill delegation contract

- **No default timeout kill**: Durable delegation jobs (`*_start`,
  `*_write_start`) must default to `timeout_seconds = 0` (unlimited unless the
  caller explicitly sets a timeout).
- **Long silence tolerance**: When no timeout is set, workers must tolerate
  extended silent thinking pauses (e.g., 24h / `86400s` silence threshold)
  without being marked dead or killed.
- **Detached supervision**: Workers must run under detached, independent
  supervision (non-breakaway Windows Job Object on Windows; isolated process
  group on POSIX) so they outlive MCP request timeouts, relay restarts, and VS
  Code close, with runner heartbeats, persisted `stdout`/`stderr`/`runner`
  logs, and `verified_stopped` quiescence verification before applying isolated
  write workspaces.
- **Sync backstops & startup locks**: Preserve high MCP backstops and
  startup-retry/lock handling for synchronous calls where needed (such as
  `agy`'s `tool_timeout_sec` and startup lock).

## Unified design & cross-tool synergies

AgentDeck is a **unified re-architecture**, not four separate extensions bolted
into four tabs. The implementation should actively merge overlapping layers:

- **Shared provider readers & watchers**: One watcher per provider feeds
  Quotas, Context, Chat Titles, Live Jobs, Subagents, and Alerts (eliminating
  duplicate disk polling and title mismatches).
- **Single unified notification router**: Unify Notifier agent turn/input
  alerts, Quota Nexus low-quota/reset alerts, Codex Accounts Manager
  quota/auto-switch warnings, and **durable relay job completion/failure
  alerts** under one mute/snooze/sound/focus-suppression/history system (with
  per-category controls).
- **Cross-domain UI correlation**: Show context % and active account badges on
  `Live` session cards where available; show live log tails, quiescence state,
  and cancel actions on `Relay` durable jobs; surface provider quota/account
  health alongside delegation so users avoid delegating to exhausted accounts.
- **One unified hook dispatcher & runtime**: Replace overlapping
  Notifier/Snitch hook scripts and Notifier's separate daemon with one fast
  per-user AgentDeck dispatcher updating job state and alert policy in a single
  spawn.
- **One unified Settings & Diagnostics view**: Consolidate auth/account health,
  hook status (including Codex trust-hash warnings), MCP server health, runtime
  version sync, and quota collector status.

## Hook compatibility and migration

| Provider | Configuration and overlap |
| --- | --- |
| Codex | Use `~/.codex/hooks.json` or the config under `CODEX_HOME`. Preserve Notifier's `Stop`, `SubagentStop`, and `PermissionRequest` coverage alongside Snitch's activity events (`UserPromptSubmit`, `PostToolUse`, `SessionStart`, `SessionEnd`, `Interrupt`). Respect Codex's 3s timeout cap on `SessionEnd` and `Interrupt`, preserve `commandWindows` compatibility on Windows, verify the JSON stdout contract for `Stop` and `SubagentStop`, and warn/guide users about `[hooks.state]` SHA-256 trust hashes in `~/.codex/config.toml` when hooks change. |
| Claude Code | Use `~/.claude/settings.json` or the config under `CLAUDE_CONFIG_DIR`. Preserve all live Notifier events (`Stop`, `SubagentStop`, `PermissionRequest`, `Notification` with `permission_prompt` and `idle_prompt` matchers, `StopFailure`, `PostToolUseFailure`) alongside Snitch's `SubagentStart` and activity hooks. Preserve unrelated handlers, including third-party `claude-notifications` on both `PreToolUse` (`AskUserQuestion`) and `UserPromptSubmit` (`hook-user-prompt.cjs`). |
| Antigravity | Inspect `~/.gemini/config/hooks.json` and the selected workspace's `.agents/hooks.json`. Frenemy uses the global `snitch` namespace and Notifier can use global or workspace scope. Both register `PostToolUse` and `Stop`. Preserve existing namespaces and `PreInvocation` where present. Verify how both scopes fire before choosing a default. |
| Cursor and Kimi | Keep Cursor's own `hooks.json` schema and Kimi's separate config format in their respective adapters as first-class targets. |

- **Hook latency budget**: Keep the hook dispatcher entrypoint minimal (zero
  heavy dependencies, never block on network I/O, target `<150ms` for
  activity/beat hooks, stay well within provider timeout limits including
  Codex's 3s cap on `SessionEnd`/`Interrupt`, and spawn OS toast/sound delivery
  detached after flushing stdout/state).
- Use one managed dispatcher per provider event and matcher. Route each
  normalized event to job tracking and notification policy. Deduplicate
  hook, relay, and log signals for the same event using provider, session,
  and turn or tool-call IDs when available. Distinct sessions in the same
  workspace must receive independent alerts.
- Provide a dry-run diff before applying migration, backups, atomic writes,
  rollback, and repeatable installation. Preserve unrelated config fields,
  hooks, matchers, and MCP registrations. Identify legacy entries by
  recognized commands and paths. Account for concurrent writers, malformed
  config, and interrupted migrations.
- Deactivate the old Notifier, Quota Nexus, Snitch, and Codex Accounts Manager
  extensions before cutover (Notifier's installer runs on activation and its
  Codex/Claude uninstallers delete entire event arrays; Quota Nexus, Snitch,
  and Codex Accounts Manager would otherwise duplicate status bars, alerts,
  file watchers, or compete over `~/.codex/auth.json` and auto-switching).
  Support optional import of existing saved Codex accounts and migrate existing
  Frenemy MCP server registrations (`~/.codex/config.toml` and equivalent
  Claude/Antigravity/Copilot configs) to AgentDeck's stable runtime launcher.
- Verify stdout, exit codes, and timeouts for each supported provider and
  event. A reporting failure must leave the provider's normal hook and
  approval flow usable.

## Source and attribution

Preserve the full MIT notices for reused code in the repository, VSIX, and
runtime distribution. The installed packages name Quota Nexus, Zakariya Syed
for Frenemy and Snitch, Kamal Pulaparthi for Notifier, and **wannanbigpig**
for Codex Accounts Manager (`0.1.22`, MIT). Carry over Frenemy's third-party
notices and verify rights for logos, audio, and other media before including
them. Use original assets where rights are unclear.

Treat **both** the local Frenemy/Snitch install (17 of 109 manifest-listed
files modified, including Snitch and relay code) **and** the local Quota Nexus
1.2.10 install (Copilot quota, `agy` hub discovery, Antigravity transcript
context, collapsed bars/pace ticks, and usage limit resets) — alongside
Notifier 0.3.1 and Codex Accounts Manager 0.1.22 — as **behavioral and feature
reference baselines** (preserving all custom fixes and MIT attribution) rather
than a requirement to preserve four separate internal codebases.

## Non-goals

- No cloud telemetry or remote account sync.
- No automatic redemption of rate-limit reset vouchers/grants.
- No replacing upstream provider CLIs.

## Implementation order and release checks

1. Establish the source baseline and scaffold the VS Code extension, runtime,
   and shared event model.
2. Implement the stable launcher, `~/.agentdeck/` shared state, and Codex and
   Claude hook migration first. Use temporary homes and fixture configs. Verify
   preservation of unrelated settings, repeat installs, rollback, and
   concurrent changes.
3. Integrate the quota collectors, multi-account management (Codex, Claude
   Code, Antigravity), Snitch job views, Frenemy runtime, and notification
   policy in the Option B tabbed webview. Add Antigravity, Cursor, and Kimi
   hook/adapter support. Test one alert per event, distinct alerts for
   independent sessions, and coherent status when events arrive out of order.
4. Run applicable lint, type, test, and packaging checks in CI. Smoke-test the
   packaged VSIX and runtime on each supported platform. Verify delivery
   with VS Code closed, hook compatibility after upgrade, and attribution
   in both release artifacts.

## Design & engineering references

Detailed technical contracts implementing these requirements live under `docs/`:
- [Architecture](docs/ARCHITECTURE.md) — module boundaries, canonical schemas, CLI & settings reference, multi-window & security invariants.
- [Core flows & state machines](docs/FLOWS.md) — hook contracts, session lifecycle, quota/reset pipeline, multi-account switching, and durable no-kill delegation.
- [UI design & visual mockups](docs/UI-DESIGN.md) (`docs/mockups/`) — Option B tabbed webview layout, typed RPC contract, theme tokens, and status bar specs.
- [Verification & acceptance gates](docs/ACCEPTANCE.md) — audit fixes (Milestone A) and concrete pass/fail criteria per milestone (Milestones B–G).
