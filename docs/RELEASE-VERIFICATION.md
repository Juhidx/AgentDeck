# Release verification for AgentDeck 0.1.0

## Decision and scope

The candidate passed the automated release gates on all three supported operating systems.
[PR #74](https://github.com/Juhidx/AgentDeck/pull/74) records the release review, final checks and artifact hashes.
This is engineering sign-off for the merge. Publishing an extension, changing real accounts and
removing previous installations are separate operator actions.

[Milestone I](https://github.com/Juhidx/AgentDeck/pull/71) established ownership and consent across installations.
[Milestone J](https://github.com/Juhidx/AgentDeck/pull/72) corrected turn, calendar, provider and price evidence.
[Milestone K](https://github.com/Juhidx/AgentDeck/pull/73) connected the remaining Explorer controls.
Milestone L found and fixed a refresh race when re-enabling a provider during an older forced collection.
It also reconciled two missing sidebar message names and added cross-platform extension-host tests.

## How to read the trace

The numbers in the first column are [requirement lines at the audit baseline](https://github.com/Juhidx/AgentDeck/blob/5a9c8da/REQUIREMENTS.md).
F1–F11 refer to [the numbered flows](FLOWS.md). Gate names refer to [acceptance](ACCEPTANCE.md).
Test names are relative to [test](../test) and omit the `.test.cjs` suffix.
**Matrix** means the applicable fixture tests passed on Windows, macOS and Linux under Node 20 and 22.
**Host** means the packaged extension passed in VS Code 1.151.1 on those systems using the Node 22 jobs.
Windows-only staging and POSIX process checks run on their respective platforms.
**Browser** means the rendered Windows Chrome checks below. Live limitations appear separately.

| Requirements and flow | Entry point and expected behavior | Evidence and result |
| --- | --- | --- |
| 14–28, 404–425 · A, F1 | Activate the extension, run `runtime install` and upgrade through the stable launcher. Uninstall removes owned entries only. | Matrix + Host · runtime-install, runtime-files, hook-migration, relay-migration, smoke upgrade and cutover |
| 29–45 · A, F1–2 | Shared state and directory overrides, concurrent writers, one poll per cache window, one delivery per event, first-run import and safe recovery | Matrix + Host · runtime-files, alerts, quota-nexus-history, wave11-quota-refresh-caches, architecture |
| 46–58, 277–281 · B–E | Antigravity hub quotas, context, two pools, account verification, transcript steps and lineage, hooks and Relay | Matrix + Host · antigravity-quotas, analytics-antigravity, live-sources, relay-durable, hook-migration |
| 46–58, 277–281 · B–E | Claude status line, optional read-only limits, grant and account views, subagents, token accounting and delegated reads | Matrix + Host · claude-quotas, usage-grants, hooks, relay-claude, analytics-claude |
| 46–58, 277–281 · B–E | Codex rollouts and context, grants, OAuth and saved accounts, fork ancestry, staged writes, hook responses | Matrix + Host · codex, accounts, codex-desktop, analytics-codex, relay-codex, hooks |
| 46–58, 277–281 · B–E | Copilot Premium usage, credential series, session counts, stdin consultation and notify route | Matrix + Host · copilot-quotas, analytics-core, analytics-panel, relay-copilot |
| 46–58, 277–281 · D | Cursor global and workspace hooks, activity, sessions and projects. No native Relay route or inferred quota. | Matrix + Host · cursor, hooks, analytics-core, analytics-accuracy, live-sources |
| 46–58, 277–281 · D–E | Kimi hook migration, callback deduplication, retained activity and isolated account discovery | Matrix · kimi, relay-kimi-account, analytics-accuracy, relay-durable |
| 60–89 · F, F4 | One tabbed dashboard. Expand independent cards, read pace and grant details, toggle used/left and open account controls. | Browser + Matrix + Host · webview, saved-account-quotas, quota-history, usage-grants |
| 90–96, 278, 320–323 · D, F3 | Live filters and worker tree, titles and privacy, action history, dismissal, detached survivors and session context | Browser + Matrix + Host · activity, session-store, live-sources, webview, smoke live |
| 97–106, 280, 315–319 · F2, F4 | Alerts controls, focus suppression, quiet periods, timed and indefinite snooze, independent five-hour and weekly resets after exit | Matrix + Host · alerts, quota-low, quota-resets, smoke cutover |
| 107–116, 277–279 · F, F4–7 | Relay health and job controls, neutral quota status, Markdown hover, context item, diagnostics and refresh | Matrix + Host · relay-health, relay-status, extension-controllers, webview, quota-refresh |
| 117–128 · H3, F8 | Open singleton editor from the header, card, hover or command. Close to release workers. Standalone reports do not start an editor. | Matrix + Host · analytics-panel, analytics-settings-and-background, webview, smoke analytics |
| 129–144 · H1/H6, F8 | Incremental UTC index, checkpoint cancellation, disabled and idle indexing, timezone projection, native Zstd and fallback | Matrix · analytics-index, analytics-worker, analytics-settings-and-background, analytics-h6-zstd-benchmarks-security (500 unchanged files and zero body bytes) |
| 145–170 · H2, F9 | Provider-specific token subsets, TTL billing, exact versus strict pricing, unpriced coverage and local catalog limits | Matrix · analytics-claude, analytics-codex, analytics-antigravity, analytics-pricing, analytics-accuracy |
| 171–193 · H2–H4, F8–9 | Today, 7/30 days, All Time, zero-read drill-down, weekly pools, session resume, projects, branches and workflow attribution | Matrix + Browser · analytics-timeline, analytics-weekly-value, analytics-panel, analytics-explorer-parity, claude-resume, conversation-viewer |
| 194–215 · H4, F10 | Numeric Claude attribution and turns, five Codex rules, usage diagnostics, local feedback, separate sample consent and sealed advice | Matrix + Browser · analytics-insights-and-advice, analytics-accuracy, analytics-privacy |
| 216–232 · H5, F9–10 | Compare separate provider estimates, heatmaps, share-card options, local SVG awards, exact saved bytes, explicit GitHub confirmation | Matrix + Browser · analytics-h5-compare-export-milestones, analytics-explorer-parity, wave8-explorer-lifecycle-and-ui |
| 233–244, 282–287, 328–331 · I, F10 | Settings and Diagnostics, scoped clears, read-only credentials, local caches, opt-outs, credential and prompt scans | Matrix + Host · analytics-privacy, analytics-settings-and-background, analytics-h6-zstd-benchmarks-security, extension-controllers |
| 245–272 · C, F5 | Saved identity, imports, switch/restore, policy and lock, active versus viewed scope, refresh and credential isolation | Matrix + Host · accounts, auto-switch, saved-account-quotas, codex-desktop, analytics-panel, smoke accounts |
| 273–306 · E, F6–7 | Relay start, wait, status, cancellation, recovery, no timeout by default, stage review, apply/rollback and abandonment | Matrix + Host · relay-durable, relay-staging, relay-stage-apply, relay-windows-supervisor, relay-status, smoke runtime |
| 307–331 · F1–6 | Shared readers, router, provider history, worker correlation, one dispatcher and diagnostics | Matrix · wave2-hot-path-perf, wave9-polling-indexing-webview-oop, wave10-always-on-windows-footprint, wave12-analytics-context-relay-security |
| 332–375 · A/D/G, F2 | Plan/apply/remove/rollback for Codex, Claude, Antigravity, Cursor and Kimi. Preserve other handlers, native stdout, timeout and backup contracts. | Matrix + Host · hooks, hook-migration, cursor, kimi, relay-migration, smoke cutover |
| 376–403 · G/H6 | Respect original licenses and local-only defaults. No automatic grant redemption, remote account sync or replacement provider CLIs. | Matrix + Host · verify:packages, analytics-privacy, usage-grants, smoke upgrade, source review below |
| H7, I, K6 · F11 | Independent homes and mixed owners, same-day union, duplicate import, stale seals, overlap policy, project filters, opt-in ledger and foreign partitions | Matrix · [independent Codex vaults through CLI and Explorer](../test/analytics-privacy.test.cjs), analytics-h7-portable-matrix-projects, wave5-portable-identity-and-explorer-parity, wave7-portable-identity-codex-persistence, analytics-explorer-parity |
| 404–434 · G/L, F1 | Build, package, verify both installations, exercise CLI, run host and compare UI | Matrix + Host + Browser · CI jobs, commands and measurements below |

## Interface and design decisions

- [Architecture](ARCHITECTURE.md) and [UI design](UI-DESIGN.md) describe the public commands, settings and messages.
  The documentation checker verifies registration and CLI route coverage. The [release contract test](../test/release-contracts.test.cjs)
  checks 16 command titles, 20 setting defaults and scopes, both directions of both TypeScript RPC unions,
  and parser and handler cases. [RPC fixtures](../test/rpc.test.cjs) and panel tests check behavior beyond names.
- `agentdeck --help` and `agentdeck analytics --help` describe separate entry points. Run both from the extracted
  runtime, then `analytics summary --provider codex --period 7d --json` and `hooks plan claude` in empty fixture homes.
  [Package verification](../scripts/verify-packages.cjs) also exercises the VSIX CLI against synthetic usage and migration data.
  [CLI fixtures](../test/analytics-cli.test.cjs) cover populated reports, export and maintenance.
- The [source inventory](SOURCE-BASELINE.md) identifies the modified Frenemy installation, Snitch, Quota Nexus,
  Notifier, Codex Accounts Manager and GrowthJack references. Preserve [notices](../THIRD-PARTY-NOTICES.md)
  and vendored licenses. The release checks verify those files and reject copied raster emblems.
- The newer account-card design supersedes the older account dropdown. Consultations remain durable after the
  editor exits. Only supported Windows routes provide isolated staged writes. Keep the two Antigravity pools and
  provider billing regimes separate. Whole-project cost is a labeled aggregate with no individual teammate metrics.
  Incomplete history stays unassigned. Unavailable role, price or quota evidence is never a measured zero.

## Rendered UI procedure and results

Run `npm run package:vsix` and then `npm run verify:ui` on a machine with Chrome installed.
The [browser harness](../scripts/verify-ui.cjs) extracts the VSIX, serves its JS and CSS to an intercepted
fixture origin using the compiled HTML templates and blocks network fetches. It prints a temporary
screenshot directory. Use [the mockups](mockups) as the comparison set. VS Code activation is tested separately.

| Binding references | Rendered comparison and result |
| --- | --- |
| tab-quotas.jpg and analytics-overview.jpg | Independent expanded and collapsed account cards, usage bars and separate Explorer. Dashboard content stays compact and chart-free. |
| tab-live-and-alerts.jpg, live-multi-agent-collapsed.jpg and live-multi-agent-expanded.jpg | Live filters, collapsed worker count, expanded child card and alerts controls. Keyboard tab movement and Enter disclosure passed. |
| tab-relay-and-accounts.jpg | Separate job status and account controls. The drawer uses synthetic saved sign-ins. |
| analytics-projects-and-insights.jpg | Project heatmap, summary, insights and opt-in advice displayed with fixture data. |
| analytics-compare-and-export.jpg | Separate comparison cards, export controls and sealed preview area. Settings and vector badges remain dedicated tabs. |

Windows x64, Chrome 159.0.8154.113, synthetic VS Code theme tokens. Sidebar widths were 420 px dark,
280 px light and 340 px forced colors. Editor widths were 1150 px dark and 500 px light and forced colors.
No page-level horizontal overflow or broken tab targets were detected. Tests covered loading, empty and
unreadable states, accessible control names, keyboard navigation, focus, selection, scroll and open details.
The samples below use two animation frames as a first-paint proxy after delivering cached data.
They exclude process startup and cold indexing. The 120/500 ms values govern when the Explorer schedules a patch.
The measurements include browser timer overhead and the patch itself up to the observed DOM mutation.
The local packaged host ran separately in VS Code 1.151.1 on Windows x64 with isolated provider homes.

| Editor | Cached paint proxy | After scrolling stops (120 ms timer) | Continuous scroll (500 ms cap) |
| --- | ---: | ---: | ---: |
| 1150 dark | 31.2 ms | 130.1 ms | 502.3 ms |
| 500 light | 26.0 ms | 130.9 ms | 502.0 ms |
| 500 forced | 30.1 ms | 130.5 ms | 507.2 ms |

## Build evidence

[Candidate f3075a6](https://github.com/Juhidx/AgentDeck/commit/f3075a6dad979c9901b71231e9e752b5bb0878dc)
passed the [six hosted jobs](https://github.com/Juhidx/AgentDeck/actions/runs/50999055711) and CodeQL.
Node 22 ran all smoke scenarios in isolated VS Code profiles. Node 20 exercised the non-native Zstd path.
The local Windows run passed 488 tests and skipped three POSIX-only tests. VSIX hashes are per build.
Use the hashes printed by the final PR checks for any later build.

| Hosted Node 22 runner | Passed tests | Packaged Node hook medians | Verified VSIX SHA-256 |
| --- | ---: | ---: | --- |
| [Linux](https://github.com/Juhidx/AgentDeck/actions/runs/50999055711/job/157447480707) | 480 | 44.2–44.5 ms | `b63912aed369fe87b27ded92d8f195bad13e72729d02989aed0d243010055a7a` |
| [macOS](https://github.com/Juhidx/AgentDeck/actions/runs/50999055711/job/157447480613) | 480 | 59.7–67.5 ms | `d9067077c1fe8f0be8cd1d11cb18ecff7088fb48e34176147bde126257476f33` |
| [Windows](https://github.com/Juhidx/AgentDeck/actions/runs/50999055711/job/157447480529) | 488 | 86.4–89.7 ms | `6f0b15aa097ae7aa7a15eef7b8429fd89006e5f16af246bc9c1ce6dde9529990` |

All three hosted Node 22 jobs produced the same runtime archive SHA-256,
`f83b26fa084dada23be9ac10680ddb1923ef2c4f3939babb9f5b1d7625dcd45e`.
Hosted timing is informational. On Windows x64 with Node 22.23.5 the standalone warm medians were
121.6–126.1 ms and the VSIX warm medians were 127.1–147.1 ms on separate runs. Earlier runs under
higher host load exceeded the 150 ms target, reaching 161.0 ms. No timing threshold was changed. The Linux smoke job uses Xvfb and an Electron sandbox exception
only for the downloaded host on the disposable runner. The macOS fixture uses a mock keychain.

## Live verification boundary

- [Milestone G](https://github.com/Juhidx/AgentDeck/pull/24) recorded a Windows operator hearing and seeing
  the Claude completion and both Codex reset notifications with VS Code closed. Current automated smoke
  verifies delivery to intercepted desktop commands after host exit. It cannot verify audible sound.
- [Claude resume](https://github.com/Juhidx/AgentDeck/pull/44) and [optional GitHub publishing](https://github.com/Juhidx/AgentDeck/pull/48)
  passed isolated fixtures. A live resume and an actual public upload remain unverified.
  No live BYOK requests, sign-in changes or native Kimi account checks were made. Eleven optional native
  probes skipped without configured test executables. No Kimi account was available.
- UI evidence checks rendered geometry and accessible names. It does not certify screen-reader speech,
  exact pixel matching, every theme or the oldest supported VS Code build. No marketplace publication,
  migration of real user hooks or retirement of installed applications was performed.
  Run the [migration procedure](HOOK-MIGRATION.md) during a separately authorized installation.
