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

> **Mockup vs. Spec Reconciliation Notes:**
> 1. **Tab bar style**: Use VS Code native **bottom-underline tabs** with a pill count badge (`Live 3`, matching `media/dashboard.css:25-36` and `tab-live-and-alerts.jpg` / `tab-relay-and-accounts.jpg`) as the single canonical style; `tab-quotas.jpg`'s filled pill tab is illustrative only.
> 2. **Status bar split**: Context Window lives in its own optional adjacent `StatusBarItem` (`agentDeck.contextWindow`, controlled by `agentDeck.contextWindow.display`) rather than being duplicated inside `agentDeck.quotas`.
> 3. **Alert categories**: `tab-live-and-alerts.jpg` displays 5 representative category chips; the full `Alerts` UI exposes all **7** categories (`Completion`, `Input`, `Failure`, `Quota Resets`, `Low Quota`, `Auto-Switch`, `Relay Jobs`).
> 4. **Privacy boundary on Live & Alert copy**: Mockup strings like `Editing src/runtime/hooks/config.ts` or `D:\Projects\AgentDeck` are visual layout references — persisted `events/` and `alerts.json` remain strictly free of file paths/prompts, and persisted `sessions/` store **workspace basename only** (`projectLabel: "AgentDeck"`), normalized action labels, and optional allowlisted `toolName`.
> 5. **One independent card per saved account (`analytics-overview.jpg`)**: Saved accounts are never hidden behind a dropdown and are not crammed into a single shared card — **each saved account gets its own independent, collapsible card** on the sidebar (e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards), as specified in Section 5.2. `tab-quotas.jpg` and `analytics-overview.jpg` are illustrative references; in production: (a) each saved account renders as its own card (active card shows `● Active`, non-active cards show a header `Switch` button, and each card expands/collapses independently with its own bars, resets, and `Deep Usage ↗` link); (b) the Explorer's inline Multi-Account Strip sits on its own row between the single Provider Switcher (`Compare` appears once) and the complete View Tablist (`Today | 30 Days | All Time | Sessions | Projects | Insights | Branches | Export | Milestones | Data & Settings`).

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
  T_L --> L_CARDS["Live Session Cards (Chat Title + Ctx % + Account Badge + Collapsed Worker Strip + Expanded Trail & Nested Multi-Agent Workers + Remove)"]

  T_A --> A_CTRL["Quick Controls Card (Instant toggles: Desktop, Mute, Sound, Focus Suppress, Min Duration, 7 Category Chips)"]
  T_A --> A_HIST["Filterable Alert History (Category + Provider filters, delivery outcome, timestamp)"]

  T_R --> R_MCP["MCP Adapters Health Strip (5 CLI pills: Codex, Claude, AG, Copilot, Kimi + Quota Warning Banner)"]
  T_R --> R_JOBS["Durable No-Kill Jobs List (Model/Effort, No-timeout badge, Heartbeat, Log Tail, Quiescence, Cancel/Diff/Apply)"]
```

---

## 3. Typed Webview ↔ Extension RPC Contract (`src/shared/rpc.ts`)

The Wave 2 sidebar uses a discriminated message union with readiness gating
and scoped feedback. It hydrates cached profile quotas with
`quotas:profile`, saved cards with `quotas:update`, and activity with
`live:update` and `alerts:update`. The current Alerts form sends
`alerts:saveSettings` and receives `alerts:settingsSaved` or `ui:feedback`.
The tables below describe the target sidebar contract for later milestones.

### Extension → Webview (`ExtensionToWebview`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `init` | `{ cards: AccountQuotaCardSnapshot[], sessions: LiveSession[], alerts: AlertSnapshot, accounts: Record<MultiAccountProvider, ProviderAccountsState>, relay: { adapters: McpAdapterStatus[], jobs: DurableJobSummary[], advisories: QuotaAdvisory[] }, uiPrefs: SidebarUiPrefs, runtimeStatus: RuntimeStatusSummary, lastUpdatedAt: string }` | Atomic hydration right after `ready`. **Must flush immediately from cached/in-memory state** — never block webview mount waiting on remote OAuth/API fetches; send follow-up `*:update` messages as fresh reads resolve. |
| `quotas:update` | `{ cards: AccountQuotaCardSnapshot[], updatedAt: string }` | Incremental or manual refresh of **all visible account cards** keyed by `(provider, accountId)` — carries every saved account's independent bars, pace ticks, `resetGrants[]`, active-card `context`, `observedAt`, and degraded `hint` (e.g., 2× Codex, 2× Antigravity, 2× Claude Code, plus Copilot, Cursor, Kimi). |
| `live:update` | `{ rows: LiveSession[], tree: LiveTreeNode[], activeCount: number }` | Updated Live rows and worker tree. Tree nodes reference rows by provider and session ID and carry breadcrumbs for flattened workers. |
| `alerts:update` | `{ snapshot: AlertSnapshot }` | Synced shared alert settings, snooze state, and history. |
| `accounts:update` | `{ providers: Record<'codex' \| 'claude' \| 'antigravity', ProviderAccountsState> }` | Updated saved accounts, active account, lock expiry, and auto-switch policy. |
| `accounts:busy` | `{ busy: boolean }` | Disable account actions while a switch, import, backup, or restore is pending. |
| `accounts:details` | `{ provider, requestId, status: 'available', accounts, backups, policy, lockUntil?, autoSwitchBlock? } \| { provider, requestId, status: 'unavailable' }` | Return local account, backup, and auto-switch settings for the selected provider. |
| `accounts:changed` | `{ provider }` | Refresh the drawer after an automatic switch. |
| `relay:update` | `{ adapters: McpAdapterStatus[], jobs: DurableJobSummary[], advisories: QuotaAdvisory[] }` | MCP health, quota-aware advisories, and durable job state. |
| `ui:feedback` | `{ scope: string, level: 'info' \| 'warn' \| 'error', message: string }` | Non-blocking inline feedback (always re-enables pending buttons on error). |

### Webview → Extension (`WebviewToExtension`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `ready` | `{}` | Webview mounted and listeners attached. |
| `tab:select` | `{ tab: 'quotas' \| 'live' \| 'alerts' \| 'relay' }` | Sync active tab for smart polling / lazy hydration. |
| `quotas:refresh` | `{ provider?: Provider, accountId?: string }` | Force refresh all cards, one provider's saved accounts, or one account card (always resolves with `quotas:update` or `ui:feedback` so Refresh never stays disabled). |
| `quotas:selectConversation` | `{ provider: Provider, conversationId: string }` | Switch displayed context window conversation in the 10-conv dropdown. |
| `ui:toggleCard` | `{ provider: Provider, accountId?: string, expanded: boolean }` | Persist collapse/expand preference independently per saved account card (`accountId` defaults to `'default'`). |
| `ui:togglePercentMode` | `{}` | Toggle global `Used` vs `Left` display mode. |
| `ui:toggleMaskEmails` | `{}` | Toggle global email masking across headers, tooltips, chat titles, and accounts. |
| `ui:openSettings` | `{ query?: string }` | Open VS Code settings filtered to `agentDeck`. |
| `ui:openAnalytics` | `{ provider?: Provider, accountId?: string, tab?: AnalyticsViewTab }` | Open or reveal the singleton Main Editor `"AgentDeck: Usage Analytics"` `WebviewPanel` pre-selected to the requested provider, account, and view. *(Only addition to sidebar RPC; `ExtensionToWebview` stays unchanged.)* |
| `ui:copySummary` | `{}` | Copy formatted plain-text quota summary to clipboard. |
| `ui:showDiagnostics` | `{}` | Open AgentDeck Diagnostics report (Output channel / markdown preview). |
| `live:dismissSession` | `{ provider: Provider \| 'shell', sessionId: string, lastOccurredAt: string }` | Dismiss a ready or finished row, or an active or waiting row with no activity for 24 hours. The last action timestamp identifies the displayed row. |
| `alerts:patchSettings` | `{ patch: Partial<AlertSettings> }` | Instant auto-save of a single toggled setting (optimistic UI with revert on error — no separate "Save" submit button). |
| `alerts:toggleSnooze` | `{ minutes?: number }` | Toggle quick snooze / mute from header bell or pinned bottom strip. |
| `accounts:read` | `{ provider, requestId }` | Read drawer metadata on open, provider change, or completion of an account action. |
| `accounts:action` | `{ action: 'switch' \| 'signIn' \| 'signInAntigravity' \| 'importCurrent' \| 'importLegacy' \| 'lock' \| 'unlock' \| 'backup' \| 'restore', provider, accountId?, backupId? }` | Execute a provider-supported account operation. |
| `accounts:patchPolicy` | `{ provider, settings: AutoSwitchSettings }` | Save auto-switch opt-in, quota thresholds, and lock duration. |
| `relay:logs` | `{ jobId, logsId }` | Open the bounded log snapshot for the job. |
| `relay:cancel` | `{ jobId, cancelId }` | Request cancellation of the job. |
| `relay:recover` | `{ jobId, recoverId }` | Recheck stop evidence for a failed AgentDeck job whose worker exit was unverified. |
| `relay:review`, `relay:apply`, `relay:abandon` | `{ jobId, reviewId }` | Review, apply, or abandon the linked stage. |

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

*(Never hide saved accounts behind a dropdown — **every saved account renders as its own independent card** on the sidebar, e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards. Each card can be independently expanded or collapsed, so accounts used in another browser or window stay continuously visible with their own bars, resets, and `Deep Usage ↗` link. Appending `Deep Usage ↗` on the existing footer row adds **0px** vertical height and keeps the sidebar completely free of charts or tables.)*

- **Usage limit resets section** (Codex opt-in & Claude Code):
  - Placed directly between **Usage limits** and **Context** when the account card is expanded (and shown as a compact `{N} reset` pill in the card header when collapsed).
  - Displays the **soonest-expiring** `UsageResetGrant` by default (label + local expiration date/time + timezone).
  - Dropdown reveals all remaining available grants sorted by soonest expiration.
  - **Hides completely** when `resetGrants.length === 0` or the provider opt-in is off (never renders an empty box).
- **Context section** (shown on the active account card when attribution is verified): Model + effort label, `% · usedTokens / capacityTokens`, blue bar, dropdown of up to **10 recent conversations** (`Latest: {sanitized title}`), and `{leftTokens} left`. Rollout and status-line context without verified account attribution stays in the provider's `Local profile` section.
- **Multi-Account controls**:
  - Active account cards display a green `Active` badge; non-active saved account cards display a one-click `Switch` button in their header.
  - A compact `Accounts` action in the `Quotas` header (next to `Refresh`) opens the **Multi-Account Manager Drawer** for adding via OAuth, importing, locking, configuring auto-switch, or backup/restore.

#### Collapsed Account Card Anatomy (2-Column Mini Bars + Pace Ticks)
- Any collapsed account card for **Antigravity**, **Codex**, **Claude Code**, or **GitHub Copilot** renders compact 2-column mini progress bars WITH vertical pace ticks (plus a compact `Context` mini bar on the active account and `{N} reset` pill when `resetGrants.length > 0`).
- **Rich Hover Tooltip** on every expanded and collapsed bar (across all visible account cards):
  - When `>=2` samples in the current window AND `>=5m` elapsed:
    - If `burnRate > 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · ↓ {burnRate}%/hr · At this pace it {lasts until the reset | runs out in X}`
    - If `burnRate <= 0`: `{Label}: {used}% used · Resets in {rel} ({localTime}) · Tick: {elapsed}% of the window gone · Stable at current pace`
  - Before 2 samples / 5m elapsed: omit burn-rate/forecast cleanly (never show `NaN`, `Infinity`, or noisy spikes).
- **Cursor & Kimi rows**: Compact cards showing hook/session status (`1 active session · Hooks OK`, `Ready · Hooks OK`, or `Hooks not configured — Setup`), never fabricating quota percentages.

### 5.3 Multi-Account Manager Drawer (see [tab-relay-and-accounts.jpg](./mockups/tab-relay-and-accounts.jpg), right)
- Opened from the `Accounts` action in the `Quotas` header (`← Back to Quotas`) for account lifecycle management — **never required just to see saved accounts' live quotas**, because every saved account already renders as its own independent card in the `Quotas` tab.
- Sub-tabs: `Codex (N)`, `Claude Code (N)`, `Antigravity (N)`.
- Toolbar: `+ Add via OAuth`, `Import Current`, `Refresh All`, `Backup / Restore`.
- The Codex and Claude Code drawer currently supports importing the local sign-in, switching saved accounts, refreshing quotas, and backing up or restoring by timestamp and backup ID. VS Code confirms a restore before changing the local sign-in.
- The Codex drawer also offers **Import Codex JSON…** for selected Shared JSON exports and Codex sign-in backups. It adds accounts to the vault while preserving the current sign-in.
- **Add via OAuth…** opens the installed Codex CLI's browser sign-in. The drawer shows cancellable progress and refreshes the account cards after a successful save. Choose **Switch** separately to activate the account.
- The Antigravity drawer offers **Sign In With Another Account…**, **Import Current** for labeling the active account, and **Switch** for saved accounts. Complete sign-in in Antigravity and choose **Check Sign-in** to verify it. Each observed account has its own quota card, with the last verified reading marked cached after its hub disconnects.
- Saved account cards show status dot, label, plan pill, `5-hour` & `Weekly` mini bars, available reset grant count, `Active` badge + `Lock 30m` button on active card, and primary `Switch Active` button on inactive cards.
- **Auto-Switch Policy** card (opt-in, OFF by default): master toggle, weekly threshold %, 5-hour threshold %, lock duration (minutes), and Codex desktop app restart selector (`Off` / `Manual` / `Auto`).
- For Codex and Claude Code, the drawer saves quota thresholds and lock duration and can lock or unlock automatic switching. Auto-switch runs during VS Code quota refresh and records successful changes in Alerts history. The **Automatic account switches** category uses the shared desktop, mute, sound, and editor-focus settings.
- **Codex desktop restart** applies after a switch or backup restore. **Off** skips restart handling. **Manual** offers to restart the detected desktop app or reload VS Code if the Codex extension is active. **Auto** requests a graceful quit and reopens the official desktop app on Windows or macOS after it exits. Desktop app restart targets the default Codex profile.
- **Refresh inactive Codex tokens** is off by default. Enable it when AgentDeck manages those saved sign-ins. Quota refresh can renew a native Codex sign-in within five minutes of expiry or after expiry when its file records the official OAuth issuer and client.

### 5.4 Tab 2: `Live` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), [live-multi-agent-collapsed.jpg](./mockups/live-multi-agent-collapsed.jpg), and [live-multi-agent-expanded.jpg](./mockups/live-multi-agent-expanded.jpg))
- **Provider Filter Chips**: `All`, `Codex`, `Claude`, `AG`, `Copilot`, `Cursor`, `Kimi`, and `Shell` for shell jobs. Filtering by a provider matches both top-level cards AND parent cards that currently host a matching nested child worker.
- **Session Card (Collapsed & Expanded)**:
  - Provider monogram badge, bold **real chat title** (`showChatTitles` default `true`, masked per `maskChatTitleEmails`, falls back cleanly to `projectLabel` or short session ID if disabled/unavailable), compact correlation pills (`Ctx 14%`, masked account label), right-aligned live status/age (`4s ago` green, `Needs input` amber, `Finished` muted green, `Failed` red).
  - Active/waiting cards use the subtle amber border highlight.
  - **Collapsed Parent Worker Preview Strip** (shown only when the card has `>=1` nested child workers; simple standalone cards omit it completely): Compact 1-line footer strip inside the collapsed card with branch glyph `↳`, live worker counts (`2 running · 3 done` or `3 subagents running`), mini child provider pills (`[AG]`, `[CC]`, `[AG ×3]`), and truncated latest active child action so delegated/swarm progress is visible at a glance without expanding.
  - **Expandable Detail Drawer**: `LAST ACTION` (`last`), `BEFORE THAT` (`trail` — up to 5 prior timestamped actions = 6 total including `last`), `STARTED`, `PROJECT` (`projectLabel` basename), nested **`WORKERS`** box (when `children.length > 0`), and `Remove this row` dismissal button.
  - **Nested Parent → Child & Multi-Agent `WORKERS` Box (inside the expanded parent card)**:
    - Unifies **same-provider subagents** (Claude `SubagentStart`, Codex forked rollouts, Antigravity `AgyFeed` / `invoke_subagent`), **cross-provider AgentDeck MCP Relay delegations** (e.g., `Codex` calling `Antigravity` + `Claude Code`), and **swarms / parallel workflows** (coordinator → N workers) into one inset container with a thin left connector rail (`│`) and collapsible summary header (`WORKERS · 2 running · 3 done`).
    - **Smart Ordering & Folding:** Pin `running` and `waiting` workers to the top with live status dot, provider pill, origin tag (`MCP Relay` / `Subagent` / `Swarm`), latest action, elapsed timer, and quick `Logs` / `Cancel` actions for durable Relay workers. Render finished workers as compact 1-line rows (`[CX] Codex Subagent · Done · 42s · Verified lock tests`) and fold older completed workers beyond 3 behind `"Show N more completed ▾"`.
    - **Depth Cap & Independent Peers:** Render up to 2 levels inline (`Parent → Child → Grandchild`); deeper descendants flatten under their depth-2 ancestor with a compact `via <provider>` breadcrumb. Independent agents started separately on the same workspace (no verified parent link) remain top-level sibling cards — never falsely nested.
    - **Detached Survivor Promotion:** If a parent card ends or is dismissed via `Remove this row` while a durable no-kill child worker is still active, promote the surviving child to a top-level card with a subtle `Detached from <Parent>` pill so no running worker ever disappears from view.

### 5.5 Tab 3: `Alerts` (see [tab-live-and-alerts.jpg](./mockups/tab-live-and-alerts.jpg), right)
- **Quick Controls Card**: Instant-save switches (optimistic update to `~/.agentdeck/alerts.json`, reverting with inline feedback on error — no manual "Save" submit button):
  - `Desktop alerts`, `Mute all`, `Sound`, `Suppress while VS Code focused`, `Min turn duration (s)`.
  - **7 Category toggle chips**: `Completion`, `Input`, `Failure`, `Quota Resets` (`quotaReset`), `Low Quota` (`lowQuota`), `Auto-Switch` (`autoSwitch`), `Relay Jobs` (`relayJob`).
- **Alert History**: Category filter + Provider filter dropdowns; each item shows provider + human action (explicitly labeling inferred idle as `(inferred)` and scheduled window resets as `5-hour/Weekly scheduled reset`), delivery outcome, and timestamp.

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
  - Formats (`descriptive` | `compact` | `minimal`), `% used` / `% left` mode, neutral default background (**MUST NOT** set `statusBarItem.warningBackground` / `statusBarItem.errorBackground` or turn the combined multi-provider bar yellow/red when an individual subscription runs low or hits 0% — show per-provider low-quota status in the hover tooltip and sidebar `Quotas` cards instead), compact live-agent count (`● 3 live` when `>0`), and bell-slash icon when muted.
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
2. **Always-Visible Multi-Account Strip (shown whenever the selected provider has `>1` saved accounts — never hidden in a dropdown):** Compact horizontal pill bar directly under the Provider Switcher listing `All Accounts` plus each saved account with its live weekly remaining/used % badge (e.g., `[All Accounts]` · `[● Juho (Plus) · 84% wk]` · `[○ Juho (Work) · 31% wk]`), allowing instant single-click filtering of quota timelines via `analytics:selectAccount`. Home-wide token/project logs are annotated transparently, and account-filtered **Weekly API-Equivalent Value** is computed only when both cost and quota evidence carry matching verified account attribution (otherwise marked unavailable rather than pairing mixed-account costs with one account's quota).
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

#### Host → Explorer (`AnalyticsExtensionToWebview`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `analytics:init` | `{ activeProvider: Provider \| 'compare', activeAccountId: string \| 'all', activeTab: AnalyticsViewTab, accountsByProvider: Record<MultiAccountProvider, AccountSummary[]>, snapshots: Partial<Record<Provider, ProviderAnalyticsSnapshot>>, compare?: CompareAnalyticsSnapshot, preferences: AnalyticsPreferences, capabilities: Record<Provider, AnalyticsCapabilities> }` | Immediate non-blocking hydration from cached indices and saved account summaries (`<100ms` first paint). |
| `analytics:navigate` | `{ provider?: Provider \| 'compare', accountId?: string \| 'all', tab?: AnalyticsViewTab }` | Deep-link navigation from sidebar `Deep Usage ↗` link, status bar tooltip, or Command Palette when panel is already open. |
| `analytics:snapshot` | `{ provider: Provider, accountId: string \| 'all', snapshot: ProviderAnalyticsSnapshot, dataRevision: number }` | Incremental or refreshed analytical snapshot patched via scroll-deferred live DOM updates. |
| `analytics:progress` | `{ provider: Provider, progress: IndexingProgress }` | `250ms`-coalesced background backfill status (`"Indexed subtotal"` + cancelable pass state). |
| `analytics:compare` | `{ compare: CompareAnalyticsSnapshot }` | Side-by-side non-summing multi-provider comparison snapshot. |
| `analytics:exportPreview` | `{ previewId: string, format: 'svg-heatmap' \| 'svg-amount' \| 'svg-card' \| 'markdown' \| 'csv' \| 'json', content: string, dataRevision: number, pricingRevision: number }` | Immutable accepted preview artifact sealed to exact revision hashes before local save or GitHub publish. |
| `analytics:advicePreview` | `{ sealId: string, endpoint: string, bodyJson: string, sha256: string, metricCount: number, includesPromptSamples: boolean }` | Exact UTF-8 preview of a host `WeakMap`-sealed opt-in BYOK request (`PreparedAiInvocation`). |
| `analytics:adviceResult` | `{ sealId: string, status: 'ok' \| 'error' \| 'invalidated', recommendations?: AdviceRecommendation[], error?: string }` | Confirmed BYOK advice output or seal-invalidation/sanitized error status. |
| `analytics:inventory` | `{ entries: LocalDataInventoryEntry[] }` | Value-free live local derived-data inventory (category, location class, schema, size, counts, date range, network behavior). |
| `analytics:preferences` | `{ preferences: AnalyticsPreferences }` | Confirmed update to shared `~/.agentdeck/analytics/preferences.json`. |
| `analytics:feedback` | `{ scope: string, level: 'info' \| 'warn' \| 'error', message: string }` | Inline non-blocking feedback (always re-enables pending controls). |

#### Explorer → Host (`AnalyticsWebviewToExtension`)
| `type` | Payload | Purpose |
| :--- | :--- | :--- |
| `analytics:ready` | `{}` | Explorer webview mounted and listeners attached. |
| `analytics:selectProvider` | `{ provider: Provider \| 'compare' }` | Switch primary provider tab (triggers lazy incremental freshness check). |
| `analytics:selectAccount` | `{ provider: Provider, accountId: string \| 'all' }` | Filter quota timelines and Weekly API-Equivalent Value to one saved account or `all` (retaining transparent home-wide scope note on token logs). |
| `analytics:selectTab` | `{ tab: AnalyticsViewTab }` | Switch secondary analytical view tab (`today`, `30d`, `allTime`, `sessions`, `projects`, `insights`, `branches`, `export`, `milestones`, `settings`). |
| `analytics:refresh` | `{ provider?: Provider, force?: boolean }` | Trigger foreground incremental refresh. |
| `analytics:cancelIndexing` | `{ provider?: Provider }` | Cancel active worker indexing pass cleanly (leaving last atomic checkpoint intact). |
| `analytics:openConversation` | `{ provider: Provider, sessionKey: string }` | Open separate **`enableScripts: false`** `ConversationViewer` panel (10-round cap, secret-redacted). |
| `analytics:resumeSession` | `{ provider: 'claude', sessionId: string, target: 'extension' \| 'cli' }` | Resume a Claude session in the extension or terminal CLI. |
| `analytics:patchPreferences` | `{ patch: Partial<AnalyticsPreferences> }` | Persist shared `~/.agentdeck/analytics/preferences.json` (in-memory re-projection on timezone/currency change). |
| `analytics:refreshPricing` | `{}` | Explicit manual single-flight LiteLLM pricing catalog refresh. |
| `analytics:previewExport` | `{ kind: 'activity-heatmap' \| 'amount-heatmap' \| 'share-card' \| 'markdown' \| 'csv' \| 'json', options: ExportOptions }` | Materialize zero-network preview from indexed aggregates and seal `previewId`. |
| `analytics:saveExport` | `{ previewId: string }` | Verify `previewId` freshness, save via `writeAtomically`, and verify post-write `Buffer.equals` read-back. |
| `analytics:publishGitHub` | `{ previewId: string, owner: string, repo: string, branch: string, path: string }` | Optional explicit `public_repo`-scoped GitHub publish after `private === false` check and modal confirmation. |
| `analytics:prepareAdvice` | `{ provider: Provider, mode: 'advice' \| 'optimizer', includePromptSamples: boolean }` | Build and `WeakMap`-seal exact BYOK UTF-8 request buffer for user inspection. |
| `analytics:sendAdvice` | `{ sealId: string }` | Transmit exact `WeakMap`-sealed buffer using `SecretStorage` key (rejected if consent or data revision changed). |
| `analytics:feedbackAdvice` | `{ adviceId: string, verdict: 'helpful' \| 'not-helpful' \| 'applied' \| 'snooze', snoozeDays?: number }` | Record bounded local feedback/snooze/effectiveness state in `advice-feedback.json`. |
| `analytics:dataAction` | `{ action: 'rebuildIndex' \| 'clearQuotaHistory' \| 'clearAdvice' \| 'clearByokKey' \| 'resetUi' \| 'clearAllDerived', provider?: Provider }` | Execute modal-confirmed derived-data maintenance (never modifies provider source logs or Claude credentials). |
