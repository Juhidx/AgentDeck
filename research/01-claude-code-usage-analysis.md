# Technical Analysis: `GrowthJack.claude-code-usage` v2.5.2

> **Scope & Provenance**: Read-only technical audit of the locally installed VS Code extension at `C:\Users\juhid\.vscode\extensions\growthjack.claude-code-usage-2.5.2` (verified against `package.json`, `LICENSE.txt`, `README-en.md`, `ARCHITECTURE.md`, `LOCAL-DATA.md`, `changelog.md`, and compiled modules under `out/`).
> **Disambiguation**: This extension is **`GrowthJack.claude-code-usage` v2.5.2** (fork repository `https://github.com/ClaudeCodeUsage/ClaudeCodeUsage`), **not** `phuryn/claude-usage`.

---

## 1. Executive Summary & Identity

| Attribute | Verified Value | Source |
|---|---|---|
| **Extension ID** | `GrowthJack.claude-code-usage` (`publisher: "GrowthJack"`, `name: "claude-code-usage"`) | `package.json` |
| **Version & Release Date** | `2.5.2` (changelog dated `2026-11-30`) | `package.json`, `changelog.md` |
| **License & Copyright** | **MIT License** — `Copyright (c) 2025 GrowthJack` | `LICENSE.txt`, `package.json` |
| **Lineage & Maintainers** | Diverged fork of upstream `1.0.8`; originally created by `@jack21`, maintained by `@Carl723000` at `ClaudeCodeUsage/ClaudeCodeUsage` | `README-en.md`, `package.json` |
| **Runtime Dependencies** | **Zero** (`package.json` has no `dependencies` block; only 5 `devDependencies`: `typescript`, `@types/node`, `@types/vscode`, `@playwright/test`, `@axe-core/playwright`; `out/dataLoader.js` explicitly notes removing `tinyglobby` and `zod` for native `fs` and native validation) | `package.json`, `out/dataLoader.js` |
| **VS Code Engine & Activation** | `vscode: "^1.74.0"`, `activationEvents: ["onStartupFinished"]` | `package.json` |
| **Installed Footprint** | **17,123,840 bytes (~17.1 MB)** (heavily inflated by 52+ raster PNG achievement emblems under `assets/achievements/` and README screenshots under `images/`) | Installed directory, `out/achievementIcons.js` |
| **Supported Providers** | 1. **Claude Code** (primary, full feature set)<br>2. **OpenAI Codex** (Beta — full incremental/worker indexer, Zstd, insights)<br>3. **Antigravity** (Beta — added in `2.5.2`, covering `~/.gemini/antigravity` & `~/.gemini/antigravity-cli`, opt-in CLI quota)<br>4. **Compare** (cross-provider non-summing workspace + unified SVG sharing) | `out/webview.js`, `out/codexViewComponents.js`, `changelog.md` |
| **UI Architecture** | Single Webview panel (`out/webview.js` — **18,622 lines** of compiled JS) using inline server-rendered HTML + marker-delimited live DOM patching (`out/dashboardRefreshClient.js`), plus up to 3 independent Status Bar items (`out/statusBar.js`, `out/codexStatus.js`, `out/antigravityStatus.js`) | `out/webview.js`, `out/statusBar.js` |
| **Localization** | 8 locales (`en`, `de-DE`, `zh-TW`, `zh-CN`, `ja`, `ko`, `pt-BR`, `id`) | `package.json` |

### High-Level Engineering Assessment

`GrowthJack.claude-code-usage` v2.5.2 is surprisingly sophisticated under the hood—far beyond a basic token counter. Its strongest engineering lies in **local log indexing at scale** (worker-thread pools, byte-offset append-tail verification, RFC 8878 Zstd header pre-checks, fork-prefix lineage deduplication, rolling 30-day hourly sidecars, and UTC-hour projection buckets) and **accounting honesty** (strict separation of API-equivalent estimates from subscription charges, explicit pricing-coverage denominators, and never summing incomparable cross-provider currencies or quotas).

Its primary architectural liabilities are:
1. **A monolithic 18,622-line `out/webview.js`** containing scattered `if (provider === 'codex') ... else if (provider === 'antigravity') ...` branches, inline HTML string concatenation, CSS, client JS, sharing handlers, advice orchestration, and achievement state.
2. **A massive gamified Achievements subsystem** (~40 compiled JS modules + 52+ PNGs + 178 rules + 9 runtime evidence-domain latches) deeply entangled with every provider indexer and the webview, responsible for a disproportionate share of code complexity and disk footprint.
3. **Tight coupling to the VS Code Extension Host** (`globalState`, `globalStorageUri`, `SecretStorage`, `vscode.workspace.fs`), offering no standalone runtime/CLI equivalent.

---

## 2. Complete Capability Inventory

### 2.1 Provider x Feature Matrix

Verified against `isDashboardTabAllowed`, `getMainContent`, `renderCodexCompare`, `renderUsageData`, `renderProjectUsageMatrix`, `renderContentData`, `renderSharingWorkspace`, `renderSettingsPanel`, and `renderLocalDataControls` in `out/webview.js`.

| Capability / Surface | Claude Code | OpenAI Codex (Beta) | Antigravity (Beta) | Compare |
|---|:---:|:---:|:---:|:---:|
| **Provider Tab in Top Bar** | Always (if detected or Settings) | When logs detected | When logs detected | When ≥2 providers detected |
| **Status Bar Item** | Dedicated (`out/statusBar.js`): session/today/month/5h/weekly quota + custom templates | Dedicated (`out/codexStatus.js`): today/recent/7d/30d/all-time/limits + custom template | Dedicated (`out/antigravityStatus.js`): today/30d/all-time + optional CLI quota | — |
| **Today Tab** | Summary cards, cost composition bar, model breakdown, Today's Usage Attribution (`>=5%`), opt-in Efficiency Chips, Weekly Quota Pace, 24h bar + composition chart + table | Summary cards (API-equiv, processed, fresh, input, cached, cache hit %, output, reasoning), token composition bar, Models & Efforts accordions, 24h chart + table, last-observed limits & data-quality flags | Summary cards (API-equiv, processed, fresh, input, cached, cache hit %, output), token composition bar, Models & Efforts accordions, 24h chart + table (UTC-hour re-projected), optional CLI quota & quality flags | — |
| **Last 30 Days Tab (`month`)** | Rolling 30 civil-day summary + daily 6-metric chart + composition chart + table with expandable per-day 24h drill-down | Same + indexed-subtotal progress indicator; per-day hourly drill-down served instantly from rolling 30d hourly sidecar | Same; per-day hourly drill-down computed in memory from indexed UTC-hour buckets | — |
| **All Time Tab (`all`)** | Summary + **Weekly API-Equivalent Value** chart/table + Monthly chart/table with Month -> Day -> Hour drill-down (+ Sharing Workspace when Claude-only) | Same (+ Sharing Workspace when Codex-only & achievements enabled) | Same (Weekly Value splits `gemini` & `claude-gpt` pools and excludes 100%-saturated pools) | Side-by-side All-Time token cards + per-provider Weekly Value panels + unified Sharing Workspace (never sums USD/quotas) |
| **Sessions Tab** | Sortable/searchable table; 7d/30d/All + model filter; Resume in official `anthropic.claude-code` or terminal (`sessionResume.js`); Delete to OS trash; Read-only Conversation Log viewer (`conversationLog.js`, `enableScripts: false`, last 10 rounds) | Sortable/searchable threads (recent 1,000); 7d/30d/All + model filter; Role badges (`root`, `subagent`, `approval-reviewer`); Parent task link; Effort badges; Structural counts (patches, tools, compactions); memory-only path-redacted titles | Sortable/searchable conversations; 7d/30d/All + model filter; `root` vs `subagent` role; `invoke_subagent` call count; Effort breakdown from model suffix | — |
| **Projects Tab** | **Project Usage Matrix** (30d/90d x Day/Week/Month x Heatmap/Stacked Bar/Stacked Area + project filter up to 200) + Git-repo grouped expandable table + opt-in Cost/msg | **Project Usage Matrix** (same 3 views, scales, filters) + Sortable project table (directory name, threads, processed/fresh/cached/output/reasoning, last active) | Shows `Unattributed` summary only (intentionally does **not** read Antigravity SQLite state where workspace paths live) | — |
| **Content / Recommendations Tab (`content`)** | Content token breakdown (prompts, tool results, assistant text/thinking/hidden thinking, tool calls, skills, framework overhead, calibrated to billed totals) + **BYOK AI Advice** + **Usage Optimizer** + **Usage Diagnostics** + **Cache Warmth** + **Experimental Insights** (5 cards) + **Top-10 Costliest Messages** | **Recommendations**: 5 deterministic numeric-only structural insights (`codexInsights.js`) + paste-ready constraints + **Advice Effectiveness** local comparison loop + **Usage Diagnostics** (zero prompt reading) | **Disabled / Not shown** | — |
| **Branches Tab** | Sortable per-git-branch cost/token/session table (`renderBranchData`) | — | — | — |
| **Workflows Tab** | Dynamic workflow runs (`subagents/workflows/wf_*`, ultracode dispatch), expandable per-agent breakdown, cross-agent cache-hit diagnostic, 30d cost share strip (`renderWorkflowData`) | — | — | — |
| **Achievements Tab** | Optional (`enableAchievements`, default ON): 50 themes / 178 rules, showcase editor, filters, recalibrate, share SVG | Shared Achievements tab (when enabled) | **Explicitly excluded** (`provider !== 'antigravity'`) | — |
| **Settings Tab (`settings`)** | 6 grouped sections (`General`, `Providers`, `Features`, `Status Bar`, `Data`, `AI Advice`) + **Local Data Controls** live inventory table & 8 granular reset/rebuild actions | Provider-filtered settings + Local Data Controls | Provider-filtered settings (incl. opt-in `antigravity.quota.enabled`) + Local Data Controls | Redirects to default provider if `settings` requested |

### 2.2 Charts, Metrics, Filters & Drill-Downs

1. **6-Metric Interactive Bar Charts + Stacked Composition Charts** (`out/webview.js`):
   - **Claude**: `Cost`, `Input Tokens`, `Output Tokens`, `Cache Creation`, `Cache Read`, `Messages`.
   - **Codex**: `API-equivalent cost`, `Processed`, `Uncached usage (Fresh)`, `Output`, `Reasoning`, `Threads`.
   - **Antigravity**: `API-equivalent cost`, `Processed`, `Uncached usage (Fresh)`, `Input`, `Cached input`, `Output`.
   - Every time-series surface (`Today` hourly, `Last 30 Days` daily, `All Time` monthly) pairs a metric-switchable bar chart with a stacked composition bar chart and a scrollable tabular breakdown.
   - **Zero-filled display ranges** (`out/displayRange.js`): `completeDisplayRange` zero-fills all 24 clock hours on complete days (never inventing fake zeros for incomplete/partial Codex ranges).
   - **3-level drill-down**: `All Time (Monthly)` -> click month -> `Daily breakdown` -> click day (within rolling 30d for Claude/Codex, or any indexed day for Antigravity) -> `24-hour breakdown`.
2. **Project Usage Matrix** (`out/projectChartProjection.js`, `out/webview.js` lines 8506–8699):
   - Default ON (`showProjectUsageMatrix`), available for Claude and Codex.
   - Controls: **Range** (`Last 30 days` / `Last 90 days`), **View** (`Heatmap` / `Stacked Bars` / `Stacked Area SVG`), **Scale** (`Day` / `Week` / `Month`), **Project Filter** (up to 200 projects, represented by machine-salted SHA-256 handles so raw project paths never enter Webview state; `All` / `None` / auto-normalization if a filtered project disappears).
   - Top 40 rows in heatmap (first 12 shown, expandable); top 6 series + `Other projects (N)` bucket in stacked bars/area; explicit hatching for `unknown` coverage and partial-coverage indicators (never bridges across `null` gaps in SVG polygons).
3. **Opt-in Efficiency, Insights & Diagnostics** (`out/webview.js`, `out/dataLoader.js`, `out/codexInsights.js`, `out/usageDiagnostics.js`, `out/quotaPace.js`):
   - **Efficiency Chips** (`showEfficiency`, default OFF, Claude): `Cost / message`, `Tokens / message`, realized `Cache savings` (`cacheRead * (inputRate - cacheReadRate)`), Cost/msg column in Projects, and **Cache Warmth** (empirically estimated prompt-cache warm window in minutes from idle-gap hit rates, cached weekly).
   - **Today's Usage Attribution** (Claude Today tab, always computed for `>=5%` cost-weighted shares): `Large context`, `Long sessions`, `Subagent-heavy`, `Workflows`, and top attributed `Skill`.
   - **Experimental Insights** (`showInsights`, default OFF, Claude Content tab, cached for 7 days in `getAnalysis()`):
     1. *Cache-churn bill* (`wastedUsd >= $0.50`, split into `idle gaps` vs `model switches`).
     2. *Cache warmth by model* (per-model estimated warm window in minutes, hit rate, token volume).
     3. *Big one-shot turns* (`%` of output from single turns `>4k` tokens + largest turn size).
     4. *Your active hours* (24-hour sparkline highlighting busiest 4-hour window in user timezone).
     5. *Skill ROI* (`output tokens / $` per Claude Code `>=2.1` tagged skill/plugin).
     *(Note: `modelRightsizing` exists as dormant scaffolding in `dataLoader.js` and is intentionally NOT rendered—comments in `webview.js:10080` explain that output size is a weak proxy for task difficulty.)*
   - **Top-10 Costliest Messages** (`showCostliestMessages`, default OFF, separate privacy opt-in from `showEfficiency` because it renders up to 4,000 chars of prompt text): ranks single Claude turns by USD cost; expands to show prompt, **Main cost driver** (`cache writes (miss)` vs `output` vs `uncached input` vs `cache reads`), cache-hit %, elapsed gap since previous turn (`⚠ past cache TTL` if `>5m`), likely cache-miss cause (model switch vs idle gap), per-bucket USD split, model, skill/plugin, and project.
   - **Codex Deterministic Structural Insights** (`out/codexInsights.js`, `codex.optimization.enabled`, default ON): 5 purely numeric rules with quantified evidence pills and paste-ready constraint prompts (zero prompt reading):
     1. `multi-agent-share` (subagent fresh share)
     2. `effort-comparison` (high/xhigh/max/ultra vs medium/low effort fresh share)
     3. `post-patch-tool-intensity` (post-patch tool calls per patch call)
     4. `cache-context` (processed-to-fresh replay ratio, cache hit `<55%`, compactions)
     5. `approval-reviewer-share` (approval-reviewer thread overhead)
   - **Usage Diagnostics** (`showUsageThroughput` / `showUsageChange`, both default OFF, Claude & Codex): closed-day-over-closed-day token deltas by `model` and `role`, plus throughput metrics (`out/usageDiagnostics.js`).
   - **Weekly Quota Pace** (`showWeeklyQuotaPace`, default OFF, Claude & Antigravity): O(1) projection `forecast = usedFraction / elapsedFraction` (`out/quotaPace.js`, `out/quotaPaceSource.js`).
4. **Sharing & Export Workspace** (`out/apiHeatmap.js`, `out/heatmap.js`, `out/shareCard.js`, `out/githubHeatmapPublish.js`, `out/webview.js`):
   - **4 unified presentations**:
     1. *Combined Activity / API-Equivalent Heatmap* (`combinedHeatmap`): supports provider selector (`all` / `both` / `claude` / `codex` / `antigravity`), metric (`tokens` vs `apiEquivalent`), presentation (`standard` vs `compact`), range (`30d` / `90d` / `year`), intensity mode (`quantile` / `logarithmic` / `linear`), 5 palettes (`academicViolet`, `claudeOrange`, `codexBlue`, `githubGreen`, `custom` hex color), `showAmounts` opt-in, custom title (max 80 chars), privacy disclosure checklist, SVG export, and Markdown copy.
     2. *Claude Share Card* (`claudeShareCard`): ranges (`last30`, `week`, `month`, `year`, `today`, plus any of the last 12 specific calendar months), scope (`overall`, `by project`, `by top-20 session`), 4 themes (`claudeClassic`, `claudeCream`, `auroraDark`, `auto`), 10 section checkboxes (`totalTokens`, `estimatedCost`, `cacheEfficiency`, `topModel`, `sessions`, `tokenComposition`, `rhythm`, `badge`, `messages`, `projectName`), `fullNumbers` toggle.
     3. *Legacy Claude Heatmap* (`claudeHeatmap`): 53-week SVG export + explicit-consent **Publish to GitHub** (`public_repo` scope only).
     4. *Achievement Share SVG* (`achievements`): select up to 9 earned badges into an exportable SVG card.
5. **BYOK AI Advice, Advice Effectiveness Loop & Usage Optimizer** (`out/advisor.js`, `out/adviceEffectiveness/*`, `out/webview.js`):
   - Default OFF; supports Anthropic Messages API or OpenAI-compatible Chat Completions endpoint (`advice.apiUrl`, `advice.model`, `advice.apiFormat`, `advice.apiKey` in `SecretStorage`).
   - **Usage Optimizer** (`advice.optimizer.enabled`, default OFF): rewrites a rough draft prompt with 3 optional lenses (`resolve`, `distil`, `aesthetic`) into a copyable plain-text prompt + recommended Claude settings (Effort / Thinking / Model).
   - **Advice Effectiveness Loop** (`advice.effectiveness.enabled`, hidden experimental v2.3.1 candidate): 5-step spine (`Observation -> Evidence -> Recommendation -> Action -> Result`), local feedback (`helpful` / `not-helpful` / `applied` / `snooze`), and local comparable-task pairing for Codex (`comparisonProduction.js`, `comparisonResult.js`) evaluating whether applied recommendations improved token efficiency without violating quality guardrails.
6. **Commands (all 20) & Local Data Controls** (`package.json`, `out/settings.js`, `out/localDataControls.js`):
   - **Core commands**: `showDetails`, `refresh`, `openSettings`, `refreshPricing`, `getAdvice`, `showLogs`, `exportHeatmap`, `exportShareCard`, `publishHeatmapToGitHub`, `previewWhatsNew`.
   - **Data & maintenance commands**: `manageLocalData`, `rebuildCodexIndex`, `rebuildAntigravityIndex`, `clearQuotaHistory`, `clearAdviceData`, `resetUiState`, `resetSharingPreferences`, `clearByokSecret`, `clearAllDerivedData`, `recalibrateAchievements`.
   - **Settings storage split**: Only **4 settings** live in VS Code `settings.json` (`dataDirectory`, `codex.dataDirectory`, `antigravity.dataDirectory`, `language`); **~45+ operational settings** live in `globalState` (`ccu.setting.*`) editable in-dashboard; **1 secret** (`advice.apiKey`) lives exclusively in VS Code `SecretStorage` (`claudeCodeUsage.secret.advice.apiKey`).
   - **Local Data Controls panel** (`renderLocalDataControls`): renders a live 7-column inventory table (Category, Location, Schema, Size/Count, Date Range, Network, Clearability) and 8 granular reset/rebuild buttons (including per-scope quota history clearing).

---

## 3. Data Sources, Incremental Indexing & Performance Mechanics

### 3.1 Exact Local Data Paths & Quota Sources

| Provider | Log & Metadata Paths (Resolution Order) | Credentials / Quota Sources |
|---|---|---|
| **Claude Code** (`out/claudeUsageFiles.js`, `out/claudeApiClient.js`) | 1. `claudeCodeUsage.dataDirectory`<br>2. Comma-separated `CLAUDE_CONFIG_DIR`<br>3. XDG (`$XDG_CONFIG_HOME/claude` or `~/.config/claude`) + `~/.claude`<br>Scans `projects/**/*.jsonl`, including `<proj>/<session>/subagents/` and `subagents/workflows/wf_*/agent-*.jsonl` + `agent-*.meta.json`. | `<profile>/.credentials.json` (plus macOS Keychain `Claude Code-credentials` **only** for the default `~/.claude` profile to prevent cross-account leaks, issue `#89`).<br>OAuth usage endpoint: `GET https://api.anthropic.com/api/oauth/usage` with header `anthropic-beta: oauth-2025-04-20`.<br>Token refresh: `POST https://platform.claude.com/v1/oauth/token` with public `client_id: 9d1c250a-e61b-44d9-88ed-5944d1962f5e`, persisting rotated tokens back to disk. |
| **OpenAI Codex** (`out/providers/codex/codexManifest.js`, `codexIndex.js`) | 1. `claudeCodeUsage.codex.dataDirectory`<br>2. `CODEX_HOME`<br>3. `~/.codex`<br>Allowlists **regular files only** under `sessions/**/*.{jsonl,jsonl.zst}` and `archived_sessions/**/*.{jsonl,jsonl.zst}` (rejects symlinks/FIFOs via `O_NOFOLLOW \| O_NONBLOCK`).<br>Separately streams `session_index.jsonl` for memory-only, path-redacted `id -> thread_name` titles. | **Never reads `auth.json` or SQLite** and makes **zero network calls**.<br>Extracts last-observed `rate_limits` (primary 5h window, secondary 7d window, credits) directly from JSONL `token_count` events (`codexParser.js`, `codexQuotaHistory.js`). |
| **Antigravity** (`out/providers/antigravity/antigravityDiscovery.js`, `antigravityQuota.js`) | 1. `claudeCodeUsage.antigravity.dataDirectory` (accepts root, `brain/`, or `.system_generated/logs/`)<br>2. Default roots: `~/.gemini/antigravity` and `~/.gemini/antigravity-cli`<br>Scans `brain/<convId>/.system_generated/logs/transcript.jsonl`. Enforces symlink-escape rejection via `lstat` + `realpath` + `isInsideRoot`. Does **not** read SQLite state. | **Opt-in only** (`antigravity.quota.enabled`, default `false`).<br>Spawns `agy -p /usage --output-format json` (`30s` timeout, `512 KiB` maxBuffer, `5m` auto cooldown, `15s` manual floor, `[1m, 5m, 15m]` backoff, single-flight).<br>Windows `.cmd`/`.bat` shims invoked safely via `cmd.exe /d /s /c` + metacharacter rejection + `windowsVerbatimArguments: true` (avoids Node `EINVAL`). |

> **Notable Claude OAuth Network Gotcha (`out/claudeApiClient.js`)**: Anthropic's `/api/oauth/usage` endpoint occasionally rejects Node's `fetch` TLS ClientHello fingerprint (JA3/JA4) with `403 "Request not allowed"`. `claudeApiClient.js` detects this, latches `preferCurl = true`, and seamlessly falls back to system `curl`. It also re-reads `.credentials.json` from disk before refreshing (in case Claude Code CLI already rotated the refresh token), enforces a 60s cooldown on HTTP `429`, and retries once on `401`. Multiple VS Code windows share quota observations via `globalStorageUri/quota-observations-v2.json` keyed by a machine-salted HMAC of the refresh token (`claudeQuotaIdentitySignal`).

### 3.2 Native Zstd Support for Codex Logs (`out/providers/codex/codexZstd.js`)

Added in v2.5.0 to read compressed Codex logs (`.jsonl.zst`) with strict safety and zero third-party dependencies:
- **Capability detection**: Uses Node's native `zlib.createZstdDecompress` (**requires Node 22.15+ / 23.8+**). On older Node runtimes (e.g., Node 20), fails gracefully with `zstd-unsupported` while retaining the last-good indexed snapshot.
- **RFC 8878 18-byte header inspection (`inspectCodexZstdHeader`)**: Before decompressing anything, reads only the first `<=18` bytes to enforce:
  - Standard zstd magic (`0xFD2FB528`), single frame only (rejects concatenated multi-frame streams), **no dictionary ID**, and an **explicit Frame Content Size (FCS)**.
  - Hard anti-zip-bomb ceilings: **4 GiB** max decoded / replay size, **2 GiB** max physical file size, **64 MiB** max window size.
- **Collision precedence & warm refreshes**: If both `<stem>.jsonl` and `<stem>.jsonl.zst` exist in the same directory, plain `.jsonl` wins (the HMAC file key strips `.zst`). On warm refreshes, unchanged `.zst` files read at most 18 header bytes and perform **zero body decompression**.

### 3.3 Incremental Indexing, Deduplication & Worker Architecture

The extension actually implements **three distinct indexing engines** that evolved over successive versions (a rich source of lessons learned):

| Dimension | Claude (`claudeIncrementalIndex.js`) | Codex (`codexIndex.js` + Worker/Pool) | Antigravity (`antigravityIndex.js`) |
|---|---|---|---|
| **Persistence** | **In-memory only** (rebuilt cold per Extension Host start) | **Persistent schema-3 JSON** (`globalStorageUri/codex-index-v1-<HMAC>.json`), HMAC binds home + salt + timezone; can read-only adopt up to **16 sibling timezone checkpoints** within 256 MiB budget | **Persistent schema-1 JSON** (`globalStorageUri/antigravity-index-v1-<hmac>.json`) |
| **Concurrency** | Concurrent `stat` fan-out (**concurrency=8** — specifically tuned to mitigate Windows antivirus/FS filter-stack overhead) | Dedicated `worker_threads` coordinator (`codexIndexWorker.js`) + adaptive `CodexFilePassPool` (`min(6, floor(cpus/2))` workers, capped at **2** if `.zst` present, ordered apply frontier backpressure = `2 * workers`) | Dedicated `worker_threads` worker (`antigravityIndexWorker.js`) |
| **Append-Tail Detection** | **64-byte tail signature** + valid-EOF newline boundary check; if unchanged prefix & `size > prevSize`, parses only appended tail | Tracks `byteOffset`, `size`, `mtimeMs`, `ino`, and `lastLineHash` (`codexJsonlScanner.js`); `.zst` files use 18-byte header check + full stream on change | Tracks `ino`, `size`, `byteOffset`, `hadTruncation`, and `maxStepIndex`; append-tail accepted **only** if all new rows have `step_index > maxStepIndex` (otherwise single-file rescan) |
| **Invalidation & Stability** | **Fractional `stableDiscoveryRanks`** prevents inserting/deleting a file from re-tagging all downstream files (eliminated 15–40s CPU spikes); mid-file rewrite/delete re-reads only affected file + UUID claimants (**976 files / 1.58 GB corpus**: `19.3s -> 0.8s` rewrite, `30s -> 1s` & 0 body reads on delete); copy-on-write buckets; `LayeredAnalysisSeenUuids` (max 64 layers before O(U) compaction) | Explicit per-mode I/O budgets: **Backfill** (`16,384` passes / `64 GiB`), **Foreground manual Refresh** (`512` passes / `2 GiB`), **Background** (`64` passes / `128 MiB`), `1 MiB` chunk & line cap; coarse atomic checkpoints (`10s` / `2 GiB` / `256` passes); `250ms` coalesced UI progress | Explicit per-mode I/O budgets: **Background** (`16 MiB` / `24` files), **Foreground** (`64 MiB` / `256` files), **Backfill** (`128 MiB` / `1,024` files) |
| **Deduplication & Lineage** | Cross-file dedup by `messageId-requestId` (resolving omitted `requestId` when sole request for `messageId`), keeping **largest 4-bucket `tokenSum`** (prevents Claude `stats-cache` thinking+text double-counting and proxy zero-placeholder overwrites) | 1. **Per-event replay dedup**: `tokenSnapshotSignature(total, last)` per pseudonymous `rate_limits.limit_id` (32-entry LRU) or immediately prior snapshot.<br>2. **Fork-prefix dedup** (`codexLineage.js`): packed 16-byte SHA-256 event fingerprints (1,024 per base64 block) detect copied fork prefixes inside verified parents; iterative DFS (`createLineageDepthResolver`, tested to 10k depth).<br>3. **Active/archive exact-copy dedup** (`codexDedup.js`): deduplicates only when both files are verified and numeric/structural signatures match; ambiguous duplicates flagged via `ambiguousSessionGroups` | Per-file dedup by `step_index` (**last-wins**); handles `PLANNER_RESPONSE` and `CHECKPOINT` rows (flagging `checkpoint-without-model`, `error-step-tokens`) |
| **Hourly Drill-Down Storage** | Derived in-memory from parsed records | **Separate sparse rolling 30-day hourly sidecar** (`today.days`), evicting day 31 -> instant day-click drill-down with **zero JSONL reads** | **UTC-hour buckets (`utcHours`)** inside the index (spilling to `utcDays` only if `>720` distinct hours in a single conversation) -> **instant timezone re-projection and Month -> Day -> Hour drill-down in memory with zero timezone-triggered rebuilds!** |

> **Standout Architectural Gem**: Antigravity's **UTC-hour bucket** index design (`antigravityIndex.js`) is markedly cleaner than Codex's timezone-bound schema-3 index + sibling adoption + separate 30d hourly sidecar. Storing compact UTC-hour aggregates per file means changing the user's timezone never invalidates the disk index and supports instant hourly drill-downs across arbitrary dates—not just the last 30 days.

### 3.4 Webview Responsiveness, Live-Patching & Lifecycle Control

- **Marker-Delimited Live DOM Patching** (`out/dashboardRefreshClient.js`, `out/webview.js` lines 3100–3162): Rather than replacing `webview.html` on every refresh (which destroys scroll position, active inputs, and `<details>` open state), updates inside `<!-- ccu-live-panel:start --> ... <!-- ccu-live-panel:end -->` are pushed via `postMessage({ command: 'dashboardDataPatch', ... })` whenever `structureKey` matches. The client script preserves:
  - Active page anchor and keyboard focus (with 2 transient fallback targets via `data-refresh-focus-fallback`).
  - `<input>` / `<textarea>` selection ranges.
  - Horizontal and vertical scroll offsets across 10 scroller classes using privacy-safe structural landmark keys.
  - Active scroll deferral (`120ms` quiet window, `500ms` max wait) so patches never fight the user mid-scroll.
  - Automatic full-document fallback if patch acknowledgement fails.
- **Layered Render Caches** (`out/webview.js`):
  - `dataPanelCache`: bounded single-entry HTML cache per `provider:tab`, keyed by object-reference equality of underlying snapshots + display tuple. Notably, the time bucket in `displayKey` ticks every **minute** only for `today` (live quota countdown) and every **hour** for historical tabs so idle minute ticks never re-render heavy history DOM.
  - `todayAttributionCache`, `weeklyUsageCache`, `projectChartCache` (`WeakMap` per snapshot, max 12 projections), `analysisCache` (7-day TTL), and per-artifact sharing preview caches.
- **Background Work & Resource Lifecycle** (`out/backgroundWorkState.js`, `out/resourceOwnership.js`):
  - `BackgroundWorkState` enforces exponential failure backoff (`1m` -> `1h`) and a `5m` no-progress cooldown so corrupt/stalled corpora never spin CPU indefinitely.
  - `ResourceOwnershipRegistry` tracks and guarantees clean teardown of every timer, file watcher, worker thread, in-flight request, and backfill task on deactivate or config change.

---

## 4. Accounting Semantics, Privacy & Security Invariants

### 4.1 Cross-Provider Token Accounting Semantics (Critical Differences!)

One of the highest-impact findings of this audit is that **providers report incompatible token semantics in their raw logs**. `growthjack.claude-code-usage` explicitly normalizes each at its parser boundary:

| Provider | Raw Log Fields | What `input_tokens` Means | Cache Semantics | Reasoning / Output Semantics | Total Processed Formula |
|---|---|---|---|---|---|
| **Claude Code** (`dataLoader.js`, `pricing.js`) | `input_tokens`, `output_tokens`, `cache_creation_input_tokens` (split into `ephemeral_5m` & `ephemeral_1h`), `cache_read_input_tokens` | **Uncached** fresh input only | Separate `cache_creation` (`1.25x` for 5m TTL, `2.0x` for 1h TTL) and `cache_read` (`0.1x`) | `output_tokens` includes thinking tokens; content analysis detects `hiddenThinking` when empty text carries a `signature` | `input + cache_creation + cache_read + output` (4 disjoint buckets) |
| **OpenAI Codex** (`codexParser.js`, `codexUsage.js`) | `last_token_usage` (preferred) / `total_token_usage` (fallback): `input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens` | **Total input INCLUDING `cached_input_tokens`** (`freshInput = max(0, input - cachedInput)`) | `cached_input_tokens` is a **subset** of `input_tokens` (no separate cache-write bucket) | `reasoning_output_tokens` is a **subset** of `output_tokens`. **Gotcha**: `last_token_usage.total_tokens` is active context window size, **NOT** attributed usage! | `processed = input + output`; `fresh = (input - cachedInput) + output` |
| **Antigravity** (`antigravityParser.js`, `antigravityUsage.js`) | `usage.input_tokens`, `usage.cache_read_tokens`, `usage.output_tokens` | **OPPOSITE of Codex**: `input_tokens` is **uncached fresh input ONLY**! | `inputTotal = input_tokens + cache_read_tokens` (verified against live transcripts in `antigravityParser.js`) | Effort/tiered suffixes parsed from model ID (e.g., `gemini-4-hydrogen-tiered-high` -> `baseModel` + `effort`) without mutating displayed ID (`antigravitySchema.js`) | `processed = (input_tokens + cache_read_tokens) + output_tokens`; `fresh = input_tokens + output_tokens` |

> **Warning for AgentDeck**: Porting Codex's `freshInput = input - cachedInput` formula blindly to Antigravity (or vice versa) will silently double-subtract or double-count cached tokens. Each provider adapter **must** explicitly document and test its `input_tokens` inclusion contract.

### 4.2 Four-Tier Pricing Engine & Unknown-Model Handling (`out/pricing.js`)

Rather than a single loose lookup, `pricing.js` intentionally exposes **4 distinct pricing lookup modes** to match each surface's accuracy contract:

1. **`getModelPricing`** (Claude interactive dashboard): Custom overrides (JSON map supporting `0` / `"ignore"` and prefix wildcards like `gateway/*`, capped at 64 models / 16 KiB) -> AWS Bedrock (+10% in-region surcharge if `pricingBackend === 'aws-bedrock-in-region'`) -> LiteLLM runtime JSON (single-flight HTTPS fetch capped at 16 MiB / 16,384 models / 15s deadline) -> built-in exact table -> family inference -> generic Sonnet fallback (warning capped at 128 distinct unknown models per lifetime).
2. **`getCurrentEstimatePricing`** (API-equivalent heatmaps): Omits the generic Sonnet fallback so unknown models stay unpriced rather than silently priced as Sonnet.
3. **`getExactModelPricing`** (Codex & Weekly Value audit): Bedrock/built-in exact match **only** (no LiteLLM, no family guess). Unknown models stay `Unpriced (—)` and reduce the displayed **pricing coverage %**.
4. **`getStrictModelPricing`** (Antigravity): Custom overrides -> LiteLLM -> built-in exact match **only** (no family guess).

### 4.3 API-Equivalent Cost vs Subscription Quota, Weekly Value & Quota Pace

- **API-Equivalent Framing**: Everywhere Codex or Antigravity (or Claude Pro/Max) shows USD, copy explicitly labels it **API-equivalent cost** (*"Estimated from currently indexed tokens at current official API rates; not a bill or subscription charge"*) alongside priced-model coverage (`{coverage}%`).
- **Weekly API-Equivalent Value** (`out/weeklyValue.js`, `out/quotaObservationStore.js`, `out/antigravityQuota.js`):
  - Reconstructs non-overlapping 7-day billing windows anchored to the newest valid quota reset timestamp (falling back to Monday UTC calendar weeks labeled as `usageOnly`).
  - Extrapolates full weekly allowance value as `fullEquivalent = usedThroughObservedAt / usedFraction`, combining multiple samples via an **evidence-weighted median** (`confidence * attribution * flags * boundary * recency * coverage`).
  - Persists observations in `quota-observations-v2.json` with 180-day retention and boundary-preserving compaction to `<=512` rows per series.
  - **Antigravity Overages Protection (`antigravityQuota.js`)**: Splits pools cleanly into `gemini` and `claude-gpt` and **excludes 100%-saturated pools (`usedPercent >= 99.5`)** from extrapolation because Antigravity paid AI-Credits overage continues accumulating tokens at `100%` utilization and would wildly corrupt inferred weekly allowance value.
- **Weekly Quota Pace** (`out/quotaPace.js`, `out/quotaPaceSource.js`):
  - Default OFF (`showWeeklyQuotaPace`). Pure O(1) projection `forecast = usedFraction / elapsedFraction`.
  - Suppressed during the **first 6 hours** of a weekly window (high noise), marked stale after **30 minutes**, and **latches distrust** across account switches, window shifts, or counter drops until a verified 7-day rollover.
  - Deliberately **unavailable for Codex** because local Codex logs lack a verified account identity (switching ChatGPT accounts in the same `$CODEX_HOME` conflates rate-limit snapshots).
- **Compare Non-Summing Invariant** (`out/webview.js:3573-3620`, `out/apiHeatmap.js`):
  - Compare **never** sums USD costs or subscription quotas across Claude, Codex, and Antigravity (different tokenizers, cache rules, and pricing regimes make cross-provider totals misleading).
  - The Combined Activity Heatmap (`metric='tokens'`) sums processed tokens strictly as an **activity volume index** with mandatory methodology disclaimers.
  - Amount Heatmaps (`metric='apiEquivalent'`) **always** render stacked, visually separated per-provider SVG blocks (`composeAmountBlocks`) and never combine dollar totals across providers.

### 4.4 Privacy & Security Invariants

1. **Zero Raw Prompts/Bodies in Derived Indices**: Neither `codex-index-v1-*.json` nor `antigravity-index-v1-*.json` nor `quota-observations-v2.json` persists prompt text, code diffs, file paths, or tool outputs. Codex session titles from `session_index.jsonl` are path-redacted and held in memory only (`codexIndex.js`).
2. **Machine-Salted HMAC Keys & Opaque Handles**:
   - Index filenames, Codex per-file keys, Claude multi-window quota identity signals (`claudeQuotaIdentitySignal`), and Webview project-filter handles (`projectChartHandle`) use machine/profile-salted **HMAC-SHA256** so local paths and account credentials never leak into filenames or Webview state.
3. **Filesystem Hardening**:
   - Codex discovery rejects symlinks and FIFOs (`O_NOFOLLOW | O_NONBLOCK`); Antigravity discovery validates `lstat` + `realpath` + `isInsideRoot`.
   - macOS Keychain lookup for Claude credentials is strictly gated to the default `~/.claude` directory (`claudeApiClient.js`), preventing multi-profile cross-account leakage.
   - Read-only Conversation Viewer (`conversationLog.js`) opens with `enableScripts: false` and caps output to the last 10 prompt-to-prompt rounds (`<=2,500` turns, `4,000` chars/turn).
4. **WeakMap-Sealed BYOK Advice Boundary** (`out/advisor.js`, `out/adviceEffectiveness/payload.js`, `out/adviceEffectiveness/preparedRequest.js`):
   - **Aggregates-only by default**: Only 21 allowlisted numeric metrics and coarse model families (`opus`/`sonnet`/`haiku`, etc.) leave the machine unless the user explicitly checks separate consent boxes for prompt samples (max 20 samples / 1,000 chars each / 12 KiB total) or `userContext` (max 1 KiB).
   - **Exact-Byte Preview Seal**: Preparing a request seals `{ endpoint, apiFormat, model, bodyBuffer, sha256, consentGeneration, sourceRevision }` in a host-side `WeakMap` (`PreparedAiInvocation`). Endpoints with embedded URL credentials, query strings, or fragments are rejected. Clicking "Send" transmits the **exact previewed UTF-8 `Buffer`** without re-serializing; any consent/draft/data change invalidates the generation and blocks sending.
   - **BYOK Secret Isolation**: `advice.apiKey` is stored exclusively in VS Code `SecretStorage`, masked in UI, and excluded from `Reset All Settings` (`resetPreservesKey`).
5. **Zero-Network Sharing & Verified Local Export** (`out/webview.js` lines 2074–2338):
   - Previewing and exporting SVGs make **zero network calls**.
   - Every accepted preview is sealed with an opaque `previewId`, `documentId`, config key, and source references. Clicking Export freezes the immutable SVG bytes before opening the save dialog, writes the file, and **reads back the saved URI bytes to verify byte-for-byte equality** (`Buffer.equals`) before reporting success.
6. **Explicit-Consent GitHub Publish** (`out/githubHeatmapPublish.js`):
   - Requests `public_repo` scope only via VS Code's GitHub auth provider, probes the GitHub API to verify `private === false` (refusing private repos unless explicit), and requires modal confirmation naming the exact `owner/repo`, `branch`, `path`, and create-vs-overwrite mode before uploading.

---

## 5. Engineering Triage for AgentDeck

Evaluated against AgentDeck's dual-entrypoint architecture (`src/runtime/` standalone CLI/runtime usable with VS Code closed + `src/extension/` VS Code dashboard, `AGENTS.md` shallow OOP adapter pattern, and AgentDeck's core mission spanning quotas, hooks, live sessions, multi-account, and relay):

### Tier 1: Core Deep Analytics *(Must-Have — defines "as deep as Claude Code Usage")*
High value, foundational to deep usage visibility, and belongs cleanly inside `src/runtime/` so both CLI and VS Code dashboard consume the exact same projections:
1. **Persistent Incremental Usage Indexer (UTC-Hour Bucket Design)** — Adopt Antigravity's **UTC-hour bucket** index architecture + Codex's worker-thread / streaming-budget / append-tail discipline + Claude's concurrent `stat` fan-out (`concurrency=8`) and `messageId-requestId` dedup behind a shared OOP `UsageProviderAdapter` + `IncrementalUsageIndexer` in `src/runtime/`.
2. **Provider-Truthful Token Normalization** — Explicit adapter-level normalization handling Claude's 4 disjoint buckets (with 5m/1h cache-write TTLs), Codex's `input_tokens`-includes-cached + `reasoning`-inside-output + `last_token_usage` preference + fork-prefix lineage dedup, and Antigravity's `input_tokens`-is-fresh + `step_index` dedup + model-effort parsing.
3. **4-Mode Pricing Engine & Honest API-Equivalent Cost** — Exact/strict/estimate/dashboard lookup modes, custom JSON overrides (with wildcards), Bedrock +10% toggle, optional single-flight LiteLLM cache refresh, and explicit `pricingCoverage%` + `—` for unknown models.
4. **Full Multi-Scope Time-Series & 3-Level Drill-Down** — `Today` (24h zero-filled), `Last 30 Days` (rolling civil days + click-to-hour), `All Time` (monthly + Month -> Day -> Hour), with 6-metric bar charts and stacked composition bars.
5. **Sessions & Projects Analytics + Project Usage Matrix** — Searchable/sortable Sessions (role badges, effort, parent lineage, model/range filters), Git-grouped Projects, and the 30d/90d x Day/Week/Month Project Usage Matrix (Heatmap / Stacked Bars / Stacked Area) with privacy-safe handles.
6. **Weekly API-Equivalent Value & Weekly Quota Pace** — Reset-aligned 7-day windows, evidence-weighted median extrapolation, 180-day compacted observation history, Antigravity 100%-saturation overage exclusion, and O(1) pace projection (6h suppression, 30m staleness, discontinuity distrust latch).
7. **Non-Destructive Live Dashboard Updates & Multi-Provider Status Bar** — Preserve focus/scroll/open disclosures during background refreshes; add Anthropic OAuth JA3/JA4 `403` -> `curl` fallback and Windows `.cmd`/`.bat` safe spawn helper to AgentDeck's runtime.

### Tier 2: High-Value Differentiators *(Strong ROI, Moderate Scope)*
Clear user delight and actionable diagnostics without architectural drag:
1. **Deterministic Local Insights (Zero Prompt Upload)**:
   - *Claude*: Cache-churn bill (idle vs model switch), Cache warmth TTL by model, Big one-shot turns (`>4k`), 24h Active Hours peak window, Skill ROI, Today's Usage Attribution (`>=5%`), and Opt-in Efficiency Chips (`Cost/msg`, `Tokens/msg`, realized cache savings).
   - *Codex*: All 5 structural numeric insights (`multi-agent-share`, `effort-comparison`, `post-patch-tool-intensity`, `cache-context`, `approval-reviewer-share`) with paste-ready constraint prompts.
2. **Opt-in Costliest Turns & Sandboxed Conversation Log Viewer** — High debugging utility for "why did my session burn $8?" using `enableScripts: false` and 10-round cap, strictly gated behind an explicit privacy toggle.
3. **Compare Workspace (Non-Summing)** — Side-by-side provider accounting + per-provider Weekly Value timelines, upholding the strict non-summing invariant.
4. **Zero-Network SVG Sharing & Export** — Combined Activity / Stacked Amount Heatmap SVG (with palettes, quantile/log/linear scales, Markdown snippet) + Share Card SVG with immutable preview seal and save readback check.
5. **Native `.jsonl.zst` Support for Codex** — RFC 8878 18-byte header validator + hard decompression ceilings + graceful capability-detected fallback on Node <22.15.
6. **Local Data Controls & Diagnostics** — Live storage inventory table + granular rebuild/clear actions (`rebuildIndex`, `clearQuotaHistory`, `clearAllDerivedData`), plus Claude Branches & Workflows views.

### Tier 3: Optional / Deferred *(Build Only If Explicitly Requested)*
Valuable for a subset of power users, but nontrivial surface area and maintenance overhead:
1. **BYOK AI Advice + Usage Optimizer + Advice Effectiveness Loop** — Impressively engineered security boundary (WeakMap-sealed `PreparedAiInvocation`), yet adds BYOK key/endpoint/model configuration, prompt-rewriting UX, and multi-module comparable-task pairing state (`adviceEffectiveness/`). Better deferred until core AgentDeck analytics + hooks + relay are rock-solid.
2. **GitHub OAuth Heatmap Publish (`public_repo`)** — Nice convenience for GitHub profile READMEs, but local SVG export + copyable Markdown already covers 90% of users with zero OAuth scope friction.
3. **8-Locale i18n Catalog** — Maintaining high-craft translations across 8 languages slows down iteration; design copy structs cleanly for i18n later, start in English.
4. **Session Delete-to-Trash** — Risky destructive action on another tool's storage (`~/.claude/projects`); read-only posture + "Resume Session" is safer by default.

### Tier 4: Recommend Excluding / Bloat *(Do NOT Port)*
Honest engineering trade-off assessment:

| Feature / Pattern | Pros | Cons & Why AgentDeck Should Exclude It |
|---|---|---|
| **Gamified Achievements Subsystem** (~40 JS modules, 50 themes, 178 rules, 138 date handlers, 52+ PNGs) | Playful engagement hook for solo developers; unlocks visual milestone badges and shareable badge SVGs. | **Severe architectural bloat**: drives installed size to **17.1 MB** (52+ PNG emblems), spawns ~40 modules + a 64 KiB cross-process-leased envelope (`achievements-v2.json`) + 9 runtime evidence-domain latches, and **pollutes every provider indexer and `webview.js`** with live-tail provenance handshakes (`beginClaudeAchievementObservation`, `acceptCodexAchievementSnapshot`, `codexHourProof`, `codexAchievementOrigin`). Misaligned with AgentDeck's focused engineering cockpit and headless CLI runtime. |
| **Monolithic 18,622-line `webview.js`** | Zero frontend bundler needed. | Unmaintainable string concatenation mixing business projections, provider `if/else` branching, HTML templates, CSS, and client JS in one file. AgentDeck already has clean `media/dashboard.js` + `media/dashboard.css` + typed RPC (`docs/UI-DESIGN.md`). |
| **Dual Legacy + Unified Heatmap Renderers** (`claudeHeatmap` vs `combinedHeatmap`) & **Dormant Dead Code** (`modelRightsizing`) | Backward compatibility for legacy extension users. | AgentDeck is greenfield for SVG sharing—build **one** clean multi-provider SVG renderer from day one without legacy duplication. |
| **Extension-Host-Only Index Storage** | Convenient access to VS Code `globalStorageUri`. | Violates AgentDeck's core invariant (*"Keep the runtime usable with VS Code closed"*). All derived indices and quota histories must live under `~/.agentdeck/` (respecting `AGENTDECK_HOME`) and be readable by both CLI and Extension. |

---

## 6. Licensing, Assets & Porting Constraints

### 6.1 MIT License & Attribution Requirements
- `LICENSE.txt` is standard **MIT License** (`Copyright (c) 2025 GrowthJack`).
- **If any code, algorithms, pricing tables, or SVG generators are ported or adapted**:
  - Preserve the `Copyright (c) 2025 GrowthJack` MIT license notice and third-party attribution (matching AgentDeck's existing `AGENTS.md` policy for Quota Nexus, Frenemy/Snitch, Notifier, and Codex Accounts Manager).
  - Clean-room re-implementations of general engineering patterns (e.g., UTC-hour bucketing, RFC 8878 zstd header checks, weighted-median extrapolation, WeakMap request sealing) do not copy expression, but attributing architectural inspiration in `THIRD_PARTY_NOTICES` / module headers is good hygiene.

### 6.2 Third-Party Assets & Icon Caution
- **Do NOT reuse** raster PNG emblems (`assets/achievements/*.png`), the extension icon (`icon.png`), or screenshots (`images/*`) from `growthjack.claude-code-usage` without separately verifying their asset rights/provenance—MIT code licenses do not automatically guarantee unencumbered rights for every bundled graphic, and Tier 4 already recommends excluding achievements.
- Keep AgentDeck's UI vector-first (Codicons + programmatic SVGs) so the packaged VSIX and runtime archive stay under a few hundred kilobytes rather than ~17 MB.

### 6.3 Zero-Dependency Posture & Node.js Compatibility (`>=20` vs `22.15+`)
- `growthjack.claude-code-usage` proves that **zero runtime npm dependencies** is completely viable for incremental JSONL parsing, worker-thread pools, HMAC-SHA256 keying, SVG chart/heatmap generation, and OAuth/LiteLLM HTTP calls. AgentDeck should maintain this lean dependency posture.
- **Critical Node.js Version Constraint for Codex `.jsonl.zst`**:
  - `out/providers/codex/codexZstd.js` relies on Node's built-in `zlib.createZstdDecompress`, which was introduced in **Node 22.15.0** (and backported/shipped in **23.8.0+**).
  - Because AgentDeck targets **Node >=20** (and VS Code Electron runtimes vary across versions), AgentDeck **must** capability-detect `typeof zlib.createZstdDecompress === 'function'`:
    - When present (Node 22.15+ / newer VS Code Electron): decode `.jsonl.zst` natively with the same RFC 8878 18-byte header validation and size ceilings.
    - When absent (Node 20.x): gracefully surface a `zstd-unsupported` coverage flag for `.jsonl.zst` files without crashing or dropping plain `.jsonl` indexing, and avoid pulling in native C++ N-API bindings that complicate cross-platform Windows/macOS/Linux packaging.

### 6.4 Windows Native Compatibility & AgentDeck OOP Alignment
Concrete cross-platform constraints proven in `growthjack.claude-code-usage` that directly apply to AgentDeck (`AGENTS.md`):
1. **Windows Antivirus / FS Filter Stack**: Batch `fs.promises.stat` calls with bounded concurrency (`concurrency = 8`, as in `claudeUsageFiles.js`) instead of serial `stat` loops or unbounded `Promise.all` (which causes `EMFILE` / Defender stalls on large corpora).
2. **Windows `.cmd` / `.bat` Shims (`antigravityQuota.js`)**: Never spawn `.cmd`/`.bat` directly without shell quoting protections (`EINVAL` in modern Node due to CVE-2024-27980). Validate arguments against shell metacharacters and invoke via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
3. **Symlinks & Environment Overrides**: Honor `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `AGENTDECK_HOME`, and custom directory overrides; check `lstat` + `realpath` boundaries before reading files outside configured roots.
4. **Anthropic OAuth TLS Fingerprinting (`claudeApiClient.js`)**: Keep a `curl` fallback (or equivalent TLS transport fallback) when `fetch` receives `403 "Request not allowed"` on `api.anthropic.com/api/oauth/usage`.
5. **OOP Architecture Mapping (`AGENTS.md`)**:
   - Do **not** replicate `growthjack.claude-code-usage`'s `if (provider === 'codex') ... else if (provider === 'antigravity')` sprawl.
   - Model the analytics engine in `src/runtime/usage/` following `src/runtime/hooks/` (`UsageProviderAdapter` -> `ClaudeUsageAdapter`, `CodexUsageAdapter`, `AntigravityUsageAdapter` + `UsageProviderRegistry` + shared `IncrementalUsageIndexer` using UTC-hour buckets + `PricingCatalog` + `WeeklyValueService`), projecting normalized types from `src/shared/` to both the standalone CLI and the VS Code tabbed dashboard.
