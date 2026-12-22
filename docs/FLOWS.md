# AgentDeck Core Flows & State Machines

This document defines the release-grade runtime flows, state machines, failure/recovery paths, and provider boundary contracts for **AgentDeck**. Every diagram reflects the live codebase invariants on `main` alongside the target contracts for Milestones B–H.

> **Reading rule:** Diagrams use standard Mermaid (`flowchart`, `sequenceDiagram`, `stateDiagram-v2`). Every external boundary (disk I/O, stdin, child processes, locks, network APIs) must obey the bounded-timeout, atomic-write, and failure-isolation invariants specified alongside each flow.

---

## 1. Extension Activation, Runtime Sync, Legacy Coexistence & Multi-Window Coordination

Activation must never block VS Code startup or webview mount on network calls, heavy log scans, or missing standalone Node installations. Multiple VS Code windows share `~/.agentdeck/` safely via locks, TTL caches, and per-window focus leases.

```mermaid
flowchart TD
  ACT["VS Code Activation (onStartupFinished)"] --> REG["Register Sidebar WebviewView, Status Bars, Commands, Analytics Serializer"]
  REG --> CACHE_INIT["Webview mounts -> send incremental cached RPC updates without network"]

  ACT --> SYNC["Background: syncInstalledRuntime(AGENTDECK_HOME)"]
  SYNC --> NODE{"Standalone Node >=20 resolvable?"}
  NODE -- No --> WARN_NODE["Log actionable setup guide to OutputChannel (extension stays usable read-only)"]
  NODE -- Yes --> LOCK_RT["Acquire runtime/install.lock (LockBusyError retry + dead-PID reclaim)"]
  LOCK_RT --> VER{"Bundled version < installed?"}
  VER -- Downgrade --> SKIP_RT["Keep newer release (downgrade guard)"]
  VER -- Equal or upgrade --> HASH{"Release content hash, launcher fingerprint, Node selection, and release dir all match?"}
  HASH -- All match --> SKIP_RT2["Keep current release (no-op)"]
  HASH -- Changed or missing --> STAGE["Stage immutable releases/{sha256} (incl. LICENSE + THIRD-PARTY-NOTICES + smol-toml) -> atomic current.json + launcher.cjs -> prune releases >7d"]

  ACT --> MIG{"globalState quotaNexusImported marker set?"}
  MIG -- No --> IMPORT["One-shot non-destructive import of quotaNexus.* settings & quota history (never overwrites edited agentDeck.*)"]
  IMPORT --> MARK["Persist globalState marker"]
  MIG -- Yes --> COEX

  ACT --> COEX["Detect coexisting extensions via vscode.extensions.getExtension / packageJSON.name"]
  COEX --> COEX_HIT{"Notifier / Quota Nexus / Snitch / Codex Accounts Mgr / Claude Code Usage active?"}
  COEX_HIT -- Yes --> DIAG_WARN["Record specific conflict warnings in Diagnostics (e.g., auth.json race, Claude OAuth write-back, duplicate hooks)"]
  COEX_HIT -- No --> POLL

  ACT --> FOCUS["Focus lease: utimes(editor-focus/{pid}-{uuid}.focus) every 3s while focused (10s TTL, -2s skew tolerance)"]
  ACT --> POLL["Window-scoped refresh scheduler (pauseWhenUnfocused + reset-deadline timer)"]
  POLL --> MW{"Another window refreshed within TTL or holds lock?"}
  MW -- Yes --> REUSE["Read shared ~/.agentdeck/quotas/ snapshot (0 duplicate API calls)"]
  MW -- No --> RUN_Q["Run QuotaRefreshCoordinator across enabled providers & saved accounts"]
  ACT --> DISP["Extension deactivate / view dispose -> cancel timers, watchers, analytics workers, clear memory title cache"]
```

### Startup & Multi-Window Invariants
1. **Zero Startup Blocking:** The sidebar flushes cached snapshots and alert state incrementally. Fresh readings stream asynchronously via `quotas:update`, `live:update`, `alerts:update`, and `relay:update`. `accounts:changed` signals the Accounts drawer to reload its details.
2. **Electron Safety:** Any detached background spawn (`deliver-alert`, `watch-quota-resets`, `durable-runner`) resolves `installedRuntime(home).node` + `launcherPath(home)` — **never** `process.execPath` (`Code.exe`).
3. **Corrupt State Resilience:** If any derived JSON file (`quotas/*.json`, `alerts.json`, `quota-resets.json`, `analytics/*.index.json`) fails JSON parse or schema validation, quarantine a copy to `{file}.corrupt-{epochMs}` (bounded), fall back to safe defaults/rebuild, and surface a sanitized diagnostic — never crash activation.
4. **One-Shot `quotaNexus.*` First-Run Import Contract:** Guarded by `globalState` key `agentDeck.quotaNexusImported`. Read Quota Nexus settings and history without changing the source. Write an `agentDeck.*` setting only when `config.inspect(targetKey)?.globalValue === undefined`. Merge history by timestamp into a per-profile `quotas/history/quota-nexus-<profileHash>.json` archive with hashed series identifiers. Quota Nexus points carry observed usage, so the import preserves those readings separately from the reset deadlines and account identifiers required by native quota history. Quarantine invalid archives before rebuilding. Retry snapshots that change or are busy. Persist the marker after settings and history finish, including when source history is absent or permanently unreadable. Report failures in AgentDeck Output and leave failed destination writes eligible for retry.

---

## 2. Hook Dispatch → Event Store → Alert Router → Detached Delivery

All managed provider hooks invoke the single stable per-user launcher (`~/.agentdeck/launcher.cjs hook {provider} {event}`). Hot-path beat hooks must complete in **`<150ms`**, perform **zero network I/O**, bound stdin reads (`<=1500ms` default, `<=1000ms` for 3s-capped hooks), and never disrupt the host CLI on failure.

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
    L-->>CLI: Emit provider neutral JSON (Codex Stop/SubagentStop {}, Antigravity PostToolUse {}, Cursor stop/subagentStop {} / subagentStart allow) and exit 0
  else Runtime loaded
    L->>D: dispatchHook(provider, eventName)
    D-->>CLI: Write required neutral stdout immediately before I/O
    D->>D: readStdinJson(bounded timeout <=1000-1500ms) + adapter.normalizeHook()
    D->>ES: Write sanitized AgentEvent (staged in .tmp/) + update per-session file + write lock-free token to events/.seq
    alt Alertable kind (completion / input / failure)
      D->>AR: routeAgentEvent(event)
      AR->>AR: Check dedupe, mute, snooze, category, focus lease (-2s..10s), min turn duration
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
| **Antigravity** | Default: `~/.gemini/config/hooks.json` (owned `"agentdeck"` namespace); optional `--workspace`: `{workspace}/.agents/hooks.json` | JSON (namespaced object) | `PreInvocation`, `PostToolUse`, `Stop` (+ subagent enrichment via `AgyFeed`) | `PostToolUse` returns `{}\n`. `PreInvocation` and `Stop` use empty stdout. | `5s` | Default to global `"agentdeck"` namespace in `~/.gemini/config/hooks.json` (never overwrite sibling namespaces); `--workspace` targets `.agents/hooks.json`; `--replace-legacy` removes recognized Frenemy/Notifier handlers from `"snitch"` (including legacy `snitch.PreInvocation` beat handlers) / global / workspace configs while preserving unrelated `PreInvocation` handlers. Deduplicate by `(sessionId, toolCallId/turnId)` if both global and workspace scopes fire. |
| **Cursor** | `$CURSOR_HOME/hooks.json` or `{workspace}/.cursor/hooks.json` | JSON (`version: 1`, flat `hooks.{event}[]`) | `sessionStart`, `sessionEnd`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `subagentStart`, `subagentStop`, `stop` | `subagentStart`: `{"permission":"allow"}\n`; `stop`, `subagentStop`: `{}\n`; `beforeSubmitPrompt`: empty | `5s` (`failClosed: false`) | Replace legacy Notifier entries including `beforeShellExecution`, `beforeMCPExecution`, `afterAgentResponse`; prefer native quoting over PowerShell CLR wrapper whenever safe (`<150ms` budget). Cursor exposes no approval/input hook today — document as unsupported in Diagnostics. |
| **Kimi Code** | `$KIMI_CODE_HOME/config.toml` (`~/.kimi-code/config.toml`) | TOML (`[[hooks]]` tables via vendored `smol-toml`) | `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `TurnStarted`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionResult`, `Stop`, `StopFailure`, `Interrupt`, `SubagentStart`, `SubagentStop` | Empty stdout | `5s` | Preserve BOM, CRLF/LF, comments, and unrelated TOML tables; verify round-trip AST equality before write; token-based legacy matcher handles double-quoted Windows node paths too. |

---

## 3. Live Session & Subagent Lifecycle State Machine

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
  active --> ended : SessionEnd / >30m without activity or heartbeat
  waiting --> ended : SessionEnd
  finished --> ended : SessionEnd
  failed --> ended : SessionEnd
  interrupted --> ended : SessionEnd
  ended --> ready : SessionStart (reopen clears closedTurns and seenTurns)
```

### Deduplication, Concurrency & Reconciliation Rules
1. **Multi-Turn Subagent Rule:** `event-store.ts` and `alerts/router.ts` ONLY treat `parentSessionId` as a strong deduplication key without `turnId` for lifecycle-once events (`SubagentStart`, `SubagentStop`). Multi-turn subagents emitting `UserPromptSubmit` / `Stop` without `turnId` must NOT be suppressed.
2. **Per-Session Storage (Zero Global Lock Contention):** Store one compact file per session (`~/.agentdeck/sessions/{sha256(provider:sessionId)}.json`) holding `last` (1 latest action) + `trail` (up to 5 prior actions = 6 total, never duplicating `last`), `turnStartedAt` (for `minimumDurationSeconds`), `projectLabel` (basename only), `contextPercent`, `accountLabel`, and `dismissedAt`. Sibling sessions never lock against each other and 300+ tool calls on session A can never evict active/24h-silent session B; inactive sessions prune after 7 days.
3. **Lock-Free Change Notification:** After publishing an event file (staged in `~/.agentdeck/.tmp/`), write a unique token `${Date.now()}-${randomUUID()}` atomically to `events/.seq`. `ActivityPanel` watches `.seq` (no read-modify-write, no lock, no NTFS 15.6ms `mtime` race).
4. **Source Reconciliation:** Merge hook events and log readers (`AgyFeed`, Codex forked rollouts, `~/.fleet`) by `(provider, sessionId)` and `relayJobId`: Antigravity subagents (`SYSTEM_MESSAGE` / non-`USER_EXPLICIT`) stay owned by the unified Antigravity reader; Codex forked rollouts preserve their `ordinal: 0` subagent `session_meta` instead of letting the parent's `ordinal: 1` `session_meta` overwrite `meta.id`. Dismissing a row (`Remove this row`) sets `dismissedAt` on the session projection without deleting underlying provider logs; a subsequent new turn clears `dismissedAt`.
5. **Unified Parent → Child & Multi-Agent Worker Tree:** Both same-provider subagents (`SubagentStart`, Codex forked rollouts, `AgyFeed` / `/swarm` / `run_workflow`) and cross-provider AgentDeck MCP Relay delegations (`Codex → Antigravity`, `Antigravity → Claude`, parallel fan-out) resolve into one `children[]` tree under their verified parent card:
   - **Deterministic Lineage (Zero Fragile Guessing):** AgentDeck Relay stamps `parentProvider`, `parentSessionId`, and `parentJobId` on `~/.fleet/jobs/{jobId}.json` and injects `AGENTDECK_PARENT_PROVIDER`, `AGENTDECK_PARENT_SESSION_ID`, `AGENTDECK_PARENT_JOB_ID`, and `AGENTDECK_RELAY_JOB_ID` into the spawned child process environment. Child hooks carry `relayJobId` back into `EventStore`, merging the `~/.fleet` job and child hook session into **one single nested child node** (never duplicate rows). Independent peer sessions without verified parent lineage (e.g., two agents started separately by the user in different terminals on the same workspace) remain top-level sibling cards.
   - **Depth Cap & Detached Survivor Promotion:** Render up to 2 levels inline (`Parent → Child → Grandchild`) and flatten deeper descendants under their depth-2 ancestor with a `via <provider>` breadcrumb. If a parent session ends or is dismissed while any durable no-kill child worker is still running/waiting, automatically promote the still-active child to a top-level card marked `Detached from <Parent>` so no active background worker becomes invisible.
   - Antigravity transcripts can supply a parent card when the parent has an explicit user input and the transcript confirms an unambiguous link to a known child. Hook and transcript observations of that parent share one row.

---

## 4. Quotas, All-Account Refresh, Pace Forecast, Reset Grants & Window Reset Watcher

Every saved account for multi-account providers (`codex`, `claude`, `antigravity`) renders as its own independent card in the sidebar. Periodic refresh updates **all tracked saved accounts** within each provider's privacy and capability boundary, so accounts used in another browser or window remain visible at all times.

```mermaid
flowchart TD
  TRIG["Trigger: Activation / Window Focus / Manual Refresh / Scheduled Window Reset / Statusline Push"] --> ENUM["Enumerate enabled providers & saved accounts from accounts/{provider}/index.json"]
  ENUM --> CACHE{"Per-(provider, profileHash, accountId) cache fresh?"}
  CACHE -- Yes --> UI["Emit cached AccountQuotaCardSnapshot[]"]
  CACHE -- No --> LOCK["Acquire short mutex (locks.ts) & re-check cache"]
  LOCK --> SPLIT{"Provider collector & account role"}

  SPLIT -- "Codex (active account)" --> CX_ACT["Read local rollout (fast, 0 network: 5h/wk + context + 10 convs); merge OAuth usage/grants if saved or fetchResetGrants=true"]
  SPLIT -- "Codex (non-active saved acct)" --> CX_OTH["Poll ChatGPT/Codex OAuth usage endpoint (+ opt-in read-only reset grants; NEVER /consume); optional Codex-only token refresh if enabled"]
  SPLIT -- "Claude (active account)" --> CC_ACT["Always read passive statusLine (0 credentials); if fetchUsageLimits=true merge read-only OAuth limits + grants (curl JA3/JA4 403 fallback)"]
  SPLIT -- "Claude (non-active saved acct)" --> CC_OTH{"fetchUsageLimits == true?"}
  CC_OTH -- Yes --> CC_API["Read-only OAuth poll (NEVER refresh/mutate token; expired -> auth-required)"]
  CC_OTH -- No --> CC_DEG["Retain last cached snapshot + opt-in hint (0 network calls)"]
  SPLIT -- "Antigravity (all accounts)" --> AG_ALL["Scan live local agy hub server(s) (active + any concurrent signed-in hubs) + active transcript context (10 convs); inactive saved accounts keep last capturedAt snapshot"]
  SPLIT -- "Copilot" --> CP_ALL["Auth chain: VS Code GitHub sign-in -> gh CLI -> local config -> Premium quota (or auth-required/unavailable)"]
  SPLIT -- "Cursor / Kimi" --> CK_ALL["Hook-derived session activity status only (never fabricate quota %)"]

  CX_ACT & CX_OTH & CC_ACT & CC_API & CC_DEG & AG_ALL & CP_ALL & CK_ALL --> SAVE["Atomic write to quotas/{provider}-{profileHash}[-{accountId}].json + append to quotas/history/ (180d boundary-preserving compaction)"]
  SAVE --> PACE["calculateQuotaPace(): window elapsed % tick, burnRate %/hr (if >=2 samples, >=5m 5h / >=60m wk, fresh, no counter drop)"]
  SAVE --> GRANTS["Sort UsageResetGrant[] read-only soonest expiration first"]
  SAVE --> SCHED["Update WindowResetSchedule in quota-resets.json (keyed by provider + profileHash + accountId, 60s jitter bucket)"]
  SAVE --> LOWQ{"Any window <= lowQuota threshold OR active account <= autoSwitch threshold?"}
  LOWQ -- Low quota crossed --> ALERT_LOW["routeAlert(lowQuota) once per reset cycle (critical supersedes warning on first sight)"]
  LOWQ -- Auto-switch opted in & unlocked --> ASW["Trigger Multi-Account Auto-Switch Flow (Section 5)"]
  SCHED --> WATCH{"Detached watch-quota-resets running & quotaReset enabled?"}
  WATCH -- Not running & enabled --> SPAWN["Spawn standalone Node via launcher.cjs (detached, leader lock)"]
  WATCH -- At deadline within 30m catch-up --> FIRE["routeQuotaReset() -> non-blocking desktop delivery -> mark handled"]
  PACE & GRANTS --> UI
```

### Critical Disambiguation & Edge Cases
- **Window Reset Watcher Hygiene:** Inside its 15s loop, `watch-quota-resets` re-reads `alerts.json` settings and exits cleanly when `!desktopEnabled || !quotaReset`; wraps transient file reads in retry; dispatches `deliverDesktopAlert` non-blockingly so an 8s OS toast stall never delays sibling alerts. Scheduled window reset alerts fire for **all tracked saved accounts** (including optional masked `accountLabel` in the toast body, e.g., `Codex (Juho Work) · 5-hour window reached its scheduled reset`).
- **Claude Read-Only Token Rule:** Passive `claude-statusline` readings require zero credentials and stay always-available. When opt-in `agentDeck.claudeCode.fetchUsageLimits` is enabled, read Claude's token **strictly read-only** (never refreshing or mutating `.credentials.json` or macOS Keychain; default-profile-only Keychain lookup), normalize `resets_at` across ISO-8601 strings / epoch seconds / epoch milliseconds, fall back to read-only `curl` on JA3/JA4 `403`, and surface `auth-required` cleanly if expired.
- **Codex Rollout vs. OAuth Precedence:** For the active Codex account, local rollouts always provide zero-network context window & 10-conversation data; when saved OAuth usage is also available, prefer the fresher `observedAt` rate-limit reading and surface `UsageResetGrant[]` read-only when `agentDeck.codex.fetchResetGrants` is enabled.
- **Pace Boundary Guards:** Never emit `NaN`, `Infinity`, or noisy spikes (`999%/hr`). Require `>=2` samples in the current window and `>=5m` elapsed (5-hour) / `>=60m` or `>=5%` elapsed (weekly); withdraw forecasts on staleness (`>15m` for 5h, `>30m` for weekly); reset baseline on counter-drop discontinuity or `accountId` change; display `"Stable at current pace"` when `burnRate <= 0`.
- **Expired Windows & Backoff:** Any window with `resetsAt <= now` displays `"Reset due"` / `0%` effective usage in the status bar and triggers an exponential backoff-protected collector re-read (preventing tight retry loops if upstream lags).

---

## 5. Multi-Account Onboarding, Atomic Switch & Opt-In Auto-Switch

AgentDeck supports multi-account lifecycle management for **Codex**, **Claude Code**, and **Antigravity**, while respecting each provider's actual credential ownership model.

```mermaid
flowchart TD
  subgraph ONBOARD["Onboarding & Vault Maintenance (Accounts Drawer / CLI)"]
    OB1["Action: Add OAuth / Guided Sign-In / Import Current / Import Legacy CAM / Backup & Restore"] --> OB2{"Provider"}
    OB2 -- "Codex" --> OB_CX["Installed Codex CLI OAuth PKCE in a temporary profile OR import ~/.codex/auth.json OR import Codex Accounts Manager backup -> save secrets/{accountId}.json (0600) + redacted index.json"]
    OB2 -- "Claude Code" --> OB_CC["Import current ~/.claude/.credentials.json (or macOS Keychain snapshot) -> save secrets/{accountId}.json (0600) + redacted index.json"]
    OB2 -- "Antigravity" --> OB_AG["Sign in through Antigravity -> verify the newest hub account -> save redacted account metadata and verified quota snapshot"]
  end

  subgraph SWITCH["Manual Switch & Opt-In Auto-Switch"]
    START["Trigger: Card Switch button / Drawer / CLI switch / Opt-in Auto-Switch"] --> CHECK{"Auto-switch trigger?"}
    CHECK -- Yes --> GATE{"Opt-in enabled, now > lockUntil, no active codex-accounts-manager conflict, & healthier candidate exists?"}
    GATE -- No --> STOP["No-op (keep active account)"]
    GATE -- Yes --> RANK["Rank saved accounts by highest remaining weekly (then 5h) quota"]
    CHECK -- Manual switch --> TARGET["Selected target accountId"]
    RANK --> TARGET

    TARGET --> PROV{"Provider swap model"}
    PROV -- "Antigravity (hub-managed)" --> AG_SW["Guide the user through Antigravity sign-in -> verify the selected account on the newest hub -> refresh cards"]
    PROV -- "Codex / Claude (credential-swapped)" --> LOCK["Acquire accounts/{provider}/write.lock"]
    LOCK --> SNAP["Backup active credential to backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json (keep newest 10)"]
    SNAP --> VERIFY["Verify target secret parses cleanly (Codex-only: optional background token refresh if enabled; Claude stays strictly read-only)"]
    VERIFY -- Invalid or corrupt --> ABORT["Abort safely — active credential untouched, report sanitized error"]
    VERIFY -- Valid --> SWAP["writeAtomically() target credential (Codex auth.json / Claude .credentials.json or macOS Keychain adapter)"]
    SWAP -- Write failed --> ROLLBACK["Restore pre-switch backup bytes atomically & report error"]
    SWAP -- Success --> META["Update accounts/{provider}/index.json (activeId, lockUntil)"]
    META --> NOTIFY["Refresh account cards + record autoSwitch alert for automatic switches"]
    NOTIFY --> APP{"Committed Codex switch or restore and desktop restart mode?"}
    APP -- off --> DONE["Done"]
    APP -- manual --> PROMPT["Offer restart or reload in VS Code when applicable, or print restart guidance in CLI"]
    APP -- auto --> RESTART["Verify the running desktop app, request quit, and reopen after exit"]
    AG_SW & PROMPT & RESTART --> DONE
  end
```

### Multi-Account Safety & OS Notes
Auto-switch for Codex and Claude evaluates named-account OAuth readings at most five minutes old during VS Code quota refresh. It ignores expired windows, requires a saved alternate to meet the configured thresholds where readings are available, and verifies the active identity under the account vault write lock. The vault applies the configured lock duration after a switch, import, or restore while auto-switch is enabled.

Before replacing the active Codex sign-in, the vault retains a newer local credential for the matching saved account when the refresh timestamp or access-token issuance time establishes its order. Restoring an older backup applies its exact bytes to the active profile and preserves the newer saved credential for a later switch.

Opt-in Codex token renewal runs during saved-account quota collection. It requires the official OAuth provenance in the saved file. The vault serializes renewal with switches, checks the active profile before requesting a rotation, and records a bounded history of attempted token fingerprints. An ambiguous exchange requires a fresh sign-in before retrying that credential. A validated rotation replaces only the saved credential.

1. **Claude Credential Storage Across OSes:** On Windows/Linux (and custom `CLAUDE_CONFIG_DIR`), swap `.credentials.json` atomically; on macOS, detect Keychain-managed credentials (`Claude Code-credentials`) and use a macOS Keychain adapter or report an explicit unsupported diagnostic rather than silently writing an unused file.
2. **Antigravity Hub-Managed Accounts:** Antigravity handles authentication. AgentDeck derives opaque IDs from local hub identities, stores redacted account metadata in the index, and keeps each verified quota snapshot in the account's quota cache. A disconnected account keeps its last verified reading. The newest hub determines the active account.
3. **Legacy Extension Safety:** Detect `wannanbigpig.codex-accounts-manager` via `vscode.extensions.getExtension(...)` and warn before enabling auto-switch so two extensions never race on `~/.codex/auth.json`. Support one-click non-destructive import from active credentials AND from `Codex Accounts Manager` backups/shared JSON.
4. **Zero Token Leakage:** `AutoSwitchEvent`, `alerts.json`, `events/`, `quotas/`, and Diagnostics record only `accountId`, masked `accountLabel`, plan tier, and timestamp — never access or refresh tokens. On Windows, Diagnostics warns if `AGENTDECK_HOME` resolves outside `%USERPROFILE%`.

---

## 6. Durable No-Kill Relay, Cross-Agent Delegation & Copilot MCP `notify`

All 5 CLI adapters (**`codex`**, **`claude`**, **`agy`**, **`copilot`**, **`kimi`**) expose read-only synchronous (`ask_{agent}`) and durable async (`ask_{agent}_start`, `ask_{agent}_job_status`, `ask_{agent}_job_cancel`) consultation tools via `launcher.cjs mcp {agent}`. On Windows, **`codex`**, **`claude`** (inside Codex's native Windows sandbox), and **`kimi`** also expose isolated staged-write tools (`ask_{agent}_write`, `ask_{agent}_write_start`, `crew_job_status`, `crew_job_apply`, `crew_job_abandon`, `crew_job_recover`); **`agy`** and **`copilot`** remain read-only consultations.

The read-only synchronous tool waits on the same detached job and returns its
status and bounded result. Cancelling the MCP request or closing the transport
ends the wait. The job still runs under its configured timeout and can be
found in Relay or stopped with the job cancellation tool.

```mermaid
sequenceDiagram
  autonumber
  participant DRV as Driver Agent (Codex / Claude / AG / Copilot / Kimi)
  participant MCP as launcher.cjs mcp {agent}
  participant DJ as relay/durable-jobs.ts
  participant RUN as Detached durable-runner.ts
  participant SUP as OS Supervisor (~/.agentdeck/bin/JobObject or POSIX PGID)
  participant WRK as Target CLI Worker (model & effort overrides)
  participant FL as ~/.fleet/jobs + EventStore + AlertRouter

  DRV->>MCP: ask_{agent}_write_start(prompt, workdir, allowed_files, model?, reasoning_effort?, timeout_seconds=0)
  MCP->>DJ: Validate paths + idempotency_key + stage isolated workspace (Windows: codex / claude / kimi)
  DJ->>RUN: Spawn detached runner (timeout_seconds=0 => unlimited, maxSilenceS=86400)
  DJ->>FL: Write ~/.fleet/jobs discovery pointer { jobId, workdir, durableRunDir, parentProvider?, parentSessionId?, parentJobId? }
  DJ-->>MCP: Return { job_id, stage_id } immediately
  MCP-->>DRV: Immediate return (survives MCP timeout, relay restart, VS Code close)

  RUN->>SUP: Launch target CLI atomically inside non-breakaway Job Object or POSIX PGID
  SUP->>WRK: Execute with piped stdin (Copilot), isolated cwd, model/effort flags, and AGENTDECK_PARENT_* + AGENTDECK_RELAY_JOB_ID env
  loop While worker runs (even silent for hours)
    RUN->>FL: Update heartbeat + persist stdout.log, stderr.log, runner.log
    Note over RUN,WRK: timeout_seconds=0 => NEVER kill on silence or elapsed time
  end

  alt Copilot worker invokes session-only relay-copilot-notify server
    WRK->>MCP: agentdeck-notify: notify(kind) (summary/sessionId discarded)
    MCP->>FL: Record sanitized AgentEvent -> EventStore (.seq) -> AlertRouter for agent.needsInput only
  end

  alt Driver calls ask_{agent}_job_cancel OR explicit timeout_seconds>0 expires
    RUN->>SUP: Terminate entire Job Object / -PGID process tree
  else Worker exits normally
    WRK-->>SUP: Exit code + output
  end

  SUP-->>RUN: Confirm 0 live processes => quiescence.state = verified_stopped
  RUN->>FL: Mark fleet job done/failed/cancelled + routeAlert(relayJob) -> detached OS notification
  DRV->>MCP: ask_{agent}_job_status(job_id, working_directory)
  MCP-->>DRV: Return status, quiescence, bounded output
  DRV->>MCP: crew_job_apply(working_directory, stage_id)
  MCP->>DJ: Enforce Isolated Write Workspace gates (Section 7) -> atomic apply
```

### Non-Negotiable Delegation & MCP Migration Guarantees
1. **Default Unlimited Runtime:** `timeout_seconds` defaults to **`0`** (no watchdog kill). The detached runner publishes a 24h Fleet silence budget (`max_silence_s = 86400`) for default runs and `timeout_seconds + 60` for explicitly timed runs. The budget is status metadata. Only an explicit timeout or a cancellation request stops an active worker.
2. **Honest Windows Containment (Zero `node-gyp`):** Carry over Frenemy 2.0.0's C# non-breakaway Windows Job Object supervisor (`KILL_ON_JOB_CLOSE`), compiled on-demand via built-in .NET `csc.exe` and cached **once per user** under `~/.agentdeck/bin/windows-job-supervisor-{hash}.exe` (NOT inside each project repo), while keeping per-run state in `{project}/.worker-state/durable-jobs/runs/{id}/`.
3. **Cross-Workspace Discovery & Parent-Child Lineage:** Every durable job writes a lightweight pointer `{ jobId, workdir, durableRunDir, parentProvider?, parentSessionId?, parentJobId? }` in `~/.fleet/jobs/` and propagates `AGENTDECK_PARENT_PROVIDER`, `AGENTDECK_PARENT_SESSION_ID`, `AGENTDECK_PARENT_JOB_ID`, and `AGENTDECK_RELAY_JOB_ID` to the child environment so the `Relay` tab discovers jobs across workspaces and the `Live` tab nests cross-provider & multi-agent children cleanly under their parent without duplicating child hook rows.
4. **MCP Migration Safety:** `agentdeck mcp plan|apply|remove|rollback <agent> [--replace-legacy]` migrates legacy Frenemy MCP registrations to `launcher.cjs mcp <agent>` using the same dry-run diff, base64 backup, concurrent-edit hash check, and unrelated-server preservation guarantees as `agentdeck hooks`.
5. **Sync Backstops & Quota Advisory:** `agentdeck mcp apply --replace-legacy` preserves existing driver server options (such as `tool_timeout_sec`) when migrating legacy entries. Relay shows non-blocking sidebar warnings at 80% weekly quota used and critical advisories at 90%. It uses a fresh local profile reading when no fresh active saved-account reading is usable.

---

## 7. Isolated Write Workspace (`crew_job_*`) State Machine

Write delegations (`ask_{agent}_write_start`) execute in an isolated staging workspace so concurrent workers or failed runs never corrupt the user's working tree. Every `crew_job_*` tool enforces strict quiescence, scope, and external-drift verification.

```mermaid
stateDiagram-v2
  [*] --> staged : ask_{agent}_write_start (validate workdir, allowed_files, base hashes)
  staged --> running : Detached runner launches inside OS supervisor
  running --> quiescing : Worker exits / cancel requested / explicit timeout reached
  running --> orphaned : Runner heartbeat expired or host rebooted

  orphaned --> quiescing : crew_job_recover (verify runner exit and worker containment)
  quiescing --> verified_stopped : 0 live processes verified in process tree

  verified_stopped --> preflight : crew_job_apply
  preflight --> scope_rejected : Modified path outside allowed_files or symlink escape
  preflight --> drift_blocked : Target file base hash changed externally since stage
  preflight --> applied : All checks pass (atomic apply and release lock)

  scope_rejected --> abandoned : crew_job_abandon (cleanup staging)
  drift_blocked --> abandoned : crew_job_abandon (cleanup staging)
  verified_stopped --> abandoned : crew_job_abandon (discard changes & cleanup)
  staged --> abandoned : Launch failure rollback

  applied --> [*]
  abandoned --> [*]
```

### Workspace Safety Guarantees
1. **Strict `verified_stopped` Gate:** `crew_job_apply` MUST refuse if `quiescence.state !== 'verified_stopped'`, preventing partial reads of files still being written by a live child process.
2. **Path & Symlink Containment:** Every modified file in staging is checked against canonicalized `allowed_files` under `working_directory`; any path traversal (`..`) or symlink escaping the workspace transitions to `scope_rejected` without modifying a single target file.
3. **Non-Destructive Drift Block:** If the user or another agent modified a target file after staging began, `crew_job_apply` halts in `drift_blocked`, preserving the staged artifacts so the driver can inspect diff (`crew_job_status` / `Review Diff`), recover, or cleanly `crew_job_abandon`.
4. **Crash Recovery (`crew_job_recover`):** If a runner crashes or the machine reboots mid-run, `crew_job_recover` probes OS process identity / Job Object receipt liveness, confirms zero surviving workers (or verified pre-launch non-start), transitions the run to `runner_lost` with `verified_stopped`, and unlocks safe inspection and abandon while keeping **apply blocked**.

The standalone `relay stage` command prepares offline workspaces under
`.worker-state/agentdeck-workspaces/`. It copies exact allowed files, reserves
paths for missing files, and publishes versioned ownership records under a
project lock. Each stage accepts up to 128 paths and up to 16 MiB per file.
Inspection compares staged files and original fingerprints. Submission checks
the scope and originals again, records the job ID in the stage, and starts the
detached runner. Before spawning a worker, the runner matches the queued job,
launch specification, and stage claim. It uses the staged directory as the
worker's working directory. Inspection and abandonment of attached stages
check the reciprocal job link under the stage and runner locks. On Windows,
the commands require an exited runner and fresh validation of its native
Job Object receipt. Active, missing, or unverifiable runs retain their claims.
POSIX process-group exit alone leaves attached stages blocked.

The standalone Windows apply command uses the same evidence check and locks.
It freezes the proposed files and backs up the originals before publishing
an apply journal. Each file mutation records its intent and rechecks the
original fingerprint immediately before publication. Removal requires an
explicit `--delete` for the exact missing file. File creation currently
requires an existing destination directory. On failure, rollback restores
only the originals that still match the journal. An interrupted apply
retains its claim and backups for `relay recover-stage`.

The Relay tool interface exposes the same stage controls. `crew_job_status`
lists stages in one workspace or reviews one by `stage_id`.
`crew_job_apply` and `crew_job_abandon` take a `stage_id`.
`crew_job_recover` accepts a `stage_id` for interrupted apply or a
`job_id` for worker recovery. A process launched as a Relay worker cannot
apply, abandon, or recover through these tools. Apply refuses a contended
stage lock immediately so a later lock release does not trigger a write.

On Windows, Codex, Claude, and Kimi staged write starts validate
`allowed_files` and create the stage within the durable submission lock.
Each returns `job_id` and `stage_id`. Codex starts in the stage with its
workspace-write sandbox and approval escalation disabled. Kimi runs from a
private directory and AgentDeck checks each requested file operation against
the stage manifest. Claude runs in the stage under the Codex CLI's native
Windows sandbox. Review and apply remain separate operations.

The synchronous `ask_codex_write`, `ask_claude_write`, and `ask_kimi_write`
use the same durable start. Each waits
for a terminal status and returns the job and stage IDs with the available
answer. A caller timeout or cancellation ends the wait, while the detached
runner continues. Read and write calls share the per-server waiting limit.

---

## 8. Simple Sidebar → Deep Usage Explorer Handoff & UTC-Hour Worker Indexing

With the default `whenExplorerOpen` policy, opening the sidebar starts zero historical scans.
The singleton editor sends cached in-memory state first, then hydrates available checkpoints and
offloads incremental scanning to workers. The opt-in `idle` policy can schedule background indexing.
The following flows describe the design target. See [I–L](DESIGN-PARITY.md) for open gates,
including seven-day drill-downs, weekly comparison and active-account badges.

```mermaid
sequenceDiagram
  autonumber
  participant SB as Simple Sidebar (Quotas) / Status Bar / CLI
  participant AP as AnalyticsPanel (Singleton Editor WebviewPanel)
  participant COORD as UsageAnalyticsCoordinator
  participant WRK as worker.js (node:worker_threads)
  participant SRC as Unified Source Readers (src/runtime/sources/)
  participant IDX as ~/.agentdeck/analytics/{provider}-{homeHash}.index.json

  SB->>AP: ui:openAnalytics / agentDeck.openAnalytics({ provider?, accountId?, tab? })
  alt Panel already open
    AP->>AP: panel.reveal(panel.viewColumn, false) + postMessage(analytics:navigate)
  else Panel closed
    AP->>AP: createWebviewPanel('agentDeck.usageAnalytics', retainContextWhenHidden: false)
    AP->>COORD: readCachedSnapshots() + saved account summaries (instant, non-blocking)
    AP-->>AP: postMessage(analytics:init) (first paint under 100ms)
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
  opt User clicks saved account pill in Multi-Account Strip
    AP->>COORD: analytics:selectAccount({ provider, accountId })
    COORD-->>AP: Filter quota history to accountId; compute account-specific Weekly Value only when cost & quota share verified account attribution (else mark unavailable)
  end
  Note over AP,WRK: !panel.visible pauses auto-refresh; Ctrl+W (onDidDispose) cancels worker and frees memory-only caches; WebviewPanelSerializer restores view state on reload
```

### Indexing, Multi-Account Scope & Timezone Invariants
- **Timezone-Agnostic UTC-Hour Index:** All three log-indexed providers (`claude`, `codex`, `antigravity`) store compact `YYYY-MM-DDTHH` buckets per file. Changing `preferences.timeZone` re-projects `Today`, `7d`, `30d`, `All Time`, and `Project Matrix` in memory with **zero** JSONL re-reads or disk rebuilds; clicking any date with hourly buckets expands its 24-hour breakdown with **zero disk I/O**. If a single file exceeds `720` distinct occupied hours and spills to UTC-day totals, hourly drill-down is explicitly marked unavailable for that spilled range (rather than fabricated); similarly, UTC-hour buckets are exact for whole-hour UTC offsets and carry a documented sub-hour boundary approximation for half-hour/45-minute timezones (e.g. `Asia/Kolkata`, `Asia/Kathmandu`).
- **Honest Multi-Account Scope in Explorer:** Because provider JSONL transcripts are stored per provider home directory (`{provider}-{homeHash}.index.json`) rather than per account ID, selecting a specific saved account pill (`analytics:selectAccount`) filters **quota history timelines** to that account and clearly annotates home-wide token/project totals. Account-filtered **Weekly API-Equivalent Value** requires matching verified account attribution on both cost and quota evidence; when token logs are home-wide without verified account identity, account-specific Weekly Value is marked unavailable rather than pairing mixed-account costs with one account's quota.
- The runtime Weekly Value projection uses the newest observed seven-day reset for each series, with Monday UTC weeks when reset history is missing. Current home-wide indices supply observed API-equivalent spend only. With verified account attribution, eligible samples divide the built-in-priced spend through the observation by its used quota fraction. The median weights each estimate by that fraction times pricing coverage. For a bucket spanning a reset, the projection assigns observed spend once by the bucket midpoint and withholds allowance estimates for both affected weeks. An observation within a usage bucket is also ineligible for extrapolation. Saturation at or above 99.5% excludes that Antigravity pool's allowance estimate for the week while retaining its observed spend.
- **Native Zstd Capability Detection:** For Codex `.jsonl.zst` archives, check `typeof zlib.createZstdDecompress === 'function'` (Node `>=22.15`). Validate the 18-byte RFC 8878 header (single explicit-size frame, no dictionary ID, hard ceilings `2 GiB` compressed / `4 GiB` decoded / `64 MiB` window) before streaming. On Node `20.x` (or older VS Code Electron hosts), flag `zstd-unsupported-runtime`, keep all `.jsonl` totals accurate, and optionally delegate `.jsonl.zst` reads to `installedRuntime().node` when standalone Node supports Zstd.

---

## 9. Token Normalization, 4-Mode Pricing, Weekly Equivalent Value & Non-Summing Compare

```mermaid
flowchart TD
  subgraph PARSE["Provider-Truthful Normalization (src/runtime/sources/)"]
    P_CC["Claude JSONL\n· 4 disjoint buckets (input, cache_write 5m/1h, cache_read, output)\n· Cross-file (messageId, requestId) max-vector dedup\n· Numeric content buckets (prompts, tools, thinking, skills)"]
    P_CX["Codex JSONL / ZST\n· Prefer last_token_usage (exclude active-context total_tokens!)\n· freshInput = max(0, input - cachedInput); reasoning <= output\n· Replay signature + 16B SHA-256 fork-prefix + archive dedup"]
    P_AG["Antigravity Transcripts\n· input_tokens is FRESH ONLY -> inputTotal = input + cache_read\n· step_index last-wins + model effort suffix parse\n· Read-only join with ~/.agentdeck/sessions/ projectLabel basenames"]
    P_OT["Copilot / Cursor / Kimi\n· Quota history + hook session/turn counts\n· ZERO fabricated token or cost numbers"]
  end

  subgraph PRICE["PricingCatalog — 4 Explicit Policies (USD Storage Invariant)"]
    M_EXACT["1. Exact Mode (Weekly Value)\nBuilt-in exact table only (excludes custom overrides & LiteLLM)\nUnknown stays Unpriced (—) and lowers pricingCoverage%"]
    M_STRICT["2. Strict Mode (Codex and Antigravity interactive views)\nCustom JSON -> LiteLLM cache -> Built-in exact\nUnknown stays Unpriced (—)"]
    M_EST["3. Estimated Mode (Claude Interactive Views)\nAnthropic direct or AWS Bedrock (+10%)\nFamily fallback allowed with capped diagnostics"]
    M_HEAT["4. Amount Heatmap target (J6)\nExact for Codex, Strict for Claude and Antigravity\nSeparate per-provider blocks"]
  end

  subgraph PROJ["Projections & Honesty Guards"]
    WV["Weekly API-Equivalent Value\n· Reads shared ~/.agentdeck/quotas/history/\n· Evidence-weighted median extrapolation\n· Antigravity splits gemini vs claude-gpt pools\n· Excludes >=99.5% saturated paid-overage pools"]
    INS["UsageInsightEngine\n· Codex: 5 numeric structural rules + paste constraints\n· Claude: cache-churn, cache warmth TTL, active hours, skill ROI"]
    CMP["Compare View\n· NEVER sums USD or quotas across providers\n· Combined Activity Heatmap sums processed tokens only with caveat\n· Amount Heatmaps render separate stacked per-provider blocks"]
  end

  P_CC --> M_EST
  P_CX & P_AG --> M_STRICT
  P_CC & P_CX & P_AG --> M_EXACT & M_HEAT
  M_EXACT --> WV
  M_STRICT & M_EST --> INS & CMP
  WV --> CMP
  M_HEAT --> EXPORT["Amount heatmap preview"]
  P_OT --> CMP
```

---

## 10. Preview-First Export, Sealed Opt-In BYOK Advice & Local Data Controls

Aggregate advice is the default. Explicit sample selection permits up to three redacted prompts of
240 characters each. Unavailable samples require a fresh selection. Changing scope or consent invalidates
the preview. Quota history clearing confirms one named target at a time and rechecks its stamp under the writer lock.

```mermaid
flowchart LR
  subgraph EXP["Preview-First Sharing & Export (Zero Network by Default)"]
    E1["Materialized Aggregates\n(0 log scans, 0 network)"] --> E2["SvgArtifactExporter.preview()\n· Seals opaque previewId\n· Binds dataRevision + pricingRevision + specHash"]
    E2 --> E3{"User Action"}
    E3 -- "Export SVG / Copy MD / CSV / JSON" --> E4["Verify previewId fresh -> writeAtomically -> read-back Buffer.equals check"]
    E3 -- "Optional: Publish to GitHub" --> E5["Explicit public_repo auth -> verify repo private===false -> exact owner/repo/branch/path modal -> publish"]
  end

  subgraph ADV["Opt-In BYOK AI Advice & Optimizer (Default OFF)"]
    A1["Local numeric aggregates"] --> A2["AdviceOrchestrator.prepare()\n· WeakMap-seals exact UTF-8 bodyBuffer + sha256 + consentGeneration"]
    S1["I5: Separate sample consent"] --> S2["Resolve bounded, redacted excerpts in memory"]
    S2 --> A2
    A2 --> A3["User inspects exact request preview"]
    A3 -- "Consent or data changed" --> A4["Invalidate seal (send blocked)"]
    A3 -- "Explicit Send" --> A5["Transmit exact sealed Buffer using SecretStorage key -> local feedback & snooze"]
  end

  subgraph DATA["Local Data & Privacy Controls"]
    D1["Value-Free Inventory Table\n(schema, size, counts, date range, network)"] --> D2["Modal-Confirmed Granular Actions\nRebuild Index / Clear Advice / Clear BYOK Key / Reset UI / Clear Imported Backups / Clear All Derived"]
    D1 --> D4["I4: Preview scope and confirm quota history deletion"]
    D4 --> D3
    D2 --> D3["Never modifies provider source logs or Claude credentials"]
  end
```

## 11. Portable ownership and reconciliation

The CLI and Explorer derive portable owner digests from immutable provider identifiers. Local vault IDs
continue to identify sign-ins on the current machine. An active login alone cannot establish historical
ownership. Older archives with machine-specific owner keys remain readable and surface as unmatched.
Conflicting or missing session evidence leaves usage unattributed.

```mermaid
flowchart TD
  E["Usage entry or imported record"] --> V{"Verified account attribution?"}
  V -- Yes --> O{"Portable owner matches a locally verified account?"}
  V -- No --> U["Report unresolved ownership and preserve the original record"]
  O -- No --> F["Skip in personal totals and preserve foreign ledger partitions"]
  O -- Yes --> R["Reconcile session digests and aggregate overlaps"]
  R --> P["Show counts, exclusions and ambiguous overlaps in preview"]
  U --> P
  F --> P
  P --> C{"Valid seal and explicit confirmation?"}
  C -- Yes --> W["Write owned changes atomically and verify bytes"]
  C -- No --> N["Leave stored data intact"]
```

H7 permits unattributed activity in personal Overall backups for account-less providers.
Whole-project costs use a separate aggregate and never reveal individual contributors' usage.
