# AgentDeck Software Debt Paydown Specification (Post-Milestone D)

> **Status: COMPLETED (Historical Record).** Waves 1–3 (`D1`–`D25`) were delivered on `main` across commits `34bd056` (Wave 1), `7f90411` (Wave 2), `050b274` (ESLint & architecture verifier), and `ec61e31` (Wave 3) ahead of Milestone E (`80bbae3`, which also added vendored `jsonc-parser`). Retained as the decision record for those paydown waves.

**Baseline audited:** `main` @ `594ef0d` (Milestones A `1c78858`, B `fff1aaf`, C `fe41606`, and D `594ef0d` merged; 149 Windows `node:test` cases across 17 suites).

This specification scopes concrete reliability bugs, architectural drag, test-harness leaks, and UI/accessibility debt uncovered after Milestones A–D into **three bounded, reviewable paydown waves (`D1`–`D25`)** designed to execute cleanly ahead of **Milestones E, F, G, and H** without mixing feature work into refactors.

---

## 1. Execution Rules & Scope Guardrails

1. **Zero feature creep:** Do **not** implement Milestone E (`Relay`/MCP), Milestone F (Option B visual redesign, Status Bar Markdown tooltip, `quotaNexus.*` import), or Milestone H (`analytics/`) features inside debt PRs. Only fix verified bugs, extract shared foundations, and harden existing behavior.
2. **Preserve all existing contracts:** Keep CLI JSON outputs, VS Code commands (`agentDeck.refresh` returning `CodexQuotaSnapshot`, `agentDeck.refreshAll`), stored `~/.agentdeck/` formats (backward-compatible reads), and zero external runtime dependencies (only vendored `smol-toml`).
3. **One PR per wave (or split cleanly along the wave boundaries below):** Keep commits focused, preserve `AGENTS.md` OOP rules (abstract bases + typed registries, `<=2`-level inheritance, constructor DI, zero scattered `if (provider === ...)` orchestrator branches), and verify through normal entry points with isolated temp directories.
4. **Milestone alignment:**

```mermaid
flowchart LR
  W1["Wave 1: Reliability, Locks, Hot-Path & Test Hygiene (D1-D12)"] --> ME["Milestone E: 5-CLI Relay & MCP"]
  W1 --> W2["Wave 2: Shared Contracts, OOP Quotas/Accounts & CI (D13-D20)"]
  W2 --> ME
  W2 --> MF["Milestone F: Option B UI & Status Bar"]
  W2 --> W3["Wave 3: Typed Webview, A11y, Sources & Smoke Split (D21-D25)"]
  W3 --> MF
  W3 --> MH["Milestone H: Deep Usage Analytics"]
```

- **Land before Milestone E:** Wave 1 (`D1`–`D12`) + Wave 2 items `D13`, `D15`, `D16`, `D19` (minimum: locks/quarantine/I/O, `ConfigFileMigrator`, CLI router, `AGENTDECK_RELAY_JOB_ID` test scrubbing).
- **Land before Milestone F:** Remainder of Wave 2 (`D14`, `D17`, `D18`, `D20`) + Wave 3 webview items (`D21`–`D23`).
- **Land before Milestone H:** Remainder of Wave 3 (`D24`–`D25`).

---

## 2. Wave 1 — Runtime Reliability, Hot-Path, Extension UX & Test Hygiene

**Branch:** `fix/debt-wave1-reliability`

### `D1` (`HIGH`) — Harden `locks.ts` recovery, contention backoff & leader-lock PID reuse
- **Target files:** `src/runtime/locks.ts`, `src/runtime/session-store.ts`, `src/runtime/alerts/store.ts`, `src/runtime/quota-resets.ts`, `src/runtime/accounts/index-store.ts`, `src/runtime/quotas/shared-cache.ts`, `test/hooks.test.cjs`
- **Verified debt:**
  1. `recoverLock()` (`locks.ts:41-60`) only catches `ENOENT`; transient Windows `EBUSY`/`EPERM`/`EACCES` during concurrent `lstat`/`readdir` escapes raw and bypasses `LockBusyError` retry loops.
  2. `recoverLegacyLock()` (`locks.ts:68-69`) returns `true` when `current.mtimeMs !== modifiedAt` or file contents changed, allowing Windows `rename(stage, path)` to overwrite a live legacy lock file.
  3. `withFileLock()` (`locks.ts:21-23`) throws `LockBusyError` immediately on attempt `0` whenever `recoverLock()` returns `false`, never hitting its own backoff (`L31`). Five callers duplicate ad-hoc retry loops (4 without jitter), while 7 other callers (`install.ts`, `hooks/config.ts`, `claude-quotas.ts`, `quota-history.ts`, `event-store.ts`, `codex-desktop.ts`, `session-store.ts`) fail immediately on minor overlap.
  4. Long-lived leader locks (`quota-reset-watcher.lock`, `login.lock`, `refresh-attempts/*.lock`) only check `process.kill(pid, 0)`, leaving Windows PID reuse able to permanently stall recovery.
  5. Orphan `.agentdeck-lock-*` staging dirs can accumulate if a process is hard-killed or hits final-attempt `EBUSY` (`locks.ts:103`).
- **Contract:**
  - Treat Windows `EBUSY`/`EPERM`/`EACCES` inside `recoverLock()` as contended (`return false`).
  - Fix `recoverLegacyLock()` to return `false` when `current.isFile()` and its `mtimeMs` or trimmed content changed.
  - Add an optional retry policy on `withFileLock(path, operation, options?: { retries?: number; baseDelayMs?: number; maxDelayMs?: number; jitterMs?: number })` and consolidate the 5 outer retry loops onto it; keep default single-attempt / fast-fail semantics where callers explicitly expect immediate `LockBusyError` (e.g., leader locks and `accounts/codex-sign-in.ts`).
  - For leader locks (or all locks), record start-time/identity metadata or lease heartbeat inside the owner directory and verify process identity (or stale lease age) before treating a reused PID as live; sweep stale `.agentdeck-lock-*` staging directories older than the recovery threshold.
- **Verification gate:** Unit tests verify (a) simulated `EBUSY`/`EPERM` in lock recovery maps to `LockBusyError`, (b) changing a legacy lock file mid-check returns contended (`false`) and is never overwritten, (c) jittered contention retry succeeds across concurrent writers, and (d) stale `.agentdeck-lock-*` cleanup and leader-lock PID-reuse recovery work on Windows.

### `D2` (`HIGH`) — Shared corrupt-JSON quarantine & self-healing derived state
- **Target files:** `src/runtime/files.ts`, `src/runtime/accounts/index-store.ts`, `src/runtime/install.ts`, `src/runtime/alerts/store.ts`, `src/runtime/quota-resets.ts`, `src/runtime/claude-quotas.ts`, `src/runtime/quotas/shared-cache.ts`, `test/hooks.test.cjs`, `test/activity.test.cjs`, `test/quota-resets.test.cjs`, `test/claude-quotas.test.cjs`
- **Verified debt:**
  1. Only `AccountIndexStore.quarantine()` (`index-store.ts:114-127`) implements bounded quarantine (`*.corrupt-{epochMs}`, max 3 copies).
  2. `installRuntime()` (`install.ts:60,66`) calls `installedRuntime(home)`, which throws on corrupt `current.json` — blocking `agentdeck runtime install` from repairing the exact failure `launcher.ts:23` instructs users to fix.
  3. `alerts/store.ts:50-54,110-129` throws raw `SyntaxError` on corrupt `alerts.json` (no quarantine) AND rejects any unknown key in persisted `settings` via `settingsPatch()`, breaking downgrade/coexistence with future Milestone E/F keys (`relayJob`, `snoozedUntil`).
  4. `quota-resets.ts:34-50` throws on corrupt `quota-resets.json` with no quarantine, terminating `watchQuotaResets()`.
  5. `claude-quotas.ts:77-80,94-104` maps any non-`ENOENT` read error (including transient Windows `EBUSY`) to `{ status: 'unreadable' }`, causing a context-only or window-only update in `saveClaudeQuotas()` to wipe the other half of stored state.
- **Contract:**
  - Extract `quarantineCorruptFile(path, limit = 3)` into `src/runtime/files.ts` and reuse it in `AccountIndexStore`, `alerts/store.ts`, `quota-resets.ts`, `install.ts`, `claude-quotas.ts`, and `shared-cache.ts`.
  - Split `alerts/store.ts` settings parsing into **strict validation** for `updateAlertSettings()` and **tolerant loading** (ignoring unrecognized keys while preserving known defaults) for `readStoredAlerts()`.
  - Allow `installRuntime()` (when `!onlyUpgrade`, and cleanly when `onlyUpgrade` detects an invalid pointer) to quarantine corrupt `current.json` and reinstall.
  - In `claude-quotas.ts`, quarantine corrupt JSON rather than swallowing transient I/O errors, and never overwrite existing valid `windows`/`context` after a transient read failure.
- **Verification gate:** Fixture tests prove (a) `agentdeck runtime install` repairs corrupt `current.json` and creates a quarantined copy capped at 3, (b) corrupt `alerts.json` and `quota-resets.json` quarantine and reset cleanly without crashing alerts or reset watching, (c) `alerts.json` with an unknown future setting key loads cleanly without throwing, and (d) transient read errors in `claude-quotas.ts` do not clobber stored windows/context.

### `D3` (`HIGH`) — Consolidate looped bounded file reads (`O_NOFOLLOW`) & fix single-shot `file.read()` bugs
- **Target files:** `src/runtime/files.ts`, `src/runtime/accounts/private-files.ts`, `src/runtime/quotas/provider-usage.ts`, `src/runtime/quotas/shared-cache.ts`, `src/runtime/quotas/copilot-auth.ts`, `src/runtime/sources/antigravity-source.ts`, `src/runtime/sources/codex-source.ts`, `src/runtime/sources/fleet.ts`, `src/runtime/session-titles.ts`
- **Verified debt:**
  - Seven sites perform single-shot `file.read()` without looping until EOF/target length (5 on `O_NONBLOCK` handles up to 1 MiB: `provider-usage.ts:20-26`, `antigravity-source.ts:405-413,452-458`, `codex-source.ts:195-203`, `fleet.ts:108-114`; plus `shared-cache.ts:128-134`, `copilot-auth.ts:58-64`), risking silent JSON truncation on POSIX short reads.
  - Four sites open with plain `'r'` instead of `O_NOFOLLOW` (`shared-cache.ts:128`, `copilot-auth.ts:58`, `codex-source.ts:219`, `session-titles.ts:117`).
- **Contract:**
  - Add `readBoundedFile(path, { maxBytes, offset?, tail?, noFollow?: true, verifyInode?: true })` in `src/runtime/files.ts` implementing a full `while (bytesRead < target)` read loop, `lstat`/`fstat` regular-file + `dev`/`ino` verification, and `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`.
  - Migrate all 8 ad-hoc readers (including `private-files.ts` and `session-titles.ts`) to `readBoundedFile()`.
- **Verification gate:** Unit tests verify multi-chunk partial reads return complete bytes, size limits are respected for head and tail slices, and symlinks/FIFOs are rejected across migrated readers.

### `D4` (`HIGH`) — Decouple nested locks & heavy scans from `alerts.json.lock` and `quota-resets.json.lock`
- **Target files:** `src/runtime/quota-resets.ts`, `src/runtime/quota-reset-watcher.ts`, `src/runtime/alerts/router.ts`, `src/runtime/event-store.ts`
- **Verified debt:**
  - `handleDueQuotaReset()` (`quota-resets.ts:154-161`) holds `quota-resets.json.lock` while awaiting `deliver()` (`alerts.json.lock` + `focus` scan + `alerts.json` fsync + detached `spawn`).
  - `routeAgentEvent()` (`alerts/router.ts:18-31`) holds `alerts.json.lock` while calling `hasFocusedEditor()` AND `turnDuration()` → `recentEvents(home, 100)` (`lstat` on 1,000+ event files + `events/.retention.lock` + per-session locks!).
- **Contract:**
  - Compute `hasFocusedEditor()` and `turnDuration()` **before** acquiring `alerts.json.lock`; pass a read-only/no-maintenance option (or read directly from `session-store.ts`) so alert routing never triggers `maintainEvents()` or `events/.retention.lock`.
  - In `handleDueQuotaReset()`, release `quota-resets.json.lock` before calling `queueDesktopAlert()` (preserving atomic alert-claim idempotency and marking delivered/failed safely).
  - Add `sync?: boolean` (default `true` for credentials/config/backups; `false` for rebuildable derived files like `events/.seq`, `events/*.json`, `sessions/*.json`, `quotas/` caches) to `writeAtomically()` to reduce hook `fsync` amplification toward Milestone G's `<150ms` target.
- **Verification gate:** Existing alert, focus, and quota-reset suites pass; add a contention test proving concurrent `routeAgentEvent()` + `rememberQuotaResets()` + `watchQuotaResets()` complete without `LockBusyError` starvation.

### `D5` (`HIGH`) — Fix Claude macOS Keychain precedence & `curl` fallback + privacy hygiene gaps
- **Target files:** `src/runtime/quotas/claude-transport.ts`, `src/runtime/quotas/claude.ts`, `src/runtime/accounts/index-store.ts`, `src/runtime/accounts/vault.ts`, `src/runtime/stored-event.ts`, `src/runtime/alerts/store.ts`, `src/runtime/sources/antigravity-cli.ts`, `src/runtime/sources/antigravity-source.ts`, `src/runtime/install.ts`, `src/runtime/alerts/desktop.ts`, `src/runtime/quota-reset-watcher.ts`
- **Verified debt:**
  1. `readClaudeCredentials()` (`claude-transport.ts:13-15`) reads `.credentials.json` *before* macOS Keychain, letting a stale file shadow the active Keychain entry (contradicting `accounts/credentials.ts:137`); `useClaudeKeychain()` (`L9-11`) is case-sensitive on macOS APFS and misses `resolve(join(home, '.claude'))`.
  2. `curlClaudeUsage()` (`claude-transport.ts:28-50`) hardcodes `/usr/bin/curl`, drops `Retry-After` on HTTP `429`, and ignores `AbortSignal`.
  3. `importSavedCredentials()` (`accounts/vault.ts:154-158`) omits the `credential.privateLabelValues` guard enforced in `importCurrent()` (`L115-118`).
  4. `accountLabel()` (`accounts/index-store.ts:132`) misses `github_pat_`, `AIza`, `AKIA`, `xox*`, `Bearer`, and PEM patterns redacted in `session-titles.ts:177-178`.
  5. `stored-event.ts:9-26` and `alerts/store.ts:66-99` deserialize `provider`, `kind`, `category`, `delivery`, and identifiers without strict allowlist/identifier validation; `isSwitchLabel` permits control chars.
  6. `NODE_OPTIONS` leaks into spawned standalone Node probes/workers (`install.ts:163`, `desktop.ts:23`, `quota-reset-watcher.ts:29`).
  7. `antigravity-cli.ts:26` fails to strip quotes from Windows `PATH` entries; `readHubs()` (`antigravity-source.ts:432`) uses `lstat(root)` instead of `realpath(resolve(root))` (inconsistent with `listAntigravityTranscripts()`).
  8. `maintainEvents` (`event-store.ts:98`) and `publishActivityChange` (`live.ts:68`) write `.tmp` files inside `events/` instead of `AGENTDECK_HOME/.tmp/` (violating Gate `A4`).
- **Contract:**
  - On default macOS `~/.claude`, prefer Keychain (falling back to `.credentials.json` only if Keychain is empty/unusable, matching `accounts/credentials.ts`), resolve `join(home, '.claude')` cleanly, resolve `curl` via `PATH` + `/usr/bin/curl` fallback, parse `Retry-After`, and wire `AbortSignal`.
  - Share a single secret-pattern redactor/validator across `session-titles.ts` and `accounts/index-store.ts`; enforce `privateLabelValues` in `importSavedCredentials()`; strictly validate deserialized enums/identifiers in `stored-event.ts` and `alerts/store.ts` (strip control chars in switch labels/XML); add `runtimeChildEnv(home)` stripping `NODE_OPTIONS`/`ELECTRON_RUN_AS_NODE`; strip quotes on Windows `PATH` in `antigravity-cli.ts`; align `readHubs()` root realpath handling; pass `tempDir: join(home, '.tmp')` in `maintainEvents()` and `publishActivityChange()`.
- **Verification gate:** Regression tests cover macOS Keychain precedence over stale `.credentials.json`, `curl` `Retry-After` parsing, `importSavedCredentials` rejecting credential substrings in labels, `accountLabel` rejecting `github_pat_`/`AIza`/`AKIA`/`Bearer`, `events/` staying free of `.tmp` files during `dismissSession`/`maintainEvents`, and quoted Windows `PATH` discovery.

### `D6` (`HIGH`) — Lazy-load `antigravity-source.ts` off the hot hook dispatch path
- **Target files:** `src/runtime/hooks/antigravity.ts`, `test/hooks.test.cjs`
- **Verified debt:** Static `import { readAntigravityStopIdentity } from '../sources/antigravity-source'` in `hooks/antigravity.ts:11` causes `defaultHookRegistry` (`hooks/registry.ts:3,52`) to eagerly parse `antigravity-source.ts` (482 LOC) and `node:http` on **every** hook beat across **all 5 providers**.
- **Contract:** Lazy-load `readAntigravityStopIdentity` inside `AntigravityHookAdapter.resolveEvent()` (when no custom `readStopIdentity` was injected), keeping `node:http` and `sources/*` unloaded during normal hook dispatch.
- **Verification gate:** Test asserts dispatching a Codex/Claude/Antigravity `PostToolUse` hook via `HookDispatcher` does not load `node:http` or `dist/runtime/sources/antigravity-source.js` in `require.cache`.

### `D7` (`HIGH`) — Fix `ActivityPanel` Alerts lockout, `poll()` re-entrancy drops & `dispose()` leaks
- **Target files:** `src/extension/activity.ts`, `src/extension/dashboard.ts`, `src/extension/extension.ts`, `src/extension/focus.ts`, `media/accounts.js`, `test/activity.test.cjs`
- **Verified debt:**
  1. `ActivityPanel.saveSettings()` (`activity.ts:113-125`) gates both `alert-settings-saved` and `alert-settings-error` behind `if (this.watching)` — hiding/collapsing the sidebar mid-save permanently locks `#alert-settings` disabled.
  2. `ActivityPanel.poll()` (`activity.ts:141-143`) drops immediate refresh triggers (`selectTab('alerts')`, `dismissRow`, `resetTitles`, `updateContext`, `saveSettings`) whenever `this.reading === true`.
  3. `ActivityPanel` lacks `dispose()` (retaining 200-entry `titleReader`, `titles`, `liveRows`, `supplementalRows`, `contexts`); `Dashboard.dispose()` (`dashboard.ts:125-130`) does not dispose active view listeners if disposed before `view.onDidDispose`; `extension.ts:170` omits `if (!disposed)` before spawning `startQuotaResetWatcher()`; `EditorFocusReporter` wakes every 3s even when `suppressWhenEditorFocused` is `false`.
  4. `media/accounts.js:61` clears `#policyDirty = false` before posting `accounts:patchPolicy`, losing unsaved form inputs on failure; toggling `agentDeck.claudeCode.fetchUsageLimits` does not refresh an open Claude drawer's stale `autoSwitchBlock` banner.
- **Contract:**
  - Always send command replies (`alert-settings-saved` / `alert-settings-error`) whenever the webview exists (decouple RPC replies from `this.watching`).
  - Add a `pendingPoll` flag in `ActivityPanel` so triggers arriving during `this.reading === true` run immediately in `finally`.
  - Implement `ActivityPanel.dispose()`, track/dispose `viewDisposables` in `Dashboard`, guard `extension.ts:170` with `if (!disposed && runtime)`, and only run `EditorFocusReporter`'s 3s `utimes` loop when `suppressWhenEditorFocused` is enabled (watching `alerts.json` on change otherwise).
  - Keep `#policyDirty = true` until confirmed success in `media/accounts.js` and emit `accounts:changed` when `claudeCode.fetchUsageLimits` changes.
- **Verification gate:** Unit tests in `test/activity.test.cjs` prove (a) hiding `ActivityPanel` mid-`saveSettings()` still delivers the reply, (b) `selectTab('alerts')`/`dismissRow()` called while a poll is in flight triggers an immediate follow-up poll, and (c) `dispose()` clears internal caches and stops timers.

### `D8` (`HIGH`) — Fix `QuotaRefreshScheduler` manual forced-refresh downgrade
- **Target files:** `src/extension/quota-refresh.ts`, `test/quota-refresh.test.cjs`
- **Verified debt:** `refresh(force = true)` (`quota-refresh.ts:26-27`) returns `this.pending` even if `this.pending` was a cached `force = false` read, silently downgrading manual **Refresh All** clicks and `agentDeck.refresh` commands.
- **Contract:** Track `pendingForce: boolean`. If `refresh(true)` arrives while a `force = false` promise is active, queue and return a chained forced refresh (`refreshAfterCurrent()` semantics) rather than returning the cached result.
- **Verification gate:** Unit test in `test/quota-refresh.test.cjs` proves `refresh(true)` called mid-`refresh(false)` triggers a second `collect(true)` call and resolves with the forced result.

### `D9` (`HIGH`) — Fix immediate WCAG & Dark-Theme UI defects (without starting Milestone F redesign)
- **Target files:** `src/extension/dashboard.ts`, `media/dashboard.js`, `media/activity.js`, `media/dashboard.css`
- **Verified debt:**
  - `role="status"` wraps all 4 provider quota containers (`dashboard.ts:198-211`), spamming screen readers on every 60s refresh.
  - `<select name="codexDesktopRestart">` (`dashboard.ts:248`) and `Connect GitHub` (`dashboard.js:264-266`) have no CSS rules and render unstyled in Dark themes; `<summary>`, `<select>`, and `<input>` lack `:focus-visible` outlines.
  - Unchecked JS crash hazards: `event.sourceEvent.toLowerCase()` missing `?.` (`media/activity.js:309-312`), `names[grant.kind]` missing fallback (`media/dashboard.js:364`), `reset.toLocaleString()` (`dashboard.js:94`) and `context.usedTokens.toLocaleString()` (`dashboard.js:415`) missing null guards, missing `settingsForm.reportValidity()` (`media/activity.js:375-381`), and dead `message === 'refresh'` (`dashboard.ts:44`).
- **Contract:** Remove `role="status"` from the 4 provider containers; style `select` and `.btn`/`Connect GitHub` plus `:is(button, summary, select, input):focus-visible`; add `type="button"` to `<button role="tab">`; fix the 5 JS null-safety bugs and remove the dead `'refresh'` branch. *(Full Option B visual overhaul remains Milestone F.)*
- **Verification gate:** Visual/DOM check in Dark & High-Contrast themes confirms zero unstyled controls, zero `role="status"` on quota containers, and null-safe rendering when `sourceEvent`/`usedTokens`/`grant.kind` are absent or unknown.

### `D10` (`MEDIUM`) — Enable zero-error `tsconfig.json` strictness flags & harden build/test scripts
- **Target files:** `tsconfig.json`, `scripts/test.cjs`, `scripts/bundle-runtime.cjs`
- **Verified debt:**
  - Five strict compiler flags already pass with **0 errors** today (`noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`, `isolatedModules`) and `"newLine": "lf"` is not explicitly pinned.
  - `scripts/test.cjs:10` resolves default suites relative to `process.cwd()` instead of `__dirname`.
  - `scripts/bundle-runtime.cjs:4-8` assumes `LICENSE` is `dirname(parser)/..` without resolving `smol-toml/package.json` or smoke-testing the vendored copy.
- **Contract:** Enable all 5 flags + `"newLine": "lf"` in `tsconfig.json`; fix `scripts/test.cjs` path resolution and add `"test:fast": "node scripts/test.cjs"` in `package.json`; resolve `smol-toml` root cleanly in `bundle-runtime.cjs` and assert `require(vendorIndex).parse('a = 1').a === 1` after copy.
- **Verification gate:** `npm run typecheck`, `npm run build`, and `node D:\...\scripts\test.cjs` (run from a different CWD) all pass cleanly.

### `D11` (`HIGH`) — Eliminate Windows `EBUSY` test flake & scrub leaked env vars in shared test harness
- **Target files:** `test/helpers/fixture.cjs` (new), `src/runtime/alerts/desktop.ts`, `src/runtime/quota-reset-watcher.ts`, `test/*.test.cjs`
- **Verified debt:**
  - `queueDesktopAlert()` (`desktop.ts:22-24`) and `startQuotaResetWatcher()` (`quota-reset-watcher.ts:28-30`) spawn detached Node workers with `cwd: home`, locking temp directories on Windows while 13/16 test suites (including `auto-switch.test.cjs:67`) use bare `rm(root, { recursive: true, force: true })` (`maxRetries: 0`).
  - Test suites leak ambient `AGENTDECK_RELAY_JOB_ID` (`hooks.test.cjs`, `cursor.test.cjs`, `kimi.test.cjs`), `AGENTDECK_ANTIGRAVITY_CLI` (`antigravity-quotas.test.cjs:270`), `AGENTDECK_CODEX_RESET_GRANTS` / `AGENTDECK_CLAUDE_USAGE_LIMITS` (5 suites), and `hooks.test.cjs:418,447,702` overwrites `process.env = plainObj`.
  - `test/activity.test.cjs:288,717-721` mutates private `ActivityPanel` fields (`nextSupplementalRead`, `nextTitleRead`, `poll()`).
- **Contract:**
  - Use `cwd: homedir()` or `os.tmpdir()` (not `home`) when spawning detached `deliver-alert` and `watch-quota-resets` workers since `AGENTDECK_HOME` is already passed via `env`, and await `'spawn'`/`'error'` briefly in `queueDesktopAlert()` before `unref()`.
  - Create `test/helpers/fixture.cjs` providing `createTempHomes(t)` (overriding all 8 provider homes + clearing all opt-in/relay/auth/Node-options env flags + `rm(..., { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })`), `withEnvOverrides(t, overrides)` (mutating keys safely, never replacing `process.env`), `runCli()`, and `eventually()`.
  - Inject a `clock` into `ActivityPanel` so `test/activity.test.cjs` stops mutating private timer fields.
- **Verification gate:** Full `npm test` passes cleanly on Windows even when invoked with `AGENTDECK_RELAY_JOB_ID=deadbeefdeadbeef`, `AGENTDECK_ANTIGRAVITY_CLI=1`, `AGENTDECK_CODEX_RESET_GRANTS=1`, and `AGENTDECK_CLAUDE_USAGE_LIMITS=1` set in the parent shell, with zero `EBUSY` flakes across 3 consecutive runs.

### `D12` (`MEDIUM`) — Reconcile Milestone B–D documentation & `README.md`
- **Target files:** `docs/ARCHITECTURE.md`, `docs/HOOK-MIGRATION.md`, `docs/SOURCE-BASELINE.md`, `README.md`, `AGENTS.md`
- **Verified debt:**
  - `docs/ARCHITECTURE.md` still marks Milestone B–D deliverables (`AntigravityHookAdapter`, `sources/*`, Live/CLI rows) as `[NEW]`/`[EXTEND]`, references nonexistent `src/shared/live.ts` instead of shipped `src/shared/live-tree.ts`, diverges from shipped `UsageResetGrant` (`kind`/`count`) & `AccountQuotaCardSnapshot` fields, omits shipped `agentDeck.copilot.signIn` and `agentDeck.antigravity.cliFallback`, and claims comma-separated `CLAUDE_CONFIG_DIR` is already implemented in `paths.ts`.
  - `README.md` is 2 lines long (ships inside VSIX & npm tarball).
  - `docs/SOURCE-BASELINE.md:3,19` omits `smol-toml` use for Codex `config.toml`; `docs/HOOK-MIGRATION.md:1,74-76,84,350` still describes Codex/Claude-only Live & low-quota alerts; `AGENTS.md:113-119` omits smoke env flags.
- **Contract:** Update those docs to match `main` accurately while preserving all Milestone E–H target contracts and cross-doc invariants.
- **Verification gate:** All Markdown links resolve, all Mermaid diagrams are valid and balanced, and cross-doc command/type invariants pass.

---

## 3. Wave 2 — Shared Contracts, OOP Quotas/Accounts, CI & Packaging

**Branch:** `fix/debt-wave2-contracts-oop`

### `D13` (`HIGH`) — Canonical `src/shared/providers.ts` catalog & remove duplicated provider metadata
- **Target files:** `src/shared/providers.ts` (new), `src/shared/alerts.ts`, `src/shared/quotas.ts`, `src/runtime/sources/fleet.ts`, `src/runtime/accounts/credentials.ts`, `src/extension/dashboard.ts`, `media/activity.js`, `media/dashboard.js`
- **Contract:** Define a single pure `PROVIDER_CATALOG` (`id`, `name`, `shortName`, `monogram`, capability flags, pool names, alias normalizer) in `src/shared/providers.ts`. Remove the 4 divergent provider-name maps (`Claude` vs `Claude Code`, `Copilot` vs `GitHub Copilot`) and 3 duplicated pool-name maps.

### `D14` (`HIGH`) — Unified `src/shared/rpc.ts` & eliminate provider-sniffing wire fallthrough
- **Target files:** `src/shared/rpc.ts` (new), `src/shared/accounts.ts`, `src/shared/quotas.ts`, `src/extension/dashboard.ts`, `src/extension/activity.ts`, `src/extension/account-manager.ts`, `media/*.js`
- **Contract:** Consolidate all webview ↔ extension messages into discriminated `ExtensionToWebview` and `WebviewToExtension` unions with runtime validation (`parseWebviewMessage`), eliminate bare-string and untyped `provider`-sniffed messages (`media/dashboard.js:121-166`), track `viewReady` on `Dashboard`, and propagate sanitized `RuntimeError` / OS error codes via structured `ui:feedback`.

### `D15` (`HIGH`) — Break inverted subsystem dependencies & centralize platform/HTTP helpers
- **Target files:** `src/shared/` or `src/runtime/core/`, `src/runtime/files.ts`, `src/runtime/paths.ts`, `src/runtime/quotas/provider-usage.ts`, `src/runtime/quotas/copilot.ts`, `src/runtime/sources/codex-refresh.ts`, `src/runtime/quota-scope.ts`, `src/runtime/alerts/store.ts`
- **Contract:**
  - Break all 3 inverted/cyclic edges (`accounts <-> quotas`, `sources -> quotas`, `alerts -> quota-scope -> accounts/index-store`) by moving pure validators (`validBearer`, `accountLabel`, `isQuotaAccountId`, `quotaAccountLabel`) downward and depending on narrow interfaces (`SavedAccountCredentialProvider`).
  - Consolidate duplicated bounded HTTP JSON reading + `Retry-After` parsing (`3` copies), ISO timestamp parsing (`5` copies), `isPidAlive()` (`4` copies), and `PATH`/Windows executable discovery (`4` copies).
  - Move `ANTIGRAVITY_CONFIG_DIR` into `paths.ts`, trim all env path overrides consistently, and add `claudeHomes()` (comma-separated `CLAUDE_CONFIG_DIR` + XDG fallback) ready for Milestone H.

### `D16` (`HIGH`) — Extract reusable `ConfigFileMigrator` & polymorphic CLI command router (Pre-Milestone E)
- **Target files:** `src/runtime/hooks/config.ts`, `src/runtime/config-migrator.ts` (new), `src/runtime/cli.ts`, `src/runtime/live.ts`, `src/runtime/hooks/dispatch.ts`
- **Contract:**
  - Extract atomic backup, base64 snapshot, SHA-256 concurrent-edit guard, and hash-checked rollback from `HookMigrationService` into a reusable `ConfigFileMigrator` so Milestone E's `McpMigrationService` reuses it directly without copy-paste.
  - Convert `cli.ts` (`242` LOC procedural `if` chain) into a clean `CliCommand` registry ready for `agentdeck mcp ...` (Milestone E) and `agentdeck analytics ...` (Milestone H); convert `HookMigrationService.removeAll()` to an instance method and inject `env` into `HookDispatcherDependencies`.
  - Generalize `SupplementalSessionReader` (`live.ts:125-137`) to accept `readonly LiveSessionSource[]` with lazy path resolvers.

### `D17` (`HIGH`) — Abstract `QuotaCollector` base class, single `AccountVaultRegistry` DI & fix `CodexQuotaCollector` DI
- **Target files:** `src/runtime/quotas/` (`base.ts`, `registry.ts`, `codex-grants.ts`, `claude.ts`, `antigravity.ts`, `copilot.ts`, `saved-accounts.ts`, `antigravity-saved.ts`), `src/runtime/quota-cache.ts`, `src/extension/extension.ts`
- **Contract:**
  - Introduce abstract `QuotaCollector<P>` owning post-collection lifecycle (`recordObservation`: history sampling + low-quota alerts + reset scheduling + watcher trigger) and shared `SavedAccountQuotaCollectorBase`, eliminating the 6× lifecycle duplication and the `AntigravityQuotaCollector` `WeakMap` side-channel.
  - Fix `CodexQuotaCollector.collect()` to honor its injected `options.home`, `options.profile`, and `options.clock`.
  - Inject the single `AccountVaultRegistry` from `extension.ts`/`cli.ts` into `createQuotaCollectorRegistry()` so duplicate `FileAccountVault` instances (with missing `warn` callbacks) are eliminated.

### `D18` (`HIGH`) — Split `AccountVault` capabilities & decompose `FileAccountVault` / `AccountManager`
- **Target files:** `src/runtime/accounts/vault.ts`, `src/runtime/accounts/registry.ts`, `src/runtime/accounts/antigravity.ts`, `src/runtime/accounts/index-store.ts`, `src/runtime/accounts/saved-token-refresh.ts`, `src/runtime/accounts/diagnostics.ts`, `src/extension/account-manager.ts`, `src/extension/extension.ts`
- **Contract:**
  - Replace the fat `AccountVault` interface (LSP violation on `AntigravityAccountVault` backup/restore + `instanceof FileAccountVault` downcasts) with cohesive capability interfaces (`BackupCapableVault`, `AutoSwitchCapableVault`, `QuotaCredentialVault`) and move provider policy/storage rules onto provider adapters.
  - Extract `switchForQuota()` / policy management out of 446-LOC `FileAccountVault`; decouple `SavedTokenRefresh` from hardcoded `'Codex'` strings/policy keys; make `diagnostics.ts` iterate registered vaults polymorphically; reorder `extension.ts` `activate()` to remove TDZ forward captures.
  - Replace the 10+ `if (provider === ...)` branches in `AccountManager` with a typed `AccountUiAdapter` registry and move `node:fs` stamp checks out of `src/extension/{activity,focus}.ts` into `src/runtime/`.

### `D19` (`HIGH`) — GitHub Actions CI matrix & ESLint + `.gitattributes` baseline
- **Target files:** `.github/workflows/ci.yml` (new), `eslint.config.*` (new), `.gitattributes` (new), `package.json`
- **Contract:**
  - Add PR CI matrix (`windows-latest`, `macos-latest`, `ubuntu-latest`, Node 20 & 22) running `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run package:vsix`, `npm run package:runtime`, and archive/license verification (`LICENSE`, `THIRD-PARTY-NOTICES.md`, `dist/runtime/vendor/smol-toml/LICENSE`).
  - Add ESLint covering `src/**/*.ts`, `media/**/*.js`, `scripts/*.cjs`, and `test/**/*.cjs`, and add `.gitattributes` to eliminate CRLF/LF churn.

### `D20` (`MEDIUM`) — Packaging hygiene (`.vscodeignore` & slim runtime tarball) + orphan artifact sweeps
- **Target files:** `.vscodeignore` (new), `scripts/package-runtime.cjs` (or `package.json`), `scripts/verify-packages.cjs` (new), `src/runtime/hooks/config.ts`, `src/runtime/accounts/codex-sign-in.ts`, `src/runtime/install.ts`
- **Contract:**
  - Stop shipping VS Code-only `dist/extension/**` and `media/**` inside the standalone runtime tarball (`package:runtime`), and add `scripts/verify-packages.cjs` asserting expected contents & notices in both archives.
  - Cap `~/.agentdeck/hook-backups/` retention (e.g., newest 25), sweep dead-lock `.codex-login-*` directories (which may hold live `auth.json` after a crash) and stale `.staged-*`/`.agentdeck-*.tmp` files, and add `maxRetries` on `install.ts:120` `rm(stage)`.

---

## 4. Wave 3 — Typed Webview, Non-Destructive DOM, Sources & Smoke Split (Pre-Milestone F/H)

**Branch:** `fix/debt-wave3-webview-sources` (or split into `3a` Webview ahead of Milestone F and `3b` Sources/Smoke ahead of Milestone H)

### `D21` (`HIGH`) — Compile webview scripts from strict TypeScript ES modules (`src/webview/*.ts` → `media/`)
- **Target files:** `tsconfig.webview.json` (new), `src/webview/*.ts` (replacing raw `media/*.js` source), `src/extension/dashboard.ts`, `package.json`
- **Contract:** Compile strict TS (`strict: true`, `ES2022` + `DOM`, zero runtime deps) into ES modules in `media/`, importing exact types from `src/shared/rpc.ts` and `src/shared/providers.ts`. Use a single webview entrypoint owning one `acquireVsCodeApi()` instance and one `window.addEventListener('message')` router (eliminating implicit `<script>` load-order globals and cross-tab DOM mutation).

### `D22` (`HIGH`) — Keyed non-destructive DOM patching, full state persistence & CSS token/HC readiness
- **Target files:** `src/webview/*.ts`, `media/dashboard.css`, `src/extension/dashboard.ts`
- **Contract:**
  - Replace full-subtree `replaceChildren()` with keyed in-place patching (preserving nested `<details>`, open `<select>` menus, scroll offsets, and text selections) and `data-focus-id` focus restoration (so adding `Logs`/`Cancel` buttons beside `Remove this row` never hijacks focus).
  - Persist active tab, per-card disclosure state, selected conversations, Live provider filter, and Alerts filter via `vscode.setState`.
  - Fix `.saved-quota-switch` DOM/visual focus order (flex header row instead of `position: absolute`), add `flex-wrap: wrap` + `white-space: nowrap` on tabs for narrow sidebars, replace ID selectors in `media/dashboard.css` with reusable component classes, add `@media (forced-colors: active)` / `--vscode-contrastBorder` rules, keep `role="status"` feedback elements mounted (no same-tick `hidden` toggle), and include provider/account names in progress `aria-label`s.

### `D23` (`HIGH`) — Automated webview DOM/RPC tests & `src/extension/` unit coverage
- **Target files:** `test/webview.test.cjs` (new), `test/extension-controllers.test.cjs` (new), `src/extension/settings.ts` (new), `src/extension/status-bar.ts` (new)
- **Contract:**
  - Extract `ExtensionSettingsService` (single `onDidChangeConfiguration` listener + typed config getters) and `StatusBarController` out of `extension.ts`, and move quota pace projection out of `dashboard.ts`.
  - Add fast Node tests covering webview rendering/RPC/error/focus recovery (`media/*.js` / `src/webview/*.ts`) and `account-manager.ts`, `dashboard.ts`, `focus.ts`, and `status-bar.ts`.

### `D24` (`HIGH`) — Split monolithic source readers, create `sources/claude-source.ts` & add `(mtime, size)` caching (Pre-Milestone H)
- **Target files:** `src/runtime/sources/antigravity-hub.ts` (new), `src/runtime/sources/antigravity-transcripts.ts` (new), `src/runtime/sources/antigravity-source.ts`, `src/runtime/sources/claude-source.ts` (new), `src/runtime/sources/codex-source.ts`, `src/runtime/sources/fleet.ts`, `src/runtime/session-titles.ts`, `src/runtime/session-store.ts`, `src/runtime/quota-history.ts`
- **Contract:**
  - Split 482-LOC `antigravity-source.ts` into hub RPC vs. transcript reading; create `src/runtime/sources/claude-source.ts` owning Claude transcript discovery, prompt parsing, and read-only credentials/Keychain; move `codexPrompt` into `codex-source.ts`; refactor `session-titles.ts` onto a polymorphic `TitleSource[]` list with LRU caching.
  - Add `(mtimeMs, size)` caching to `CodexSubagentReader`, `FleetJobReader`, and `readCodexThreadNames()`; cap `sessions/` retention count; skip redundant `events/` full scans when `sessions/` is current; avoid full-file `QuotaHistory` rewrites on every sample and replace `json(a) !== json(b)` checks under locks with `dirty` flags / `isDeepStrictEqual`.

### `D25` (`MEDIUM`) — Split `test/vscode-smoke.cjs` & monolithic `.test.cjs` suites
- **Target files:** `test/vscode-smoke.cjs`, `test/smoke/*.cjs` (new), `scripts/smoke.cjs` (new), `test/hooks.test.cjs`, `test/activity.test.cjs`
- **Contract:**
  - Break `test/vscode-smoke.cjs` (`989` LOC, 17 undocumented `AGENTDECK_SMOKE_*` flags, double-wrapped `ActivityPanel.prototype.setVisible` bug) into modular scenario files driven by `scripts/smoke.cjs`, replacing `require.cache` private-field patching with minimal typed test seams.
  - Split 800-LOC multi-concern suites (`hooks.test.cjs`, `activity.test.cjs`) along domain boundaries so failures isolate quickly.

---

## 5. Out-of-Scope Deferrals (Tracked in Existing Milestones)

- **Milestone E (`docs/ACCEPTANCE.md`):** 5-CLI MCP Relay adapters, Windows Job Object supervisor, `crew_job_apply`/`recover`, `Relay` tab UI, `relayJob` alert category.
- **Milestone F (`docs/UI-DESIGN.md`):** Option B per-account card layout overhaul, `% used`/`% left` toggle, instant-save Alerts toggles & snooze, rich `MarkdownString` status bar tooltip, `quotaNexus.*` first-run import, full 5-extension conflict diagnostics.
- **Milestone G (`docs/ACCEPTANCE.md`):** `<150ms` cross-OS hook latency benchmark suite, VS Code-closed E2E toast/reset smoke.
- **Milestone H (`docs/ARCHITECTURE.md`):** `src/runtime/analytics/`, Main Editor Deep Usage Explorer, Insights, BYOK Advice, Compare, SVG Exports, Zstd archives.
