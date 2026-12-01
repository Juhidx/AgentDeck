# AgentDeck UI Design Specification (Option B — Single Tabbed Webview)

This specification defines the exact visual hierarchy, component structure, theme tokens, interaction states, and Webview ↔ Extension RPC contract for **AgentDeck**'s VS Code UI.

> **Implementation style:** Keep vanilla ES2022 DOM + CSS inside `media/`, strict CSP (`default-src 'none'`), semantic `--vscode-*` theme tokens (so Dark, Light, and High-Contrast themes all look native), and full ARIA/keyboard navigation. No frontend framework or external CSS library is needed.

---

## 1. Visual Reference Mockups

Reference layout mockups live in `docs/mockups/`:

- **Quotas Tab & Unified Status Bar:** [tab-quotas.jpg](./mockups/tab-quotas.jpg)
- **Live Tab & Alerts Tab:** [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg)
- **Relay Tab & Multi-Account Manager Drawer:** [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg)
- **Simple Sidebar → Main Editor Deep Usage Explorer (Today / 30 Days / Drill-Down):** [analytics-overview.jpg](./mockups/analytics-overview.jpg)
- **Deep Usage Explorer — Projects 30/90d Matrix, Content Attribution, Insights & Opt-In BYOK Advice:** [analytics-projects-and-insights.jpg](./mockups/analytics-projects-and-insights.jpg)
- **Deep Usage Explorer — Non-Summing Compare, Preview-First Export, Vector Milestones & Local Data Inventory:** [analytics-compare-and-export.jpg](./mockups/analytics-compare-and-export.jpg)

> **Mockup vs. Spec Reconciliation Notes:**
> 1. **Tab bar style**: Use VS Code native **bottom-underline tabs** with a pill count badge (`Live 3`, matching `media/dashboard.css:25-36` and `tab-live-and-alerts.jpg` / `tab-relay-and-accounts.jpg`) as the single canonical style; `tab-quotas.jpg`'s filled pill tab is illustrative only.
> 2. **Status bar split**: Context Window lives in its own optional adjacent `StatusBarItem` (`agentDeck.contextWindow`, controlled by `agentDeck.contextWindow.display`) rather than being duplicated inside `agentDeck.quotas`.
> 3. **Alert categories**: `tab-live-and-alerts.jpg` displays 5 representative category chips; the full `Alerts` UI exposes all **7** categories (`Completion`, `Input`, `Failure`, `Quota Resets`, `Low Quota`, `Auto-Switch`, `Relay Jobs`).
> 4. **Privacy boundary on Live & Alert copy**: Mockup strings like `Editing src/runtime/hooks/config.ts` or `D:\Projects\AgentDeck` are visual layout references — persisted `events/` and `alerts.json` remain strictly free of file paths/prompts, and persisted `sessions/` store **workspace basename only** (`projectLabel: "AgentDeck"`), normalized action labels, and optional allowlisted `toolName`.
> 5. **Always-visible multi-account layout (`analytics-overview.jpg`)**: Saved accounts are never hidden behind a dropdown (`tab-quotas.jpg`'s `[Juho (Plus) ▾]`, `[Pro ▾]`, and `[Max ▾]` dropdowns are superseded by `[N accts · ⚙]` + always-visible stacked account rows as specified in Section 5.2). In `analytics-overview.jpg` (illustrative mockup), note that in production: (a) the secondary Codex row (`○ Juho (Work)`) renders its own `5h`/`wk` mini bars and right-aligned `Switch` button directly on that row (never next to the Context dropdown); (b) the Explorer's inline Multi-Account Strip sits on its own row between the single Provider Switcher (`Compare` appears once) and the complete View Tablist (`Today | 30 Days | All Time | Sessions | Projects | Insights | Branches | Export | Milestones | Data & Settings`).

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

  T_Q --> Q_CARDS["Collapsible Provider Cards: Codex, Antigravity, Claude Code, Copilot, Cursor, Kimi"]
  Q_CARDS --> Q_EXP["Expanded Card: Active Account Full Bars + Reset Grants + Context + Always-Visible Stacked Rows for All Other Saved Accounts (No Account Dropdown)"]
  Q_CARDS --> Q_COL["Collapsed Card: Stacked Compact 2-Col Mini Progress Bars + Pace Ticks for Every Saved Account + Rich Hover Tooltip"]
  T_Q --> ACCT_DRW["Multi-Account Manager Drawer (Add/Import, Refresh All, Switch, Lock, Auto-Switch, Backup/Restore)"]

  T_L --> L_FILT["Provider Filter Chips: All, Codex, Claude, AG, Copilot, Cursor, Kimi"]
  T_L --> L_CARDS["Live Session Cards (Chat Title + Ctx % + Account Badge + Nested Subagents + Expandable Trail + Remove)"]

  T_A --> A_CTRL["Quick Controls Card (Instant toggles: Desktop, Mute, Sound, Focus Suppress, Min Duration, 7 Category Chips)"]
  T_A --> A_HIST["Filterable Alert History (Category + Provider filters, delivery outcome, timestamp)"]

  T_R --> R_MCP["MCP Adapters Health Strip (5 CLI pills: Codex, Claude, AG, Copilot, Kimi + Quota Warning Banner)"]
  T_R --> R_JOBS["Durable No-Kill Jobs List (Model/Effort, No-timeout badge, Heartbeat, Log Tail, Quiescence, Cancel/Diff/Apply)"]
```

---

## 3. Typed Webview ↔ Extension RPC Contract (`src/shared/rpc.ts`)

Replace ad-hoc string messages and provider sniffing (`dashboard.ts` / `media/dashboard.js`) with a single discriminated union:

### Extension → Webview (`ExtensionToWebview`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `init` | `{ quotas, sessions, alerts, accounts, relay, uiPrefs, runtimeStatus, lastUpdatedAt }` | Atomic hydration right after `ready`. **Must flush immediately from cached/in-memory state** — never block webview mount waiting on remote OAuth/API fetches; send follow-up `*:update` messages as fresh reads resolve. |
| `quotas:update` | `{ snapshots: Record<Provider, ProviderQuotaSnapshot>, updatedAt: string }` | Incremental or manual refresh of provider quota/context/reset-grant state. |
| `live:update` | `{ rows: LiveSession[], activeCount: number }` | Updated live session & subagent tree (triggered by `events/.seq` or `~/.fleet` change). |
| `alerts:update` | `{ snapshot: AlertSnapshot }` | Synced shared alert settings, snooze state, and history. |
| `accounts:update` | `{ providers: Record<'codex' \| 'claude' \| 'antigravity', ProviderAccountsState> }` | Updated saved accounts, active account, lock expiry, and auto-switch policy. |
| `relay:update` | `{ adapters: McpAdapterStatus[], jobs: DurableJobSummary[], advisories: QuotaAdvisory[] }` | MCP health, quota-aware advisories, and durable job state. |
| `ui:feedback` | `{ scope: string, level: 'info' \| 'warn' \| 'error', message: string }` | Non-blocking inline feedback (always re-enables pending buttons on error). |

### Webview → Extension (`WebviewToExtension`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `ready` | `{}` | Webview mounted and listeners attached. |
| `tab:select` | `{ tab: 'quotas' \| 'live' \| 'alerts' \| 'relay' }` | Sync active tab for smart polling / lazy hydration. |
| `quotas:refresh` | `{ provider?: Provider }` | Force refresh all or one provider (always resolves with `quotas:update` or `ui:feedback` so Refresh never stays disabled). |
| `quotas:selectConversation` | `{ provider: Provider, conversationId: string }` | Switch displayed context window conversation in the 10-conv dropdown. |
| `ui:toggleCard` | `{ provider: Provider, expanded: boolean }` | Persist card collapse/expand preference. |
| `ui:togglePercentMode` | `{}` | Toggle global `Used` vs `Left` display mode. |
| `ui:toggleMaskEmails` | `{}` | Toggle global email masking across headers, tooltips, chat titles, and accounts. |
| `ui:openSettings` | `{ query?: string }` | Open VS Code settings filtered to `agentDeck`. |
| `ui:openAnalytics` | `{ provider?: Provider, tab?: AnalyticsViewTab }` | Open or reveal the singleton Main Editor `"AgentDeck: Usage Analytics"` `WebviewPanel` pre-selected to the requested provider/view. *(Only addition to sidebar RPC; `ExtensionToWebview` stays unchanged.)* |
| `ui:copySummary` | `{}` | Copy formatted plain-text quota summary to clipboard. |
| `ui:showDiagnostics` | `{}` | Open AgentDeck Diagnostics report (Output channel / markdown preview). |
| `live:dismissSession` | `{ provider: Provider, sessionId: string }` | Dismiss a finished/stale row (`Remove this row`). |
| `alerts:patchSettings` | `{ patch: Partial<AlertSettings> }` | Instant auto-save of a single toggled setting (optimistic UI with revert on error — no separate "Save" submit button). |
| `alerts:toggleSnooze` | `{ minutes?: number }` | Toggle quick snooze / mute from header bell or pinned bottom strip. |
| `accounts:action` | `{ action: 'switch' \| 'addOAuth' \| 'importCurrent' \| 'importLegacy' \| 'refreshAll' \| 'lock' \| 'unlock' \| 'remove' \| 'backup' \| 'restore', provider, accountId?, lockMinutes? }` | Execute multi-account operation in runtime. |
| `accounts:patchPolicy` | `{ provider, patch: Partial<AutoSwitchPolicy> }` | Update opt-in auto-switch thresholds, lock duration, or Codex desktop restart mode. |
| `relay:action` | `{ action: 'viewLogs' \| 'cancel' \| 'reviewDiff' \| 'apply' \| 'abandon', jobId, workingDirectory? }` | Control or inspect a durable relay job. |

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
- **Header (`view/title` actions OR compact webview header — single source, no duplicate buttons)**: Refresh (`$(refresh)`), Deep Usage Analytics (`$(graph)` — opens Main Editor Explorer; hidden when `agentDeck.analytics.enable === false`), Mute/Snooze (`$(bell)` / `$(bell-slash)`), Mask Emails (`$(eye)` / `$(eye-closed)`), Settings (`$(settings-gear)`).
- **Underline Tab Bar (`role="tablist"`)**: `Quotas`, `Live` (pill badge showing `active + waiting` count; hidden when `0`), `Alerts`, `Relay` (pill badge when durable jobs are running). Full `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation preserved from SOL 6.2.
- **Pinned Bottom Alert Strip**: Compact single-line status (`Sound On · Last: Codex finished (09:11)` or `Muted until 10:30`) with one-click Mute toggle; clicking the text switches to `Alerts`.
- **Footer**: `Updated just now · Copy summary · Diagnostics`.

### 5.2 Tab 1: `Quotas` (see [tab-quotas.jpg](./mockups/tab-quotas.jpg))

#### Expanded Card Anatomy (Codex, Claude Code, Antigravity — Always-Visible Multi-Account)
```text
┌──────────────────────────────────────────────────────────┐
│ [CX] Codex                        [2 accts · ⚙]     (^)  │
│                                                          │
│ ● Juho (Plus) [Active] · gpt-6.2-sol (High)              │
│ Usage limits                            Used · Resets in │
│ 5-hour   [███──────|─────────]  16%              2h 19m  │
│ Weekly   [███████████████─|──]  84%             19h 18m  │
│                                                          │
│ ┌─ Usage limit resets ────────────────── [2 available ▾]┐│
│ │ Full reset (Weekly + 5 hr)                            ││
│ │ Expires Dec 13, 2026, 12:58 AM GMT+2                  ││
│ │ (Expanded dropdown lists remaining grants in exp ord) ││
│ └───────────────────────────────────────────────────────┘│
│                                                          │
│ Context  gpt-6.2-sol (High)          14% · 114.4K/828.4K │
│ [███──────────────────────────────]                      │
│ [Latest: Implement AgentDeck hook... ▾]        714K left │
│ ──────────────────────────────────────────────────────── │
│ ○ Juho (Work) · Plus               [1 reset]   [Switch]  │
│ 5h [█████─|─────] 42% · 3h 10m   wk [███───|───] 31%     │
│ ──────────────────────────────────────────────────────── │
│ Limits as of 2m ago                       Deep Usage ↗   │
└──────────────────────────────────────────────────────────┘
```

*(Never hide additional saved accounts behind a dropdown! Every saved account for Codex, Claude Code, and Antigravity renders visibly inside its provider card at all times so accounts used in another browser or window remain continuously observable. Appending the muted inline `Deep Usage ↗` link on the existing footer row adds **0px** vertical height and keeps the sidebar card completely free of charts or tables.)*

- **Usage limit resets section** (Codex opt-in & Claude Code):
  - Placed directly between **Usage limits** and **Context** on the active account (and shown as a compact `{N} reset` pill on secondary account rows).
  - Displays the **soonest-expiring** `UsageResetGrant` by default (label + local expiration date/time + timezone).
  - Dropdown reveals all remaining available grants sorted by soonest expiration.
  - **Hides completely** when `resetGrants.length === 0` or the provider opt-in is off (never renders an empty box).
- **Context section**: Model + effort label, `% · usedTokens / capacityTokens`, blue bar, dropdown of up to **10 recent conversations** (`Latest: {sanitized title}`), and `{leftTokens} left`.
- **Always-visible secondary account rows + Manage trigger** (Codex, Claude Code, Antigravity):
  - Every non-active saved account appears directly inside the provider card with its masked label, plan badge, live 2-column `5h` and `Weekly` mini bars with vertical pace ticks & hover tooltips, optional `{N} reset` pill, and one-click `Switch` button.
  - Clicking `[N accts · ⚙]` in the card header opens the **Multi-Account Manager Drawer** for adding via OAuth, importing, locking, configuring auto-switch, or backup/restore.

#### Collapsed Card Anatomy (Stacked Always-Visible 2-Column Mini Bars + Pace Ticks)
- Collapsed cards for **Antigravity**, **Codex**, **Claude Code**, and **GitHub Copilot** render compact 2-column mini progress bars WITH vertical pace ticks for **every saved account** stacked cleanly under the provider header (e.g., `● Juho (Pro)` and `○ Work (Pro)` both visible simultaneously without expanding or opening a dropdown!), plus a compact `Context` mini bar for the active session and tiny `{N} reset` pill when `resetGrants.length > 0`.
- **Rich Hover Tooltip** on every expanded and collapsed bar (across all visible accounts):
  - When `>=2` samples in the current window AND `>=5m` elapsed:
    - If `burnRate > 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · ↓ {burnRate}%/hr · At this pace it {lasts until the reset | runs out in X}`
    - If `burnRate <= 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · Stable at current pace`
  - Before 2 samples / 5m elapsed: omit burn-rate/forecast cleanly (never show `NaN`, `Infinity`, or noisy spikes).
- **Cursor & Kimi rows**: Compact cards showing hook/session status (`1 active session · Hooks OK`, `Ready · Hooks OK`, or `Hooks not configured — Setup`), never fabricating quota percentages.

### 5.3 Multi-Account Manager Drawer (see [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg), right)
- Opened from any multi-account card header `[N accts · ⚙]` button (`← Back to Quotas`) for account lifecycle management — **never required just to see saved accounts' live quotas**, because all saved accounts already render visibly in the `Quotas` tab.
- Sub-tabs: `Codex (N)`, `Claude Code (N)`, `Antigravity (N)`.
- Toolbar: `+ Add via OAuth`, `Import Current`, `Refresh All`, `Backup / Restore`.
- Saved account cards show status dot, label, plan pill, `5-hour` & `Weekly` mini bars, available reset grant count, `Active` badge + `Lock 30m` button on active card, and primary `Switch Active` button on inactive cards.
- **Auto-Switch Policy** card (opt-in, OFF by default): master toggle, weekly threshold %, 5-hour threshold %, lock duration (minutes), and Codex desktop app restart selector (`Off` / `Manual` / `Auto`).

### 5.4 Tab 2: `Live` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), left)
- **Provider Filter Chips**: `All`, `Codex`, `Claude`, `AG`, `Copilot`, `Cursor`, `Kimi` (all 6 providers).
- **Session Card**:
  - Provider monogram badge, bold **real chat title** (`showChatTitles` default `true`, masked per `maskChatTitleEmails`, falls back cleanly to `projectLabel` or short session ID if disabled/unavailable), compact correlation pills (`Ctx 14%`, masked account label), right-aligned live status/age (`4s ago` green, `Needs input` amber, `Finished` muted green, `Failed` red).
  - Active/waiting cards use the subtle amber border highlight.
  - **Nested Subagents**: Indented list directly under parent card showing subagent role/name, status dot, and duration (`Lorentz · parser — Running · 12s`, `Bohr · tests — Subagent done · 5s`).
  - **Expandable Detail Drawer**: `LAST ACTION` (`last`), `BEFORE THAT` (`trail` — up to 5 prior timestamped actions = 6 total including `last`), `STARTED`, `PROJECT` (`projectLabel` basename), and `Remove this row` dismissal button.

### 5.5 Tab 3: `Alerts` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), right)
- **Quick Controls Card**: Instant-save switches (optimistic update to `~/.agentdeck/alerts.json`, reverting with inline feedback on error — no manual "Save" submit button):
  - `Desktop alerts`, `Mute all`, `Sound`, `Suppress while VS Code focused`, `Min turn duration (s)`.
  - **7 Category toggle chips**: `Completion`, `Input`, `Failure`, `Quota Resets` (`quotaReset`), `Low Quota` (`lowQuota`), `Auto-Switch` (`autoSwitch`), `Relay Jobs` (`relayJob`).
- **Alert History**: Category filter + Provider filter dropdowns; each item shows provider + human action (explicitly labeling inferred idle as `(inferred)` and scheduled window resets as `5-hour/Weekly scheduled reset`), delivery outcome, and timestamp.

### 5.6 Tab 4: `Relay` (see [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg), left)
- **MCP Adapters Health Strip**: 5 status pills (`Codex`, `Claude`, `AG`, `Copilot`, `Kimi`) showing green/amber/red status dot and active account remaining quota % where known.
- **Quota Advisory Banner** (shown when any active adapter is `>=80%` used): warns before heavy relay work and links to the Accounts drawer.
- **Durable Jobs List (`No-kill supervised`)**: Discovered cross-workspace via `~/.fleet/jobs/` pointers; displays route (`agy → codex work`), model/effort pill (`gpt-6.2-sol · high`), live elapsed timer, `No timeout (∞)` (or explicit `timeout_seconds`), OS containment badge (`Windows Job Object` / `Process Group`), heartbeat age, monospace mini log tail, and actions:
  - Running: `View Logs`, `Cancel`.
  - `quiescence.state === 'verified_stopped'` with staged writes: `Review Diff`, `Apply Changes`, `Abandon`.

### 5.7 Unified Status Bar & Rich Markdown Hover Tooltip
- **Primary Status Bar Item (`agentDeck.quotas`)**:
  - Formats (`descriptive` | `compact` | `minimal`), `% used` / `% left` mode, threshold warning colors (yellow at warning threshold e.g. `<=20%` left, red at critical e.g. `<=5%` left), compact live-agent count (`● 3 live` when `>0`), and bell-slash icon when muted.
  - **Rich Markdown Hover Tooltip (`vscode.MarkdownString`)**:
    - Security: **MUST** use scoped command trust `tooltip.isTrusted = { enabledCommands: ['agentDeck.open', 'agentDeck.openAnalytics', 'agentDeck.refresh', 'agentDeck.togglePercentMode', 'agentDeck.snoozeAlerts'] }` (NEVER blanket `isTrusted = true`!) AND escape all dynamic interpolated labels (account names, model names, plan tiers) before injecting into Markdown.
    - Content: Per-provider ASCII bar table listing **all saved accounts** (marking the active account with `●` and other accounts with `○` so browser-used accounts are visible in the tooltip too), `% used (% left)`, `Resets in (local time)`, burn-rate/pace forecast bullets (respecting the `>=2` samples / `>=5m` guard), active live sessions count, and footer command links (`Show left instead` · `Open AgentDeck` · `Usage Analytics`).
- **Optional Second Status Bar Item (`agentDeck.contextWindow`)**: Controlled by `agentDeck.contextWindow.display` (`auto | antigravity | claudeCode | codex | all | off`), positioned adjacent to `agentDeck.quotas`.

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

---

## 7. Deep Usage Explorer (`agentDeck.usageAnalytics` — Dedicated Main Editor `WebviewPanel`)

To preserve the simplicity and instant responsiveness of the Activity Bar sidebar (`agentDeck.dashboard`), all long-term usage analytics (carrying forward `Claude Code Usage 2.5.2`'s full analytical depth across all 6 AgentDeck providers) live inside a **dedicated singleton VS Code Editor `WebviewPanel`** (`"AgentDeck: Usage Analytics"`, `viewType: 'agentDeck.usageAnalytics'`, `retainContextWhenHidden: false`, with `WebviewPanelSerializer` reload restoration).

- **Surface rationale:** Opening in `ViewColumn.Active` gives dense stacked charts, 90-day Project × Day matrices, multi-column tables, and 3-provider side-by-side Compare full width (`900–1600px`) without forcing users to stretch the sidebar across their code. Users can monitor `Live`/`Quotas` in the sidebar simultaneously, dismiss the Explorer with `Ctrl+W` (cancelling active workers and freeing memory), or dock it into a split column / Secondary Side Bar via responsive `@container` layout (adapts cleanly down to `~500px`).
- **Assets & CSP:** Vanilla ES2022 DOM + inline semantic `<svg>` inside `media/analytics/` (`analytics.js`, `analytics-charts.js`, `analytics-export.js`, `analytics.css`) with zero chart libraries and strict CSP (`default-src 'none'; script-src ${cspSource}; style-src ${cspSource}; img-src ${cspSource} data:;` — zero inline `<script>`, zero `onclick=` handlers, all dynamic text rendered via `textContent`).

### 7.1 Two-Level Navigation & View Availability

1. **Primary Bar — Provider Switcher (`role="tablist"`):** `[CC] Claude Code` · `[CX] Codex` · `[AG] Antigravity` · `[CP] Copilot` · `[CR] Cursor` · `[KM] Kimi Code` | `Compare` (shown when `>=2` providers have indexed data), paired with a compact utility strip (`Index Status / Progress + Cancel`, `Refresh`, `Auto-Refresh Pause`, `Timezone · Currency`).
2. **Always-Visible Multi-Account Strip (shown whenever the selected provider has `>1` saved accounts — never hidden in a dropdown):** Compact horizontal pill bar directly under the Provider Switcher listing `All Accounts` plus each saved account with its live weekly remaining/used % badge (e.g., `[All Accounts]` · `[● Juho (Plus) · 84% wk]` · `[○ Juho (Work) · 31% wk]`), allowing instant single-click filtering of quota timelines and weekly value without hiding any account.
3. **Secondary Bar — Contextual Analytical Views (`role="tablist"`):** Dynamically exposes only tabs backed by each provider's `AnalyticsCapabilities` (never rendering fabricated token/cost tabs):

| View Tab | Claude Code | Codex | Antigravity | Copilot | Cursor / Kimi | Compare |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Today** | 24h zero-filled chart, 4 KPIs, composition, models, Today's attribution (`>=5%`), opt-in efficiency chips, Weekly Pace | 24h chart, 4 KPIs (`API-Eq`, `Processed`, `Uncached`, `Cache Hit`), composition, models & efforts, limits & quality flags | 24h chart (UTC-hour projected), 4 KPIs, composition, models & efforts, optional CLI quota | Quota & request trend | Hook turns & 24h active hours | — |
| **30 Days** | Rolling 30 civil days + 6-metric bar & stacked composition + zero-I/O click-to-24h drill-down | Same + indexed-subtotal progress indicator | Same (computed in memory from UTC-hour buckets) | 30d quota history | 30d session/turn trend | — |
| **All Time** | Monthly (oldest-first) → Daily → 24h drill-down + Weekly API-Equivalent Value + factual streaks/peaks | Same | Same (Weekly Value splits `gemini` & `claude-gpt` pools, excludes `>=99.5%` saturated overage) | All-time quota history | Active days & streaks | Side-by-side non-summing KPI cards + per-provider Weekly Value timelines |
| **Sessions** | Searchable/sortable (7d/30d/All + model filter), Resume in extension/CLI, opt-in sandboxed `enableScripts: false` Conversation Viewer | Root / Subagent / Reviewer tree, effort badges, patch/tool/compaction counts, memory-only redacted titles | Root / Subagent / Checkpoint counts, effort suffixes | Hook/MCP sessions | Hook sessions + subagents | — |
| **Projects** | 30/90d **Project × Day Matrix** (`Heatmap` / `Stacked Bars` / `Stacked Area` × `Day`/`Week`/`Month`, HMAC project filters) + Git/Folder/Flat table + Cost/msg | Same 30/90d Matrix + sortable table | Hook-correlated workspace basenames (`~/.agentdeck/sessions/`) + Matrix; honest `Unattributed` fallback for pre-hook logs | — | Workspace basename activity | — |
| **Insights** | Calibrated numeric Content Breakdown + Efficiency chips + Cache Warmth TTL + Experimental Insights (5 cards) + numeric-first Costliest Turns + Usage Diagnostics + **opt-in BYOK AI Advice & Usage Optimizer** | 5 deterministic numeric structural rules + paste-ready constraints + Usage Diagnostics + Advice Effectiveness pairing | Role/effort/checkpoint efficiency summary | — | — | — |
| **Branches** | Sortable Git branch & dynamic Workflow runs tables | Omitted | Omitted | — | — | — |
| **Export** | Preview-first Activity Heatmap, Share Card SVG, CSV/JSON, optional explicit public-only GitHub publish | Activity Heatmap, CSV/JSON | Activity Heatmap, CSV/JSON | CSV/JSON | Activity Heatmap, CSV/JSON | Combined Activity Heatmap (Tokens) & Stacked-Panel Amount Heatmap (never summed!) |
| **Milestones** | Optional (`enableAchievements`): lightweight programmatic **vector SVG** badges (streaks, peaks, token/equivalent tiers, showcase export) | Same | Same | — | Activity streaks | — |
| **Data & Settings** | Shared `~/.agentdeck/analytics/preferences.json`, custom pricing JSON, display currency (`≈`), value-free Local Data Inventory table + granular Rebuild / Clear actions | Same | Same | Same | Same | Same |

### 7.2 Chart Semantic Palette & Scroll-Deferred Live Patching

- **Chart Tokens (WCAG AA on Dark, Light, and High-Contrast via `@media (forced-colors: active)`):**
  - Background: `var(--vscode-editor-background)` (distinguishing the full editor Explorer from `--vscode-sideBar-background`).
  - Fresh Input: `var(--vscode-charts-blue, #3b82f6)` · Cache Read: `var(--vscode-charts-green, #22c55e)` · Cache Write (5m/1h): `var(--vscode-charts-yellow, #eab308)` · Output / Reasoning: `var(--vscode-charts-purple, #a855f7)` · Unpriced / Partial: `var(--vscode-disabledForeground)` with dashed stroke (`stroke-dasharray: 3 2`) — never rendered as `$0.00`.
- **Non-Destructive Live Patching:** Incoming background index checkpoints update only live data regions without replacing the full document; active scrolling defers patches (`120ms` quiet / `500ms` max) while preserving horizontal/vertical scroll offsets, active focus, `<details>` state, and text selection ranges.
- **Sandboxed Conversation Viewer (`conversation-viewer.ts`):** Strictly isolated in a separate `enableScripts: false` `WebviewPanel` (never inside the script-enabled Explorer), HTML-escaped, secret-redacted, and capped to the last 10 turns.

### 7.3 Scoped Explorer RPC Contract (`src/shared/rpc.ts`)

| Direction | Message `type` | Purpose |
| :--- | :--- | :--- |
| Host → Explorer | `analytics:init` / `analytics:navigate` / `analytics:snapshot` / `analytics:progress` / `analytics:compare` | Non-blocking cache hydration, provider/tab deep-link switching, live incremental snapshot delivery, `250ms`-coalesced backfill progress, and side-by-side compare data. |
| Host → Explorer | `analytics:exportPreview` / `analytics:advicePreview` / `analytics:adviceResult` / `analytics:inventory` / `analytics:preferences` / `analytics:feedback` | Immutable accepted SVG/Markdown preview artifacts, `WeakMap`-sealed exact BYOK request preview & result, value-free local data inventory, confirmed preferences, and inline errors. |
| Explorer → Host | `analytics:ready` / `analytics:selectProvider` / `analytics:selectTab` / `analytics:refresh` / `analytics:cancelIndexing` | Mount handshake, lazy provider check, tab switching, foreground refresh, and safe worker cancellation. |
| Explorer → Host | `analytics:openConversation` / `analytics:resumeSession` / `analytics:patchPreferences` / `analytics:refreshPricing` | Open separate script-disabled Conversation Viewer, resume Claude session, persist shared `preferences.json`, and trigger explicit manual LiteLLM pricing refresh. |
| Explorer → Host | `analytics:previewExport` / `analytics:saveExport` / `analytics:publishGitHub` / `analytics:prepareAdvice` / `analytics:sendAdvice` / `analytics:feedbackAdvice` / `analytics:dataAction` | Preview-first local exports (with read-back byte check), optional explicit `public_repo` GitHub publish, `WeakMap`-sealed BYOK advice & local feedback/snooze, and modal-confirmed derived-data rebuild/clear. |
