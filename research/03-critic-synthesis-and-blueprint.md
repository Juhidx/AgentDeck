# Critic / Examiner Synthesis: Integrating Deep Usage Analytics into AgentDeck

> **Role:** Independent Critic & Examiner combining and verifying [01-claude-code-usage-analysis.md](./01-claude-code-usage-analysis.md) (Subagent 1) and [02-agentdeck-integration-architecture.md](./02-agentdeck-integration-architecture.md) (Subagent 2) against the installed reference extension (`growthjack.claude-code-usage` v2.5.2, MIT) and AgentDeck's live codebase (`main` at `1c78858` plus Milestone B quota-pace work at `cba5430` on `feat/milestone-b-quota-pace`).
>
> **Core Product Mandate:** Keep AgentDeck's sidebar Usage/Quotas panel **simple, compact, and fast**, while giving users **full Claude-Code-Usage-grade analytical depth** on demand—consistent with AgentDeck's dual-entrypoint runtime, OOP architecture, zero-dependency posture, and strict privacy rules.

---

## 1. Executive Verdict

Both subagents independently converged on the right core thesis, and cross-examining their work against AgentDeck's real codebase surfaces **8 concrete architectural refinements** that turn two good reports into one cohesive, implementable blueprint for SOL 6.2.

| Decision Area | Final Verdict |
| :--- | :--- |
| **Reference Target Disambiguation** | Target is **`growthjack.claude-code-usage` v2.5.2** (MIT, `Copyright (c) 2025 GrowthJack`, zero runtime deps, supports **Claude Code + Codex + Antigravity + Compare**), installed locally—*not* `phuryn/claude-usage`. |
| **Primary UX Surface** | **Dedicated Singleton Main-Editor `WebviewPanel`** (`"AgentDeck: Usage Analytics"`) launched from the compact Activity Bar sidebar—**NOT** a stretched sidebar mode. |
| **Index Architecture (Resolved Disagreement)** | **Unified timezone-agnostic UTC-hour bucket index** (`{provider}-{homeHash}.index.json`) for **all** log-indexed providers (`claude`, `codex`, `antigravity`). Rejects Codex's legacy timezone-keyed index + separate `hourly30d.json` sidecar carried over in Report 02. |
| **Security & Privacy Red Lines** | **Strictly read-only on Claude OAuth tokens** (ban `claudeApiClient.js` token write-back; keep only its read-only `curl` JA3/JA4 `403` fallback). Keep prompt text out of `~/.agentdeck/analytics/`; isolate any opt-in Conversation Viewer in a separate **`enableScripts: false`** panel (never inside the script-enabled Explorer). |
| **Quota Pace & Observation Deduplication** | **Do NOT build a second pace engine.** Extend AgentDeck's existing `src/shared/quotas.ts#calculateQuotaPace` & `src/runtime/quota-history.ts` (landed on `feat/milestone-b-quota-pace` at `cba5430`) with staleness & discontinuity-distrust guards, and share `~/.agentdeck/quotas/history/` with Weekly API-Equivalent Value. |
| **AgentDeck-Unique Advantage** | Correlate Antigravity `conversationId` against AgentDeck's own hook session store (`~/.agentdeck/sessions/` `projectLabel` basenames) so Antigravity Projects show real workspace basenames whenever hooks ran—**without touching Antigravity's SQLite DB** (strictly better than `claude-code-usage`). |
| **Multi-Account Sidebar UX** | **One independent collapsible card per saved account** in `Quotas` (e.g., 2× Codex, 2× Antigravity, 2× Claude Code cards — zero account-hiding dropdowns) + all-accounts periodic refresh so browser/external accounts stay live at all times, plus an always-visible inline Multi-Account Strip in the Explorer. |
| **Full Capability Parity & Hard Exclusions** | Deliver full user-facing parity including opt-in `WeakMap`-sealed BYOK AI Advice/Optimizer, optional programmatic **vector-only** Local Milestones (zero raster PNG bloat), and optional explicit `public_repo` GitHub publish. **Strictly exclude:** Claude OAuth token write-back, session delete-to-trash, 52+ raster PNG artwork assets (~17 MB), and monolithic `webview.js` / `if (provider === ...)` branching. |
| **Schedule Protection** | Protect Milestones B–G: lay only **2 tiny seams** in Milestone B & F, then deliver Deep Usage Analytics cleanly in **Milestone H (H1 → H4)**. *(Authoritative implementation specs live in `REQUIREMENTS.md` and `docs/*.md`.)* |

---

## 2. UX Verdict: Main Editor `WebviewPanel` vs. Stretched Sidebar

The user specifically asked us to determine whether deep analytics should open in the main editor window (as Claude Code Usage does) or live in the sidebar by stretching it across the screen.

### Why Main Editor `WebviewPanel` Wins Decisively

1. **Zero Workspace Disruption:** The Activity Bar sidebar (`agentDeck.dashboard`) is an operational HUD (`Quotas | Live | Alerts | Relay`, `~280–360px` wide). Forcing users to drag the sidebar sash to `900px+` crushes their open code editors and forces manual drag-back after every inspection. An Editor `WebviewPanel` opens as a normal editor tab, supports VS Code's native split-pane / maximize / `Ctrl+Tab` workflows, and dismisses cleanly with `Ctrl+W`.
2. **Simultaneous Glance + Deep Dive:** Users can monitor active agents in the sidebar `Live` or `Quotas` tab while examining 90-day Project Matrices, hourly stacked charts, or 3-provider `Compare` in the main editor area.
3. **True Zero-Cost Sidebar Isolation:** The sidebar webview (`media/dashboard.js`) ships **zero** chart rendering code, **zero** historical tables, and **zero** deep analytics RPC payloads. Closing the Explorer tab triggers `onDidDispose()`, which immediately cancels active worker backfills and frees all snapshots, SVG previews, and in-memory title caches.
4. **Free Docking Flexibility:** Because the Explorer uses responsive CSS (`@container` / flex-wrap down to `~500px`), any user who *wants* it docked beside code in a narrow split or dragged into VS Code's Secondary Side Bar gets that natively from VS Code's workbench—without complicating the core sidebar.

### Exact Sidebar Integration (Minimal Footprint, Zero Vertical Bloat)

Keep `docs/UI-DESIGN.md` intact and add only **three surgical entry points**:
- **Sidebar Top Action Bar:** One compact icon button (`$(graph)`, tooltip `"Open Usage Analytics"`).
- **Quotas Card Footer:** Append a muted inline link `Deep Usage ↗` onto the existing `"Limits as of 2m ago"` line (`docs/UI-DESIGN.md:143`) — adds **0px** vertical height and pre-selects that exact provider in the Explorer.
- **Status Bar Hover Tooltip:** Add `'agentDeck.openAnalytics'` to the scoped `tooltip.isTrusted = { enabledCommands: [...] }` list alongside a single `"Usage Analytics"` footer link.
- **Command Palette & Standalone CLI:** `AgentDeck: Open Usage Analytics` (`agentDeck.openAnalytics`) and `agentdeck analytics ...` (100% usable with VS Code closed).

---

## 3. Critical Audit: 8 Disagreements, Gaps & Risks Resolved

Examining Reports 01 and 02 side-by-side against AgentDeck's live code revealed eight issues that must be resolved before implementation:

### Finding 1 — Reconciling Index Format: Adopt Unified UTC-Hour Buckets Everywhere *(Resolves Conflict Between Report 01 & Report 02)*

- **The conflict:** Report 01 highlighted that `growthjack.claude-code-usage`'s newest engine (`antigravityIndex.js`) stores **UTC-hour buckets** (`YYYY-MM-DDTHH`), making timezone changes instant in-memory re-projections with zero rebuilds and supporting hourly drill-down for *all* indexed dates. Yet Report 02 carried over Codex's older legacy design: timezone-keyed filenames (`claude-{homeHash}-{tzHash}.index.json`, `codex-{homeHash}-{tzHash}.index.json`) plus a separate `codex-{homeHash}-{tzHash}.hourly30d.json` sidecar (and even put `{tzHash}` in Antigravity's filename despite claiming Antigravity is timezone-independent!).
- **Critic ruling:** **Unify all three log-indexed providers (`claude`, `codex`, `antigravity`) on ONE timezone-agnostic UTC-hour bucket index schema:**
  - Filename: `~/.agentdeck/analytics/{provider}-{homeHash}.index.json` + `{provider}-{homeHash}.index.lock/`.
  - **Drop `{tzHash}` from filenames and drop the separate `*.hourly30d.json` sidecar entirely.**
  - Each indexed file entry stores sparse UTC-hour buckets (`YYYY-MM-DDTHH` → `{ totals, byModel, byEffort, turns, sessions }`), spilling to UTC-day buckets only if a single marathon file exceeds `720` distinct hours (matching Antigravity's proven memory cap).
  - **Why this is strictly superior:**
    1. Switching `preferences.timeZone` re-projects `Today`, `7d`, `30d`, `All Time`, and `Project Matrix` in milliseconds in memory—zero disk migration, zero orphaned index files.
    2. Clicking *any* date in `30 Days` or `All Time` expands its 24-hour chart with **zero JSONL reads**.
    3. One file + one lock per `(provider, homeHash)` eliminates dual-file consistency bugs between `*.index.json` and `*.hourly30d.json`.
  - **Honest edge case:** Half-hour/45-minute IANA zones (`Asia/Kolkata` UTC+5:30, `Asia/Kathmandu` UTC+5:45) round UTC-hour bucket edges to the nearest whole hour (`<=30m` drift on civil midnight boundaries). Document this explicitly in the timezone tooltip rather than re-introducing multi-GB timezone-bound index rebuilds.

### Finding 2 — Hard Privacy Red Line: Ban Claude OAuth Token Write-Back, Keep Read-Only `curl` Fallback

- **The risk:** Report 01 documented that `growthjack.claude-code-usage/out/claudeApiClient.js` refreshes expired Claude OAuth tokens via `platform.claude.com/v1/oauth/token` and writes rotated tokens back to `~/.claude/.credentials.json` / macOS Keychain. Report 02 rightly flagged this as a hard conflict with AgentDeck's invariant (`docs/ARCHITECTURE.md` / `docs/ACCEPTANCE.md`: *"strictly read-only on Claude's token — never refreshing/mutating it"*).
- **Critic ruling:**
  1. **NEVER** port OAuth token refresh or credential write-back for Claude Code. If Claude's token is expired, surface an `auth-required` status and let Claude Code itself refresh its token (or fall back cleanly to passive `statusLine` + local JSONL analytics).
  2. **DO** port two purely read-only transport hardenings discovered by Report 01 in `claudeApiClient.js` into Milestone B's `ClaudeQuotaCollector`:
     - **JA3/JA4 `403` fallback:** If Node `fetch` receives `403 "Request not allowed"` from `api.anthropic.com/api/oauth/usage`, latch a read-only fallback to system `curl` (never persisting credentials or logging headers).
     - **macOS Keychain profile scoping (issue `#89`):** Only read the global macOS Keychain entry when using the default `~/.claude` profile; custom `CLAUDE_CONFIG_DIR` profiles read only their own `.credentials.json`.
  3. **Coexistence warning (Milestone F):** Detecting `growthjack.claude-code-usage` in AgentDeck Diagnostics **must** explicitly warn users that running both extensions concurrently risks `claude-code-usage` mutating `.credentials.json` underneath AgentDeck's Milestone C multi-account vault.

### Finding 3 — Sandbox Transcript & Prompt Previews Strictly Outside the Script-Enabled Explorer

- **The flaw in Report 02:** Report 02 proposed sending raw conversation turns over `analytics:conversation` RPC into the main `AnalyticsPanel` (`enableScripts: true`) and rendering Claude's opt-in "Top-10 Costliest Messages" (up to 4,000 chars of prompt text) inside the Explorer.
- **Why that violates defense-in-depth:** Even `growthjack.claude-code-usage` isolates its Read-Only Conversation Viewer (`conversationLog.js`) in a **separate `enableScripts: false` WebviewPanel** so untrusted tool output or prompt text can never execute or interact with privileged host RPC actions (`clear-all-analytics`, `saveExport`).
- **Critic ruling:**
  1. **Zero prompt text in `~/.agentdeck/analytics/`** (hard invariant). Claude's **Content Attribution** tab computes purely numeric category/tool/skill byte-and-token totals (`userPrompts`, `toolResults`, `assistantText`, `thinking`, `toolCalls`) during incremental indexing without retaining prompt strings.
  2. **Costliest Turns (default: numeric-only):** Show rank, cost, model, token split, cache-miss cause (idle gap vs. model switch), elapsed gap, skill, and project basename with **zero prompt text** by default. Only if the user explicitly opts in (reusing `agentDeck.live.showChatTitles` / an explicit opt-in toggle) show a bounded, redacted single-line snippet (`<=240` chars, memory-only, redacted through `session-titles.ts` secret/email redactors).
  3. **Read-Only Conversation Viewer (deferred to H3, opt-in):** Always open in a **dedicated script-disabled `WebviewPanel` (`enableScripts: false`, strict CSP `default-src 'none'`, HTML-escaped, capped at 10 recent turns, secret-redacted)**—never inside the script-enabled Explorer panel.

### Finding 4 — Eliminate Quota Pace Duplication (Build on Milestone B's `src/shared/quotas.ts` & `src/runtime/quota-history.ts`)

- **Missed by both subagents:** Commit `cba5430` (`feat/milestone-b-quota-pace`) **already implemented** `QuotaSample`, `QuotaPace`, and `calculateQuotaPace(window, observedAt, history)` in [src/shared/quotas.ts](../src/shared/quotas.ts) plus `src/runtime/quota-history.ts`, already wired into [src/extension/dashboard.ts](../src/extension/dashboard.ts).
- **Critic ruling:** Do **not** port `claude-code-usage/out/quotaPace.js` as a parallel engine. Instead:
  1. **Enhance `calculateQuotaPace` in `src/shared/quotas.ts`** with three battle-tested guards from `quotaPace.js`:
     - *Staleness withdrawal:* Omit forecast when `now - current.observedAt > 30m` (for weekly) or `> 15m` (for 5-hour).
     - *Early-window noise guard:* Keep the `>= 5m` guard for 5-hour windows, and require `>= 60m` (or `>= 5%` elapsed) for weekly forecasts to suppress noisy early-cycle spikes.
     - *Discontinuity / counter-drop guard:* If `usedPercent` drops between samples in the same window or `accountId` changes, reset the baseline rather than projecting negative/corrupt burn rates.
  2. **Unify Observation History:** Persist `QuotaSample` history in `~/.agentdeck/quotas/history/{provider}-{accountId}.jsonl` with 180-day boundary-preserving compaction (`<= 512` samples per series). Both `Quotas` Pace (Milestone B) and Deep Analytics **Weekly API-Equivalent Value** (Milestone H) consume this single file—zero duplicate `quota-observations-v2.json`.
  3. **Account-Aware Advantage:** Unlike `claude-code-usage` (which disables Codex pace because it is account-agnostic), AgentDeck keys quota caches/history by `(provider, profileHash, accountId)` (Milestone A3/C), enabling trustworthy per-account Codex pace whenever a known saved account is active—and falling back cleanly to `low-confidence / unavailable` when `accountId === 'default'` is unattributed.

### Finding 5 — AgentDeck Superpower: Antigravity Project Attribution Without Touching SQLite

- **Missed opportunity in both reports:** Both subagents accepted `growthjack.claude-code-usage`'s limitation that Antigravity Projects must show `Unattributed` because Antigravity `transcript.jsonl` omits workspace paths and reading Antigravity's SQLite DB is out of bounds.
- **Critic insight:** AgentDeck has something `claude-code-usage` does not—**Antigravity Hooks (Milestone D)** and `~/.agentdeck/sessions/{hash}.json`, which already persist sanitized **`projectLabel` (workspace basename only)** keyed by `sessionId` (`conversationId`).
- **Critic ruling:** In `AntigravityAnalyticsCollector`, perform a read-only in-memory join of `conversationId → projectLabel` against `~/.agentdeck/sessions/` when projecting the `Projects` view:
  - Conversations observed by AgentDeck hooks automatically get clean project basenames (and appear in the 30/90-day Project Matrix!).
  - Historical pre-hook transcripts gracefully degrade to `Unattributed` with an honest note (*"Historical Antigravity transcripts before AgentDeck hooks were enabled do not record workspace names"*).
  - **Zero SQLite reads, zero full paths persisted, strictly superior UX.**

### Finding 6 — Electron vs. Standalone Node Zstd & `worker_threads` Path Safety

- **The trap:** Report 01 confirmed native `zlib.createZstdDecompress` requires **Node >= 22.15 / 23.8+**, while Report 02 proposed running `node:worker_threads` inside the VS Code Extension Host (`dist/runtime/analytics/worker.js`).
- **The subtle runtime asymmetry:** VS Code `^1.96.0` bundles **Node 20.x** inside Electron, whereas a user's standalone Node (`installedRuntime().node`) may be **Node 22.15+ / 24.x** (or vice versa). Furthermore, inside VS Code, `extension.ts` runs from the VSIX directory (`dist/extension/`), whereas CLI/hooks run from `~/.agentdeck/runtime/releases/{sha256}/dist/runtime/`.
- **Critic ruling:**
  1. Resolve worker script paths strictly relative to `__dirname` (`join(__dirname, 'worker.js')`) — never `process.cwd()` or hardcoded `dist/` — so `AnalyticsWorkerClient` works identically inside VSIX, dev builds, and immutable `~/.agentdeck/runtime/releases/{sha256}/` directories (including Windows paths with spaces).
  2. Never spawn `process.execPath` inside VS Code (`Code.exe` Electron trap); `worker_threads.Worker` runs in-process safely without launching a VS Code window.
  3. Feature-detect `typeof zlib.createZstdDecompress === 'function'` inside `CodexRolloutSource`:
     - When available: validate the 18-byte RFC 8878 Zstd header (single explicit-size frame, no dict ID, caps: `2 GiB` compressed / `4 GiB` decoded / `64 MiB` window) and stream-decompress with zero plaintext temp files.
     - When unavailable in Electron (Node 20.x): gracefully flag `zstd-unsupported-runtime` and keep all `.jsonl` totals accurate—and in H4 optionally delegate `.jsonl.zst` archive indexing through `installedRuntime().node` + `launcher.cjs` when the user's standalone Node supports Zstd!
  4. Apply Report 01's Windows Defender / FS filter-stack lesson: cap parallel `lstat` batches at **`concurrency = 8`** (note `src/runtime/codex.ts:37` currently uses `32`; for large multi-thousand-file analytics manifests, `8` prevents Defender stalls and `EMFILE`).
  5. Apply Report 01's Windows `.cmd`/`.bat` spawn safety lesson (`cmd.exe /d /s /c` + metacharacter rejection + `windowsVerbatimArguments: true`) wherever Milestone B invokes `agy` CLI shims on Windows.

### Finding 7 — Unify Path Overrides (No Analytics-Only Directory Settings)

- **Minor cleanup on Report 02:** Report 02 proposed adding `agentDeck.antigravity.brainDirectory` specifically under Analytics settings.
- **Critic ruling:** Do **not** split provider directory overrides across subsystems. Keep **one** canonical provider path resolver per provider in [src/runtime/paths.ts](../src/runtime/paths.ts) (`codexHome()`, `claudeHome()` supporting comma-separated `CLAUDE_CONFIG_DIR` + XDG fallback, `antigravityHomes()` supporting `ANTIGRAVITY_HOME` / single optional `agentDeck.antigravity.dataDirectory` setting). That way Quotas, Live Titles, Hooks, and Deep Analytics never disagree on which provider directory they read.
- Also keep VS Code `settings.json` additions to just **2 analytics keys** (`agentDeck.analytics.enable`, `agentDeck.analytics.backgroundIndex`), while all 11–12 analytical display/pricing preferences live in shared `~/.agentdeck/analytics/preferences.json` (synced between VS Code and CLI, matching `~/.agentdeck/alerts.json`).

### Finding 8 — Non-Negotiable Token & Pricing Accounting Invariants

Both reports converged strongly here; lock these invariants into unit tests from Day 1 of H1:

1. **Opposite `input_tokens` Semantics Must Be Isolated Per Adapter:**
   - **Claude:** `input_tokens`, `cache_creation_input_tokens` (split `ephemeral_5m` @ `1.25x` & `ephemeral_1h` @ `2.0x`), `cache_read_input_tokens` (`0.1x`), `output_tokens` are **4 disjoint buckets**. Deduplicate cross-file by `(messageId, requestId)` keeping max 4-bucket `tokenSum`.
   - **Codex:** `input_tokens` **INCLUDES** `cached_input_tokens` (`freshInput = max(0, input - cachedInput)`); `reasoning_output_tokens` is a **subset** of `output_tokens`; **`last_token_usage.total_tokens` is active context window size, NOT attributed usage**. Deduplicate replays by `(total, last)` signature + fork-prefix 16-byte SHA-256 lineage + exact active/archive copies.
   - **Antigravity:** `input_tokens` is **UNCACHED fresh input ONLY** (`inputTotal = input_tokens + cache_read_tokens` — opposite of Codex!). Deduplicate per file by `step_index` (last-wins); parse model effort/tier suffixes cleanly; exclude `>= 99.5%` saturated pools from Weekly Equivalent Value extrapolation (AI-Credits overage protection).
2. **4-Tier Strict Pricing Semantics (`PricingCatalog`):**
   - `resolveStrict(model)` (Codex, Antigravity, Weekly Value, Amount Heatmaps): custom JSON override (with prefix wildcards & `0`/`"ignore"`, max 64 rules / 16 KiB) → optional cached LiteLLM → built-in exact table. **No family guesswork** — unknown models stay `Unpriced (—)` and visibly lower `pricingCoverage%`.
   - `resolveEstimated(model, backend)` (Claude interactive dashboard): supports Anthropic direct & AWS Bedrock (+10% in-region), family fallback, capped unknown-model diagnostics.
   - All storage & comparisons stay **USD-denominated**; optional display currency uses bundled static reference rates with explicit `≈` prefix and zero exchange-rate network calls.
3. **Compare Non-Summing Invariant:**
   - **Never** sum USD estimates or subscription quotas across Claude, Codex, and Antigravity.
   - Combined Activity Heatmap (`metric = 'tokens'`) explicitly labels processed-token volume as an activity index (not billing or capability equivalence); Amount Heatmap (`metric = 'apiEquivalent'`) always renders separate stacked per-provider panels.

---

## 4. Final Unified Architecture & Module Map

### Layer Summary (Strictly Compliant with `AGENTS.md` & `docs/ARCHITECTURE.md`)

```text
src/shared/
├── analytics.ts                   # Pure DTOs, AnalyticsCapabilities, TokenTotals, ApiEquivalentCost,
│                                  # ProviderAnalyticsSnapshot, CompareAnalyticsSnapshot, pure math/formatters
├── quotas.ts                      # [EXTEND] Harden existing calculateQuotaPace (staleness + discontinuity)
└── rpc.ts                         # [EXTEND] Sidebar gets ONLY 1 new msg: `ui:openAnalytics`;
                                   # Explorer gets its own scoped `Analytics*` discriminated union

src/runtime/
├── paths.ts                       # [EXTEND] Canonical codexHome, claudeHomes (multi-dir/XDG), antigravityHomes
├── sources/                       # ONE canonical reader per data source (Hot tier + Analytics stream tier)
│   ├── codex-source.ts            # Unified rollout manifest, Zstd header/stream, canonical parser, session_index titles
│   ├── claude-source.ts           # Unified projects/**/*.jsonl walker, canonical parser (5m/1h TTL, dedupe key)
│   └── antigravity-source.ts      # Unified brain/*/transcript.jsonl walker, root-escape guard, step_index parser
└── analytics/                     # Reference OOP subsystem (shallow <=2 inheritance + constructor DI)
    ├── collector.ts               # Abstract UsageAnalyticsCollector -> IncrementalLogAnalyticsCollector & HookActivityAnalyticsCollector
    ├── claude.ts                  # ClaudeAnalyticsCollector (UTC-hour index, cross-file dedupe, numeric content buckets, branches/workflows)
    ├── codex.ts                   # CodexAnalyticsCollector (UTC-hour index, replay/fork lineage dedupe, 5 numeric structural rules)
    ├── antigravity.ts             # AntigravityAnalyticsCollector (UTC-hour index, pool-split weekly value, hook-session project join)
    ├── copilot.ts                 # CopilotAnalyticsCollector (quota history + MCP/hook session counts; no fake tokens)
    ├── hook-activity.ts           # CursorAnalyticsCollector & KimiAnalyticsCollector (turn/session/project activity; no fake tokens)
    ├── registry.ts                # UsageAnalyticsRegistry + createDefaultAnalyticsRegistry()
    ├── pricing.ts                 # PricingCatalog (strict vs estimate, custom overrides, Bedrock, manual single-flight LiteLLM)
    ├── insights.ts                # UsageInsightEngine (Codex numeric rules, Claude numeric content/cache-churn/skill ROI, diagnostics)
    ├── exporter.ts                # SvgArtifactExporter (ONE unified SVG Heatmap + Share Card + Markdown/CSV/JSON + preview seal + readback)
    ├── worker.ts & worker-client.ts # node:worker_threads offloader (__dirname-relative, 250ms progress, atomic checkpoints, cancel)
    └── coordinator.ts             # UsageAnalyticsCoordinator (single-flight, revision fences, Compare composer, CLI + Extension facade)

src/extension/
├── dashboard.ts                   # [MINIMAL TOUCH] Keep simple Option B sidebar; forward `ui:openAnalytics` only
├── analytics-panel.ts             # Singleton Editor WebviewPanel ("AgentDeck: Usage Analytics"), reveal-or-create,
│                                  # visibility pause, deterministic dispose, WebviewPanelSerializer
└── conversation-viewer.ts         # [H3, OPT-IN] Separate `enableScripts: false` read-only transcript WebviewPanel

media/analytics/                   # Vanilla ES2022 DOM/SVG/CSS, strict CSP (zero inline scripts/onclick), --vscode-* tokens
├── analytics.js                   # State, roving-tabindex keyboard nav, scroll-deferred live DOM patching
├── analytics-charts.js            # Stacked bars, 24h/30d/All-Time drilldown, 30/90d Project × Day Matrix
├── analytics-export.js            # Preview-first SVG/Markdown/CSV/JSON export controls
└── analytics.css                  # Responsive `@container` layout, Dark/Light/High-Contrast tokens
```

### Canonical `~/.agentdeck/analytics/` Storage Layout (100% Rebuildable, Zero PII)

```text
~/.agentdeck/analytics/
├── salt.key                         # 32-byte machine-local random hex salt (0600) for HMAC file & project handles
├── preferences.json                 # Shared AnalyticsPreferences (CLI + VS Code synced)
├── pricing-cache.json               # Optional manual LiteLLM catalog cache
├── claude-{homeHash}.index.json     # Unified UTC-hour incremental index (zero {tzHash}, zero sidecar!)
├── claude-{homeHash}.index.lock/    # Directory lock via src/runtime/locks.ts
├── codex-{homeHash}.index.json      # Unified UTC-hour incremental index + lineage hashes + Zstd metadata
├── codex-{homeHash}.index.lock/
├── antigravity-{homeHash}.index.json
└── antigravity-{homeHash}.index.lock/
```

---

## 5. Recommended Execution Plan for SOL 6.2

### Protecting Milestones B–G (Minimal Foundational Seams)

| Milestone | Tiny Seam to Lay Now | Payoff |
| :--- | :--- | :--- |
| **Milestone B** | 1. Place low-level Codex/Antigravity parsers in `src/runtime/sources/` (one reader per source).<br>2. Persist `QuotaSample` history in `~/.agentdeck/quotas/history/` with 180-day compaction.<br>3. Add read-only `curl` JA3/JA4 `403` fallback + macOS Keychain default-profile scoping to `ClaudeQuotaCollector`, and Windows `.cmd` safe-spawn helper for `agy`. | Zero duplicate log walkers, shared quota observation history, and immediate transport resilience on Windows/macOS/Anthropic OAuth. |
| **Milestone F** | 1. Add `growthjack.claude-code-usage` detection to Diagnostics (warning about duplicate scanning & Claude OAuth token write-back).<br>2. Reserve the header `Analytics` icon button slot & card footer `Deep Usage ↗` hook (hidden until Milestone H ships). | Immediate safety warning for existing `claude-code-usage` users; zero sidebar churn later. |

### Milestone H — Deep Usage Analytics (Value-First Phasing)

1. **H1 — Unified UTC-Hour Engine, Pricing & Standalone CLI (Core Foundation):**
   - `src/shared/analytics.ts`, `src/runtime/analytics/{collector,registry,pricing,claude,codex,antigravity,coordinator,worker,worker-client}.ts`, `src/runtime/sources/claude-source.ts`, and core `agentdeck analytics` CLI commands (`summary`, `daily`, `monthly`, `sessions`, `projects`, `rebuild`, `clear`, `inventory`, `pricing`, `config`).
   - Add MIT attribution for `Claude Code Usage 2.5.2 (GrowthJack)` to `docs/SOURCE-BASELINE.md` and `THIRD-PARTY-NOTICES.md` for any ported pricing tables or accounting/parser mechanics (never copy raster PNG assets).
2. **H2 — Full-Width Editor Explorer & Core Analytical Depth (~85% Value Shipped):**
   - Singleton `AnalyticsPanel` (`src/extension/analytics-panel.ts`), `media/analytics/*`, sidebar header + card footer + status bar tooltip entry points, and scoped `Analytics*` RPC.
   - Views: **Today (24h)**, **30 Days** (instant click-to-hour), **All Time** (Month → Day → Hour + Weekly API-Equivalent Value + factual streaks/peaks), **Sessions**, **Projects** (+ 30/90d Project × Day Heatmap & Stacked Trend, including hook-session project join for Antigravity), and **Data & Settings** (value-free local inventory + rebuild/clear).
3. **H3 — Differentiators, 6-Provider Parity, Insights, Compare & Zero-Network Exports:**
   - `CopilotAnalyticsCollector`, `CursorAnalyticsCollector`, `KimiAnalyticsCollector` (honest degraded capability views—never fabricating tokens/costs).
   - `UsageInsightEngine` (Codex's 5 deterministic numeric rules + paste constraints; Claude's numeric Content Attribution, cache-churn bill, cache warmth TTL, active hours, skill ROI, Branches & Workflows; opt-in numeric-first Costliest Turns).
   - Separate `enableScripts: false` `ConversationViewer` (opt-in, 10-round cap, secret-redacted).
   - Honest non-summing **Compare** tab + ONE unified `SvgArtifactExporter` (Activity Heatmap, split-panel Amount Heatmap, Share Card, Markdown, CSV, JSON with opaque preview seal and post-write byte read-back).
4. **H4 — Zstd Archive Support, Performance & Release Verification:**
   - Native Node `>=22.15` `.jsonl.zst` support (RFC 8878 18-byte header validation, hard size caps, graceful Node `20.x` fallback, optional standalone-Node delegation if Electron lacks Zstd).
   - Scroll-preserving live DOM patching (`120ms`/`500ms` deferral), large-corpus streaming benchmarks, Axe/ARIA keyboard tests, zero-PII grep gate on `~/.agentdeck/analytics/`, and `test/vscode-smoke.cjs` verification.

### Final Scope Alignment (Updated for Full Capability Parity)
Per user direction to carry forward **all** user-facing capabilities of `Claude Code Usage 2.5.2`, the authoritative product docs (`REQUIREMENTS.md`, `docs/SOURCE-BASELINE.md`, `docs/ARCHITECTURE.md`, `docs/FLOWS.md`, `docs/UI-DESIGN.md`, `docs/ACCEPTANCE.md`) now include:
- ✅ **Opt-in BYOK AI Advice & Usage Optimizer** (default OFF, `WeakMap`-sealed exact preview bytes, `SecretStorage`-only key, local feedback/snooze/comparable-task pairing).
- ✅ **Optional Local Milestones (`enableAchievements`)** — re-engineered cleanly as **programmatic vector SVG badges** (zero raster PNG bloat, zero indexer coupling, decoupled from 17 MB artwork).
- ✅ **Optional explicit `public_repo`-only GitHub Heatmap Publish** (strictly opt-in, exact target modal confirmation; preview & local export stay zero-network).
- ❌ **Still strictly excluded (hard safety/architecture boundaries):** Claude OAuth token mutation/write-back, session delete-to-trash, 52+ raster achievement PNG assets, and monolithic `webview.js` / scattered provider `if/else` branching.
