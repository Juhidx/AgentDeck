# AgentDeck UI Design Specification (Option B — Single Tabbed Webview)

This specification defines the exact visual hierarchy, component structure, theme tokens, interaction states, and Webview ↔ Extension RPC contract for **AgentDeck**'s VS Code UI.

> **Implementation style:** Keep vanilla ES2022 DOM + CSS inside `media/`, strict CSP (`default-src 'none'`), semantic `--vscode-*` theme tokens (so Dark, Light, and High-Contrast themes all look native), and full ARIA/keyboard navigation. No frontend framework or external CSS library is needed.

---

## 1. Visual Reference Mockups

Reference layout mockups live in `docs/mockups/`:

- **Quotas Tab & Unified Status Bar:** [tab-quotas.jpg](./mockups/tab-quotas.jpg)
- **Live Tab & Alerts Tab:** [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg)
- **Live Tab — Parent → Child & Multi-Agent Worker Tree (Collapsed & Expanded):** [live-multi-agent-collapsed.jpg](./mockups/live-multi-agent-collapsed.jpg) · [live-multi-agent-expanded.jpg](./mockups/live-multi-agent-expanded.jpg)
- **Relay Tab & Multi-Account Manager Drawer:** [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg)
- **Simple Sidebar → Main Editor Deep Usage Explorer (Today / 30 Days / Drill-Down):** [analytics-overview.jpg](./mockups/analytics-overview.jpg)
- **Deep Usage Explorer — Projects 30/90d Matrix, Content Attribution, Insights & Opt-In BYOK Advice:** [analytics-projects-and-insights.jpg](./mockups/analytics-projects-and-insights.jpg)
- **Deep Usage Explorer — Non-Summing Compare, Preview-First Export, Vector Milestones & Local Data Inventory:** [analytics-compare-and-export.jpg](./mockups/analytics-compare-and-export.jpg)

> **Binding Mockup Contract & Reconciliation Notes:**
> The mockups in `docs/mockups/` are **binding layout and visual hierarchy contracts** for both the sidebar and the Milestone H Deep Usage Explorer, subject **only** to the five explicit overrides below:
> 1. **Tab bar style**: Use VS Code native **bottom-underline tabs** with a pill count badge (`Live 3`, matching `media/dashboard.css:25-36` and `tab-live-and-alerts.jpg` / `tab-relay-and-accounts.jpg`) as the single canonical style; `tab-quotas.jpg`'s filled pill tab is superseded by underline tabs.
> 2. **Status bar split**: Context Window lives in its own optional adjacent `StatusBarItem` (`agentDeck.contextWindow`, controlled by `agentDeck.contextWindow.display`) rather than being duplicated inside `agentDeck.quotas`.
> 3. **Alert categories**: `tab-live-and-alerts.jpg` displays 5 representative category chips; the full `Alerts` UI exposes all **7** categories (`Completion`, `Input`, `Failure`, `Quota Resets`, `Low Quota`, `Auto-Switch`, `Relay Jobs`).
> 4. **Privacy boundary on Live & Alert copy**: Mockup strings like `Editing src/runtime/hooks/config.ts` or `D:\Projects\AgentDeck` are layout placeholders — persisted `events/` and `alerts.json` remain strictly free of file paths/prompts, and persisted `sessions/` store **workspace basename only** (`projectLabel: "AgentDeck"`), normalized action labels, and optional allowlisted `toolName`.
> 5. **One independent card per saved account (`analytics-overview.jpg`)**: Saved accounts are never hidden behind a dropdown and are not crammed into a single shared card — **each saved account gets its own independent, collapsible card** on the sidebar (e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards), as specified in Section 5.2. `analytics-overview.jpg` supersedes the account dropdown in `tab-quotas.jpg`: (a) each saved account renders as its own `QuotaCard` (active card shows `● Active`, non-active cards show a header `Switch` button, and each card expands/collapses independently with its own bars, resets, and `Deep Usage ↗` link); (b) the Explorer's inline Multi-Account Strip sits on its own row between the single Provider Switcher (`Compare` appears once) and the complete View Tablist (`Today | 7 Days | 30 Days | All Time | Sessions | Projects | Insights | Branches | Export | Milestones | Data & Settings`).

---

## 2. Component Hierarchy

```mermaid
flowchart TD
  SHELL["AgentDeck Sidebar Shell (agentDeck.dashboard)"] --> HDR["Top Action Bar (Title + Refresh, Mute/Snooze, Mask Emails, Settings)"]
  SHELL --> TABS["Underline Tablist (role=tablist): Quotas | Live [badge] | Alerts | Relay [badge]"]
  SHELL --> BODY["Main Viewport"]
  SHELL --> STRIP["Pinned Bottom Alert Strip (Sound/Mute status + Latest alert + Quick Mute)"]
  SHELL --> FTR["Footer Row (Updated timestamp · Copy summary · Diagnostics)"]

  BODY --> T_Q["Tab: Quotas (or Accounts Drawer overlay)"]
  BODY --> T_L["Tab: Live"]
  BODY --> T_A["Tab: Alerts"]
  BODY --> T_R["Tab: Relay"]

  T_Q --> Q_CARDS["Collapsible Account Cards (1 card per saved account: 2x Codex, 2x Antigravity, 2x Claude Code, Copilot, Cursor, Kimi)"]
  Q_CARDS --> Q_EXP["Expanded Account Card: Full 5h/Weekly Bars + Pace Ticks + Reset Grants + Context (active) + Switch (non-active) + Deep Usage link"]
  Q_CARDS --> Q_COL["Collapsed Account Card: Compact 2-Col Mini Progress Bars + Pace Ticks + Rich Hover Tooltip"]
  T_Q --> ACCT_DRW["Multi-Account Manager Drawer (Add/Import, Refresh All, Switch, Lock, Auto-Switch, Backup/Restore)"]

  T_L --> L_FILT["Provider Filter Chips: All, Codex, Claude, AG, Copilot, Cursor, Kimi, Shell"]
  T_L --> L_CARDS["Live Session Cards (Chat Title + Ctx Tokens + Account Badge + Collapsed Worker Strip + Expanded Trail & Nested Multi-Agent Workers + Remove)"]

  T_A --> A_CTRL["Quick Controls Card (Instant toggles: Desktop, Mute, Sound, Focus Suppress, Min Duration, 7 Category Chips)"]
  T_A --> A_HIST["Filterable Alert History (Category + Provider filters, delivery outcome, timestamp)"]

  T_R --> R_MCP["MCP Adapters Health Strip (5 CLI pills: Codex, Claude, AG, Copilot, Kimi + Quota Warning Banner)"]
  T_R --> R_JOBS["Durable No-Kill Jobs List (Model/Effort, No-timeout badge, Heartbeat, Log Tail, Quiescence, Cancel/Diff/Apply)"]
```

---

## 3. Typed Webview ↔ Extension RPC Contract (`src/shared/rpc.ts`)

### 3.1 Shipped Sidebar RPC Contract (`src/shared/rpc.ts`)
The canonical shipped sidebar protocol lives in [`src/shared/rpc.ts`](../src/shared/rpc.ts). It uses a discriminated union with readiness gating, scoped inline feedback (`ui:feedback`), and incremental hydration:
- **Extension → Webview:** `quotas:profile`, `quotas:update`, `quotas:contextTitles`, `quotas:optIns`, `quotas:display`, `quotas:hookStatus`, `quotas:refreshResult`, `live:update`, `live:clearTitles`, `alerts:update`, `alerts:strip`, `alerts:quiet`, `alerts:snoozeSaved`, `alerts:settingsResult`, `accounts:busy`, `accounts:details` (including `{ status: 'unavailable', message, code? }`), `accounts:changed`, `accounts:readRejected`, `accounts:policySaved`, `relay:update` (`{ status: 'available', jobs: RelaySidebarJob[] } | { status: 'unavailable' }`), `relay:runningCount`, `relay:healthUpdate`, `relay:cancelResult`, `relay:recoverResult`, `relay:reviewResult`, `relay:applyResult`, `relay:abandonResult`, `relay:logsResult`, `ui:analyticsEnabled`, `ui:maskEmails`, `ui:maskEmailsSaved`, `ui:percentModeSaved`, `ui:providerOrder`, `ui:feedback`.
- **Webview → Extension:** `ready`, `tab:select`, `quotas:refresh` (optionally scoped by `provider` and `accountId`), `copilot:signIn`, `live:dismissSession`, `live:titleSettings`, `alerts:patchSettings`, `alerts:toggleSnooze`, `accounts:read`, `accounts:action` (including `rename`), `accounts:patchPolicy`, `relay:cancel`, `relay:recover`, `relay:review`, `relay:apply`, `relay:abandon`, `relay:logs`, `ui:toggleMaskEmails`, `ui:togglePercentMode`, `ui:setProviderOrder`, `ui:openSettings`, `ui:copySummary`, `ui:showDiagnostics`, `ui:openHookSetup`, `ui:openAnalytics`.

- **Alert controls** use `alerts:toggleSnooze` with either `minutes` for a timed snooze or `indefinite: true` to snooze until resumed. Both modes persist in `~/.agentdeck/alerts.json` and preserve the mute setting. With neither field, the action clears an active snooze or toggles mute. The host publishes the effective mute and snooze state via `alerts:quiet` and acknowledges the request via `alerts:snoozeSaved`. Active snooze records suppressed alerts with `delivery: 'muted'`.

- **Footer actions** use `ui:showDiagnostics` to open the same report as the Command Palette and `ui:copySummary` to copy a plain-text summary of the last quota readings. The summary includes saved accounts, cached labels and reset information. The footer timestamp reflects the last completed quota refresh.
- **Sidebar actions** send `quotas:refresh` from the shared header and report refresh failures there. `ui:openSettings` opens VS Code settings filtered to AgentDeck and accepts an optional text search. `ui:toggleMaskEmails` saves `agentDeck.privacy.maskEmails`. The host publishes the effective setting as `ui:maskEmails` and acknowledges a successful write with `ui:maskEmailsSaved`.
- **Quota display** uses `ui:togglePercentMode` from the Quotas header to invoke the same command as the status bar. The host publishes the effective `agentDeck.display.percentMode` as `quotas:display` and acknowledges the sidebar request with `ui:percentModeSaved`. Provider card and status bar order persists via `agentDeck.display.providerOrder` (`ui:setProviderOrder` / `ui:providerOrder`).
  The selected mode controls the quota bar fill and percentage in the sidebar, status bar hover, and copied summary.
- **Card refresh** sends `quotas:refresh` with a provider and, for an individual saved card, its account ID. The host updates the requested readings and acknowledges the matching scope with `quotas:refreshResult`. These requests preserve the full refresh cadence and the footer's last full refresh time. Automatic switching runs during full refreshes.
- **Saved cards** update as each provider finishes during a full refresh. Interim `quotas:update` messages preserve other providers' cards and omit `updatedAt`. The final update supplies the timestamp and completes Refresh All. The webview persists card disclosure and conversation selection locally. The Accounts drawer refreshes its details when it receives `accounts:changed`.
- **Hook cards** receive `quotas:hookStatus` after opening Quotas, returning to the sidebar, or choosing Refresh All. The status includes user registrations and companion availability. `ui:openHookSetup` opens the bundled hook migration guide.
- **Provider collection** uses `agentDeck.codex.enable` and `agentDeck.claudeCode.enable`. Turning either off skips its profile and saved-account collection and hides its quota section, status bar readings, and copied summary lines after refresh. Accounts management and Live hook activity remain available.
- **Relay health** uses `relay:healthUpdate` with `adapters: McpAdapterStatus[]` and `advisories: QuotaAdvisory[]`. Job updates stream independently of readiness probes. The runtime shares one probe across callers and caches adapter status for 60 seconds when the companion is installed. Fresh active-account weekly usage warns at 80% and becomes critical at 90%.
- **Instant alert settings** send one field in each `alerts:patchSettings` request. The host replies with a matching `requestId` in `alerts:settingsResult`. If a write fails, the webview restores the affected field's last confirmed value and shows inline feedback.

### 3.2 Sidebar handoff to Usage Analytics

After `ready`, cached sidebar state hydrates incrementally while provider reads run asynchronously.

| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `ui:openAnalytics` *(Milestone H)* | `{ provider?: Provider, accountId?: string, tab?: AnalyticsViewTab }` | Open or reveal the singleton Main Editor `"AgentDeck: Usage Analytics"` `WebviewPanel` pre-selected to the requested provider, account, and view. |

---

## 4. Theme Tokens & Visual Language

Use VS Code CSS custom properties with semantic fallbacks so Dark, Light, and High-Contrast themes remain legible:

| Role | Token / Style Rule |
| :--- | :--- |
| Sidebar background | `var(--vscode-sideBar-background)` |
| Card surface | `var(--vscode-editorWidget-background, var(--vscode-sideBarSectionHeader-background))` with `1px solid var(--vscode-panel-border)` and `border-radius: 8px` |
| Inset control (dropdown / trail box) | `var(--vscode-input-background)` with `1px solid var(--vscode-input-border, var(--vscode-panel-border))`, `border-radius: 6px` |
| Active / running card highlight | `1px solid var(--vscode-editorWarning-foreground)` (subtle amber border matching Snitch active cards) |
| Quiescent / active account highlight | `1px solid var(--vscode-testing-iconPassed, #3fb950)` |
| Progress track | `var(--vscode-scrollbarSlider-background)` (height `6px` expanded, `4px` collapsed; `border-radius: 999px`) |
| Bar fill — normal (`<65%` used) | `var(--vscode-progressBar-background, #3b82f6)` |
| Bar fill — warning (`65–89%` used) | `var(--vscode-editorWarning-foreground, #e09f3e)` |
| Bar fill — critical (`>=90%` used) | `var(--vscode-errorForeground, #f14c4c)` |
| Vertical **Pace Tick** mark | `2px` wide, `10px` tall centered vertical marker in `var(--vscode-foreground)` positioned at `left: {windowElapsedPercent}%` on BOTH expanded bars and collapsed 2-col mini bars |
| Provider square badges (`24×24`, `border-radius: 6px`, bold 2-letter monogram) | Reference defaults (must maintain **WCAG AA >=4.5:1** foreground contrast on both Dark & Light VS Code themes, with `outline: 1px solid var(--vscode-contrastBorder)` in High Contrast): `AG` Indigo `#4f46e5` · `CC` Terracotta `#b45309` · `CX` Teal `#0f766e` · `CP` Purple `#6d28d9` · `CR` Cyan `#0891b2` · `KM` Violet `#7c3aed` |

---

## 5. Detailed Tab Blueprints

### 5.1 Global Chrome (Always Visible)
- **Header (compact webview action bar as the single source — no duplicate `view/title` toolbar buttons):** Refresh (`$(refresh)`), Deep Usage Analytics (`$(graph)` — opens Main Editor Explorer; hidden when `agentDeck.analytics.enable === false`), Mute/Snooze (`$(bell)` / `$(bell-slash)`), Mask Emails (`$(eye)` / `$(eye-closed)`), Settings (`$(settings-gear)`).
- Milestone H mounts the Deep Usage button after Refresh in `#dashboard-toolbar` and appends the scoped link to the `.quota-card-footer` row in the quota card renderer. Milestone F renders this footer when a quota observation timestamp is available.
- **Underline Tab Bar (`role="tablist"`)**: `Quotas`, `Live` (pill badge showing `active + waiting` count; hidden when `0`), `Alerts`, `Relay` (pill badge counting monitored durable jobs that are running or cancelling). The Activity Bar icon mirrors the `active + waiting` count via `WebviewView.badge` (hidden when `0`), including while another sidebar container is focused or the status bar item is hidden. The host sends `relay:runningCount` from the existing Fleet activity poll, including when another tab is selected. Full `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation preserved.
- **Pinned Bottom Alert Strip**: Shows sound, mute or snooze status and the latest alert across tabs. The one-click control mutes, unmutes or ends the active snooze. The summary opens `Alerts`. The host sends `alerts:strip` with notification settings and at most one event, and sends full history only on the Alerts tab.
- **Footer**: `Updated just now · Copy summary · Diagnostics`.

### 5.2 Tab 1: `Quotas` (see [tab-quotas.jpg](./mockups/tab-quotas.jpg))

#### Account Card Anatomy (1 Independent Collapsible Card per Saved Account)
```text
┌──────────────────────────────────────────────────────────┐
│ [CX] Codex · Juho (Plus)                [Active]    (^)  │
│      ● Active · gpt-6.2-sol (High)                       │
│                                                          │
│ Usage limits                            Used · Resets in │
│ 5-hour   [███──────|─────────]  16%              2h 19m  │
│ Weekly   [███████████████─|──]  84%             19h 18m  │
│                                                          │
│ ┌─ Usage limit resets ────────────────── [2 available ▾]┐│
│ │ Full reset (Weekly + 5 hr)                            ││
│ │ Expires Dec 13, 2026, 12:58 AM GMT+2                  ││
│ └───────────────────────────────────────────────────────┘│
│                                                          │
│ Context  gpt-6.2-sol (High)          14% · 114.4K/828.4K │
│ [███──────────────────────────────]                      │
│ [Latest: Implement AgentDeck hook... ▾]        714K left │
│ Limits as of 2m ago                       Deep Usage ↗   │
└──────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────┐
│ [CX] Codex · Juho (Work)    [1 reset]   [Switch]    (v)  │
│ 5-hour [█████─|─────] 42%   Weekly [███───|───] 31%      │
└──────────────────────────────────────────────────────────┘
```

*(Never hide saved accounts behind a dropdown — **every saved account renders as its own independent card** on the sidebar, e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards. Every quota provider — **Codex**, **Antigravity**, **Claude Code**, and **GitHub Copilot** — renders through the same OOP `QuotaCard` base class and canonical card shell: provider monogram badge, header pills, optional `Switch`, refresh icon, right-side collapse chevron, true single-line expanded quota rows (`label | bar+tick | % | reset`), integrated Context section, dedicated `.quota-card-actions` row for setup/recovery buttons so buttons never appear inline after prose, and a single `<footer>` timestamp where Milestone H appends `Deep Usage ↗` at 0px extra vertical height.)*

- **Usage limit resets section** (Codex opt-in & Claude Code):
  - Placed directly between **Usage limits** and **Context** when expanded. The collapsed header shows the total number of available reset uses.
  - Displays the **soonest-expiring** `UsageResetGrant` by default (label + local expiration date/time + timezone).
  - Dropdown reveals all remaining available grants sorted by soonest expiration.
  - **Hides completely** when `resetGrants.length === 0` or the provider opt-in is off (never renders an empty box).
- **Context section & local/CLI fallback cards**:
  - When a provider has a **verified active saved account**, its Context section renders **inside** that active `QuotaCard` (expanded: `Context` + model/effort, compact `K`/`M` `% · used / cap`, full-width bar, conversation dropdown + `{left} left` on one row; collapsed: tight 1-line `Context` label + `% used` + slim bar with no dropdown or timestamp).
  - When local/CLI quota or context readings exist **without** a verified active saved account (for example, Antigravity CLI fallback while saved hub accounts are `Cached`, or Claude local status-line data without a matching active saved account), those unattributed readings render as their **own independent collapsible `QuotaCard`** (e.g., `Antigravity · CLI` / `Local profile`), **never** as an unstyled sibling container welded under another account's card.
  - When the active saved account has live quota data, the sidebar omits matching local quota bars. Local readings still fill gaps such as a missing window, a new cycle after the saved window expires, or a cached-only saved account.
  - The status bar hover and copied quota summary show the same fallback windows under the local profile label.
  - **Claude Code** shows the reported model and effort when present. Its percentage follows the status line, and remaining model-window tokens use the current input and cache token counts. [Claude Code status line reference](https://code.claude.com/docs/en/statusline#context-window-fields)
  - **Codex** shows the model and effort from the turn associated with the selected context reading when those details are available in the rollout. [Codex rollout turn context](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/feedback_processor.rs)
  - **Antigravity** shows the active model, reasoning effort, context percentage, and token capacity (`used / capacity`) from local transcripts on the verified active saved account card (retaining local context on that active card even when the hub temporarily falls back to cached quota during a 5-hour reset).
- **Multi-Account controls**:
  - Active account cards display a green `Active` badge; non-active saved account cards display a one-click `Switch` button in their header.
- The `Accounts` action in the `Quotas` header opens the **Multi-Account Manager Drawer** for adding via OAuth, importing, locking, configuring auto-switch, or backup/restore. The sidebar header's `Refresh All` action remains available while the drawer is open.

#### Collapsed Account Card Anatomy (2-Column Mini Bars + Pace Ticks)
- Every `QuotaCard` — **Antigravity**, **Codex**, **Claude Code**, and **GitHub Copilot** — collapses cleanly:
  - Multi-window cards render compact 2-column mini progress bars WITH vertical pace ticks and tight non-wrapping labels (`5-hour`, `Weekly`; `Gemini 5-hour`, `Claude 5-hour`), followed by a single tight full-width `Context` mini bar when context is present (no dropdown, no token prose, no footer), and a `{N} reset` pill in the header when `resetGrants.length > 0`.
  - **GitHub Copilot** collapses to an ultra-compact single-row card (`[CP] GitHub Copilot` + compact `% used` / mini bar + chevron), matching [tab-quotas.jpg](./mockups/tab-quotas.jpg).
  - Unconfigured / empty cards (e.g., Claude Code `no-data`) collapse to a single muted summary line and hide their action button row until expanded.
- **Rich Hover Tooltip** on every expanded and collapsed bar (across all visible account cards):
  - When `>=2` samples in the current window AND `>=5m` elapsed:
    - If `burnRate > 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · ↓ {burnRate}%/hr · At this pace it {lasts until the reset | runs out in X}`
    - If `burnRate <= 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · Stable at current pace`
  - Before 2 samples / 5m elapsed: omit burn-rate/forecast cleanly (never show `NaN`, `Infinity`, or noisy spikes).
  - Known reset times show a countdown and local timestamp even when pace is unavailable. Expanded bars include the reset time as text. Collapsed bars expose it through the tooltip and accessible progress description.
- **Cursor & Kimi rows**: Compact cards showing hook and session status, such as `1 active session · Hooks OK`, `Ready · Hooks OK`, or `User hooks not configured` with a Setup button. Workspace-only Cursor registrations can still contribute session activity. The cards use session and registration data only.

### 5.3 Multi-Account Manager Drawer (see [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg), right)
- Opened from the `Accounts` action in the `Quotas` header (`← Back to Quotas`) for account lifecycle management — **never required just to see saved accounts' live quotas**, because every saved account already renders as its own independent card in the `Quotas` tab.
- Sub-tabs: `Codex (N)`, `Claude Code (N)`, `Antigravity (N)`.
- Toolbar: `+ Add via OAuth`, `Import Current`, `Refresh All`, `Backup / Restore`.
- The Codex and Claude Code drawer currently supports importing the local sign-in, switching saved accounts, refreshing quotas, and backing up or restoring by timestamp and backup ID. VS Code confirms a restore before changing the local sign-in.
- The Codex drawer also offers **Import Codex JSON…** for selected Shared JSON exports and Codex sign-in backups. It adds accounts to the vault while preserving the current sign-in.
- **Add via OAuth…** opens the installed Codex CLI's browser sign-in. The drawer shows cancellable progress and refreshes the account cards after a successful save. Choose **Switch** separately to activate the account.
- The Antigravity drawer offers **Sign In With Another Account…**, **Import Current** for labeling the active account, and **Switch** for saved accounts. Complete sign-in in Antigravity and choose **Check Sign-in** to verify it. Each observed account has its own quota card, with the last verified reading marked cached after its hub disconnects.
- Saved account cards show status dot, label, plan pill, `5-hour` & `Weekly` mini bars, available reset grant count, `Rename` button (validating and redacting labels via `accountLabel()` across Codex, Claude Code, and Antigravity), `Active` badge + `Lock 30m` button on active file-backed cards, and primary `Switch` button on inactive cards.
- **Auto-Switch Policy** card (opt-in, OFF by default): master toggle, weekly threshold %, 5-hour threshold %, lock duration (minutes), and Codex desktop app restart selector (`Off` / `Manual` / `Auto`).
- For Codex and Claude Code, the drawer saves quota thresholds and lock duration and can lock or unlock automatic switching. Auto-switch runs during VS Code quota refresh and records successful changes in Alerts history. The **Automatic account switches** category uses the shared desktop, mute, sound, and editor-focus settings.
- **Codex desktop restart** applies after a switch or backup restore. **Off** skips restart handling. **Manual** offers to restart the detected desktop app or reload VS Code if the Codex extension is active. **Auto** requests a graceful quit and reopens the official desktop app on Windows or macOS after it exits. Desktop app restart targets the default Codex profile.
- **Refresh inactive Codex tokens** is off by default. Enable it when AgentDeck manages those saved sign-ins. Quota refresh can renew a native Codex sign-in within five minutes of expiry or after expiry when its file records the official OAuth issuer and client.

### 5.4 Tab 2: `Live` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), [live-multi-agent-collapsed.jpg](./mockups/live-multi-agent-collapsed.jpg), and [live-multi-agent-expanded.jpg](./mockups/live-multi-agent-expanded.jpg))
- **Provider Filter Chips**: `All`, `Codex`, `Claude`, `AG`, `Copilot`, `Cursor`, `Kimi`, and `Shell` for shell jobs. Filtering by a provider matches both top-level cards AND parent cards that currently host a matching nested child worker.
- **Session Card (Collapsed & Expanded)**:
  - Provider monogram badge, bold **real chat title** (`showChatTitles` default `true`, email masking follows `agentDeck.privacy.maskEmails`, falls back to `projectLabel` or short session ID if disabled or unavailable), compact correlation pills (actual model token context `Ctx 112.4K / 1M` using `capacityTokens` with `%` fallback when token counts are absent, plus masked account label), right-aligned live status/age (`4s ago` green, `Needs input` amber, `Finished` muted green, `Failed` red).
  - Active/waiting cards sort above finished/ended rows (newest-first within each group) and use the subtle amber border highlight. Active sessions and Fleet/shell jobs with no activity or heartbeat for more than 30 minutes automatically transition to `Ended`.
  - Top-level cards update active age in place while Live is visible, using the latest action or a newer job heartbeat. The expanded timeline shows the short session or job ID.
  - **Collapsed Parent Worker Preview Strip** (shown only when the card has `>=1` nested child workers; simple standalone cards omit it completely): Compact 1-line footer strip inside the collapsed card with branch glyph `↳`, live worker counts (`2 running · 3 done` or `3 subagents running`), mini child provider pills (`[AG]`, `[CC]`, `[AG ×3]`), and truncated latest active child action so delegated/swarm progress is visible at a glance without expanding.
  - **Expandable Detail Drawer**: `LAST ACTION` (`last`), `BEFORE THAT` (`trail` — up to 5 prior timestamped actions = 6 total including `last`), `STARTED`, `PROJECT` (`projectLabel` basename), nested **`WORKERS`** box (when `children.length > 0`), and `Remove this row` dismissal button.
  - **Nested Parent → Child & Multi-Agent `WORKERS` Box (inside the expanded parent card)**:
    - Unifies **same-provider subagents** (Claude `SubagentStart`, Codex forked rollouts, Antigravity `AgyFeed` / `invoke_subagent`), **cross-provider AgentDeck MCP Relay delegations** (e.g., `Codex` calling `Antigravity` + `Claude Code`), and **swarms / parallel workflows** (coordinator → N workers) into one inset container with a thin left connector rail (`│`) and collapsible summary header (`WORKERS · 2 running · 3 done`).
    - **Smart Ordering & Folding:** Pin `running` and `waiting` workers to the top with live status dot, provider pill, origin tag (`MCP Relay` / `Subagent` / `Swarm`), latest action, elapsed timer, and quick `Logs` / `Cancel` actions for durable Relay workers. Render finished workers as compact 1-line rows (`[CX] Codex Subagent · Done · 42s · Verified lock tests`) and fold older completed workers beyond 3 behind `"Show N more completed ▾"`.
    - When a refresh moves the focused worker into a closed group, focus moves to the visible group summary. Opening the group keeps its worker rows available by keyboard.
    - **Depth Cap & Independent Peers:** Render up to 2 levels inline (`Parent → Child → Grandchild`); deeper descendants flatten under their depth-2 ancestor with a compact `via <provider>` breadcrumb. Independent agents started separately on the same workspace (no verified parent link) remain top-level sibling cards — never falsely nested.
    - Live shows Logs and Cancel beside Relay rows when the runtime verifies job ownership and supplies the corresponding action. Both tabs use the same pending state and report the result where the action started.
    - **Detached Survivor Promotion:** If a parent card ends or is dismissed via `Remove this row` while a durable no-kill child worker is still active, promote the surviving child to a top-level card with a subtle `Detached from <Parent>` pill so no running worker ever disappears from view.

### 5.5 Tab 3: `Alerts` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), right)
- **Quick Controls Card**: Instant-save switches (optimistic update to `~/.agentdeck/alerts.json`, reverting with inline feedback on error — no manual "Save" submit button):
  - `Desktop alerts`, `Mute all`, `Sound`, `Suppress while VS Code focused`, `Min turn duration (s)`.
  - **7 Category toggle chips**: `Completion`, `Input`, `Failure`, `Quota Resets` (`quotaReset`), `Low Quota` (`lowQuota`), `Auto-Switch` (`autoSwitch`), `Relay Jobs` (`relayJob`).
- **Alert History**: The category and provider dropdowns combine and persist independently. Each item shows the provider, action, delivery outcome and timestamp. Inferred idle and scheduled reset entries use explicit labels.

### 5.6 Tab 4: `Relay` (see [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg), left)
- **MCP Adapters Health Strip**: 5 status pills (`Codex`, `Claude`, `AG`, `Copilot`, `Kimi`) showing green/amber/red status dot and active account remaining quota % where known.
- **Quota Advisory Banner** (shown when any active adapter is `>=80%` used): warns before heavy relay work and links to the Accounts drawer.
- **Durable Jobs List (`No-kill supervised`)**: Discovered cross-workspace via `~/.fleet/jobs/` pointers; displays route (`agy → codex work`), model/effort pill (`gpt-6.2-sol · high`), live elapsed timer, `No timeout (∞)` (or explicit `timeout_seconds`), OS containment badge (`Windows Job Object` / `Process Group`), heartbeat age, log byte counts, and actions:
  - `View Logs` opens a bounded read-only editor snapshot for an owned
    AgentDeck job. The running card shows live byte counts for available
    streams. Worker output stays in the editor snapshot and known credential
    patterns are redacted there.
  - Running: `Cancel`. The Cancel button is available for owned
    AgentDeck jobs. After the request is recorded, show `Cancelling` until
    the runner publishes the outcome.
  - An owned failed run with a recorded worker and unverified exit offers
    `Recover Job` to recheck stop evidence.
  - Completed or failed stages with verified worker exit offer `Review Diff`,
    `Apply Changes`, and `Abandon` when the staged scope is valid. A
    `runner_lost` stage can be reviewed and abandoned after verified worker
    exit. A stage with verified pre-launch failure offers `Abandon` once the
    runtime confirms no worker started.

### 5.7 Unified Status Bar & Rich Markdown Hover Tooltip
- **Primary Status Bar Item (`agentDeck.quotas`)**:
  - Formats (carrying forward Quota Nexus 1.2.10): `descriptive` (full provider names and labels), `compact` (abbreviated providers with direction arrows), and `minimal` (abbreviated providers with a shared direction marker); respects `% used` / `% left` mode, neutral default background (**MUST NOT** set `statusBarItem.warningBackground` / `statusBarItem.errorBackground` or turn the combined multi-provider bar yellow/red when an individual subscription runs low or hits 0% — show per-provider low-quota status in the hover tooltip and sidebar `Quotas` cards instead), compact live-agent count (`● 3 live` when `>0`), and bell-slash icon when muted.
  - **Rich Markdown Hover Tooltip (`vscode.MarkdownString`)**:
    - Security: **MUST** use scoped command trust `tooltip.isTrusted = { enabledCommands: ['agentDeck.open', 'agentDeck.openAnalytics', 'agentDeck.refresh', 'agentDeck.togglePercentMode', 'agentDeck.snoozeAlerts'] }` (NEVER blanket `isTrusted = true`!) AND escape all dynamic interpolated labels (account names, model names, plan tiers) before injecting into Markdown.
    - Content: Per-provider ASCII bar table listing **all saved accounts** (marking the active account with `●` and other accounts with `○` so browser-used accounts are visible in the tooltip too), `% used (% left)`, `Resets in (local time)`, burn-rate/pace forecast bullets (respecting the `>=2` samples / `>=5m` guard), active live sessions count, and footer command links (`Show left instead` · `Open AgentDeck` · `Usage Analytics`).
- **Optional Second Status Bar Item (`agentDeck.contextWindow`)**: Controlled by `agentDeck.contextWindow.display` (`auto | antigravity | claudeCode | codex | all | off`), positioned adjacent to `agentDeck.quotas`. Under `auto`, displays context readings updated within the last 15 minutes, falling back to the newest available reading.
  - The hover shows the observation time and, where available, the reported model, effort, token counts and remaining model-window tokens. Token headroom uses the reported counts independently of the displayed percentage.

---

## 6. Explicit State & Accessibility Matrix

| State | Required Behavior |
| :--- | :--- |
| **Loading** | Compact skeleton or single-line status (`Reading local state…`); never blocks tab switching or delays `init`. |
| **Empty (no data yet)** | Actionable one-liner with direct setup button (`Hooks not installed — Preview setup` or `Enable usage limits in Settings`). |
| **Opt-in Off** | Clearly state feature is local-only until opted in (Codex reset grants, Claude OAuth limits, Auto-switch); zero network calls while off. |
| **Unreadable / Error** | Sanitized message with OS error code (`EACCES`, `EBUSY`) and `Diagnostics` link; **never** leave Refresh or action buttons permanently disabled. |
| **Reset Due** | Window with `resetsAt <= now` shows `Reset due` / `0%` effective usage in status bar and schedules a backoff re-read. |
| **Accessibility** | Preserve `role="tablist"`, `role="tab"`, `aria-selected`, `aria-controls`, `role="tabpanel"`, `aria-pressed` on filter chips, `role="status"` on live updates, `:focus-visible` outlines, WCAG AA contrast, and keyboard-operable dropdowns & drawers. |

The host sends `quotas:optIns` before cached readings and whenever the quota settings change. Quotas links directly to the disabled Codex and Claude settings, hides their reset grants immediately when turned off, and shows Diagnostics beside unreadable readings. Claude's empty state links to status line setup.

---

## 7. Deep Usage Explorer (`agentDeck.usageAnalytics` — Dedicated Main Editor `WebviewPanel`)

To preserve the simplicity and instant responsiveness of the Activity Bar sidebar (`agentDeck.dashboard`), all long-term usage analytics (carrying forward `Claude Code Usage 2.5.2`'s full analytical depth across all 6 AgentDeck providers) live inside a **dedicated singleton VS Code Editor `WebviewPanel`** (`"AgentDeck: Usage Analytics"`, `viewType: 'agentDeck.usageAnalytics'`, `retainContextWhenHidden: false`, with `WebviewPanelSerializer` reload restoration).

- **Surface rationale:** Opening in `ViewColumn.Active` gives dense stacked charts, 90-day Project × Day matrices, multi-column tables, and 3-provider side-by-side Compare full width (`900–1600px`) without forcing users to stretch the sidebar across their code. Users can monitor `Live`/`Quotas` in the sidebar simultaneously, dismiss the Explorer with `Ctrl+W` (cancelling active workers and freeing memory), or dock it into a split column / Secondary Side Bar via responsive `@container` layout (adapts cleanly down to `~500px`).
- **Assets, OOP Architecture & CSP:** Vanilla ES2022 DOM + inline semantic `<svg>` compiled from `src/webview/analytics/` into `media/analytics/` with zero chart libraries and strict CSP (`default-src 'none'; script-src ${cspSource}; style-src ${cspSource}; img-src ${cspSource} data:;` — zero inline `<script>`, zero `onclick=` handlers, all dynamic text rendered via `textContent`). Structure `src/webview/analytics/` with a shallow OOP component hierarchy (at most 2 levels): an abstract `AnalyticsView` base class + typed `AnalyticsViewRegistry` (`TodayView`, `ThirtyDaysView`, `AllTimeView`, `SessionsView`, `ProjectsView`, `InsightsView`, `BranchesView`, `ExportView`, `MilestonesView`, `SettingsView`) and reusable visual primitives (`KpiStrip`, `StackedBarChart`, `DrillDownChart`, `ProjectMatrix`, `DataTable`) whose rendered layout matches [analytics-overview.jpg](./mockups/analytics-overview.jpg), [analytics-projects-and-insights.jpg](./mockups/analytics-projects-and-insights.jpg), and [analytics-compare-and-export.jpg](./mockups/analytics-compare-and-export.jpg). Never implement the Explorer as a single procedural script or duplicate KPI/chart markup across tabs.

### 7.1 Two-Level Navigation & View Availability

The matrix below is the binding target. The Explorer registers eleven tabs and
a separate Compare view. The [design parity register](DESIGN-PARITY.md) tracks changes since that audit.

| Surface | Shipped behavior | Follow-up |
| --- | --- | --- |
| Accounts and header | Verified login, viewed account, weekly readings, timezone, currency and refresh state | Selecting a view leaves credentials unchanged. |
| Calendar and Compare | Token providers have Today, 7 Days, 30 Days and All Time. Compare shows separate weekly timelines for eligible providers. | Today includes pace or limit evidence. All Time shows streaks and a rolling peak. |
| Copilot, Cursor and Kimi | Copilot separates quota history by credential and unit. Cursor and Kimi show retained activity by period, session and project. | Gaps indicate missing evidence. |
| Sessions and Insights | Codex shows privacy-filtered titles with ID fallback. Claude Today reuses Insights attribution and efficiency. | Missing role and checkpoint evidence stays unknown. |
| Advice and maintenance | Separate consent enables bounded redacted samples in the exact preview. Settings supports independent history clearing and UI reset. | Export and Settings share backup and ledger controls. |
| Export and Milestones | Linear, quantile and log scales, metric toggles and individual SVG badges | The picker requires at least one share-card metric. |

Last 7 Days must be reachable in the usage calendar. A range selector within the existing daily view
preserves the tab order in the mockup. Session filters and export periods alone do not satisfy J5.

1. **Primary Bar — Provider Switcher (`role="tablist"`):** `[CC] Claude Code` · `[CX] Codex` · `[AG] Antigravity` · `[CP] Copilot` · `[CR] Cursor` · `[KM] Kimi Code` | `Compare` (shown when `>=2` providers have indexed data), paired with a compact utility strip (`Index Status / Progress + Cancel`, `Refresh`, `Auto-Refresh Pause`, `Timezone · Currency`).
2. **Always-Visible Multi-Account Strip (shown whenever the selected provider has `>1` saved accounts — never hidden in a dropdown):** Compact horizontal pill bar directly under the Provider Switcher listing `All Accounts` plus each saved account with its live weekly remaining/used % badge (e.g., `[All Accounts]` · `[● Juho (Plus) · 84% wk]` · `[○ Juho (Work) · 31% wk]`), allowing instant single-click filtering of quota timelines via `analytics:selectAccount`. Home-wide token/project logs are annotated transparently, and account-filtered **Weekly API-Equivalent Value** is computed only when both cost and quota evidence carry matching verified account attribution (otherwise marked unavailable rather than pairing mixed-account costs with one account's quota).
3. **Secondary Bar — Contextual Analytical Views (`role="tablist"`):** Dynamically exposes only tabs backed by each provider's `AnalyticsCapabilities` (never rendering fabricated token/cost tabs):

| View Tab | Claude Code | Codex | Antigravity | Copilot | Cursor / Kimi | Compare |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Today** | 24h zero-filled chart, 4 KPIs, composition, models, Today's attribution (`>=5%`), opt-in efficiency chips, Weekly Pace | 24h chart, 4 KPIs (`API-Eq`, `Processed`, `Uncached`, `Cache Hit`), composition, models & efforts, limits & quality flags | 24h chart (UTC-hour projected), 4 KPIs, composition, models & efforts, optional CLI quota | Quota & request trend | Hook turns & 24h active hours | — |
| **7 Days** | Seven civil dates ending today with cached hourly drill-down | Same | Same | Recorded quota observations | Retained activity | — |
| **30 Days** | Rolling 30 civil days + 6-metric bar & stacked composition + zero-I/O click-to-24h drill-down | Same + indexed-subtotal progress indicator | Same (computed in memory from UTC-hour buckets) | 30d quota history | 30d session/turn trend | — |
| **All Time** | Monthly (oldest-first) → Daily → 24h drill-down + Weekly API-Equivalent Value + factual streaks/peaks | Same | Same (Weekly Value splits `gemini` & `claude-gpt` pools, excludes `>=99.5%` saturated overage) | All-time quota history | Active days & streaks | Side-by-side non-summing KPI cards + per-provider Weekly Value timelines |
| **Sessions** | Searchable/sortable (7d/30d/All + model filter), Resume in extension/CLI, opt-in sandboxed `enableScripts: false` Conversation Viewer | Root / Subagent / Reviewer tree, effort badges, patch/tool/compaction counts, memory-only redacted titles | Root / Subagent / Checkpoint counts, effort suffixes | Hook/MCP sessions | Hook sessions + subagents | — |
| **Projects** | 30/90d **Project × Day Matrix** (`Heatmap` / `Stacked Bars` / `Stacked Area` × `Day`/`Week`/`Month`, HMAC project filters) + Git/Folder/Flat table + Cost/msg | Same 30/90d Matrix + sortable table | Hook-correlated workspace basenames (`~/.agentdeck/sessions/`) + Matrix; honest `Unattributed` fallback for pre-hook logs | — | Workspace basename activity | **Cross-Provider Git Project View** (H7): select any Git repo to view **My Analytics** (combined activity/token totals + individual per-provider breakdowns strictly for accounts logged in on this machine) alongside a separate **Whole-Project API Cost (All Accounts)** aggregate card (never exposing individual teammates' personal analytics), plus opt-in `Sync to .agentdeck/usage.json` and `Export Project File…` |
| **Insights** | Calibrated numeric Content Breakdown + Efficiency chips + Cache Warmth TTL + Experimental Insights (5 cards) + numeric-first Costliest Turns + Usage Diagnostics + **opt-in BYOK AI Advice & Usage Optimizer** | 5 deterministic numeric structural rules + paste-ready constraints + Usage Diagnostics + Advice Effectiveness pairing | Role/effort/checkpoint efficiency summary | — | — | — |
| **Branches** | Sortable Git branch & dynamic Workflow runs tables | Omitted | Omitted | — | — | — |
| **Export** | Preview-first Activity Heatmap, Share Card SVG, CSV/JSON, optional explicit public-only GitHub publish | Activity Heatmap, CSV/JSON | Activity Heatmap, CSV/JSON | CSV/JSON | Activity Heatmap, CSV/JSON | Combined Activity Heatmap (Tokens), Stacked-Panel Amount Heatmap (never summed!), plus **Portable Backup Export** (H7: Overall archive file or Per-Project file for cloud/Git transfer) |
| **Milestones** | Optional (`enableAchievements`): lightweight programmatic **vector SVG** badges (streaks, peaks, token/equivalent tiers, showcase export) | Same | Same | — | Activity streaks | — |
| **Data & Settings** | Shared `~/.agentdeck/analytics/preferences.json`, custom pricing JSON, display currency (`≈`), value-free Local Data Inventory table + granular Rebuild / Clear actions + **Portable Backup Export & Matrix-Preview Import** (H7) | Same | Same | Same | Same | Same |

### 7.2 Chart Semantic Palette & Scroll-Deferred Live Patching

- **Chart Tokens (WCAG AA on Dark, Light, and High-Contrast via `@media (forced-colors: active)`):**
  - Background: `var(--vscode-editor-background)` (distinguishing the full editor Explorer from `--vscode-sideBar-background`).
  - Fresh Input: `var(--vscode-charts-blue, #3b82f6)` · Cache Read: `var(--vscode-charts-green, #22c55e)` · Cache Write (5m/1h): `var(--vscode-charts-yellow, #eab308)` · Output / Reasoning: `var(--vscode-charts-purple, #a855f7)` · Unpriced / Partial: `var(--vscode-disabledForeground)` with dashed stroke (`stroke-dasharray: 3 2`) — never rendered as `$0.00`.
- **Non-Destructive Live Patching:** Incoming background index checkpoints update only live data regions without replacing the full document; active scrolling defers patches (`120ms` quiet / `500ms` max) while preserving horizontal/vertical scroll offsets, active focus, `<details>` state, and text selection ranges.
- **Sandboxed Conversation Viewer (`conversation-viewer.ts`):** Strictly isolated in a separate `enableScripts: false` `WebviewPanel` (never inside the script-enabled Explorer), HTML-escaped, secret-redacted, and capped to the last 10 turns.

### 7.3 Scoped Explorer RPC Contract

These are the current messages in [analytics-rpc.ts](../src/shared/analytics-rpc.ts), re-exported by
[`rpc.ts`](../src/shared/rpc.ts). Check the parser and the host handler before exposing actions.
Quota history clearing requires a matching provider on the Settings tab and a native selection and confirmation.
Load projects to select a project in Export or Data & Settings. Enabling or disabling a ledger changes local consent. Only explicit sync writes repository usage.

#### Host → Explorer (`AnalyticsExtensionToWebview`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `analytics:init` | `{ activeProvider: Provider \| 'compare', activeAccountId: string \| 'all', activeTab: AnalyticsViewTab, accountsByProvider: Record<MultiAccountProvider, AccountSummary[]>, snapshots: Partial<Record<Provider, ProviderAnalyticsSnapshot>>, compare?: CompareAnalyticsSnapshot, preferences: AnalyticsPreferences, capabilities: Record<Provider, AnalyticsCapabilities> }` | Immediate non-blocking hydration from cached indices and saved account summaries (`<100ms` first paint). |
| `analytics:navigate` | `{ provider?: Provider \| 'compare', accountId?: string \| 'all', tab?: AnalyticsViewTab }` | Deep-link navigation from sidebar `Deep Usage ↗` link, status bar tooltip, or Command Palette when panel is already open. |
| `analytics:accounts` | `{ provider: MultiAccountProvider, accounts: AccountSummary[], activeAccountId: string }` | Refresh the account strip after checking the current login with the vault and reading weekly history per account and pool. The selected ID identifies the viewed scope. |
| `analytics:snapshot` | `{ provider: Provider, accountId: string \| 'all', snapshot: ProviderAnalyticsSnapshot, dataRevision: number }` | Incremental or refreshed analytical snapshot patched via scroll-deferred live DOM updates. |
| `analytics:progress` | `{ provider: Provider, progress: IndexingProgress }` | `250ms`-coalesced background backfill status (`"Indexed subtotal"` + cancelable pass state). |
| `analytics:quotaHistory` | `{ provider: MultiAccountProvider, accountId: string, outcome }` | Send recorded profile readings for `all` or the selected saved account's readings. Keep duration and pool series separate and surface read failures in the history card. |
| `analytics:comparisonWeek` | `{ provider: MultiAccountProvider, outcome }` | Deliver independent home-wide Weekly Value evidence to Compare. |
| `analytics:weeklyValue` | `{ provider: MultiAccountProvider, accountId: string, outcome }` | Send Weekly Value to All Time when enabled. Current home-wide indices supply observed usage for `all` and mark saved-account estimates unavailable. |
| `analytics:compare` | `{ compare: CompareAnalyticsSnapshot }` | Side-by-side non-summing multi-provider comparison snapshot. |
| `analytics:exportPreview` | `{ requestId?: number, previewId: string, format: 'svg-heatmap' \| 'svg-amount' \| 'svg-card' \| 'markdown' \| 'csv' \| 'json', content: string, dataRevision: number, pricingRevision: number }` | Immutable accepted preview artifact sealed to exact revision hashes before local save or GitHub publish. |
| `analytics:advicePreview` | `{ sealId: string, endpoint: string, bodyJson: string, sha256: string, metricCount: number, includesPromptSamples: boolean }` | Exact UTF-8 preview of a host `WeakMap`-sealed opt-in BYOK request (`PreparedAiInvocation`). |
| `analytics:adviceResult` | `{ sealId: string, status: 'ok' \| 'error' \| 'invalidated', recommendations?: AdviceRecommendation[], error?: string }` | Confirmed BYOK advice output or seal-invalidation/sanitized error status. |
| `analytics:inventory` | `{ entries: LocalDataInventoryEntry[] }` | Value-free live local derived-data inventory (category, location class, schema, size, counts, date range, network behavior). |
| `analytics:preferences` | `{ preferences: AnalyticsPreferences }` | Confirmed update to shared `~/.agentdeck/analytics/preferences.json`. |
| `analytics:feedback` | `{ scope: string, level: 'info' \| 'warn' \| 'error', message: string }` | Inline non-blocking feedback (always re-enables pending controls). |
| `analytics:adviceState` | `{ hasApiKey: boolean, feedback: AdviceFeedbackSummary }` | Show configuration status and local feedback without exposing the key. |
| `analytics:sessionMetadata` | `{ provider, entries }` | Update transient titles or roles by opaque session key. An empty map clears previous labels. |
| `analytics:milestones` | `{ earnedDates: Record<string, string> }` | Restore earned dates for local badges. |
| `analytics:crossProjects` | `{ projects: CrossProviderProjectSnapshot[] }` | Populate Compare → Projects with personal usage, whole-project aggregates and ledger status. |
| `analytics:importPreview` | `{ preview: ReconciliationPreview }` | H7 Matrix Compare dry-run preview (`addedCells`, `updatedCells`, `skippedDuplicates`, `skippedForeignAccountCells`, `ambiguousOverlaps`, `importSealId`) shown before applying an archive import. |

#### Explorer → Host (`AnalyticsWebviewToExtension`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `analytics:ready` | `{}` | Explorer webview mounted and listeners attached. |
| `analytics:selectProvider` | `{ provider: Provider \| 'compare' }` | Switch primary provider tab (triggers lazy incremental freshness check). |
| `analytics:selectAccount` | `{ provider: Provider, accountId: string \| 'all' }` | Filter quota timelines and Weekly API-Equivalent Value to one saved account or `all` (retaining transparent home-wide scope note on token logs). |
| `analytics:showTurnSnippet` | `{ sessionKey, turnKey }` | Request a redacted local Claude excerpt in a host dialog from Insights. |
| `analytics:selectTab` | `{ tab: AnalyticsViewTab }` | Switch secondary analytical view tab (`today`, `7d`, `30d`, `allTime`, `sessions`, `projects`, `insights`, `branches`, `export`, `milestones`, `settings`). |
| `analytics:refresh` | `{ provider?: Provider, force?: boolean }` | Trigger foreground incremental refresh. |
| `analytics:cancelIndexing` | `{ provider?: Provider }` | Cancel active worker indexing pass cleanly (leaving last atomic checkpoint intact). |
| `analytics:openConversation` | `{ provider: Provider, sessionKey: string }` | From Sessions, open a separate **`enableScripts: false`** Claude viewer for a current indexed handle. Read up to ten recent rounds on demand and redact credentials before rendering. |
| `analytics:resumeSession` | `{ provider: 'claude', sessionKey: string, target: 'extension' \| 'cli' }` | Resolve an indexed Claude handle on the host. Resume through the Claude Code URI for an open project in the primary profile, or run the CLI in the recorded local project with its matching profile. |
| `analytics:patchPreferences` | `{ patch: AnalyticsPreferencesPatch }` | Validate the complete patch before saving shared preferences. |
| `analytics:invalidateAdvice` | `{}` | Discard pending sample reads and preview seals on consent or mode changes. |
| `analytics:configureByokKey` | `{}` | Ask the host to configure the key in VS Code SecretStorage. |
| `analytics:refreshPricing` | `{}` | Explicit manual single-flight LiteLLM pricing catalog refresh. |
| `analytics:previewExport` | `{ requestId?: number, kind: 'activity-heatmap' \| 'amount-heatmap' \| 'share-card' \| 'markdown' \| 'csv' \| 'json', options: ExportOptions }` | Seal local preview bytes and echo the request ID. Changing a control invalidates outstanding replies. |
| `analytics:saveExport` | `{ previewId: string }` | Verify `previewId` freshness, save via `writeAtomically`, and verify post-write `Buffer.equals` read-back. |
| `analytics:publishGitHub` | `{ previewId: string, owner: string, repo: string, branch: string, path: string }` | Optional explicit `public_repo`-scoped GitHub publish after `private === false` check and modal confirmation. |
| `analytics:prepareAdvice` | `{ provider: Provider, mode: 'advice' \| 'optimizer', includePromptSamples: boolean }` | Build and `WeakMap`-seal exact BYOK UTF-8 request buffer for user inspection. |
| `analytics:sendAdvice` | `{ sealId: string }` | Transmit exact `WeakMap`-sealed buffer using `SecretStorage` key (rejected if consent or data revision changed). |
| `analytics:feedbackAdvice` | `{ adviceId: string, verdict: 'helpful' \| 'not-helpful' \| 'applied' \| 'snooze', snoozeDays?: number }` | Record bounded local feedback/snooze/effectiveness state in `advice-feedback.json`. |
| `analytics:dataAction` | `{ action: 'rebuildIndex' \| 'clearQuotaHistory' \| 'clearAdvice' \| 'clearByokKey' \| 'resetUi' \| 'clearAllDerived' \| 'clearImportedBackups', provider?: Provider }` | Execute confirmed maintenance within the chosen scope. |
| `analytics:saveBadge` | `{ badgeId }` | Verify a local badge and prompt for its SVG destination. |
| `analytics:listProjects` | `{}` | Load eligible projects and ledger state into the backup picker. |
| `analytics:cancelImport` | `{}` | Discard pending import seals. |
| `analytics:setProjectLedger` | `{ projectKey, enabled }` | Enable or disable sync locally for a resolved repository. |
| `analytics:exportBackup` | `{ scope: 'overall' \| 'project', projectKey?: string }` | Choose a destination and write a verified portable bundle. Project scope requires a valid key with eligible records. Overall scope rejects project keys. |
| `analytics:previewImportBackup` | `{}` | Choose a file, enforce the 16 MiB limit and preview reconciliation before writing. |
| `analytics:commitImportBackup` | `{ importSealId: string, overlapPolicy?: 'keep-higher' \| 'combine' }` | Commit the sealed preview to `~/.agentdeck/analytics/imported/`. |
| `analytics:syncProjectLedger` | `{ projectKey: string }` | Request opt-in synchronization of `{project}/.agentdeck/usage.json`. Git commits stay under user control. |
