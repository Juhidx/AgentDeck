# AgentDeck requirements

AgentDeck combines Quota Nexus 1.2.10, Frenemy 2.0.0 with Snitch 0.1.1,
Notifier 0.3.1, Codex Accounts Manager 0.1.22, and the deep usage analytics
capabilities of **Claude Code Usage 2.5.2** (`GrowthJack.claude-code-usage`)
into one VS Code extension with a companion runtime. Supported providers are
**Antigravity**, **Claude Code**, **Codex**, **GitHub Copilot**, **Cursor**,
and **Kimi**. Users can see quotas and live jobs in a compact, fast sidebar,
open a full-width Deep Usage Explorer for long-term token, cache, cost,
project, session, and insight analytics, switch between multiple accounts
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

This matrix defines the target behavior. The [design parity milestones](docs/DESIGN-PARITY.md)
track gaps against the merged A–H7 baseline, including provider-specific limitations.

| Provider | Quotas & Context | Usage Limit Resets | Deep Usage Analytics | Multi-Account | Live Jobs & Subagents | Delegation / MCP | Notifications & Hooks |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Antigravity** | Local server quotas, `agy` hub discovery, transcript context + 10-conv dropdown | — | Full UTC-hour transcript indexing, effort/pool-split Weekly Value (overage-excluded), sessions, hook-correlated projects | Yes (switch & sign-in) | `AgyFeed` + hooks | `agy` MCP adapter + CLI | Global/workspace hooks + alerts |
| **Claude Code** | Local logs + opt-in read-only OAuth usage limits | Yes (grants + dropdown) | Full JSONL indexing (4-bucket + 5m/1h cache TTL, cross-file dedup), API-eq cost (Anthropic/Bedrock), sessions, projects matrix, branches/workflows, content attribution, insights, exports | Yes (`.credentials.json` switch + auto-switch) | Hooks (`SubagentStart`/`Stop`) | `claude` MCP adapter + durable jobs | Full Claude hooks + alerts |
| **Codex** | Local rollout logs + context | Yes (opt-in grants + dropdown) | Full rollout indexing (`.jsonl` + native `.jsonl.zst` on Node ≥22.15), `last_token_usage` + fork-prefix lineage dedup, strict API-eq cost, models & efforts, sessions, projects matrix, 5 numeric structural insights, exports | Yes (`auth.json` switch, OAuth/import, auto-switch) | Hooks + forked-rollout subagents | `codex` MCP adapter + durable jobs | Codex hooks + JSON stdout contract |
| **GitHub Copilot** | GitHub sign-in / `gh` / local config quota | — | Historical Premium quota trend + MCP/hook session counts (no fabricated token costs) | — | `Snitch` Copilot branding | Bidirectional `copilot` MCP (piped stdin) + durable jobs | Best-effort MCP `notify` tool |
| **Cursor** | Status / hook-derived state (graceful if no quota API) | — | Hook-derived daily/monthly turn & session activity, streaks, workspace-basename projects (no fabricated token costs) | — | Hooks + live session rows | — (unless CLI added) | First-class Cursor `hooks.json` adapter + alerts |
| **Kimi** | Status / hook-derived state (graceful if no quota API) | — | Hook-derived daily/monthly turn & session activity, streaks, workspace-basename projects (no fabricated token costs) | — | Hooks + live session rows | `kimi` MCP adapter + durable jobs | First-class Kimi config adapter + alerts |

## UI and VS Code integration (Option B — Single Tabbed Webview)

- Use one Activity Bar container (`AgentDeck`) hosting a single tabbed webview
  with top tabs: **`Quotas`**, **`Live`** (with active count badge),
  **`Alerts`**, and **`Relay`**, plus header quick actions (Refresh, Mute/Sound,
  Mask emails, Settings), a compact pinned bottom alert/status strip, and footer
  utilities (`Updated ... · Copy summary · Diagnostics`).
- **`Quotas` tab**:
  - **One independent card per saved account (always-visible, zero account
    dropdowns)**: For multi-account providers (Codex, Claude Code, Antigravity),
    **each saved account renders as its own independent, collapsible card** on
    the sidebar (e.g., 2 Codex accounts = 2 Codex cards, 2 Antigravity accounts
    = 2 Antigravity cards, 2 Claude Code accounts = 2 Claude Code cards). Every
    account card is visible at all times so accounts used in another browser,
    machine, or window are immediately observable without opening a dropdown or
    drawer.
  - Each account card can be independently expanded (full `5-hour` & `Weekly`
    usage bars, vertical pace ticks, `% used` / `% left` toggle, `Resets in`
    countdowns, **Usage limit resets** between Usage limits and Context showing
    the soonest-expiring reset grant + dropdown of all available resets with
    local expiration date/time and timezone, hiding cleanly when none exist,
    and **Context** bar + 10-conversation dropdown on the active account) or
    collapsed (compact 2-column mini progress bars with pace ticks and rich
    hover tooltips). Active account cards display an `Active` badge; non-active
    account cards include a one-click `Switch` button in their header. A
    compact `Accounts` action opens the account-manager drawer for
    adding/importing accounts, locking against auto-switch, configuring
    auto-switch, removing, and backup/restore.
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
- **Status Bar**: Unified status bar with a neutral default background (never
  tinting the combined multi-provider bar yellow or red when a single
  subscription runs low or out of quota; per-provider low-quota state belongs
  in the tooltip and sidebar `Quotas` cards), rich markdown hover tooltip
  (ASCII bars, burn-rate pace forecasts, reset times, quick actions including
  `Usage Analytics`), live active-agent indicator, mute indicator, and Quota
  Nexus's optional second status bar item for Context Window
  (`agentDeck.contextWindow.display`).
- **Simple sidebar + Full-width Deep Usage Explorer (`agentDeck.usageAnalytics`)**:
  - The Activity Bar sidebar (`Quotas | Live | Alerts | Relay`) MUST stay
    simple, compact, and fast (zero historical charts, tables, or cold-start
    backfill scanning inside the sidebar).
  - Full-depth historical analytics (matching `Claude Code Usage 2.5.2`) opens
    as a dedicated, singleton **VS Code Editor `WebviewPanel`** (`"AgentDeck:
    Usage Analytics"`) launched from one sidebar header icon, a muted inline
    `Deep Usage ↗` footer link on each provider card (pre-selecting that
    provider), the status bar tooltip, the Command Palette, or standalone CLI
    (`agentdeck analytics ...`). Closing the tab disposes its webview, cancels
    active indexing workers, and frees in-memory caches.

## Deep usage analytics & historical insights (Claude Code Usage parity)

Carry forward the full analytical depth of `Claude Code Usage 2.5.2` across
**Claude Code**, **Codex**, and **Antigravity** (with honest degraded activity/
quota views for **Copilot**, **Cursor**, and **Kimi**) in both the VS Code
Editor Explorer and the standalone CLI (`agentdeck analytics ...`):

- **Unified timezone-agnostic incremental indexing**: Persist one rebuildable
  per-`(provider, homeHash)` UTC-hour bucket index under
  `~/.agentdeck/analytics/` using atomic writes, directory locks, worker-thread
  offloading, bounded streaming I/O budgets, incremental byte-offset tail reads,
  and zero JSONL body reads on warm unchanged refreshes. Changing display
  timezone re-projects all time scopes and hourly drill-downs in memory with
  zero index rebuild. Support Codex compressed `.jsonl.zst` logs via native
  Node `>=22.15` Zstd with RFC 8878 18-byte header validation, anti-zip-bomb
  ceilings, and graceful degradation on Node `20.x`.
- **Provider-truthful token & cache accounting**:
  - **Claude Code**: 4 disjoint buckets (`input`, `cache_creation` split into
    `5m` @ `1.25x` and `1h` @ `2.0x`, `cache_read` @ `0.1x`, `output`) with
    cross-file `(messageId, requestId)` deduplication keeping the largest usage
    vector (never double-counting `thinking` + `text` rows).
  - **Codex**: Prefer `last_token_usage` with `(total, last)` replay
    deduplication, 16-byte SHA-256 fork-prefix lineage deduplication, and
    active/archive exact-copy reconciliation. Respect that Codex `input_tokens`
    *includes* `cached_input_tokens`, `reasoning_output_tokens` is a subset of
    `output_tokens`, and `last_token_usage.total_tokens` is active context
    window size (never attributed usage).
  - **Antigravity**: Respect that Antigravity `input_tokens` is *uncached fresh
    input only* (`inputTotal = input_tokens + cache_read_tokens`), deduplicate
    by `step_index` (last-wins), and parse model effort/tier suffixes.
- **Multi-vendor pricing & honest API-equivalent cost**:
  - Label all subscription-tier dollar figures explicitly as **API-equivalent
    cost estimates** (never bills or invoices) alongside visible
    **pricing coverage %** (`pricedTokens / totalTokens`).
  - Provide strict/exact lookup for Codex, Antigravity, Weekly Value, and
    Amount Heatmaps (unknown models stay `Unpriced (—)` — no silent family
    guesses) and estimated lookup for Claude interactive views (Anthropic
    direct + AWS Bedrock `+10%` in-region toggle).
  - Support bounded `customModelPricingJson` overrides (wildcards + `0` /
    `"ignore"`), explicit manual single-flight LiteLLM catalog refresh, and
    display-only currency conversion (`≈` prefix, bundled reference rates, USD
    invariant in storage, zero exchange-rate network calls).
- **Multi-scope timelines & 3-level drill-down**:
  - **Today** (24-hour zero-filled chart + KPI cards + composition bar +
    models/efforts), **Last 7 / 30 Days** (daily bars + zero-I/O click-to-hour
    expansion), and **All Time** (oldest-first Monthly → Daily → 24-Hour
    drill-down + **Weekly API-Equivalent Value** aligned to quota resets via
    evidence-weighted median extrapolation, with Antigravity `gemini` /
    `claude-gpt` pool split excluding `>=99.5%` saturated paid-overage pools).
  - 6-metric switchable bar charts + aligned stacked token/cost composition
    charts, scroll-deferred live DOM patching, and keyboard-accessible regions.
- **Sessions, Projects Matrix, Branches & Workflows**:
  - Searchable, sortable **Sessions** (7d/30d/All + model filters, role badges
    `root`/`subagent`/`approval-reviewer`, parent lineage, effort badges,
    structural patch/tool/compaction counts, resume in CLI/extension, and
    opt-in read-only **Conversation Viewer** strictly isolated in a separate
    `enableScripts: false` panel with 10-round cap and secret redaction).
  - **Projects** with Git repo / folder / flat grouping, sortable table, and a
    **30/90-day Project × Day Activity Matrix** (`Heatmap` / `Stacked Bars` /
    `Stacked Area` × `Day` / `Week` / `Month` + project filter using opaque
    HMAC handles). Join Antigravity `conversationId` against AgentDeck's own
    hook session store (`~/.agentdeck/sessions/` `projectLabel` basenames) for
    SQLite-free project attribution, falling back honestly to `Unattributed`.
  - Claude-only **Branches** and **Workflows** tables (never fabricated for
    providers whose logs do not reliably carry them).
- **Content attribution, deterministic insights & opt-in BYOK AI Advice**:
  - **Claude**: Calibrated numeric content breakdown (prompts, tool results,
    assistant text, thinking, tool calls, skills, framework overhead — never
    persisting prompt text to disk), Efficiency chips (`Cost/msg`,
    `Tokens/msg`, realized cache savings, empirical Cache Warmth TTL), Today's
    Usage Attribution (`>=5%`), Experimental Insights (cache-churn bill, cache
    warmth by model, big one-shot turns `>4k`, 24h active hours, Skill ROI),
    and opt-in Costliest Turns. After enabling the ranking, show numeric cost
    drivers by default. A short redacted memory-only prompt snippet requires
    separate consent. Local viewing never authorizes sending samples to an advice provider.
  - **Codex**: All 5 purely numeric structural insights (`multi-agent-share`,
    `effort-comparison`, `post-patch-tool-intensity`, `cache-context`,
    `approval-reviewer-share`) with quantified evidence pills and paste-ready
    constraint prompts.
  - **Usage Diagnostics** (opt-in): elapsed-hour output throughput and
    closed-day-over-closed-day deltas by model and role.
  - **Opt-in BYOK AI Advice, Usage Optimizer & Advice Effectiveness Loop**
    (default **OFF**): aggregates-only by default (separate opt-in for bounded
    prompt samples), WeakMap exact-byte preview seal (`PreparedAiInvocation`)
    guaranteeing sent bytes match the preview byte-for-byte, `SecretStorage`-only
    API key (preserved across ordinary settings resets), and local
    helpful/not-helpful/applied/snooze + comparable-task effectiveness tracking.
- **Side-by-side Compare, Preview-First Sharing & Optional Local Milestones**:
  - **Compare** (visible when `>=2` providers have indexed data): honest
    side-by-side cards and per-provider Weekly Value timelines that **never**
    sum USD costs or subscription quotas across providers.
  - **Unified Sharing & Export Workspace** (preview-first, **zero network** on
    preview & local export): Combined Activity Heatmap (Tokens) & separate
    stacked-panel API-Equivalent Amount Heatmap (`30d`/`90d`/`1y`,
    quantile/log/linear scales, palettes), Share Card SVG (themes & section
    toggles), Markdown snippet, CSV, and JSON exports with immutable accepted
    preview ID and post-write byte read-back verification. Optional explicit
    **Publish Heatmap to GitHub** (`public_repo` scope only, verifying public
    visibility and requiring exact `owner/repo/branch/path` modal confirmation).
  - **Optional Local Milestones (`enableAchievements`, vector-only)**:
    Clean, decoupled local-only milestone/streak badges (active days, streaks,
    rolling 7-day peaks, model/effort breadth, token/equivalent tiers) rendered
    exclusively as lightweight **programmatic SVGs** (zero raster PNG bloat,
    zero indexer coupling, exportable as a milestone badge SVG).
- **Local Data & Privacy Controls + Credential Safety**:
  - Value-free live inventory table (category, location class, schema, size,
    item count, date range, network behavior) with granular `Rebuild Index`,
    `Clear Quota History`, `Clear Advice Data`, `Clear BYOK Secret`,
    `Reset UI/Sharing State`, and `Clear All Derived Data` controls — never
    deleting or modifying provider source logs.
  - **Hard read-only credential rule**: Deep Analytics NEVER refreshes or
    writes back Claude's `.credentials.json` or macOS Keychain (only read-only
    quota consumption + read-only `curl` JA3/JA4 `403` fallback). Detect
    coexisting `growthjack.claude-code-usage` in Diagnostics and warn about
    duplicate log scanning and Claude OAuth write-back conflicts.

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
- **All-accounts background visibility & refresh**: Refresh quotas across **all
  saved accounts** (not only the locally active CLI account) on each refresh
  cycle (respecting shared TTL locks, per-provider opt-ins, and the strictly
  read-only Claude token rule), so accounts being actively used in another
  browser or device stay live and visible in AgentDeck at all times.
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
| Deep usage analytics | Carry forward `Claude Code Usage 2.5.2`'s full analytical depth (multi-scope timelines, 3-level drill-down, provider-truthful token/cache accounting, 4-mode API-equivalent pricing, Weekly Equivalent Value, Sessions + sandboxed Conversation Viewer, Projects + 30/90d Matrix, Claude Branches/Workflows, Content Attribution & Codex Structural Insights, opt-in BYOK Advice/Optimizer, non-summing Compare, preview-first SVG/Markdown/CSV/JSON exports + optional public-only GitHub publish, vector-only optional Local Milestones, Local Data/Privacy Controls, a **Cross-Provider Git Project Usage View** showing account-owned combined & per-provider analytics plus a separate **Whole-Project API Cost (All Accounts)** aggregate, **portable zero-PII analytics archive files** — both an **Overall** backup file for cloud/Git transfer between computers and an **opt-in per-project ledger** at `.agentdeck/usage.json` where each developer owns only their own account-scoped partition — and a deterministic **account-owned Matrix Compare deduplication engine** that merges only data created by accounts currently logged in on the user's machine without duplicating existing usage or importing teammates' personal analytics) in a dedicated Main Editor `WebviewPanel` + standalone CLI while keeping the sidebar simple and strictly read-only on Claude credentials. |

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

AgentDeck is a **unified re-architecture**, not five separate extensions bolted
into separate tabs. The implementation should actively merge overlapping layers:

- **Shared provider readers & watchers**: One watcher per provider feeds
  Quotas, Context, Chat Titles, Live Jobs, Subagents, and Alerts (eliminating
  duplicate disk polling and title mismatches).
- **Single unified notification router**: Unify Notifier agent turn/input
  alerts, Quota Nexus low-quota/reset alerts, Codex Accounts Manager
  quota/auto-switch warnings, and **durable relay job completion/failure
  alerts** under one mute/snooze/sound/focus-suppression/history system (with
  per-category controls).
- **Cross-domain UI correlation**: Show context usage (`Ctx <used> / <capacity>`) and active account badges on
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
| Antigravity | Inspect `~/.gemini/config/hooks.json` and the selected workspace's `.agents/hooks.json`. Frenemy uses the global `snitch` namespace and Notifier can use global or workspace scope. Both register `PostToolUse` and `Stop`. Preserve existing sibling namespaces and unrelated `PreInvocation` handlers where present. Verify how both scopes fire before choosing a default. |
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
- Deactivate the old Notifier, Quota Nexus, Snitch, Codex Accounts Manager, and
  Claude Code Usage (`growthjack.claude-code-usage`) extensions before cutover
  (Notifier's installer runs on activation and its Codex/Claude uninstallers
  delete entire event arrays; Quota Nexus, Snitch, Codex Accounts Manager, and
  Claude Code Usage would otherwise duplicate status bars, alerts, heavy log
  scanning, or compete over `~/.codex/auth.json` and Claude `.credentials.json`
  OAuth write-back).
  Support optional import of existing saved Codex accounts and migrate existing
  Frenemy MCP server registrations (`~/.codex/config.toml` and equivalent
  Claude/Antigravity/Copilot/Kimi configs) to AgentDeck's stable runtime launcher.
- **Final cutover**: After AgentDeck meets the release acceptance criteria,
  retire the original extensions and the Frenemy installation. Verify the
  migrated hooks and MCP registrations, then remove remaining registrations
  owned by the originals and uninstall their packages or runtime files.
  Preserve unrelated user configuration, including other handlers in the
  same event arrays, and verify AgentDeck continues working after removal.
- Verify stdout, exit codes, and timeouts for each supported provider and
  event. A reporting failure must leave the provider's normal hook and
  approval flow usable.

## Source and attribution

Preserve the full MIT notices for reused code in the repository, VSIX, and
runtime distribution. The installed packages name Quota Nexus, Zakariya Syed
for Frenemy and Snitch, Kamal Pulaparthi for Notifier, **wannanbigpig**
for Codex Accounts Manager (`0.1.22`, MIT), and **GrowthJack** for Claude Code
Usage (`2.5.2`, MIT). Carry over Frenemy's third-party notices and verify
rights for logos, audio, and other media before including them (do NOT copy
raster achievement PNGs or icon assets from `growthjack.claude-code-usage`).
Use original vector assets where rights are unclear.

Treat **both** the local Frenemy/Snitch install (17 of 109 manifest-listed
files modified, including Snitch and relay code) **and** the local Quota Nexus
1.2.10 install (Copilot quota, `agy` hub discovery, Antigravity transcript
context, collapsed bars/pace ticks, and usage limit resets) — alongside
Notifier 0.3.1, Codex Accounts Manager 0.1.22, and **Claude Code Usage 2.5.2**
(incremental log indexing, token/cache/pricing semantics, multi-scope charts,
project matrix, structural/content insights, Compare, preview-first exports,
and local data controls) — as **behavioral and feature reference baselines**
(preserving all custom fixes and MIT attribution) rather than a requirement to
preserve five separate internal codebases.

## Non-goals

- No cloud telemetry or remote account sync.
- No automatic redemption of rate-limit reset vouchers/grants.
- No replacing upstream provider CLIs.

## Implementation order and release checks

Milestones A–H7 delivered the baseline below. Continue with
[I–L](docs/DESIGN-PARITY.md) for portable ownership and consent, analytics
accuracy, Explorer and export parity, then release verification. All original
requirements remain acceptance criteria, including areas outside the first audit.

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
- [Verification & acceptance gates](docs/ACCEPTANCE.md) — merged A–H7 work, regression criteria and I–L release gates.
- [Deep usage analytics research](research/README.md) — code-level analysis of `growthjack.claude-code-usage` v2.5.2, integration architecture, and Critic/Examiner synthesis.
