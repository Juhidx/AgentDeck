# AgentDeck Deep Usage Analytics — Integration & UX Architecture Blueprint

> **Archival Note:** This research draft predates later product decisions. [`REQUIREMENTS.md`](../REQUIREMENTS.md) and [`docs/`](../docs/ARCHITECTURE.md) are authoritative wherever they supersede sections below (in particular, opt-in sealed BYOK AI Advice, optional `public_repo` GitHub export, and programmatic vector Milestones are in Milestone H scope).

> **Product Mandate:** *"We are now creating a simple panel for usage and it should stay so. But we should be able to also look at the usage as deeply as Claude Code Usage allows to."*
>
> **Scope & Grounding:** This blueprint specifies how **AgentDeck** (`D:\Projects\AgentDeck`, post-Milestone A commit `1c78858`) integrates the deep historical usage analytics capabilities of `growthjack.claude-code-usage` `2.5.2` (`C:\Users\juhid\.vscode\extensions\growthjack.claude-code-usage-2.5.2`, MIT) while strictly preserving AgentDeck's dual-entry-point architecture, OOP provider design, zero-runtime-dependency discipline, strict privacy boundaries, Windows-native support, and the clean Option B sidebar specified in `docs/UI-DESIGN.md`.

---

## Executive Summary & Architectural Decisions

AgentDeck and Claude Code Usage solve complementary halves of the developer observability problem:

| Concern | AgentDeck Sidebar (`agentDeck.dashboard`) | Deep Usage Explorer (`agentDeck.usageAnalytics`) |
| :--- | :--- | :--- |
| **Core Job** | Operational glanceability: remaining quotas, burn pace, active live sessions, alerts, multi-account switching, durable relay jobs. | Analytical depth: historical token & cache composition, API-equivalent cost estimates, model/effort/project/session/branch breakdowns, content & structural efficiency insights, side-by-side multi-provider comparison, heatmaps & local SVG/Markdown exports. |
| **Surface** | Narrow VS Code Activity Bar `WebviewView` (`~280–360px` wide) + Status Bar (`agentDeck.quotas`, `agentDeck.contextWindow`). | Full-width VS Code Editor `WebviewPanel` (`"AgentDeck: Usage Analytics"`) + Standalone CLI (`agentdeck analytics ...`). |
| **Data Cadence** | Hot-path, sub-second (`<150ms` hooks, 15s quota cache TTL, tail-only rollout reads). | Lazy, on-demand incremental indexing in a `node:worker_threads` worker with bounded I/O budgets and zero cold-start cost for sidebar-only users. |
| **RPC Channel** | Tiny, fast sidebar protocol (`ExtensionToWebview` / `WebviewToExtension` in planned `src/shared/rpc.ts`). | Dedicated scoped channel (`AnalyticsExtensionToWebview` / `AnalyticsWebviewToExtension`) so multi-day/session analytics payloads never slow sidebar hydration. |

### Deliberate Curation: What We Adopt vs. What We Quarantine/Defer

To achieve full analytical parity with `growthjack.claude-code-usage-2.5.2` **without** inheriting its monolithic `18,622`-line `webview.js`, `20` Command Palette entries, or privacy/runtime conflicts:

1. **Adopt in Full (Core Analytical Depth):**
   - Multi-scope temporal drill-down (**Today 24h**, **Last 7 Days**, **Last 30 Days** with zero-JSONL-click hourly expansion from a rolling 30-day sidecar, **All Time** monthly oldest-first → daily → hourly).
   - Honest provider-native token & cache accounting (Claude 4-bucket + 5m/1h cache-write TTL split; Codex `processed`, `uncached`, `cachedInput ⊆ input`, `reasoning ⊆ output`; Antigravity `fresh + cachedInput`, turns/checkpoints/subagent calls).
   - API-equivalent cost estimates with explicit **pricing coverage** (`pricedTokens / totalTokens`), unpriced (`—`) honesty (no silent family fallback masquerading as exact coverage), Claude Anthropic vs. AWS Bedrock in-region toggle, `customModelPricing` JSON override, opt-in manual LiteLLM pricing refresh, display-only bundled currency presets (`≈` prefix, USD invariant in storage), and Weekly API-Equivalent Value trend aligned to observed quota reset cycles.
   - Deep breakdowns: **Models & Reasoning Effort**, **Sessions / Root Tasks & Subagents** (with optional read-only local Conversation Viewer), **Projects** (Git repo / folder / flat grouping + 30/90-day **Project × Day Token Heatmap** & **Stacked Daily Trend** with lossless `Other` tail), and Claude-only **Branches & Workflows** (never fabricated for Codex/Antigravity).
   - **Content & Structural Insights**: Claude calibrated content attribution (prompts / tool results / assistant text / thinking / tool calls + per-tool & skill breakdown) and Codex zero-body structural optimization rules (`multi-agent-share`, `effort-comparison`, `post-patch-tool-intensity`, `cache-context`, `approval-reviewer-share` + paste-ready constraints), plus opt-in elapsed-hour throughput & day-over-day change diagnostics.
   - **Honest Side-by-Side Compare**: Never sums cost, quota, or incompatible token definitions across providers; combined activity heatmap uses normalized `processed` tokens with explicit caveat, while monetary heatmaps render separate per-provider panels.
   - **Preview-First Local Exports**: Self-contained SVG (Activity Heatmap & Share Card), Markdown snippet, JSON, and CSV exports with immutable accepted-preview IDs and read-back verification, strictly network-free.
   - **Transparent Local-Data & Privacy Controls**: Value-free data inventory, per-provider index rebuild, selective/full derived-cache clearing — never touching provider source logs or credentials.

2. **Deliberately Excluded or Deferred (Architectural Boundaries):**
   - **Never mutate Claude OAuth tokens:** `growthjack.claude-code-usage-2.5.2` refreshes and writes back `~/.claude/.credentials.json` / macOS Keychain (`LOCAL-DATA.md:26,119-127`). AgentDeck's `docs/ARCHITECTURE.md:143` and `docs/FLOWS.md:122` mandate **strictly read-only** handling of Claude credentials. Deep Analytics reads local JSONL transcripts only and reuses AgentDeck's existing read-only quota observations.
   - **No BYOK Remote AI Advice HTTP client in v1:** AgentDeck already owns cross-agent CLI delegation (`Relay`, Milestone E) and keeps raw prompts off the network. Deterministic local structural insights + content attribution deliver actionable optimization with zero external API keys, zero `SecretStorage` bloat, and zero prompt-exfiltration surface.
   - **No GitHub OAuth `public_repo` auto-publisher in v1:** Local SVG export + one-click Markdown snippet copying covers GitHub profile README workflows completely without requesting GitHub OAuth scopes.
   - **No 178-rule gamified Achievement Badge system in v1:** In `claude-code-usage-2.5.2`, achievements require ~25 modules, 52 bundled raster artwork sets, and a 64 KiB ledger. Instead, AgentDeck surfaces the underlying *factual milestones* (active-day streak, rolling 7-day peak, model diversity, effort breadth) as lightweight, read-only summary stats on the `All Time` view with zero extra disk ledger or artwork weight.

---

## 1. UX & Progressive Disclosure Architecture ("Simple Sidebar, Deep Explorer")

### 1.1 Surface Trade-Off: Dedicated Editor `WebviewPanel` (Option A) vs. Stretched Sidebar (Option B)

The central UX question is whether deep usage analytics should open into a **dedicated full-width VS Code Editor `WebviewPanel`** (Option A, matching how `growthjack.claude-code-usage` opens `"Show Usage Details"` into the main editor area) or live inside the existing **AgentDeck sidebar `WebviewView` when stretched wider** (Option B).

| Dimension | Option A: Dedicated Editor `WebviewPanel` Launched from Sidebar *(Recommended)* | Option B: Stretched Sidebar (`WebviewView` Responsive Breakpoint) |
| :--- | :--- | :--- |
| **Workspace Ergonomics** | Opens as a normal editor tab (`ViewColumn.Active` or split beside code). Close with `Ctrl+W` when done; your code layout and narrow AgentDeck sidebar (`~300px`) are **never disturbed**. | Forces the user to manually drag the VS Code sidebar sash out to `900px+` every time they inspect usage, crushing open code editors and then requiring manual drag-back afterward. |
| **Visual Density & Charts** | Immediately has full width (`900–1600px`) for 4-card KPI grids, 24-hour/30-day stacked bar charts, 90-day Project × Day heatmaps, 8-column sortable tables, side-by-side Compare, and 1200×680 SVG Share Card previews — AND uses `@container` / responsive wrap down to `~500px` if the user docks it in a split editor column. | Below `~700px` (typical sidebar width), multi-column charts, heatmaps, and Compare columns collapse into cramped horizontal scrollers or hidden breakpoints — creating a confusing "hidden UI unless you drag the border" discovery trap. |
| **Simultaneous Glance + Deep Dive** | You can keep `Live` or `Quotas` open in the sidebar while inspecting `Projects` or `Compare` in the main editor tab simultaneously. | Mutually exclusive: viewing deep analytics hides `Live`, `Alerts`, and `Relay` inside the same sidebar slot. |
| **Sidebar Cold-Start & Memory** | **Zero** analytics JS/CSS, DOM, or RPC payload ever loads in the always-open sidebar (`agentDeck.dashboard`). Closing the editor tab immediately disposes the webview, cancels any active worker, and frees all in-memory snapshots/previews. | Analytics scripts, CSS, and message handlers stay resident inside the sidebar webview for the entire VS Code session, inflating sidebar hydration and risking accidental heavy work on resize events. |
| **VS Code Native Precedent** | Standard VS Code pattern: lightweight operational views stay in the Activity Bar sidebar (Source Control, Testing, Extensions), while rich multi-column detail/inspection dashboards open as Editor `WebviewPanel`s (Git Graph, Extension Details, Performance Profiles, Claude Code Usage). | Rare in VS Code for dense analytical dashboards; Activity Bar views are meant for compact lists/cards. |

**Recommendation — Option A ("Simple Sidebar, Full-Width Editor Explorer"):**
Keep AgentDeck's Activity Bar sidebar (`agentDeck.dashboard`) laser-focused, compact, and fast, and make the **Deep Usage Explorer** its own first-class Editor `WebviewPanel` (`"AgentDeck: Usage Analytics"`) launched directly from the sidebar (and status bar / Command Palette). Because the Explorer uses responsive CSS (`@container` / flex-wrap), users who prefer a narrower side-by-side split can still drag the editor tab into a narrow split group or move it to the Secondary Side Bar natively via VS Code's built-in workbench docking — giving them full flexibility without ever complicating or bloating the core sidebar.

### 1.2 Preserving the Simple Sidebar (`agentDeck.dashboard`)

The sidebar defined in `docs/UI-DESIGN.md` (`Quotas | Live | Alerts | Relay`, pinned bottom alert strip, compact footer) remains **visually and structurally untouched**:

- **Zero analytical clutter in sidebar cards:** No stacked bar charts, no hourly/daily tables, no project heatmaps, no content breakdowns, and no pricing/currency pickers are added to `Quotas`, `Live`, `Alerts`, or `Relay`.
- **Single-responsibility split:**
  - `Quotas` answers *"How much limit/context do I have right now, when does it reset, and what is my burn pace?"*
  - `Deep Usage Explorer` answers *"Where did my tokens and API-equivalent value go over the last hour, 30 days, or year — by model, effort, session, project, and tool?"*
- **Zero startup cost for sidebar users:** Hydrating `Quotas` via `init` RPC (`docs/UI-DESIGN.md:64`) continues to read only cached snapshots (`~/.agentdeck/quotas/*.json`) and fast tail readers. Deep Analytics indices are **never** scanned during VS Code startup or sidebar focus unless the user opens the Deep Explorer (or opts into background indexing).

### 1.3 Progressive Disclosure Entry Points & Seamless Sidebar → Editor Handoff

Users step from the simple sidebar into the full-width Deep Usage Explorer through **five natural, unobtrusive entry points** that preserve context (provider + optional view tab deep-link):

```mermaid
flowchart LR
  subgraph SIMPLE["Simple Daily Surface (Unchanged Density)"]
    SB_HDR["Sidebar Top Action Bar\n(Refresh · Deep Usage · Mute · Mask · Settings)"]
    SB_CARD["Quotas Provider Card Footer\n('Limits as of 2m ago · Deep Usage →')"]
    ST_TIP["Status Bar Hover Tooltip\n('Show left · Open Dashboard · Usage Analytics')"]
    CMD["Command Palette\n'AgentDeck: Open Usage Analytics'"]
    CLI["Standalone CLI (VS Code Closed)\n'agentdeck analytics [scope] [provider]'"]
  end

  subgraph DEEP["Full-Width Deep Explorer"]
    PANEL["VS Code Editor WebviewPanel\n'AgentDeck: Usage Analytics'\n(Singleton panel, reveal-or-create)"]
    STDOUT["Structured Terminal / JSON / SVG Output"]
  end

  SB_HDR -->|"ui:openAnalytics {}"| PANEL
  SB_CARD -->|"ui:openAnalytics { provider }"| PANEL
  ST_TIP -->|"command:agentDeck.openAnalytics"| PANEL
  CMD -->|"agentDeck.openAnalytics"| PANEL
  CLI --> STDOUT
```

1. **Sidebar Top Action Bar (`view/title` or compact webview header per `docs/UI-DESIGN.md:117`):** One subtle icon button (`$(graph)` / `Analytics`, tooltip `"Open Deep Usage Analytics"`).
2. **Per-Provider Card Footer Link (`Quotas` tab):** On the existing `"Limits as of 2m ago"` footer line (`docs/UI-DESIGN.md:143`) of each provider card, append a single muted inline link `Deep Usage →` that opens the Explorer pre-selected to that exact provider (`{ provider: 'codex' }`, `{ provider: 'claude' }`, `{ provider: 'antigravity' }`, etc.). Adds **zero vertical height** to the card.
3. **Status Bar Hover Tooltip (`docs/UI-DESIGN.md:195-197`):** Add `agentDeck.openAnalytics` to the explicitly allowlisted `tooltip.isTrusted = { enabledCommands: [...] }` array and add a single footer link (`Show left instead · Open AgentDeck · Usage Analytics`). The status bar text itself stays clean and quota-focused.
4. **Command Palette:** `AgentDeck: Open Usage Analytics` (`agentDeck.openAnalytics`), plus a focused set of maintenance commands (Section 4.2).
5. **Standalone CLI:** `agentdeck analytics ...` works identically with VS Code completely closed, reading/updating the exact same `~/.agentdeck/analytics/` derived indices.

#### Handoff Mechanics, Provider Pre-Selection & Clean Lifecycle Disposal

`src/extension/analytics-panel.ts` (`AnalyticsPanel implements vscode.Disposable`) manages the singleton Editor `WebviewPanel` cleanly alongside `src/extension/dashboard.ts`:

```mermaid
sequenceDiagram
  autonumber
  participant SB as Sidebar Webview (Quotas)
  participant EXT as extension.ts + AnalyticsPanel
  participant WVP as Editor WebviewPanel ("AgentDeck: Usage Analytics")
  participant COORD as UsageAnalyticsCoordinator + Worker

  SB->>EXT: postMessage({ type: 'ui:openAnalytics', provider: 'codex', tab: 'today' })
  EXT->>EXT: executeCommand('agentDeck.openAnalytics', { provider: 'codex', tab: 'today' })
  alt Panel already exists
    EXT->>WVP: panel.reveal(panel.viewColumn, false)
    EXT->>WVP: postMessage({ type: 'analytics:navigate', provider: 'codex', tab: 'today' })
    EXT->>COORD: ensureFresh('codex') (lazy warm check; 0 JSONL body reads if unchanged)
  else Panel not open yet
    EXT->>WVP: createWebviewPanel('agentDeck.usageAnalytics', 'AgentDeck: Usage Analytics', ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: false })
    Note over EXT: Store pendingTarget = { provider: 'codex', tab: 'today' }; set panel.iconPath = media/agentdeck.svg
    WVP-->>EXT: postMessage({ type: 'analytics:ready' })
    EXT->>COORD: readCachedSnapshots() (instant, non-blocking)
    EXT->>WVP: postMessage({ type: 'analytics:init', activeProvider: 'codex', activeTab: 'today', ... })
    EXT->>COORD: refreshIncremental('codex') in worker thread -> streams analytics:progress / analytics:snapshot
  end
  Note over WVP,EXT: User switches editor tab (!panel.visible) -> pause auto-refresh timer immediately
  Note over WVP,EXT: User closes tab (Ctrl+W -> onDidDispose) -> cancel active worker, free export/conversation memory, dispose listeners, clear singleton
```

- **Singleton Reveal-or-Create with Pre-Selection:** Calling `analyticsPanel.open({ provider, tab })` never spawns duplicate tabs. If the panel is already open (even in a background editor group), it calls `panel.reveal(panel.viewColumn, false)` and sends `analytics:navigate` to switch directly to the requested provider/tab without resetting unrelated panel state. If no provider is specified (e.g., from Command Palette), it defaults to the last viewed provider or the first detected provider (`claude` → `codex` → `antigravity` → active hook provider).
- **Visibility-Aware Resource Control (`panel.onDidChangeViewState`):** Whenever `!panel.visible`, the Explorer's background refresh timer pauses immediately (matching `agentDeck.analytics.backgroundIndex = 'whenExplorerOpen'`), ensuring zero hidden CPU or disk polling.
- **Deterministic Cleanup (`panel.onDidDispose` & Extension Deactivation):** Closing the tab (`Ctrl+W`) or deactivating the extension synchronously:
  1. Cancels any active `AnalyticsWorkerClient` backfill request (`cancel(requestId)`) without corrupting the last committed atomic checkpoint.
  2. Clears all in-memory-only sensitive caches owned by the panel: `ExportPreview` handles, `ConversationViewer` buffers, and `SessionTitleReader` memory-only titles.
  3. Disposes all `onDidReceiveMessage`, `onDidChangeViewState`, and configuration listeners, and sets `this.panel = undefined`.
  4. Leaves `agentDeck.dashboard` (the sidebar) and `ActivityPanel` completely untouched.
- **Seamless Reload Persistence (`WebviewPanelSerializer`):** Registering `vscode.window.registerWebviewPanelSerializer('agentDeck.usageAnalytics', analyticsPanel)` restores an open `"AgentDeck: Usage Analytics"` tab cleanly across VS Code window reloads using only non-sensitive `vscode.getState()` UI keys (`{ provider, tab, range, sortKey }` — never raw paths, titles, or usage payloads).

### 1.4 Deep Usage Explorer Information Architecture & Layout

The Deep Usage Explorer opens as a **singleton VS Code `WebviewPanel`** in the active editor column (`viewType: 'agentDeck.usageAnalytics'`, `retainContextWhenHidden: false` with fast state restoration via `vscode.getState()` + host snapshot cache so memory is released when hidden).

#### Two-Level Navigation Model

Mirroring and cleaning up `growthjack.claude-code-usage-2.5.2/out/webview.js:3163-3177` + `out/providerNavClient.js`:

1. **Primary Bar — Provider Switcher (`role="tablist"`, `aria-label="Usage providers"`):**
   - `[ Claude Code ]` · `[ Codex ]` · `[ Antigravity ]` · `[ Copilot ]*` · `[ Cursor ]*` · `[ Kimi Code ]*` · `[ Compare ]`
   - *Progressive visibility:* Providers with detected local logs/data appear first; providers with hook-only activity (Cursor, Kimi) or quota-only data (Copilot) appear cleanly with a compact capability dot (`Activity` / `Quota`) rather than disappearing or showing fake `$0.00` token charts.
   - `Compare` appears once `>=2` providers have indexed data (matching `claude-code-usage` `ARCHITECTURE.md:192`).
   - Top-right utility strip: `Index Status Pill` (e.g., `Indexed · 2m ago` or live streaming progress bar `Indexing 412 / 1,200 files · 68%` with `Cancel` button), `Refresh` button, `Pause Auto-Refresh` toggle, `Timezone / Currency` quick pill.

2. **Secondary Bar — Contextual Analytical Views (`role="tablist"`, `aria-label="Analytics views"`):**
   Each provider dynamically exposes only the views backed by its honest `AnalyticsCapabilities` contract — **no empty placeholder tabs, no fabricated metrics**:

| View Tab | Claude Code | Codex | Antigravity | Copilot | Cursor / Kimi | Compare |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Today** (24h hourly + KPIs) | Full (Tokens, Cache, Cost, 24h) | Full (Processed/Uncached, Exact Cost, 24h) | Full (Tokens, Turns, Strict Cost, 24h) | Quota & Request Trend | Hook Turns & Active Hours | — |
| **30 Days** (daily + hourly click-drilldown) | Full + 30d sidecar drill-down | Full + 30d sidecar drill-down | Full + 30d hourly drill-down | 30d Quota History | 30d Session/Turn Trend | — |
| **All Time** (monthly → daily → hourly + Weekly Value) | Full + Weekly API-Eq Value + Streaks | Full + Weekly API-Eq Value + Streaks | Full + Pool Weekly Value | All-time Quota History | Active Days & Streaks | Side-by-Side Overview + Weekly Value + Heatmaps |
| **Sessions** (searchable/sortable tasks + subagents) | Full + Read-only Transcript Viewer | Full (Root / Subagent / Reviewer tree) | Full (Root / Subagent / Checkpoints) | Hook/MCP Sessions | Hook Sessions + Subagents | — |
| **Projects** (table + 30/90d Heatmap & Stacked Trend) | Full (Git / Folder / Flat + Matrix) | Full (Git / Folder / Flat + Matrix) | Honest `Unattributed` notice (no workspace paths in transcripts) | — | Project Basename Activity | — |
| **Insights** (Content Attribution / Structural Rules) | Calibrated Content Breakdown + Per-Tool + Skills + Opt-in Top-10 Costliest + Diagnostics | Deterministic Structural Rules + Role/Effort Ratios + Paste-Ready Constraints + Diagnostics | Role/Effort/Checkpoint Efficiency Summary | — | — | — |
| **Branches** (Git branch & workflow attribution) | Full (Branch & Workflow tables) | Omitted (unreliable in Codex logs) | Omitted | — | — | — |
| **Export** (Preview-first SVG / Markdown / CSV / JSON) | Heatmap, Share Card, CSV/JSON | Heatmap, CSV/JSON | Heatmap, CSV/JSON | CSV/JSON | Activity Heatmap, CSV/JSON | Combined Activity Heatmap (Tokens) & Split-Panel Amount Heatmap |
| **Data & Settings** (Preferences, Pricing, Privacy Inventory) | Shared Analytics Preferences + Custom Pricing + Value-Free Local Inventory + Rebuild / Clear | Same | Same | Same | Same | Same |

#### Full-Width Explorer Wireframe

```text
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ [AD] AgentDeck · Usage Analytics                                                                 │
│ [Claude Code] [Codex ●] [Antigravity] [Copilot] [Cursor] [Kimi] | [Compare]                      │
│                                      [Indexed 100% · 1m ago] [↻ Refresh] [⏸ Auto] [UTC+2 · USD] │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Today | 30 Days | All Time | Sessions | Projects | Insights | Export | Data & Settings           │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ (Optional non-blocking banner if backfill running:                                               │
│  "Indexed subtotal: 640 / 1,120 files (57% · 1.4 GiB) — views update incrementally" [Cancel])    │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐              │
│ │ API-Eq Estimate  │ │ Processed Tokens │ │ Uncached Usage   │ │ Input Cache Hit  │              │
│ │ $42.18 (est.)    │ │ 18.4M            │ │ 3.1M             │ │ 86.4%            │              │
│ │ Coverage: 98%    │ │ In 16.9M·Out 1.5M│ │ Fresh+Out · 920K │ │ Cached 14.6M     │              │
│ │ Not a bill ⓘ     │ │                  │ │ reasoning ⊆ Out  │ │ 14 tasks · 22 sub│              │
│ └──────────────────┘ └──────────────────┘ └──────────────────┘ └──────────────────┘              │
│                                                                                                  │
│ ┌─ Hourly / Daily Stacked Chart (Vanilla HTML/SVG, zero libs) ─────────────────────────────────┐ │
│ │ Metric: [● API-Eq Cost] [Processed] [Uncached] [Output] [Reasoning] [Threads]                │ │
│ │ $12 ┤                                                                                        │ │
│ │  $6 ┤        ▅         █    ▄                                                                │ │
│ │  $0 ┴──▂──▄──█──▃──▁───█──▆─█──▂───  (Horizontal keyboard-focusable scroller .ad-chart-scrl) │ │
│ │     00 02 04 06 08 10 12 14 16 18 20 22   ■ Fresh Input  ■ Cached Input  ■ Output            │ │
│ └──────────────────────────────────────────────────────────────────────────────────────────────┘ │
│                                                                                                  │
│ ┌─ Token Composition (Separate Aligned Chart) ───┐ ┌─ Models & Reasoning Effort ───────────────┐ │
│ │ Stacked: Fresh / Cached / Cache-Write / Output │ │ gpt-6.2-sol (high)    11.2M  $28.40  61%  │ │
│ │ (Click bar in 30d/All-Time → inline drilldown) │ │ gpt-6.2-sol (medium)   5.1M  $10.12  28%  │ │
│ └────────────────────────────────────────────────┘ │ gpt-6-luna (low)       2.1M   $3.66  11%  │ │
│                                                    └───────────────────────────────────────────┘ │
│ ┌─ Sortable Period / Drill-Down Table (Click row chevron → inline 24h breakdown, zero JSONL I/O)┐ │
│ │ Date       | API-Eq (Cov) | Processed | Uncached | Cached % | Output (Reas.) | Tasks |   ▾   │ │
│ │ 2026-12-01 | $42.18 (98%) | 18.4M     | 3.1M     | 86.4%    | 1.5M (920K)    | 14    |  [▾]  │ │
│ └──────────────────────────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 1.5 Vanilla ES2022 Visualization, Theming, CSP & Accessibility Contract

Consistent with `docs/UI-DESIGN.md:5` and `src/extension/dashboard.ts:85`:

- **Zero Chart Libraries:** All charts live in `media/analytics/` (`analytics.js`, `analytics-charts.js`, `analytics-export.js`, `analytics.css`) built strictly with vanilla ES2022 DOM and inline semantic SVG (`<svg viewBox="...">` for heatmaps, sparklines, and share cards; semantic CSS flex/grid stacked bar plots with Y-axis ticks and dashed gridlines for hourly/daily/monthly series, matching the responsive scroll-preserving architecture of `claude-code-usage` without `innerHTML` injection of untrusted strings — every dynamic text node uses `textContent`).
- **Strict CSP:**
  ```html
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; script-src ${cspSource}; style-src ${cspSource}; img-src ${cspSource} data:;">
  ```
  - Note: **No inline `<script>`, no `onclick="..."` attribute handlers, no `style-src 'unsafe-inline'`**. Unlike `claude-code-usage/out/webview.js` (which injects giant inline `<script>` blocks and inline `style="height:..."` + `onclick="..."`), AgentDeck's Explorer uses external `media/analytics/*.js` scripts, delegated `addEventListener`, and CSS custom properties or SVG geometric attributes (`height`, `y`) so CSP stays strictly locked down (`default-src 'none'`).
- **Semantic `--vscode-*` Theme Tokens (Dark, Light, High-Contrast):**
  - Surface background: `var(--vscode-editor-background)` (full editor tab feel, contrasting cleanly with sidebar's `--vscode-sideBar-background`).
  - Card surfaces & borders: reuse `docs/UI-DESIGN.md:98-110` (`--vscode-editorWidget-background`, `--vscode-panel-border`, `--vscode-input-background`, `--vscode-focusBorder`).
  - Chart semantic palette (WCAG AA >=4.5:1 on Dark & Light, plus distinct stroke/hatch patterns in High Contrast via `@media (forced-colors: active)` and `var(--vscode-contrastBorder)`):
    - Fresh Input: `var(--vscode-charts-blue, #3b82f6)`
    - Cache Read: `var(--vscode-charts-green, #22c55e)`
    - Cache Write (Claude 5m/1h): `var(--vscode-charts-yellow, #eab308)`
    - Output (with Reasoning indicator): `var(--vscode-charts-purple, #a855f7)`
    - Unpriced / Partial indicator: `var(--vscode-disabledForeground)` with dashed outline (`stroke-dasharray: 3 2`) — never rendered as `$0.00`.
- **Keyboard & ARIA Accessibility:**
  - Both Provider Switcher and View Tablist implement roving `tabindex`, `ArrowLeft`/`ArrowRight`/`Home`/`End` navigation (matching `media/dashboard.js:19-32`).
  - Every scrollable chart/heatmap/table container carries `tabindex="0"`, `role="region"`, and a provider+tab-qualified `aria-label` (e.g., `"Codex · Last 30 Days · Daily API-equivalent cost"`).
  - Drill-down bars and table chevrons use `<button>` with `aria-expanded` and `aria-controls`; switching chart metrics updates accessible names synchronously.
  - Scroll-deferred live patching: while the user scrolls or interacts inside a scroller, incoming background index checkpoints coalesce for `120ms` quiet / `500ms` max and preserve horizontal/vertical scroll offsets and active focus (adopting the proven UX lesson from `claude-code-usage/ARCHITECTURE.md:211-221`).

---

## 2. Extensible OOP Runtime & Shared Architecture

### 2.1 Pure Shared Domain Contracts (`src/shared/analytics.ts`)

Following `AGENTS.md` and `docs/ARCHITECTURE.md:82,102`, `src/shared/analytics.ts` contains **zero** `vscode`, `node:fs`, `node:crypto`, or `node:child_process` imports, and compiles cleanly under `tsconfig.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).

```ts
// src/shared/analytics.ts — Pure domain contracts & stateless formatting helpers

import { Provider } from './events';

export type AnalyticsTimeScope = 'today' | '7d' | '30d' | 'all';
export type AnalyticsViewTab =
  | 'today' | '30d' | 'all' | 'sessions' | 'projects'
  | 'insights' | 'branches' | 'export' | 'data';

export type ClaudePricingBackend = 'anthropic' | 'aws-bedrock-in-region';
export type PricingSource = 'custom' | 'runtime-catalog' | 'builtin' | 'fallback' | 'unpriced';
export type CoverageState = 'complete' | 'partial' | 'unknown';
export type ProjectGroupingMode = 'git' | 'folder' | 'flat';
export type DisplayCurrencyCode =
  | 'USD' | 'EUR' | 'GBP' | 'JPY' | 'CNY' | 'HKD' | 'KRW'
  | 'IDR' | 'BRL' | 'AUD' | 'CAD' | 'CHF' | 'INR' | 'SGD';

/** Declares what each provider can honestly measure — drives polymorphic UI & CLI. */
export interface AnalyticsCapabilities {
  readonly tokens: boolean;
  readonly cacheRead: boolean;
  readonly cacheWriteTtlSplit: boolean;      // Claude 5m vs 1h cache creation
  readonly reasoningTokens: boolean;         // Codex reasoning subset of output
  readonly apiEquivalentCost: boolean;
  readonly effortBreakdown: boolean;         // Codex & Antigravity effort tiers
  readonly roleBreakdown: boolean;           // root / subagent / approval-reviewer
  readonly projectsMatrix: boolean;          // 30/90d project × day heatmap & trend
  readonly hourly30dSidecar: boolean;        // Zero-I/O click-to-expand hourly drilldown
  readonly contentAttribution: boolean;      // Claude prompt/tool/thinking breakdown
  readonly structuralInsights: boolean;      // Codex zero-body efficiency rules
  readonly branchesAndWorkflows: boolean;    // Claude git branch/workflow attribution
  readonly conversationViewer: boolean;      // Read-only local transcript viewer
  readonly weeklyQuotaValue: boolean;        // Weekly API-equivalent aligned to resets
  readonly zstdCompressedLogs: boolean;      // Codex .jsonl.zst support
}

/** Provider-neutral canonical token accounting (subsets are NEVER double-counted). */
export interface TokenTotals {
  /** Fresh uncached input tokens (excludes cacheRead & cacheWrite). */
  freshInput: number;
  /** Input tokens served from prompt cache. */
  cachedInput: number;
  /** Prompt cache creation tokens (Claude; 0 for Codex/Antigravity). */
  cacheWriteInput: number;
  /** Optional Claude TTL split (subset of cacheWriteInput). */
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** Total output tokens (includes reasoningOutput when present). */
  output: number;
  /** Reasoning subset of output (Codex; <= output; NEVER added to processed). */
  reasoningOutput: number;
  /** Processed = freshInput + cachedInput + cacheWriteInput + output. */
  processed: number;
  /** Uncached usage = freshInput + cacheWriteInput + output. */
  uncached: number;
}

/** Auditable API-equivalent cost estimate (ALWAYS USD internally; never a bill). */
export interface ApiEquivalentCost {
  equivalentUsd: number;
  freshInputUsd: number;
  cachedInputUsd: number;
  cacheWriteUsd: number;
  outputUsd: number;
  pricedTokens: number;
  totalTokens: number;
  /** 0..1 fraction of totalTokens priced by exact/configured rates. */
  pricingCoverage: number;
  /** True if any model used family fallback (Claude only); false for strict Codex/AG. */
  usesFallbackRates: boolean;
}

export interface IndexCoverage {
  totalFiles: number;
  indexedFiles: number;
  failedFiles: number;
  totalBytes: number;
  indexedBytes: number;
  complete: boolean;
  periodComplete: boolean;
  hourlyComplete: boolean;
  /** Explicit quality flag counts (allowlisted enum keys, never raw error messages). */
  qualityFlags: Record<string, number>;
}

export interface IndexingProgress {
  provider: Provider;
  phase: 'scanning' | 'backfilling' | 'hourly-sidecar' | 'finalizing';
  indexedFiles: number;
  totalFiles: number;
  indexedBytes: number;
  totalBytes: number;
  percent: number;
  cancellable: boolean;
}

export interface ModelUsageRow {
  model: string;
  baseModel: string;
  effort?: string;
  totals: TokenTotals;
  cost: ApiEquivalentCost;
  priced: boolean;
  pricingSource: PricingSource;
  turns: number;
}

export interface PeriodBucketRow {
  /** 'HH' ('00'..'23'), 'YYYY-MM-DD', or 'YYYY-MM'. */
  key: string;
  label: string;
  totals: TokenTotals;
  cost: ApiEquivalentCost;
  turns: number;
  sessions: number;
  hasHourlyDetail: boolean;
  coverage: CoverageState;
}

export interface SessionAnalyticsRow {
  /** Machine-salted HMAC session key (never raw file path). */
  sessionKey: string;
  shortId: string;
  /** Memory-only redacted display title when available; omitted from disk index. */
  displayTitle?: string;
  role: 'root' | 'subagent' | 'approval-reviewer' | 'unknown';
  parentSessionKey?: string;
  projectLabel?: string; // Git repo name or workspace basename only
  startedAt: string;
  lastActiveAt: string;
  durationMs: number;
  turns: number;
  checkpoints?: number;
  subagentCalls?: number;
  models: string[];
  efforts: string[];
  totals: TokenTotals;
  cost: ApiEquivalentCost;
  cacheHitRate: number;
  qualityFlags: string[];
}

export interface ProjectMatrixPoint {
  /** Stable local HMAC handle (32 hex chars) — never a raw directory path. */
  projectHandle: string;
  projectLabel: string;
  day: string; // YYYY-MM-DD in configured timezone
  tokens: number;
  coverage: CoverageState;
}

export interface ProjectAnalyticsSummary {
  projectHandle: string;
  projectLabel: string;
  grouping: ProjectGroupingMode;
  totals: TokenTotals;
  cost: ApiEquivalentCost;
  sessions: number;
  activeDays: number;
  lastActiveDay: string;
}

export interface WeeklyEquivalentPeriod {
  periodStart: string;
  periodEnd: string;
  resetAt?: string;
  pool?: 'all' | 'gemini' | 'claude-gpt';
  usedCost: ApiEquivalentCost;
  observedUsedPercent?: number;
  /** Low/medium/high confidence total & unused cycle estimates (withheld if invalid/ambiguous). */
  estimatedTotalUsd?: number;
  estimatedUnusedUsd?: number;
  confidence: 'high' | 'medium' | 'low' | 'used-only';
  overageExcluded?: boolean;
}

export interface UsageInsight {
  id: string;
  provider: Provider;
  kind:
    | 'multi-agent-share'
    | 'effort-comparison'
    | 'post-patch-tool-intensity'
    | 'cache-context'
    | 'approval-reviewer-share'
    | 'content-tool-dominance'
    | 'cache-churn-estimate';
  severity: 'info' | 'normal' | 'strong';
  scope: AnalyticsTimeScope;
  title: string;
  observation: string;
  suggestedAction: string;
  pasteConstraint?: string;
  /** Strictly numeric / allowlisted enum evidence — zero raw prompts or paths. */
  evidence: Record<string, number | string>;
  isProxy: true;
}

export interface ContentAttributionSummary {
  windowDays: number;
  calibrated: boolean;
  totalTokens: number;
  categories: Array<{
    key: 'userPrompts' | 'assistantText' | 'assistantThinking' | 'toolCalls' | 'toolResults';
    tokens: number;
    share: number;
  }>;
  byTool: Array<{ toolName: string; tokens: number; share: number }>;
  bySkill: Array<{ skillName: string; uses: number; estimatedTokens: number }>;
}

export interface ProviderAnalyticsSnapshot {
  provider: Provider;
  status: 'ready' | 'indexing' | 'no-data' | 'unavailable' | 'error';
  capabilities: AnalyticsCapabilities;
  timeZone: string;
  asOfDay: string;
  generatedAt: string;
  dataRevision: number;
  pricingRevision: number;
  coverage: IndexCoverage;
  /** True when backfill or period migration is incomplete — UI labels totals as "Indexed subtotal". */
  indexedSubtotal: boolean;
  scopes: Record<AnalyticsTimeScope, {
    totals: TokenTotals;
    cost: ApiEquivalentCost;
    cacheHitRate: number;
    rootTasks: number;
    threads: number;
    childThreads: number;
    durationMs: number;
    models: ModelUsageRow[];
    efforts: Array<{ effort: string; totals: TokenTotals; share: number }>;
  }>;
  todayHourly: PeriodBucketRow[];
  last30DaysDaily: PeriodBucketRow[];
  /** Rolling 30-day sparse hourly map served directly to UI so day-click needs zero JSONL I/O. */
  last30DaysHourlyByDay: Record<string, PeriodBucketRow[]>;
  allTimeMonthly: PeriodBucketRow[];
  weeklyValue: WeeklyEquivalentPeriod[];
  sessions: SessionAnalyticsRow[];
  projects: ProjectAnalyticsSummary[];
  projectMatrix?: {
    asOfDay: string;
    days: string[]; // 90 civil days
    points: ProjectMatrixPoint[];
    coverage: CoverageState;
  };
  insights: UsageInsight[];
  contentAttribution?: ContentAttributionSummary;
  branches?: Array<{ branch: string; totals: TokenTotals; cost: ApiEquivalentCost; sessions: number }>;
  /** Factual activity stats (pure projection, zero persistent achievement ledger). */
  activityStats: {
    activeDays: number;
    currentStreakDays: number;
    longestStreakDays: number;
    rollingSevenDayPeakTokens: number;
    rollingSevenDayPeakWindow?: { startDay: string; endDay: string };
  };
  errorCode?: string;
}

/** Honest side-by-side comparison — NEVER sums costs or quotas across providers. */
export interface CompareAnalyticsSnapshot {
  timeZone: string;
  asOfDay: string;
  generatedAt: string;
  providers: Provider[];
  /** Per-provider summaries side by side. */
  cards: Partial<Record<Provider, {
    todayTokens: number;
    todayCost: ApiEquivalentCost;
    last30DaysTokens: number;
    last30DaysCost: ApiEquivalentCost;
    allTimeTokens: number;
    allTimeCost: ApiEquivalentCost;
    cacheHitRate: number;
    indexedSubtotal: boolean;
  }>>;
  /** Aligned daily rows for the last 366 civil days (separate provider columns). */
  dailyAligned: Array<{
    day: string;
    byProvider: Partial<Record<Provider, {
      processedTokens: number;
      cost?: ApiEquivalentCost;
      coverage: CoverageState;
    }>>;
  }>;
  /** Separate weekly value timelines per provider (never merged). */
  weeklyByProvider: Partial<Record<Provider, WeeklyEquivalentPeriod[]>>;
}

export interface AnalyticsPreferences {
  timeZone: string; // '' = system default IANA zone
  displayCurrency: DisplayCurrencyCode;
  costDecimals: number; // 0..4
  compactNumbers: boolean;
  claudePricingBackend: ClaudePricingBackend;
  projectGrouping: ProjectGroupingMode;
  enableContentAnalysis: boolean;
  calibrateContentFigures: boolean;
  showUsageDiagnostics: boolean;       // Elapsed-hour output & day-over-day change (default false)
  showWeeklyEquivalentValue: boolean;  // Default true
  autoRefreshExplorer: boolean;        // Default true
  customModelPricingJson: string;      // Bounded <= 16 KiB JSON map
}

export interface LocalDataInventoryEntry {
  id: string;
  category: string;
  locationClass: 'agentdeck-analytics' | 'agentdeck-quotas' | 'agentdeck-sessions' | 'webview-ui-state';
  schemaVersion: string;
  approxBytes: number;
  itemCount: number;
  oldestAt: string | null;
  newestAt: string | null;
  networkBehavior: 'none' | 'manual-pricing-only';
  clearAction: 'rebuild-provider' | 'clear-analytics' | 'clear-pricing-cache' | 'clear-all-analytics';
}
```

> **Type-safety note:** Every optional property obeys `exactOptionalPropertyTypes: true` (omitted rather than assigned `undefined`), and pure math helpers (`computeTokenTotals`, `cacheHitRate`, `formatCurrencyEstimate`, `projectHeatmapGrid`, `projectStackedTrend`) live in `src/shared/analytics.ts` so both CLI formatters and `media/analytics/` share identical semantics.

---

### 2.2 OOP Runtime Class Hierarchy (`src/runtime/analytics/`)

Following `AGENTS.md` ("Build extensible, reusable OOP architecture") and `src/runtime/hooks/` (`HookProviderAdapter` → `JsonHookAdapter` → `GroupedJsonHookAdapter` + `HookProviderRegistry` + `HookDispatcher`), the analytics runtime keeps inheritance **shallow (`<= 2` levels)** and uses **composition + constructor dependency injection**:

```mermaid
classDiagram
  class UsageAnalyticsCollector {
    <<abstract>>
    +readonly provider: Provider
    +readonly capabilities: AnalyticsCapabilities
    +collect(request: CollectRequest): Promise~ProviderAnalyticsSnapshot~
    +probeAvailability(): Promise~boolean~
    +rebuild(home, timeZone): Promise~void~
    +clear(home): Promise~void~
    +inventory(home): Promise~LocalDataInventoryEntry[]~
    #loadIndex(path): Promise~TIndex~
    #saveIndexAtomic(path, index): Promise~void~
    #withIndexLock(path, fn): Promise~T~
  }

  class IncrementalLogAnalyticsCollector~TIndex, TFileAgg~ {
    <<abstract>>
    #scanManifest(salt): Promise~LogManifest~
    #diffManifest(prev, next): ManifestDiff
    #parseFileSlice(entry, offset, state): Promise~ParsedSlice~
    #projectSnapshot(index, ctx): ProviderAnalyticsSnapshot
    #pruneRollingHourlySidecar(index, asOfDay): void
  }

  class HookActivityAnalyticsCollector {
    <<abstract>>
    #collectFromSessionStore(home, provider): ProviderAnalyticsSnapshot
  }

  class ClaudeAnalyticsCollector
  class CodexAnalyticsCollector
  class AntigravityAnalyticsCollector
  class CopilotAnalyticsCollector
  class CursorAnalyticsCollector
  class KimiAnalyticsCollector

  UsageAnalyticsCollector <|-- IncrementalLogAnalyticsCollector
  UsageAnalyticsCollector <|-- HookActivityAnalyticsCollector
  UsageAnalyticsCollector <|-- CopilotAnalyticsCollector
  IncrementalLogAnalyticsCollector <|-- ClaudeAnalyticsCollector
  IncrementalLogAnalyticsCollector <|-- CodexAnalyticsCollector
  IncrementalLogAnalyticsCollector <|-- AntigravityAnalyticsCollector
  HookActivityAnalyticsCollector <|-- CursorAnalyticsCollector
  HookActivityAnalyticsCollector <|-- KimiAnalyticsCollector

  class UsageAnalyticsRegistry {
    -collectors: Map~Provider, UsageAnalyticsCollector~
    +register(collector): this
    +get(provider): UsageAnalyticsCollector
    +list(): readonly UsageAnalyticsCollector[]
  }

  class UsageAnalyticsCoordinator {
    -registry: UsageAnalyticsRegistry
    -pricing: PricingCatalog
    -insights: UsageInsightEngine
    -exporter: SvgArtifactExporter
    -workerPool: AnalyticsWorkerClient
    +getProviderSnapshot(provider, opts): Promise~ProviderAnalyticsSnapshot~
    +getCompareSnapshot(opts): Promise~CompareAnalyticsSnapshot~
    +getDailyDrilldown(provider, monthKey): Promise~PeriodBucketRow[]~
    +readConversation(provider, sessionKey): Promise~ReadOnlyConversation~
    +previewExport(spec): Promise~ExportPreview~
    +commitExport(previewId, targetPath): Promise~ExportReceipt~
    +getInventory(): Promise~LocalDataInventoryEntry[]~
    +rebuildProvider(provider): Promise~void~
    +clearDerivedData(scope): Promise~void~
  }

  UsageAnalyticsCoordinator --> UsageAnalyticsRegistry
  UsageAnalyticsCoordinator --> PricingCatalog
  UsageAnalyticsCoordinator --> UsageInsightEngine
  UsageAnalyticsCoordinator --> SvgArtifactExporter
```

#### Concrete Responsibilities per Module (`src/runtime/analytics/`)

| Module | Class / Helper | Responsibility |
| :--- | :--- | :--- |
| `collector.ts` | `UsageAnalyticsCollector`, `IncrementalLogAnalyticsCollector`, `HookActivityAnalyticsCollector` | Shallow template-method bases (max depth 2). Encapsulates file locks (`locks.ts`), atomic index writes (`files.ts`), HMAC salt loading, generation/cancellation checks, manifest diffing (`unchanged`/`appended`/`truncated`/`replaced`/`moved`/`added`/`removed`), bounded byte/file-pass budgets, and rolling 30-day hourly sidecar pruning. |
| `claude.ts` | `ClaudeAnalyticsCollector extends IncrementalLogAnalyticsCollector` | Indexes `$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` incrementally by byte offset, performs cross-file canonical response deduplication (`message.id` + `requestId`, keeping max usage vector — never inflating like `stats-cache`), splits 5m/1h cache-creation TTL, tracks git branch/workflow/project grouping, and lazily feeds Claude calibrated content attribution when `enableContentAnalysis` is on. |
| `codex.ts` | `CodexAnalyticsCollector extends IncrementalLogAnalyticsCollector` | Indexes `$CODEX_HOME/sessions/**/*.{jsonl,jsonl.zst}` and `archived_sessions/**/*.{jsonl,jsonl.zst}`, uses exact `last_token_usage` with signature replay suppression + per-lineage cumulative high-water fallback, preserves subagent `ordinal: 0` `session_meta`, resolves memory-only thread titles via `$CODEX_HOME/session_index.jsonl`, maintains rolling 30-day sparse hourly sidecar + weekly quota observations. Feature-detects native Node Zstd (`>=22.15`) cleanly. |
| `antigravity.ts` | `AntigravityAnalyticsCollector extends IncrementalLogAnalyticsCollector` | Indexes `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` and `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` (rejecting symlinks escaping root), deduplicates by `step_index` (last-wins), parses model effort/tiered suffixes (`-xhigh`, `-tiered`), maintains UTC hour buckets (spilling to UTC day if >720 distinct hours/file), aligns weekly value to `gemini` vs `claude-gpt` pools while excluding saturated AI-Credits overage. |
| `copilot.ts` | `CopilotAnalyticsCollector extends UsageAnalyticsCollector` | Clean capability degradation (`tokens: false`, `apiEquivalentCost: false`, `weeklyQuotaValue: false`): projects historical GitHub Copilot Premium quota samples from `~/.agentdeck/quotas/history/copilot-*.jsonl` plus hook/MCP relay session counts from `~/.agentdeck/sessions/` & `~/.fleet/jobs/`. |
| `hook-activity.ts` | `CursorAnalyticsCollector`, `KimiAnalyticsCollector` (`extends HookActivityAnalyticsCollector`) | Clean capability degradation for providers without local token logs: projects daily/monthly turn counts, session counts, nested subagents, active-day streaks, and project basenames from `~/.agentdeck/sessions/` & `events/` without ever fabricating tokens or costs. |
| `registry.ts` | `UsageAnalyticsRegistry`, `createDefaultAnalyticsRegistry()` | Mirrors `src/runtime/hooks/registry.ts`. Adding a 7th provider requires registering one subclass here — zero edits to `UsageAnalyticsCoordinator`, `cli.ts`, or `AnalyticsPanel`. |
| `pricing.ts` | `PricingCatalog` | Encapsulates versioned built-in tables (Anthropic direct, AWS Bedrock in-region, OpenAI/Codex, Google/Gemini, Moonshot/Kimi), validates `customModelPricing` JSON (supports `0`/`"ignore"` and prefix wildcards, rejects prototype-pollution keys), executes single-flight manual LiteLLM HTTPS refresh (capped at `16 MiB`, `16,384` entries, `15s` absolute timeout) cached to `~/.agentdeck/analytics/pricing-cache.json`, and exposes separate `resolveStrict(model)` (for Codex/Antigravity/Weekly Value — unknown stays unpriced) vs `resolveEstimated(model, backend)` (for Claude main cost). |
| `insights.ts` | `UsageInsightEngine` | Composes provider-scoped deterministic rule packs (`CodexStructuralRules`, `ClaudeContentAttributionRules`, `ElapsedThroughputDiagnostics`). Strictly numeric/structural inputs for Codex; bounded in-memory analysis window for Claude. |
| `exporter.ts` | `SvgArtifactExporter` | Generates pure local SVG (30d/90d/1y Activity Heatmap in Token or split-panel API-Equivalent mode, Share Card), Markdown snippet, JSON, and CSV from materialized snapshots only. Holds one in-memory opaque `previewId` bound to `(dataRevision, pricingRevision, timeZone, currency, specHash)`; verifies destination bytes via read-back after `writeAtomically`. |
| `worker.ts` & `worker-client.ts` | `AnalyticsWorkerClient` | Offloads heavy backfill & incremental JSONL/Zstd passes to `node:worker_threads` (`dist/runtime/analytics/worker.js`, automatically packaged by `install.ts#readScripts('dist/runtime')`!), streams `IndexingProgress` every `250ms`, checkpoints every `10s` / `256` passes, supports instant cancellation, and falls back seamlessly to in-process execution in single-threaded CLI tests. |
| `coordinator.ts` | `UsageAnalyticsCoordinator` | Top-level stateful facade with constructor DI (`registry`, `pricing`, `insights`, `exporter`, `home`, `clock`). Enforces single-flight per provider, revision/generation fences (preventing stale A→B→A source switches from overwriting fresh data), and composes `CompareAnalyticsSnapshot` without ever scanning logs twice. |

---

### 2.3 Shared Data-Source Strategy ("One Provider Reader per Data Source")

`docs/ARCHITECTURE.md:84` establishes a hard invariant:

> **One provider reader per data source:** One Codex rollout reader feeds quotas, context (up to 10 recent sessions), chat titles, and forked-rollout subagents; one Antigravity reader feeds `agy` hub quotas, transcript context, chat titles, and `AgyFeed` subagents.

Without a unified source layer, adding Deep Usage Analytics would introduce a *second* Codex rollout walker, a *second* Claude JSONL walker, and a *second* Antigravity transcript walker — duplicating file discovery, symlink guards, Windows path handling, and JSONL parsing logic.

#### Solution: Unified `src/runtime/sources/` Layer with Two Access Tiers

Extract the provider-specific raw file discovery and line parsers into three cohesive source modules under `src/runtime/sources/`, consumed by **Quotas**, **Live Titles / Subagents**, AND **Deep Analytics**:

```mermaid
flowchart TD
  subgraph DISK["Provider-Owned Read-Only Logs"]
    D_CX["$CODEX_HOME/{sessions,archived_sessions}/**/*.{jsonl,jsonl.zst}\n+ session_index.jsonl"]
    D_CC["$CLAUDE_CONFIG_DIR/projects/**/*.jsonl"]
    D_AG["~/.gemini/antigravity{,-cli}/brain/*/.system_generated/logs/transcript.jsonl"]
  end

  subgraph SRC["Canonical Source Readers (src/runtime/sources/) — ONE per provider"]
    S_CX["CodexRolloutSource\n· Manifest & symlink/Zstd guards\n· Canonical line parser (session_meta ordinal:0,\n  turn_context, token_count, rate_limits, user_message)\n· Hot-path tail/head API\n· Incremental byte-offset stream API"]
    S_CC["ClaudeTranscriptSource\n· Project dir walker & manifest\n· Canonical line parser (usage + 5m/1h TTL,\n  messageId/requestId dedupe key, cwd/branch, user prompt)\n· Hot-path head/tail API\n· Incremental byte-offset stream API"]
    S_AG["AntigravityTranscriptSource\n· Brain dir walker & root-escape guard\n· Canonical line parser (step_index, tokens,\n  model/effort, USER_INPUT, SYSTEM_MESSAGE, tool_calls)\n· Hot-path recent-conv API\n· Incremental byte-offset stream API"]
  end

  subgraph CONSUMERS["Downstream Consumers (Zero Duplicate Parsers)"]
    C_Q["Quotas & Context\n(Milestone B: tail-only fast path,\n<50ms, 16 recent files)"]
    C_L["Live Titles & Forked Subagents\n(Milestone D: head-only title +\nmemory-only session_index cache)"]
    C_A["Deep Usage Analytics\n(Milestone H: worker-thread full\nincremental byte-offset cursor)"]
  end

  D_CX --> S_CX
  D_CC --> S_CC
  D_AG --> S_AG

  S_CX --> C_Q & C_L & C_A
  S_CC --> C_Q & C_L & C_A
  S_AG --> C_Q & C_L & C_A
```

#### Concrete Mechanics of Sharing Without Coupling Latency

1. **Codex (`src/runtime/sources/codex-source.ts`):**
   - Evolves existing `src/runtime/rollouts.ts` (`listCodexRollouts`) and `src/runtime/codex.ts` (`parseQuotaLine`, `readTail`) + `src/runtime/session-titles.ts` (`codexPrompt`).
   - **Hot Tier (`readRecentTailSnapshots`, `readTitleHead`):** Used by `CodexQuotaCollector` (Milestone B) and `SessionTitleReader` (Milestone A/D). Scans at most `7` populated day folders / `16` newest files using the progressive `256KB → 1MB → 8MB` tail read (`src/runtime/codex.ts:57`) and never waits on a historical index lock.
   - **Analytics Tier (`scanManifest`, `streamByteRange`):** Used by `CodexAnalyticsCollector` inside the worker thread. Uses the **exact same** `parseCodexRecord()` function to emit `rate_limits`, `last_token_usage`, `total_token_usage`, `turn_context` (`model`, `effort`), `session_meta` (preserving `ordinal: 0` subagent identity!), and structural event flags (`patchCalls`, `toolCalls`, `compactCount`).
   - **Opportunistic Fast Sharing:** Whenever `CodexAnalyticsCollector` finishes a pass, any newly observed `rate_limits` weekly snapshots are forwarded to AgentDeck's shared `~/.agentdeck/quotas/history/` store (using the same 60s/cluster dedupe) so Weekly Value and Quota Pace share one single observation history!
2. **Claude Code (`src/runtime/sources/claude-source.ts`):**
   - Evolves `src/runtime/session-titles.ts` (`claudeFiles`, `claudePrompt`) and complements passive `claude-statusline.ts` (`src/runtime/claude-quotas.ts`).
   - One manifest walker discovers `$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` (respecting `CLAUDE_CONFIG_DIR` and `~/.config/claude` XDG fallback on Linux), tagging flat `agent-*.jsonl` files appropriately.
   - `parseClaudeRecord()` is shared by Live Titles (head-only user prompt extraction) and `ClaudeAnalyticsCollector` (incremental tail scan extracting compact usage records + optional content-analysis counters).
3. **Antigravity (`src/runtime/sources/antigravity-source.ts`):**
   - Unifies Milestone B's Antigravity context/10-conversation reader, Milestone D's `AgyFeed` subagent reader (`USER_INPUT` vs `SYSTEM_MESSAGE`), and Milestone H's `AntigravityAnalyticsCollector` on one single `transcript.jsonl` parser (`step_index` last-wins, `input_tokens` = fresh + `cache_read_tokens` = cached, `output_tokens`, `parseAntigravityModelEffort`).
   - Shares the `agy` quota snapshot already collected by `AntigravityQuotaCollector` (Milestone B) via `~/.agentdeck/quotas/antigravity-*.json` — Analytics **never** invokes a duplicate `agy -p /usage` subprocess!

---

## 3. Persistence, Performance & Standalone Runtime Design

### 3.1 On-Disk Layout (`~/.agentdeck/analytics/`)

Extends `docs/ARCHITECTURE.md` Section 4 cleanly under `AGENTDECK_HOME` (`~/.agentdeck/`), keeping all derived analytics isolated in one clear subtree so `agentdeck analytics clear` or user inspection is effortless:

```text
~/.agentdeck/                                            # AGENTDECK_HOME (0700 on POSIX)
├── .tmp/                                                # Existing same-volume staging dir (files.ts)
├── quotas/
│   └── history/{provider}-{accountId}.jsonl             # Shared by Quota Pace (Milestone B) & Weekly Value (Milestone H)
└── analytics/                                           # [NEW] 100% rebuildable derived state; ZERO raw logs/prompts/credentials
    ├── salt.key                                         # 32-byte machine-local random hex salt (0600) for HMAC file/project keys
    ├── preferences.json                                 # Shared AnalyticsPreferences (CLI + VS Code synced, like alerts.json)
    ├── pricing-cache.json                               # Optional manual LiteLLM catalog cache + fetchedAt + entryCount
    ├── claude-{homeHash}-{tzHash}.index.json            # Schema-1 incremental per-file aggregates + rolling 30d hourly map
    ├── claude-{homeHash}-{tzHash}.index.lock/           # Directory mutex via src/runtime/locks.ts
    ├── codex-{homeHash}-{tzHash}.index.json             # Schema-1 incremental per-file aggregates + lineage high-water + period slices
    ├── codex-{homeHash}-{tzHash}.hourly30d.json         # Bounded rolling 30-day sparse hourly sidecar (evicts day 31 automatically)
    ├── codex-{homeHash}-{tzHash}.index.lock/            # Directory mutex via src/runtime/locks.ts
    ├── antigravity-{homeHash}-{tzHash}.index.json       # Schema-1 incremental per-file aggregates + UTC hour/day buckets
    └── antigravity-{homeHash}-{tzHash}.index.lock/      # Directory mutex via src/runtime/locks.ts
```

#### Schema & Privacy Invariants

Every persisted file under `~/.agentdeck/analytics/` obeys strict invariants verified by automated tests:

1. **Zero Raw PII / Content / Credentials on Disk:**
   - **Never persisted:** raw prompts, assistant responses, thinking bodies, tool arguments, shell commands, full file paths (`fsPath`), repository remote URLs, thread titles, email addresses, OAuth access/refresh tokens, or session cookies.
   - **File & Session Identity:** `HMAC-SHA256(salt.key, canonicalPath)` (for Codex `.jsonl.zst`, strip `.zst` before hashing so compressing/archiving a rollout reconciles cleanly without double-counting).
   - **Project Identity:** Stored only as `projectHandle` (`HMAC-SHA256(salt.key, 'project-v1|' + provider + '|' + resolvedRepoRoot).slice(0, 32)`) + sanitized `projectLabel` (Git repo name or directory basename only — matching `docs/ARCHITECTURE.md:114,258`).
   - **Thread Titles:** Resolved purely in memory (via `SessionTitleReader` / `$CODEX_HOME/session_index.jsonl` with path/email/secret redaction) and discarded on panel close or CLI exit.
2. **Atomic Durability & Multi-Process Safety:**
   - All writes go through `src/runtime/files.ts#writeAtomically()` (exclusive temp file + `fsync` + `renameWithRetry` on Windows `EPERM`/`EACCES`/`EBUSY`), staging temp files in `dirname(path)` (same mount, preventing cross-drive `EXDEV` on Windows).
   - All index mutations run inside `src/runtime/locks.ts#withFileLock()`, throwing `LockBusyError` cleanly on contention and auto-reclaiming locks from dead PIDs.
   - Corrupt, truncated, or future-schema index files fail closed: the collector reports an explicit recovery event, isolates no untrusted data into totals, and rebuilds cleanly from read-only source logs.
3. **Timezone Migration Without Full Rescan:**
   - Because Antigravity stores UTC hour buckets (`YYYY-MM-DDTHH`) inside its index, switching `preferences.timeZone` re-projects instantaneously with **zero** JSONL re-reads.
   - For Codex/Claude, when switching to a new `tzHash` without an existing target index, the collector reuses verified all-time totals read-only while running a targeted bounded period-bucket re-projection pass.
4. **Rolling 30-Day Hourly Sidecar (`codex-*.hourly30d.json`):**
   - Stores sparse `{ [dayISO]: { [hourHH]: { totals, byModel } } }` strictly for the rolling last 30 civil days.
   - Automatically evicts day 31 on every update and is served directly in the Explorer snapshot (`last30DaysHourlyByDay`), guaranteeing that clicking any date in the Last 30 Days view expands its 24-hour chart and table with **zero disk I/O**.

### 3.2 Performance Budgets, Worker-Thread Execution & Lazy Strategy

| Operational Mode | Execution Context | File-Pass / Byte Budget | Startup / UX Impact |
| :--- | :--- | :--- | :--- |
| **VS Code Startup & Sidebar (`Quotas`/`Live`/`Alerts`/`Relay`)** | Main Extension Host | **0 bytes / 0 files** (Analytics completely dormant!) | **0ms overhead** on VS Code startup and sidebar hydration. |
| **First-Time Explorer Open / Cold Backfill** | `node:worker_threads` (`worker.js`) | Streaming ceiling: `16,384` file passes / `64 GiB` (I/O cap, NOT RAM allocation — streamed in `64 KiB` chunks; checkpoints every `10s` or `256` passes). | Renders cached/first checkpoint immediately as **"Indexed subtotal"** with live `250ms`-coalesced progress bar & `Cancel` button. Extension Host UI thread stays 100% responsive. |
| **Manual Refresh (Explorer or CLI `--refresh`)** | `node:worker_threads` | `512` file passes / `2 GiB` per pass. | Appended files read only `[prevByteOffset, size)`. |
| **Warm Unchanged Refresh** | `node:worker_threads` | **0 JSONL body bytes read** (`lstat` metadata check on `dev`/`ino`/`size`/`mtimeMs`, plus `<=18` header bytes for `.jsonl.zst`). | `<40ms` warm refresh even on 5,000+ historical files. |
| **Explorer Open Auto-Refresh** | `node:worker_threads` (paused when panel hidden or `autoRefreshExplorer: false`) | `64` file passes / `128 MiB` per background tick (debounced `30s` after log activity). | Bounded CPU; never starves active coding agents or VS Code language servers. |

#### Native Compressed Codex Logs (`.jsonl.zst`) Without npm Dependencies

- `package.json:13` targets `"node": ">=20"`. Node.js added native `zlib.zstdDecompress` in `v22.15.0` / `v23.8.0`.
- `CodexRolloutSource` feature-detects native Zstd (`typeof zlib.createZstdDecompress === 'function'`).
- On Node `>=22.15`: inspects the 18-byte Zstd frame header (`O_NOFOLLOW` + regular-file check, single explicit-size frame, no dictionary, hard caps: `2 GiB` compressed / `4 GiB` decoded / `64 MiB` window) and streams decompression directly in the worker thread without writing decompressed plaintext copies to disk.
- On Node `20.x–22.14`: skips `.jsonl.zst` files cleanly without crashing, retains all verified `.jsonl` totals, flags `zstd-unsupported-runtime` in `coverage.qualityFlags`, and displays an informative notice (`"Compressed .jsonl.zst Codex archives require Node.js 22.15+ to index"`). Plain `.jsonl` always wins over same-basename `.jsonl.zst`.

### 3.3 Standalone Runtime Compatibility & Windows Native Discipline

- **100% Usable With VS Code Closed:**
  - Every analytics class lives in `src/runtime/analytics/` and `src/shared/analytics.ts` (zero `vscode` imports).
  - Running `node ~/.agentdeck/launcher.cjs analytics ...` (or `agentdeck analytics ...`) uses the exact same `UsageAnalyticsCoordinator`, `PricingCatalog`, `~/.agentdeck/analytics/` indices, and `preferences.json` as the VS Code Explorer!
  - Because `src/runtime/install.ts:96-107` (`readScripts('dist/runtime')`) recursively bundles every `.js` file under `dist/runtime/` into `~/.agentdeck/runtime/releases/{sha256}/`, `dist/runtime/analytics/worker.js` is automatically staged and version-pinned behind `launcher.cjs` on VSIX upgrade.
- **Windows NTFS & Security Hygiene:**
  - Honor `AGENTDECK_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `CURSOR_HOME`, `KIMI_CODE_HOME`, and add `ANTIGRAVITY_BRAIN_DIR` (optional env override in `src/runtime/paths.ts`, defaulting to `[~/.gemini/antigravity/brain, ~/.gemini/antigravity-cli/brain]`).
  - Handle spaces in user paths (`C:\Users\Jane Doe\...`) and case-insensitive Windows drive letters when normalizing `homeHash` (`process.platform === 'win32' ? resolved.toLowerCase() : resolved`).
  - Reject symlinks/reparse points escaping allowlisted log roots (`lstat` + `realpath` root containment check).
  - Warn in Diagnostics if `AGENTDECK_HOME` resolves outside `USERPROFILE` on Windows (consistent with `docs/ARCHITECTURE.md:260`).
  - **Coexistence Diagnostics for `growthjack.claude-code-usage`:**
    - Extend Milestone F's legacy/coexisting extension detector (`docs/ACCEPTANCE.md:90`) to check `vscode.extensions.getExtension('growthjack.claude-code-usage')` (and defensive `packageJSON.name === 'claude-code-usage'` scan).
    - When detected alongside AgentDeck, surface a clear non-blocking **Diagnostics** notice explaining three concrete risks:
      1. *Duplicate status bar items & disk I/O:* Both extensions scan `~/.claude/projects`, `~/.codex/sessions`, and `~/.gemini/antigravity*/brain`.
      2. *OAuth token write-back conflict:* `growthjack.claude-code-usage` refreshes and writes back Claude's OAuth credentials on expiry (`LOCAL-DATA.md:119-127`), which can race with AgentDeck's Milestone C multi-account vault swaps (AgentDeck keeps Claude credentials strictly read-only during quota reads).
      3. *Recommended action:* Disable `growthjack.claude-code-usage` once AgentDeck's Deep Usage Explorer meets your workflow, or turn off its status bar / quota polling to prevent duplicate polls.

---

## 4. Typed RPC, Commands, Settings & CLI Surface

### 4.1 Scoped Webview ↔ Extension RPC (`src/shared/rpc.ts`)

To protect the sidebar's fast, lightweight hydration (`docs/UI-DESIGN.md:64`), `src/shared/rpc.ts` defines **two distinct discriminated unions**:

1. **Minimal Addition to Sidebar RPC (`WebviewToExtension`):**
   Add only **one** message variant to the sidebar protocol from `docs/UI-DESIGN.md:72-90`:
   ```ts
   | { type: 'ui:openAnalytics'; provider?: Provider; tab?: AnalyticsViewTab }
   ```
   *(Sidebar `ExtensionToWebview` needs **zero** additions!)*

2. **Dedicated Deep Usage Explorer RPC (`AnalyticsExtensionToWebview` / `AnalyticsWebviewToExtension`):**
   Consumed exclusively by `src/extension/analytics-panel.ts` ↔ `media/analytics/analytics.js`:

   **Extension → Explorer (`AnalyticsExtensionToWebview`):**
   | `type` | Payload | Purpose |
   | :--- | :--- | :--- |
   | `analytics:init` | `{ availableProviders, activeProvider, activeTab, preferences, snapshots, compare?, pricingMeta, lastUpdatedAt }` | Hydrates Explorer immediately from cached indices/snapshots (non-blocking). |
   | `analytics:navigate` | `{ provider?: Provider \| 'compare', tab?: AnalyticsViewTab }` | Switches provider/tab in an already-open Explorer panel when triggered from sidebar card, tooltip, or command. |
   | `analytics:snapshot` | `{ provider, snapshot: ProviderAnalyticsSnapshot }` | Delivers updated provider snapshot after incremental refresh or backfill checkpoint. |
   | `analytics:progress` | `{ progress: IndexingProgress }` | Live `250ms`-coalesced progress annotation during cold/partial backfill. |
   | `analytics:compare` | `{ compare: CompareAnalyticsSnapshot }` | Updated side-by-side comparison snapshot. |
   | `analytics:monthDaily` | `{ provider, monthKey, rows: PeriodBucketRow[] }` | On-demand monthly → daily drill-down for historical months outside the 30-day window. |
   | `analytics:conversation` | `{ provider, sessionKey, turns: ReadOnlyConversationTurn[], truncated: boolean }` | Read-only local transcript view (memory-only, never persisted). |
   | `analytics:exportPreview` | `{ previewId, svg, markdown, bytes, warnings: string[] }` | Immutable accepted preview artifact for local SVG/Markdown export. |
   | `analytics:inventory` | `{ entries: LocalDataInventoryEntry[], sourceExclusions: string[] }` | Value-free local-data & privacy inventory table. |
   | `analytics:preferences` | `{ preferences: AnalyticsPreferences, pricingMeta }` | Confirmed save of shared `~/.agentdeck/analytics/preferences.json`. |
   | `analytics:feedback` | `{ scope, level: 'info' \| 'warn' \| 'error', message }` | Non-blocking inline feedback (always re-enables buttons on error). |

   **Explorer → Extension (`AnalyticsWebviewToExtension`):**
   | `type` | Payload | Purpose |
   | :--- | :--- | :--- |
   | `analytics:ready` | `{ restoredProvider?, restoredTab? }` | Webview mounted; triggers immediate cache hydration + lazy index check. |
   | `analytics:selectProvider` | `{ provider: Provider \| 'compare' }` | Switches active provider; lazily triggers that provider's incremental check if stale. |
   | `analytics:selectTab` | `{ tab: AnalyticsViewTab }` | Switches analytical view tab (e.g., loads inventory when opening `data`). |
   | `analytics:refresh` | `{ provider?: Provider }` | Foreground incremental refresh (re-enables button on resolve/error). |
   | `analytics:cancelIndexing` | `{ provider: Provider }` | Cancels active worker backfill cleanly without losing prior verified checkpoint. |
   | `analytics:loadMonthDaily` | `{ provider, monthKey }` | Requests per-day rows for an older month in All Time view. |
   | `analytics:openConversation` | `{ provider, sessionKey }` | Requests read-only transcript viewer for one session (when supported). |
   | `analytics:patchPreferences` | `{ patch: Partial<AnalyticsPreferences> }` | Persists preference change to `~/.agentdeck/analytics/preferences.json` and re-projects views. |
   | `analytics:refreshPricing` | `{}` | Single-flight manual LiteLLM pricing catalog refresh (network call ONLY on explicit click). |
   | `analytics:previewExport` | `{ spec: ExportSpec }` | Builds immutable SVG/Markdown preview from materialized aggregates only (zero log scans, zero network). |
   | `analytics:saveExport` | `{ previewId, format: 'svg' \| 'markdown' \| 'json' \| 'csv' }` | Opens VS Code Save dialog (or clipboard copy for Markdown), verifies `previewId` freshness, writes atomically + verifies bytes. |
   | `analytics:dataAction` | `{ action: 'rebuild-provider' \| 'clear-analytics' \| 'clear-pricing-cache' \| 'clear-all-analytics', provider? }` | Runs modal-confirmed derived-data maintenance without touching source logs. |

### 4.2 Minimal VS Code Commands & Settings (Zero Bloat)

Compare `growthjack.claude-code-usage-2.5.2/package.json:89-190` (**20** Command Palette entries) with AgentDeck's clean surface:

#### VS Code Commands (5 Total Additions)
| Command ID | Title | Purpose |
| :--- | :--- | :--- |
| `agentDeck.openAnalytics` | `AgentDeck: Open Usage Analytics` | Opens/focuses `"AgentDeck: Usage Analytics"` Editor `WebviewPanel` (accepts optional `{ provider, tab }` arg for internal links & tooltip). |
| `agentDeck.analytics.rebuildIndex` | `AgentDeck: Rebuild Usage Analytics Index…` | Quick-pick provider (`Codex`, `Claude Code`, `Antigravity`, `All`) and rebuild derived index from read-only logs. |
| `agentDeck.analytics.exportHeatmap` | `AgentDeck: Export Usage Heatmap (SVG)…` | Opens Explorer directly on the `Export` tab with Heatmap presentation selected (preview-first). |
| `agentDeck.analytics.refreshPricing` | `AgentDeck: Refresh Token Pricing Catalog` | Explicit manual LiteLLM pricing refresh (zero background network calls). |
| `agentDeck.analytics.clearDerivedData` | `AgentDeck: Clear Derived Usage Analytics…` | Lists exact targets under `~/.agentdeck/analytics/` and clears after modal confirmation (never deletes source logs). |

#### VS Code Settings (`package.json#contributes.configuration`) — Only 3 New Keys!
Just like `alerts.json` holds notification preferences (`docs/ARCHITECTURE.md:250`) so CLI and VS Code stay in sync, all **12 analytical display/pricing preferences** (`timeZone`, `displayCurrency`, `costDecimals`, `compactNumbers`, `claudePricingBackend`, `projectGrouping`, `enableContentAnalysis`, `calibrateContentFigures`, `showUsageDiagnostics`, `showWeeklyEquivalentValue`, `autoRefreshExplorer`, `customModelPricingJson`) live in shared **`~/.agentdeck/analytics/preferences.json`** (edited inside the Explorer's `Data & Settings` tab or via CLI `agentdeck analytics config`).

Only truly host/path-level overrides belong in VS Code `settings.json`:

| Setting Key | Type | Default | Scope | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `agentDeck.analytics.enable` | `boolean` | `true` | application | Enable Deep Usage Analytics Explorer & on-demand local log indexing. When `false`, hides `Deep Usage` links and performs zero analytics reads. |
| `agentDeck.analytics.backgroundIndex` | `'off' \| 'whenExplorerOpen' \| 'idle'` | `'whenExplorerOpen'` | application | Controls when incremental indexing runs. Default `'whenExplorerOpen'` guarantees zero background CPU/disk overhead when only using the sidebar. |
| `agentDeck.antigravity.brainDirectory` | `string` | `""` | application | Optional custom Antigravity brain directory override (empty = auto-detect `~/.gemini/antigravity/brain` and `~/.gemini/antigravity-cli/brain`, or `ANTIGRAVITY_BRAIN_DIR`). |

*(Codex and Claude custom directories already respect standard `CODEX_HOME` and `CLAUDE_CONFIG_DIR` per `src/runtime/paths.ts:4-10`; no duplicate directory settings are needed unless explicitly requested later.)*

### 4.3 Standalone CLI Surface (`src/runtime/cli.ts`)

Extends `docs/ARCHITECTURE.md:219-232` so every deep analytics workflow works natively in a terminal or CI/automation script with VS Code completely closed:

```text
agentdeck analytics summary [claude|codex|antigravity|copilot|cursor|kimi] [--scope today|7d|30d|all] [--refresh] [--json]
agentdeck analytics daily <provider> [--days 30] [--hourly YYYY-MM-DD] [--json]
agentdeck analytics monthly <provider> [--json]
agentdeck analytics sessions <provider> [--role root|subagent|all] [--limit 50] [--json]
agentdeck analytics projects <provider> [--days 30|90] [--grouping git|folder|flat] [--json]
agentdeck analytics insights <provider> [--scope today|7d|30d|all] [--json]
agentdeck analytics compare [--days 30|90|365] [--json]
agentdeck analytics export <heatmap|share-card|csv|json> --out <path> [--provider claude|codex|antigravity|all] [--range 30d|90d|1y] [--metric tokens|cost]
agentdeck analytics pricing <status|refresh>
agentdeck analytics config [key=value ...]
agentdeck analytics inventory [--json]
agentdeck analytics rebuild <claude|codex|antigravity|all>
agentdeck analytics clear [--provider <name> | --pricing | --all] [--yes]
```

- **Default output:** Compact human-readable aligned terminal table (or pure JSON with `--json` for scripting, matching `cli.ts#print`).
- **Safety:** `clear` requires `--yes` in non-interactive shells and prints exact removed files + explicit confirmation that source logs were untouched.

---

## 5. Phased Roadmap, Milestone B–G Coordination & Verification Gates

### 5.1 Protecting Milestones B–G (Zero Scope Creep)

`docs/ACCEPTANCE.md` defines an already-ambitious roadmap for Milestones B–G (Milestone A is merged at `1c78858`). Deep Usage Analytics MUST NOT delay Milestones B–F. Instead, we lay **two tiny zero-risk seams** during existing milestones and deliver Deep Usage Analytics cleanly as **Milestone H**:

| Existing Milestone | Tiny Foundational Seam (Low Risk, Zero UX Delay) | Why Doing It Now Saves Major Rework Later |
| :--- | :--- | :--- |
| **Milestone B** (Quotas, Context, Pace, Reset Grants) | 1. Place Codex rollout & Antigravity transcript low-level parsers in `src/runtime/sources/{codex,antigravity}-source.ts` (keeping `src/runtime/codex.ts` as thin facade).<br>2. Include `resetsAt` & `usedPercent` in `~/.agentdeck/quotas/history/{provider}-{accountId}.jsonl` (already planned in `docs/ARCHITECTURE.md:182`). | Satisfies `"One provider reader per data source"` from day one and lets Milestone H's Weekly API-Equivalent Value read Milestone B's quota history directly without a second observation store. |
| **Milestone F** (Option B UI, Status Bar, Diagnostics) | 1. Add `growthjack.claude-code-usage` detection to the Diagnostics coexisting-extension check alongside `notifier`, `quota-nexus`, `snitch`, and `codex-accounts-manager`.<br>2. Reserve the optional `Deep Usage` header icon slot & `ui:openAnalytics` hook point (hidden until Milestone H lands). | Users already running `claude-code-usage` get immediate conflict warnings (especially around Claude OAuth write-back) in Milestone F, and the sidebar chrome doesn't churn twice. |
| **Milestone G** (CI, Latency, Release Verification) | Unchanged — hook latency (`<150ms`), legal notices bundling (`LICENSE`, `THIRD-PARTY-NOTICES.md`, `smol-toml/LICENSE`), and offline-VS Code delivery stay focused on core milestones. | Keeps v1.0 release crisp and verifiable. |

### 5.2 Milestone H — Deep Usage Analytics (Phased Delivery)

| Sub-Phase | Deliverables | Files Added / Touched |
| :--- | :--- | :--- |
| **H1 — Contracts, Pricing & Core Collectors (CLI-First)** | `src/shared/analytics.ts`, `src/runtime/analytics/{collector,registry,pricing,codex,claude,coordinator,worker,worker-client}.ts`, `src/runtime/sources/claude-source.ts`, `~/.agentdeck/analytics/` atomic storage & locks, `agentdeck analytics summary/daily/monthly/sessions/projects/rebuild/clear/inventory/pricing/config` CLI commands. Update `THIRD-PARTY-NOTICES.md` & `docs/SOURCE-BASELINE.md` with MIT attribution to `Claude Code Usage 2.5.2 (GrowthJack)` for any ported pricing/parser semantics. | Pure runtime + shared + `node:test` fixtures (no VS Code UI churn yet). |
| **H2 — Full-Width Explorer Panel & Core Views** | `src/shared/rpc.ts` (add `ui:openAnalytics` + `Analytics*` channel), `src/extension/analytics-panel.ts`, `media/analytics/{analytics.js,analytics-charts.js,analytics.css}`, sidebar header + card footer `Deep Usage →` links, status bar tooltip command link. Implements **Today**, **30 Days** (with zero-I/O hourly drill-down), **All Time** (with month→day drill-down & Weekly API-Equivalent Value), **Sessions** (searchable/sortable + read-only Conversation Viewer), **Projects** (table + 30/90d Heatmap & Stacked Trend), and **Data & Settings** (preferences, custom pricing, value-free local inventory). | Extension + vanilla ES2022 webview. |
| **H3 — Full 6-Provider Parity, Insights, Compare & Exports** | `src/runtime/analytics/{antigravity,copilot,hook-activity,insights,exporter}.ts`, `media/analytics/analytics-export.js`. Adds **Antigravity** (transcript indexing, effort parsing, pool-matched Weekly Value, `Unattributed` projects honesty), **Copilot / Cursor / Kimi** degraded capability views, **Compare** (honest side-by-side cards, aligned daily timeline, split weekly value), **Insights** (Codex structural rules + paste constraints, Claude calibrated content attribution + per-tool/skill breakdown, optional elapsed-hour & day-change diagnostics, Claude **Branches**), and **Export** (preview-first local SVG Heatmap / Share Card, Markdown, CSV, JSON with read-back byte check). | Full parity with `claude-code-usage-2.5.2` analytical depth across all 6 AgentDeck providers. |
| **H4 — Zstd Hardening, Benchmarks & Smoke Verification** | Native Node `>=22.15` `.jsonl.zst` Codex archive support with graceful degradation on Node `20.x`, multi-gigabyte streaming backfill benchmark, scroll-preserving live patch polish, Axe/ARIA keyboard verification, and `test/vscode-smoke.cjs` Deep Explorer smoke gate. | Performance & release hardening. |

### 5.3 Objective Pass/Fail Acceptance Gates (Milestone H)

Every gate runs in isolated temporary homes (`AGENTDECK_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `ANTIGRAVITY_BRAIN_DIR`) — **never** touching real `~/.agentdeck`, `~/.codex`, `~/.claude`, `~/.gemini`, or `~/.vscode`:

1. **Sidebar Simplicity & Cold-Start Isolation Gate:**
   - Activating AgentDeck and opening the `Quotas` sidebar executes **0** calls to `UsageAnalyticsCoordinator` and reads **0** historical JSONL bytes beyond the hot-path 16-rollout tail reader (`src/runtime/codex.ts`).
   - `Quotas` sidebar DOM contains zero `<svg>` charts/tables and zero added vertical lines per provider card.
2. **Accounting Accuracy & Honesty Gate:**
   - **Claude deduplication:** Duplicate assistant transcript rows sharing `(message.id, requestId)` are counted once (keeping max usage vector); 5m vs 1h `cache_creation` TTL splits price at `1.25x` vs `2.0x`.
   - **Codex attribution:** `last_token_usage` drives request counts while `last_token_usage.total_tokens` (active context) is excluded from processed sums; cached input (`⊆ input`) and reasoning (`⊆ output`) are never double-counted; unknown models remain `unpriced` (`pricingCoverage < 1`, never coerced to `$0` exact coverage).
   - **Antigravity accounting:** `step_index` last-wins deduplication; `inputTotal = input_tokens + cache_read_tokens`; saturated AI-Credits overage snapshots are excluded from Weekly Value totals; Projects view marks workspace attribution honestly as `Unattributed`.
   - **Compare honesty:** Automated assertion verifies Compare renders zero cross-provider summed USD or summed quota numbers.
3. **Incremental Performance & Warm Zero-Read Gate:**
   - Warm refresh against an unchanged 500-file Codex/Claude/Antigravity fixture reads **0 JSONL body bytes** (verified via instrumented `fs` / read counter).
   - Appending 10 lines to an existing rollout reads only the appended byte slice `[prevOffset, size)`.
   - Cancelling a mid-backfill worker preserves the last atomic checkpoint without corrupting the index file.
4. **Strict Privacy & Zero-Leakage Gate:**
   - Fixture tests inject synthetic secrets (`sk-...`, `eyJ...` JWT, `user@example.com`), raw prompt sentinel strings (`SECRET_PROMPT_BODY_999`), and full workspace paths (`C:\Private Repo\secret-dir\`) into Codex, Claude, and Antigravity source logs.
   - Recursive grep over the entire temporary `AGENTDECK_HOME/analytics/` directory, exported SVG/Markdown artifacts, and `analytics:inventory` payloads asserts **zero** matches for raw prompts, secrets, emails, or full filesystem paths.
5. **Standalone Runtime & Cross-Platform Gate:**
   - `node dist/runtime/cli.js analytics summary --json` and `analytics export heatmap --out ...` succeed end-to-end with no VS Code host loaded, on paths containing spaces (`tmp/My Agent Home/`), with Windows NTFS lock retries and symlink-escape rejection verified.
   - `npm run package:vsix` and `npm run package:runtime` include `dist/runtime/analytics/worker.js` and updated `THIRD-PARTY-NOTICES.md` inside both archives and `~/.agentdeck/runtime/releases/{sha256}/`.
6. **CSP, Theme & Accessibility Gate:**
   - Explorer HTML passes strict CSP (`default-src 'none'`; zero inline scripts, zero `onclick=` attributes, zero external network URLs).
   - Roving-tabindex keyboard navigation works on both Provider Switcher and View Tablist; every chart scroller and SVG carries accessible `role="region"` and `aria-label`; no hardcoded non-theme colors break Light or High-Contrast VS Code themes.
   - `test/vscode-smoke.cjs` verifies `agentDeck.openAnalytics` opens the Editor `WebviewPanel`, hydrates the `42%` Codex fixture cleanly, and leaves `agentDeck.refresh` returning `CodexQuotaSnapshot` unchanged.
