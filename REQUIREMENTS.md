# AgentDeck requirements

AgentDeck combines Quota Nexus 1.2.10, Frenemy 2.0.0 with Snitch 0.1.1,
and Notifier 0.3.1 into one VS Code extension with a companion runtime.
Users can see quotas and live jobs in one place, delegate work across supported
agents, and receive desktop and sound alerts while VS Code is closed.

## Architecture and packaging

- Ship one VSIX for the sidebar, status bar, commands, settings, notification
  history, and diagnostics. Ship the companion Node.js runtime from the same
  repository and provide a standalone installer for terminal users.
- Keep hooks, OS notification delivery, stdio MCP servers, CLI wrappers,
  durable jobs, and worker supervision in the runtime. Register hooks and
  MCP entries through a stable per-user launcher so VSIX and runtime upgrades
  preserve registered paths.
- Keep provider collectors and adapters modular. Share normalized event types
  and local readers where the inputs overlap. Keep shared code independent of
  VS Code. Support Windows, macOS, and Linux, including Windows paths with spaces
  and native executable and command shims.

## Features to carry forward

| Capability | Requirements |
| --- | --- |
| Quotas and context | Preserve Quota Nexus coverage for Antigravity, Claude Code, Codex, and GitHub Copilot. Show available usage, limits, context, reset times, and quota history. Preserve provider opt-ins and quota alerts. |
| Live jobs | Show Frenemy relay jobs, native agent activity and subagents where observable, and shell jobs. Preserve status, progress, and heartbeats. Read existing local job records under ~/.fleet, honor FLEET_DIR, and retain Codex and Antigravity log readers to fill gaps in hook coverage. |
| Delegation | Keep Frenemy's supported CLI routes, stdio MCP adapters, and durable job execution available from the companion runtime. Preserve existing job data and worker isolation when porting the runtime. |
| Notifications | Preserve desktop popups, sound, mute, focus suppression, minimum-duration settings, and history. Support completion, failure, and requests for input where the provider exposes those signals. Keep Cursor's adapter and Copilot's best-effort MCP notify tool. Label inferred idle events as such. |

Keep provider credentials inside their owning adapters. Keep raw credentials,
prompts, and transcripts out of shared events and routine logs. Report missing
or unsupported provider capabilities in diagnostics.

## Hook compatibility and migration

| Provider | Configuration and overlap |
| --- | --- |
| Codex | Use ~/.codex/hooks.json or the config under CODEX_HOME. The inspected installation had Notifier on Stop, SubagentStop, and PermissionRequest, with Snitch still handling other activity events. Frenemy also registers Stop. Preserve its activity coverage and verify the provider's JSON response contract for Stop and SubagentStop. |
| Claude Code | Use ~/.claude/settings.json or the config under CLAUDE_CONFIG_DIR. The inspected installation had Notifier on Stop and SubagentStop, with Snitch still handling SubagentStart and other activity. Preserve permission, input, failure, and subagent events and unrelated handlers, including any AskUserQuestion matcher. |
| Antigravity | Inspect ~/.gemini/config/hooks.json and the selected workspace's .agents/hooks.json. Frenemy uses the global snitch namespace and Notifier can use global or workspace scope. Both register PostToolUse and Stop. Preserve existing namespaces and PreInvocation where present. Verify how both scopes fire before choosing a default. |
| Cursor and Kimi | Keep Cursor's own hooks.json schema and Kimi's separate config format in their respective adapters. |

- Use one managed dispatcher per provider event and matcher. Route each
  normalized event to job tracking and notification policy. Deduplicate
  hook, relay, and log signals for the same event using provider, session,
  and turn or tool-call IDs when available. Distinct sessions in the same
  workspace must receive independent alerts.
- Provide a dry-run diff before applying migration, backups, atomic writes,
  rollback, and repeatable installation. Preserve unrelated config fields,
  hooks, matchers, and MCP registrations. Identify legacy entries by
  recognized commands and paths. Account for concurrent writers, malformed
  config, and interrupted migrations.
- Deactivate the old Notifier before replacing its entries. Its installer
  runs on activation and its Codex and Claude uninstallers delete entire
  event arrays. Remove owned entries through AgentDeck's migration.
- Verify stdout, exit codes, and timeouts for each supported provider and
  event. A reporting failure must leave the provider's normal hook and
  approval flow usable.

## Source and attribution

Preserve the full MIT notices for reused code in the repository, VSIX, and
runtime distribution. The installed packages name Quota Nexus, Zakariya Syed
for Frenemy and Snitch, and Kamal Pulaparthi for Notifier. Carry over Frenemy's
third-party notices and verify rights for logos, audio, and other media before
including them. Use original assets where rights are unclear.

Review the local Frenemy revisions before importing. The initial audit found
17 of 109 manifest-listed files with different hashes, including Snitch and
relay code. Compare them with the upstream release and record which revisions
are used.

## Implementation order and release checks

1. Establish the source baseline and scaffold the VS Code extension, runtime,
   and shared event model.
2. Implement the stable launcher and Codex and Claude hook migration first.
   Use temporary homes and fixture configs. Verify preservation of unrelated
   settings, repeat installs, rollback, and concurrent changes.
3. Integrate the quota collectors, Snitch job views, Frenemy runtime, and
   notification policy. Add Antigravity and Cursor hook support and verify
   Kimi's config integration. Test one alert per event, distinct alerts for
   independent sessions, and coherent status when events arrive out of order.
4. Run applicable lint, type, test, and packaging checks in CI. Smoke-test the
   packaged VSIX and runtime on each supported platform. Verify delivery
   with VS Code closed, hook compatibility after upgrade, and attribution
   in both release artifacts.
