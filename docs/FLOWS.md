# AgentDeck Core Flows & State Machines

This document defines the exact runtime flows, hook contracts, and state transitions for AgentDeck. Every diagram reflects SOL 6.2's existing invariants plus target contracts for remaining milestones.

---

## 1. Hook Dispatch → Event Store → Alert Router → Detached Delivery

All managed provider hooks invoke the single stable per-user launcher (`~/.agentdeck/launcher.cjs hook {provider} {event}`). Hot-path beat hooks must complete in **`<150ms`**, perform **zero network I/O**, bound stdin reads, and never disrupt the host CLI on failure.

```mermaid
sequenceDiagram
  autonumber
  participant CLI as Host CLI (Codex / Claude / AG / Cursor / Kimi)
  participant L as launcher.cjs (stable path)
  participant D as hooks/dispatch.ts
  participant ES as event-store + sessions/{hash}.json
  participant AR as alerts/router.ts
  participant DT as Detached Standalone Node (deliver-alert)

  CLI->>L: Spawn hook + JSON payload on stdin
  alt Runtime missing or corrupt
    L-->>CLI: Emit provider neutral JSON (Codex Stop/SubagentStop {}, Cursor subagentStart allow) and exit 0
  else Runtime loaded
    L->>D: dispatchHook(provider, eventName)
    D-->>CLI: Write required neutral stdout immediately before I/O
    D->>D: readStdinJson(bounded timeout <=1500ms) + normalizeHook()
    D->>ES: Write sanitized AgentEvent (staged in .tmp/) + update per-session file + write lock-free token to events/.seq
    alt Alertable kind (completion / input / failure)
      D->>AR: routeAgentEvent(event)
      AR->>AR: Check dedupe, mute, snooze, category, focus lease, min turn duration
      alt Delivery == queued
        AR-->>D: { id, delivery: queued }
        D->>DT: spawn(installedRuntime.node, [launcher.cjs, deliver-alert, id], detached) + unref()
      end
    end
    D-->>CLI: Exit 0 (errors swallowed; host CLI flow unaffected)
  end
  Note over DT: Runs after hook exits — claims alert atomically, fires OS toast/sound, marks sent or failed
```

### Provider Hook Contract Matrix

| Provider | Config Location | Format | Managed Events | Required Neutral Stdout | Timeout Cap | Latency / Invocation Notes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Codex** | `$CODEX_HOME/hooks.json` (`~/.codex/hooks.json`) | JSON (`hooks.{Event}[].hooks[]`) | `SessionStart`, `SessionEnd`, `UserPromptSubmit` (`async`), `PostToolUse` (`async`), `PermissionRequest`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt` | `Stop`, `SubagentStop`: `{}\n` | **`3s`** on `SessionEnd`/`Interrupt`; `5s` others | Preserve AgentDeck's existing array position on idempotent re-apply so `[hooks.state]` SHA-256 trust hashes do not churn; warn user to trust in `/hooks` on changes; `commandWindows` on Windows. |
| **Claude Code** | `$CLAUDE_CONFIG_DIR/settings.json` (`~/.claude/settings.json`) | JSON (`hooks.{Event}[].hooks[]`, exec-form `{ command, args }`) | `SessionStart`, `SessionEnd`, `UserPromptSubmit` (`async`), `PostToolUse` (`async`), `PostToolUseFailure`, `PermissionRequest`, `Notification` (`permission_prompt`, `idle_prompt`), `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure` | Empty stdout | `5s` | Exec-form `args` avoids shell quoting completely; token-based legacy matcher catches `claude-beat.mjs` (`""`, `beat`, `done`, `substart`, `subdone`) with double-quoted Windows node paths and unquoted POSIX Notifier paths; preserve third-party `claude-notifications` (`AskUserQuestion` + `hook-user-prompt.cjs`). |
| **Antigravity** | `~/.gemini/config/hooks.json` (owned `"agentdeck"` namespace) and workspace `.agents/hooks.json` | JSON | `PreInvocation`, `PostToolUse`, `Stop` (+ subagent enrichment via `AgyFeed`) | Empty stdout | `5s` | Write into owned **`"agentdeck"`** namespace (never overwrite unrelated namespaces); `--replace-legacy` removes recognized Frenemy/Notifier handlers from `"snitch"` / global / workspace configs while preserving `PreInvocation`. Test global+workspace coexistence before picking default scope; deduplicate by `(sessionId, toolCallId/turnId)` if both fire. |
| **Cursor** | `$CURSOR_HOME/hooks.json` or `{workspace}/.cursor/hooks.json` | JSON (`version: 1`, flat `hooks.{event}[]`) | `sessionStart`, `sessionEnd`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `subagentStart`, `subagentStop`, `stop` | `subagentStart`: `{"permission":"allow"}\n`; `stop`, `subagentStop`: `{}\n`; `beforeSubmitPrompt`: empty | `5s` (`failClosed: false`) | Replace legacy Notifier entries including `beforeShellExecution`, `beforeMCPExecution`, `afterAgentResponse`; prefer native quoting over PowerShell CLR wrapper whenever safe (`<150ms` budget). Cursor exposes no approval/input hook today — document as unsupported in Diagnostics. |
| **Kimi Code** | `$KIMI_CODE_HOME/config.toml` (`~/.kimi-code/config.toml`) | TOML (`[[hooks]]` tables via vendored `smol-toml`) | `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `TurnStarted`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionResult`, `Stop`, `StopFailure`, `Interrupt`, `SubagentStart`, `SubagentStop` | Empty stdout | `5s` | Preserve BOM, CRLF/LF, comments, and unrelated TOML tables; verify round-trip AST equality before write; token-based legacy matcher handles double-quoted Windows node paths too. |

---

## 2. Live Session & Subagent Lifecycle State Machine

Aligned with `src/shared/sessions.ts` and extended for per-session files (`~/.agentdeck/sessions/{hash}.json`), `~/.fleet`, `AgyFeed`, and Codex forked-rollout subagents.

```mermaid
stateDiagram-v2
  [*] --> ready : SessionStart (parent)
  [*] --> active : SubagentStart / Prompt / Fleet job start

  ready --> active : UserPromptSubmit / beforeSubmitPrompt / TurnStarted / PostToolUse
  active --> waiting : PermissionRequest / Notification permission_prompt
  waiting --> active : PermissionResult / PostToolUse / Prompt
  waiting --> waiting : Notification idle_prompt (preserve waiting)
  active --> ready : Notification idle_prompt (inferred idle)
  active --> active : PostToolUse / tool.failed / Heartbeat

  active --> finished : Stop / SubagentStop completed / Fleet done
  waiting --> finished : Stop / SubagentStop completed
  active --> failed : StopFailure / SubagentStop error / Fleet fail
  waiting --> failed : StopFailure / SubagentStop error
  active --> interrupted : Interrupt / SubagentStop aborted
  waiting --> interrupted : Interrupt / SubagentStop aborted

  finished --> active : New prompt event (UserPromptSubmit / beforeSubmitPrompt / TurnStarted)
  failed --> active : New prompt event
  interrupted --> active : New prompt event

  ready --> ended : SessionEnd
  active --> ended : SessionEnd
  waiting --> ended : SessionEnd
  finished --> ended : SessionEnd
  failed --> ended : SessionEnd
  interrupted --> ended : SessionEnd
  ended --> ready : SessionStart (reopen clears closedTurns and seenTurns)
```

### Deduplication, Concurrency & Reconciliation Rules
1. **Multi-Turn Subagent Fix**: `event-store.ts` and `alerts/router.ts` must ONLY treat `parentSessionId` as a strong deduplication key without `turnId` for lifecycle-once events (`SubagentStart`, `SubagentStop`). Multi-turn subagents emitting `UserPromptSubmit` / `Stop` without `turnId` must NOT be suppressed.
2. **Per-Session Storage (Zero Global Lock Contention)**: Store one compact file per session (`~/.agentdeck/sessions/{sha256(provider:sessionId)}.json`) holding `last` (1 latest action) + `trail` (up to 5 prior actions = 6 total), `turnStartedAt` (for `minimumDurationSeconds`), `projectLabel` (basename only), `contextPercent`, and `accountLabel`. Sibling sessions never lock against each other and 300+ tool calls on session A can never evict active/24h-silent session B.
3. **Lock-Free Change Notification**: After publishing an event file (staged in `~/.agentdeck/.tmp/`), write a unique token `${Date.now()}-${randomUUID()}` atomically to `events/.seq`. `ActivityPanel` watches `.seq` (no read-modify-write, no lock, no NTFS 15.6ms `mtime` race).
4. **Source Reconciliation**: Merge hook events and log readers (`AgyFeed`, Codex forked rollouts) by `(provider, sessionId)`: Antigravity subagents (`SYSTEM_MESSAGE` / non-`USER_EXPLICIT`) stay owned by the unified Antigravity reader; Codex forked rollouts preserve their `ordinal: 0` subagent `session_meta` instead of letting the parent's `ordinal: 1` `session_meta` overwrite `meta.id`.

---

## 3. Quotas, Pace Forecast, Usage Limit Reset Grants & Window Reset Watcher

```mermaid
flowchart TD
  TRIG["Trigger: Activation / Window Focus / Manual Refresh / Scheduled Window Reset / Statusline Push"] --> CACHE{"Per-(provider, profileHash, accountId) cache fresh?"}
  CACHE -- Yes --> UI["Return cached ProviderQuotaSnapshot"]
  CACHE -- No --> LOCK["Acquire short mutex (locks.ts) and re-check cache"]
  LOCK --> COLLECT["Run Provider Collector across ALL saved accounts (Codex rollout + saved OAuth accounts + opt-in grants / Claude statusline + read-only OAuth per saved profile / Antigravity agy hub per saved account / Copilot GitHub or gh / Cursor and Kimi activity)"]
  COLLECT --> SAVE["Write snapshot to ~/.agentdeck/quotas/ and append rolling sample to quotas/history/"]
  SAVE --> PACE["Compute Pace and Burn Rate (window elapsed % for tick, %/hr burn if >=2 samples and >=5m elapsed)"]
  SAVE --> GRANTS["Surface UsageResetGrant[] read-only sorted soonest expiration first to Quotas UI dropdown"]
  SAVE --> SCHED["Update WindowResetSchedule in quota-resets.json (keyed by provider + profileHash + accountId, 60s jitter bucket)"]
  SAVE --> LOWQ{"Any window <= lowQuota threshold or autoSwitch threshold?"}
  LOWQ -- Low quota crossed --> ALERT_LOW["routeAlert(lowQuota) once per reset cycle"]
  LOWQ -- Auto-switch opted in and unlocked --> ASW["Trigger Multi-Account Auto-Switch Flow"]
  SCHED --> WATCH{"Detached watch-quota-resets running and quotaReset enabled?"}
  WATCH -- Not running and enabled --> SPAWN["Spawn standalone Node via launcher.cjs (detached, guarded by leader lock)"]
  WATCH -- At deadline within 30m catch-up --> FIRE["routeQuotaReset() -> non-blocking desktop delivery -> mark handled"]
  PACE --> UI
  GRANTS --> UI
```

### Critical Disambiguation & Edge Cases
- **Window Reset Watcher Hygiene**: Inside its 15s loop, `watch-quota-resets` must re-read `alerts.json` settings and exit cleanly when `!desktopEnabled || !quotaReset`; wrap transient file reads in retry; dispatch `deliverDesktopAlert` non-blockingly so an 8s OS toast stall never delays sibling alerts. Scheduled window reset alerts fire for **all tracked saved accounts** (including optional masked `accountLabel` in the toast body, e.g., `Codex (Juho Work) · 5-hour window reached its scheduled reset`).
- **Claude Precedence & Token Policy**: Passive `claude-statusline` readings require zero credentials and stay always-available. When opt-in `agentDeck.claudeCode.fetchUsageLimits` is enabled, read Claude's token **strictly read-only** (never refreshing or mutating it), normalize `resets_at` across ISO-8601 strings / epoch seconds / epoch milliseconds, and merge OAuth limits + `UsageResetGrant[]` with statusline context cleanly.
- **Pace Boundary Guards**: Never emit `NaN`, `Infinity`, or noisy spikes (`999%/hr`). Require **`>=2` samples** in the current window and **`>=5m` elapsed** before displaying a burn rate; if `burnRate <= 0`, display `"Stable at current pace"`.
- **Expired Windows**: Any window with `resetsAt <= now` displays `"Reset due"` / `0%` effective usage in the status bar and triggers a backoff-protected collector re-read.

---

## 4. Multi-Account Switch & Opt-In Auto-Switch Flow (Codex, Claude Code, Antigravity)

```mermaid
flowchart TD
  START["Trigger: Manual Switch / CLI switch / Opt-in Auto-Switch on low 5h or weekly quota"] --> CHECK{"Auto-switch trigger?"}
  CHECK -- Yes --> GATE{"Opt-in enabled, now > lockUntil, and valid candidate exists?"}
  GATE -- No --> STOP["Do nothing (keep active account)"]
  GATE -- Yes --> RANK["Rank saved accounts by best remaining weekly (and 5h if enabled) quota"]
  CHECK -- Manual switch --> TARGET["Use user-selected target accountId"]
  RANK --> TARGET

  TARGET --> LOCK["Acquire account vault lock (~/.agentdeck/accounts/{provider}/switch.lock)"]
  LOCK --> SNAP["Backup active credential file to accounts/{provider}/backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json (keep newest 10)"]
  SNAP --> VERIFY["Verify target secret parses cleanly (Codex-only: optional background token refresh if enabled; Claude tokens stay read-only)"]
  VERIFY -- Invalid or corrupt --> ABORT["Abort safely — active credential untouched, report sanitized error"]
  VERIFY -- Valid --> SWAP["writeAtomically() target credential into provider home (Codex auth.json / Claude .credentials.json or Keychain / AG profile)"]
  SWAP -- Write failed --> ROLLBACK["Restore backup bytes atomically and report error"]
  SWAP -- Success --> META["Update accounts/{provider}/index.json (activeId, lockUntil)"]
  META --> NOTIFY["Emit autoSwitch alert + invalidate active quota cache + refresh UI"]
  NOTIFY --> APP{"Codex desktop app restart mode?"}
  APP -- off --> DONE["Done"]
  APP -- manual --> PROMPT["Show VS Code action: Restart Codex/ChatGPT app / Reload Window"]
  APP -- auto --> RESTART["Gracefully restart Codex/ChatGPT app if detected"]
  PROMPT --> DONE
  RESTART --> DONE
```

### Multi-Account Safety & OS Notes
1. **Claude Credential Storage Across OSes**: On Windows/Linux (and custom `CLAUDE_CONFIG_DIR`), swap `.credentials.json` atomically; on macOS, detect Keychain-managed credentials (`Claude Code-credentials`) and use a macOS Keychain adapter or report an explicit unsupported diagnostic rather than silently writing an unused file.
2. **Legacy Extension Safety**: Detect `wannanbigpig.codex-accounts-manager` via `vscode.extensions.getExtension(...)` and warn before enabling auto-switch so two extensions never race on `~/.codex/auth.json`. Support one-click non-destructive import from active credentials AND from `Codex Accounts Manager` backups/shared JSON.
3. **Zero Token Leakage**: `AutoSwitchEvent`, `alerts.json`, `events/`, and Diagnostics record only `accountId`, masked `accountLabel`, plan tier, and timestamp — never access or refresh tokens.

---

## 5. Durable No-Kill Relay & Cross-Agent Delegation Flow

All 5 CLI adapters (**`codex`**, **`claude`**, **`agy`**, **`copilot`**, **`kimi`**) expose synchronous tools (`ask_{agent}`, `ask_{agent}_write`) and durable async tools (`ask_{agent}_start`, `ask_{agent}_write_start`, `ask_{agent}_job_status`, `ask_{agent}_job_cancel`, `crew_job_*`) via `launcher.cjs mcp {agent}`.

```mermaid
sequenceDiagram
  autonumber
  participant DRV as Driver Agent (Codex / Claude / AG / Copilot / Kimi)
  participant MCP as launcher.cjs mcp {agent}
  participant DJ as relay/durable-jobs.ts
  participant RUN as Detached durable-runner.ts
  participant SUP as OS Supervisor (~/.agentdeck/bin/JobObject or POSIX PGID)
  participant WRK as Target CLI Worker (model and effort overrides)
  participant FL as ~/.fleet/jobs + Alert Router

  DRV->>MCP: ask_{agent}_write_start(prompt, workdir, allowed_files, model?, reasoning_effort?, timeout_seconds=0)
  MCP->>DJ: Validate paths + idempotency_key + claim isolated staging workspace
  DJ->>RUN: Spawn detached runner (timeout_seconds=0 => unlimited, maxSilenceS=86400)
  DJ->>FL: Write ~/.fleet/jobs discovery pointer { jobId, workdir, durableRunDir }
  DJ-->>MCP: Return { job_id, workspace_job_id, status: running } immediately
  MCP-->>DRV: Immediate return (survives MCP timeout, relay restart, VS Code close)

  RUN->>SUP: Launch target CLI atomically inside non-breakaway Job Object or POSIX PGID
  SUP->>WRK: Execute with piped stdin (Copilot), isolated cwd, model and effort flags
  loop While worker runs (even silent for hours)
    RUN->>FL: Update heartbeat + persist stdout.log, stderr.log, runner.log
    Note over RUN,WRK: timeout_seconds=0 => NEVER kill on silence or elapsed time
  end

  alt Driver calls ask_{agent}_job_cancel OR explicit timeout_seconds>0 expires
    RUN->>SUP: Terminate entire Job Object / -PGID process tree
  else Worker exits normally
    WRK-->>SUP: Exit code + output
  end

  SUP-->>RUN: Confirm 0 live processes => quiescence.state = verified_stopped
  RUN->>FL: Mark fleet job done/failed + routeAlert(relayJob) -> detached OS notification
  DRV->>MCP: ask_{agent}_job_status(job_id, working_directory)
  MCP-->>DRV: Return status, quiescence, log tails, enveloped output
  DRV->>MCP: crew_job_apply(working_directory, workspace_job_id)
  MCP->>DJ: Verify quiescence == verified_stopped, allowed_files scope, no external drift -> atomic apply
```

### Non-Negotiable Delegation Guarantees
1. **Default Unlimited Runtime**: `timeout_seconds` defaults to **`0`** (no watchdog kill) with `maxSilenceS = 86400` (24h) across all 5 adapters — including **Kimi** (upgraded from Frenemy 2.0.0's sync-only 570s cap).
2. **Honest Windows Containment (Zero `node-gyp`)**: Carry over Frenemy 2.0.0's C# non-breakaway Windows Job Object supervisor (`KILL_ON_JOB_CLOSE`), compiled on-demand via built-in .NET `csc.exe` and cached **once per user** under `~/.agentdeck/bin/windows-job-supervisor-{hash}.exe` (NOT inside each project repo), while keeping per-run state in `{project}/.worker-state/durable-jobs/runs/{id}/`.
3. **Cross-Workspace Discovery**: Every durable job writes a lightweight pointer `{ jobId, workdir, durableRunDir }` in `~/.fleet/jobs/` so the `Relay` tab discovers all running and recent durable jobs regardless of which folder VS Code has open.
4. **Sync Backstops & Quota Advisory**: Preserve `agy`'s high sync backstop (`tool_timeout_sec = 3600`) and startup-retry/lock serialization. Surface non-blocking `QuotaAdvisory` warnings when a target adapter's active account is `>=80%` weekly used.

---

## 6. Simple Sidebar → Deep Usage Explorer Handoff & UTC-Hour Worker Indexing

The Activity Bar sidebar (`agentDeck.dashboard`) stays completely dormant with respect to historical log scanning. Opening the singleton Main Editor `WebviewPanel` (`"AgentDeck: Usage Analytics"`) hydrates immediately from `~/.agentdeck/analytics/{provider}-{homeHash}.index.json` and offloads incremental byte-offset scanning to `node:worker_threads`.

```mermaid
sequenceDiagram
  autonumber
  participant SB as Simple Sidebar (Quotas) / Status Bar / CLI
  participant AP as AnalyticsPanel (Singleton Editor WebviewPanel)
  participant COORD as UsageAnalyticsCoordinator
  participant WRK as worker.js (node:worker_threads)
  participant SRC as Unified Source Readers (src/runtime/sources/)
  participant IDX as ~/.agentdeck/analytics/{provider}-{homeHash}.index.json

  SB->>AP: ui:openAnalytics / agentDeck.openAnalytics({ provider, tab })
  alt Panel already open
    AP->>AP: panel.reveal(panel.viewColumn, false) + postMessage(analytics:navigate)
  else Panel closed
    AP->>AP: createWebviewPanel('agentDeck.usageAnalytics', retainContextWhenHidden: false)
    AP->>COORD: readCachedSnapshots() (instant, non-blocking)
    AP-->>AP: postMessage(analytics:init) -> first paint in <100ms
  end
  AP->>COORD: refreshIncremental(provider) (single-flight + generation fence)
  COORD->>WRK: startPass(provider, budget, salt)
  WRK->>SRC: scanManifest(lstat concurrency=8, symlink/root-escape guard)
  alt All files unchanged (dev/ino/size/mtimeMs + <=18B Zstd header)
    WRK-->>COORD: Warm hit (0 JSONL body bytes read)
  else Appended or new files
    WRK->>SRC: streamByteRange([prevOffset, size)) -> UTC-hour buckets (YYYY-MM-DDTHH)
    loop Every 250ms (UI) / 10s or 256 passes (disk checkpoint)
      WRK-->>AP: analytics:progress (labeled "Indexed subtotal")
      WRK->>IDX: withFileLock + writeAtomically(checkpoint)
    end
  end
  WRK-->>COORD: Verified snapshot (dataRevision++)
  COORD-->>AP: analytics:snapshot (scroll-deferred 120ms/500ms live DOM patch)
  Note over AP,WRK: !panel.visible pauses auto-refresh; Ctrl+W (onDidDispose) cancels worker and frees memory-only caches
```

### Indexing & Timezone Invariants
- **Timezone-Agnostic UTC-Hour Index**: All three log-indexed providers (`claude`, `codex`, `antigravity`) store compact `YYYY-MM-DDTHH` buckets per file (spilling to UTC-day only if one file exceeds `720` distinct hours). Changing `preferences.timeZone` re-projects `Today`, `7d`, `30d`, `All Time`, and `Project Matrix` in memory with **zero** JSONL re-reads or disk rebuilds; clicking any date expands its 24-hour breakdown with **zero disk I/O**.
- **Native Zstd Capability Detection**: For Codex `.jsonl.zst` archives, check `typeof zlib.createZstdDecompress === 'function'` (Node `>=22.15`). Validate the 18-byte RFC 8878 header (single explicit-size frame, no dictionary ID, hard ceilings `2 GiB` compressed / `4 GiB` decoded / `64 MiB` window) before streaming. On Node `20.x` (or older VS Code Electron hosts), flag `zstd-unsupported-runtime`, keep all `.jsonl` totals accurate, and optionally delegate `.jsonl.zst` reads to `installedRuntime().node` when standalone Node supports Zstd.

---

## 7. Token Normalization, 4-Mode Pricing, Weekly Equivalent Value & Non-Summing Compare

```mermaid
flowchart TD
  subgraph PARSE["Provider-Truthful Normalization (src/runtime/sources/)"]
    P_CC["Claude JSONL\n· 4 disjoint buckets (input, cache_write 5m/1h, cache_read, output)\n· Cross-file (messageId, requestId) max-vector dedup\n· Numeric content buckets (prompts, tools, thinking, skills)"]
    P_CX["Codex JSONL / ZST\n· Prefer last_token_usage (exclude active-context total_tokens!)\n· freshInput = max(0, input - cachedInput); reasoning <= output\n· Replay signature + 16B SHA-256 fork-prefix + archive dedup"]
    P_AG["Antigravity Transcripts\n· input_tokens is FRESH ONLY -> inputTotal = input + cache_read\n· step_index last-wins + model effort suffix parse\n· Read-only join with ~/.agentdeck/sessions/ projectLabel basenames"]
    P_OT["Copilot / Cursor / Kimi\n· Quota history + hook session/turn counts\n· ZERO fabricated token or cost numbers"]
  end

  subgraph PRICE["PricingCatalog (USD Storage Invariant)"]
    M_STRICT["Strict / Exact Mode\n(Codex, Antigravity, Weekly Value, Amount Heatmaps)\nCustom JSON -> LiteLLM cache -> Built-in exact\nUnknown stays Unpriced (—) and lowers pricingCoverage%"]
    M_EST["Estimated Mode\n(Claude Interactive Views)\nAnthropic direct or AWS Bedrock (+10%)\nFamily fallback allowed with capped diagnostics"]
  end

  subgraph PROJ["Projections & Honesty Guards"]
    WV["Weekly API-Equivalent Value\n· Reads shared ~/.agentdeck/quotas/history/\n· Evidence-weighted median extrapolation\n· Antigravity splits gemini vs claude-gpt pools\n· Excludes >=99.5% saturated paid-overage pools"]
    INS["UsageInsightEngine\n· Codex: 5 numeric structural rules + paste constraints\n· Claude: cache-churn, cache warmth TTL, active hours, skill ROI"]
    CMP["Compare View\n· NEVER sums USD or quotas across providers\n· Combined Activity Heatmap sums processed tokens only with caveat\n· Amount Heatmaps render separate stacked per-provider blocks"]
  end

  P_CC --> M_EST & M_STRICT
  P_CX & P_AG --> M_STRICT
  M_STRICT & M_EST --> WV & INS & CMP
  P_OT --> CMP
```

---

## 8. Preview-First Export, Sealed Opt-In BYOK Advice & Local Data Controls

```mermaid
flowchart LR
  subgraph EXP["Preview-First Sharing & Export (Zero Network by Default)"]
    E1["Materialized Aggregates\n(0 log scans, 0 network)"] --> E2["SvgArtifactExporter.preview()\n· Seals opaque previewId\n· Binds dataRevision + pricingRevision + specHash"]
    E2 --> E3{"User Action"}
    E3 -- "Export SVG / Copy MD / CSV / JSON" --> E4["Verify previewId fresh -> writeAtomically -> read-back Buffer.equals check"]
    E3 -- "Optional: Publish to GitHub" --> E5["Explicit public_repo auth -> verify repo private===false -> exact owner/repo/branch/path modal -> publish"]
  end

  subgraph ADV["Opt-In BYOK AI Advice & Optimizer (Default OFF)"]
    A1["Local Numeric Aggregates\n(21 metrics; prompt samples OFF by default)"] --> A2["AdviceOrchestrator.prepare()\n· WeakMap-seals exact UTF-8 bodyBuffer + sha256 + consentGeneration"]
    A2 --> A3["User inspects exact request preview"]
    A3 -- "Consent or data changed" --> A4["Invalidate seal (send blocked)"]
    A3 -- "Explicit Send" --> A5["Transmit exact sealed Buffer using SecretStorage key -> local feedback & snooze"]
  end

  subgraph DATA["Local Data & Privacy Controls"]
    D1["Value-Free Inventory Table\n(schema, size, counts, date range, network)"] --> D2["Granular Actions\nRebuild Index / Clear Quota History / Clear Advice / Clear BYOK Key / Reset UI / Clear All Derived"]
    D2 --> D3["Never modifies provider source logs or Claude credentials"]
  end
```
