# Provider hook migration and alerts

AgentDeck supports an explicit hook cutover for Codex, Claude Code,
Antigravity, Cursor, and Kimi Code. Start with the provider's plan command.
Use standalone Node.js 20 or later. The examples use the
`agentdeck` executable from the runtime archive. From a source checkout, use
`node dist/runtime/cli.js` in its place after `npm run build`.

```text
agentdeck runtime install
agentdeck hooks plan codex --replace-legacy
agentdeck hooks plan claude --replace-legacy
agentdeck hooks apply codex --replace-legacy
agentdeck hooks apply claude --replace-legacy
agentdeck runtime status
agentdeck events
```

The plan lists additions and removals by event, matcher and owner without
printing the rest of the config. To cut over, disable the old Notifier and
Snitch extensions before applying. The `--replace-legacy` flag removes only
the recognized launcher forms for the inspected versions of Notifier and
Frenemy. Inspect custom legacy registrations separately. Existing unrelated
handlers and matchers are preserved. AgentDeck leaves Codex TOML and other
configuration scopes alone.

In Codex, open `/hooks` to review and trust the new definitions. Codex stores
trust against the current hook hash. AgentDeck leaves existing trust records
alone. The Windows Codex command uses the current PowerShell hook runner.
Claude uses the executable and `args` form in current Claude Code releases.
[Codex hook reference](https://learn.chatgpt.com/docs/hooks) and
[Claude Code hook reference](https://code.claude.com/docs/en/hooks).

## Undo a change

```text
agentdeck hooks remove codex
agentdeck hooks remove claude
agentdeck hooks rollback codex <backup-id>
agentdeck hooks rollback claude <backup-id>
```

Use `agentdeck uninstall` to remove AgentDeck-owned user hooks and MCP
registrations. Add `--workspace <path>` to include that folder's Antigravity
and Cursor hooks, or use **AgentDeck: Remove Hook and MCP Registrations** to
include open local folders. Backups and shared runtime data remain available.
If a config cannot be updated, the CLI reports the failure and exits nonzero
after cleaning the other configs. Its output includes backup IDs for the
files it changed. Restore an MCP backup with
`agentdeck mcp rollback <driver> <backup-id>`.

Remove deletes AgentDeck entries. Rollback restores the previous bytes using
the backup ID returned by apply or remove. It skips restoration if the current
file differs from the result of that operation. Backups live under
`AGENTDECK_HOME/hook-backups` and contain the original config, which may hold
private settings. AgentDeck retains the latest 25 hook backups across providers
and limits each backup to 16 MiB. An edit that exceeds this limit is refused.
Keep them local. AgentDeck reclaims locks from processes it
can verify have exited. For an unreadable lock, check its owner before clearing it.

## Local state

By default the launcher and shared state live under `~/.agentdeck`. Use
`AGENTDECK_HOME` to override it and `CODEX_HOME` and `CLAUDE_CONFIG_DIR` to
target temporary provider directories during testing. Hooks point to the
stable `launcher.cjs`. The VSIX sets up the companion on activation when
standalone Node.js 20 or later is available on `PATH`. If Node.js is unavailable,
the AgentDeck output channel shows how to complete setup. A newer VSIX updates
an installed runtime on activation.
Standalone installs and upgrades use `agentdeck runtime install`. Upgrades
replace changed launcher contents at the same path and periodically remove
inactive release directories older than seven days.

The dispatcher records normalized events locally and deduplicates events with
a tool, turn, or subagent identifier. `agentdeck events` returns up to 50 recent
records. Periodic cleanup keeps the newest 1,000 records at most seven days old.
Live sessions retain their own bounded action history and expire after seven
days without activity.
Prompt and tool activity hooks run in the background. The Live tab and
`agentdeck sessions` show recent activity from Codex, Claude Code, Antigravity,
Cursor, and Kimi Code hooks. Live also reconciles Codex and Antigravity native
workers with read-only Fleet rows. The Live tab shows sanitized Codex thread
names or first-prompt titles from Codex, Claude Code, and Antigravity by
default. **Chat title settings** can hide them or change email masking.
Titles stay in the editor view.
Codex quota snapshots use a shared per-profile cache across the CLI and editor
windows. Use `agentdeck quotas --refresh` to request a fresh read.
VS Code checks Codex, Claude Code, GitHub Copilot, and Antigravity usage once per minute by
default. `agentDeck.refresh.activeIntervalMs` changes the background cadence,
and `agentDeck.refresh.pauseWhenUnfocused` controls whether the window pauses
it on blur. The scheduler checks known reset deadlines and briefly retries if
the last reading still shows an expired window. **Refresh All**
requests a refresh even when background polling is paused.

The Alerts tab and `agentdeck alerts` share preferences and the latest 200
notification records. Desktop delivery is opt-in. Enable it in the Alerts tab
or run `agentdeck alerts settings desktopEnabled=true`. Settings also cover
mute, sound, alert categories, and a minimum duration for completions with a
known turn start. `suppressWhenEditorFocused=true` records alerts in history
while skipping desktop delivery whenever a local AgentDeck window is focused.
The editor renews that signal every three seconds while it is focused and
focus suppression is enabled. The runtime ignores expired signals and
signals from exited processes. The
companion runtime requests desktop delivery with VS Code
closed. Windows uses the stock Windows PowerShell notification sender. macOS
uses `osascript`, and Linux needs `notify-send` and a desktop notification
service. The OS controls whether the notification is shown or plays sound.
[Windows desktop notifications](https://learn.microsoft.com/en-us/windows/win32/shell/quickstart-sending-desktop-toast),
[macOS notification scripting](https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/DisplayNotifications.html),
and [Linux notification hints](https://gnome.pages.gitlab.gnome.org/libnotify/).

## Scheduled quota resets

Enable **Desktop alerts** and **5-hour and weekly quota resets** in the
Alerts tab. The quota reset category is on by default. The runtime needs a
quota refresh with a reported reset time before it can schedule a popup.
Codex supplies these times through local rollout logs. Claude Code supplies
them through its optional AgentDeck status line when Claude reports the limits.
Antigravity reports deadlines separately for Gemini and Claude/GPT. Each pool
can trigger its own scheduled reset and low-quota alerts.

Install the companion with `agentdeck runtime install` to have the watcher
run independently of VS Code. It follows the latest reset time observed by
AgentDeck and uses the same mute, sound, and focus policy as other alerts.
After a reboot, opening AgentDeck or refreshing quotas can resume pending
resets. The watcher catches up on deadlines missed by up to 30 minutes.
The notification identifies the window whose scheduled reset time arrived.
Small changes to the reported deadline update the pending schedule without
generating another popup for the same reset. Turning off Desktop alerts or
the quota reset category stops the watcher at its next check.

Refreshing saved Codex or Claude Code accounts schedules their known 5-hour
and weekly deadlines, including for inactive accounts. Use **Refresh All**
or `agentdeck quotas <codex|claude> --all-accounts`. Claude Code live reads
require opt-in. The desktop alert and Alerts history show the saved account
label when available.

## Claude Code quotas and context

```text
agentdeck runtime install
agentdeck claude-statusline config
agentdeck quotas claude
```

The `config` command prints a `statusLine` entry. To enable the feed, add that
entry to your Claude Code user settings. With an existing status line, keep
that entry and configure its script to send a copy of the same JSON input to
the generated AgentDeck command. Ignore AgentDeck's stdout when keeping the
existing script's display. Use the same `CLAUDE_CONFIG_DIR` for Claude Code and
AgentDeck when using a custom profile.

AgentDeck stores the reported 5-hour and weekly usage percentages, their
reset times, and context usage locally. Subscription windows appear only when
Claude Code supplies them. The bridge uses the supported status line input and
works with Claude Code's own sign-in. [Claude Code status line documentation](https://code.claude.com/docs/en/statusline).

## Read-only usage limit resets

Enable `agentDeck.codex.fetchResetGrants` to read available resets using the
existing ChatGPT sign-in in `CODEX_HOME`. Enable
`agentDeck.claudeCode.fetchUsageLimits` to add Claude subscription usage and
available resets to the local status line data. Both settings default to off.
For the default macOS profile, AgentDeck prefers a usable Claude Keychain
entry and falls back to `.credentials.json` if needed. The local status
line stays available when the remote read fails.

The CLI accepts the same opt-ins through `AGENTDECK_CODEX_RESET_GRANTS=1`
and `AGENTDECK_CLAUDE_USAGE_LIMITS=1`. The readings list available resets
in expiration order and leave redemption to the provider. AgentDeck reads the
existing access credential and keeps tokens and grant IDs out of quota data.
[Codex reset-credit reader](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs)
[Claude usage limit resets](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset)

## Import current accounts

The standalone companion can save the current file-based Codex or Claude Code
subscription sign-in and list the saved accounts.

```text
agentdeck accounts import codex --label "Work"
agentdeck accounts import claude --label "Personal"
agentdeck accounts list codex
agentdeck accounts list claude
```

Import reads `CODEX_HOME/auth.json` or `CLAUDE_CONFIG_DIR/.credentials.json`
and leaves the provider file intact. Each provider has a versioned account
index and separate credential snapshots under `AGENTDECK_HOME/accounts/`.
AgentDeck uses the existing profile sign-in to identify a matching saved
account when listing and masks email addresses in labels.

On macOS this command supports custom file-based Claude profiles. Antigravity
sign-ins are managed by its local hub. On Windows the vault inherits filesystem
ACLs and import prints a warning when the vault is outside the user profile.
If an index is damaged, AgentDeck preserves up to three private quarantine
copies and blocks imports until the index is repaired.

### Migrate from Codex Accounts Manager

Export the selected accounts as **Shared JSON** in Codex Accounts Manager.
In AgentDeck, open **Accounts → Codex → Import Codex JSON…** and select that
file. The importer accepts Shared JSON with one or more accounts and
ChatGPT sign-in backups in Codex `auth.json` format.

```text
agentdeck accounts import-legacy codex "D:/Backups/codex accounts.json"
```

AgentDeck skips existing identities and unusable entries. It stores usable
sign-ins in the local vault and returns redacted account summaries. The
selected JSON and current Codex sign-in stay in place. If the file is a
Codex Accounts Manager index backup, restore it in that extension first,
then export the accounts as Shared JSON. Those index backups contain
account metadata, while the extension stores credentials separately.
[Codex Accounts Manager v0.1.22 account storage and export](https://github.com/wannanbigpig/codex-accounts-manager/blob/v0.1.22/src/storage/accounts.ts)

### Switch saved accounts

Use an account ID from `accounts list` to replace the configured provider
sign-in with a saved snapshot.

```text
agentdeck accounts switch codex <account-id>
agentdeck accounts switch claude <account-id>
```

Switching validates the saved credential and checks for concurrent provider
changes before publishing it. When a provider file already exists, AgentDeck
saves its exact bytes under `accounts/<provider>/backups/` and keeps the ten
newest backups. The command returns a backup ID when it saves one. A failed
index update rolls back the credential change. Retry an interrupted switch
with the same provider profile so AgentDeck can reconcile the recorded change.
A switch to the already active account keeps its current credential bytes.

Codex switching supports the default file store or an explicit
`cli_auth_credentials_store = "file"` in `config.toml`.
[Codex credential store configuration](https://github.com/openai/codex/blob/main/codex-rs/config/src/config_toml.rs)

### Account backup and restore

```text
agentdeck accounts backup codex
agentdeck accounts backup codex --list
agentdeck accounts restore codex <backup-id>
```

Use the same commands with `claude` for a file-based Claude Code profile. The
backup list gives IDs and timestamps for both manual and pre-switch backups.
Restore validates the selected file, backs up the sign-in it replaces, and
returns the replacement backup's ID as `previousBackupId` when available.
If the restored sign-in matches a saved account, AgentDeck marks it active.
Restoring an untracked sign-in, including a supported Codex API-key backup,
leaves the saved account list intact.

A failed restore retains the selected backup for retry. A successful restore
applies the same ten-backup retention policy as switching. If the restored
file already matches the provider file, the command leaves it in place.

### Read quotas for saved accounts

```text
agentdeck quotas codex --all-accounts --refresh
agentdeck quotas codex --account <account-id>
agentdeck quotas claude --all-accounts
agentdeck quotas antigravity --all-accounts
```

These commands return redacted quota cards for saved accounts, including
inactive accounts. Use `accounts list` to look up IDs. Antigravity keeps its
last verified reading when a hub disconnects. Codex uses its subscription
usage endpoint. Set `AGENTDECK_CODEX_RESET_GRANTS=1` to also read available reset
grants. If **Refresh inactive Codex tokens** is enabled, quota collection can
renew eligible saved credentials in the vault. Sign-ins without the official
OAuth issuer and client metadata remain available for ordinary account
operations.

For standalone Claude reads, set `AGENTDECK_CLAUDE_USAGE_LIMITS=1`. With that
setting off, cards report the last cached account reading and when it was
observed, or show `no-data` if the account has never been sampled. Enabled
reads report `auth-required` when the saved sign-in has expired or is rejected.
Regular `agentdeck quotas` continues to provide the local profile reading.

## GitHub Copilot Premium usage

The Quotas tab shows the Premium allowance as requests or AI credits, with a
reset time or calendar date when GitHub supplies one. AgentDeck looks for an
authorized VS Code GitHub session, then the active GitHub.com account in
`gh` (with `gh auth token --no-refresh` support), then supported local
Copilot `apps.json` or `hosts.json` files.
Use **Connect GitHub** in the sidebar to grant AgentDeck access to a VS Code
session. The CLI uses the two local sources.

```text
agentdeck quotas copilot --refresh
```

Set `agentDeck.copilot.enable` to `false` to disable collection in VS Code.
AgentDeck resolves the active credential before looking at the shared cache
under `AGENTDECK_HOME/quotas`. VS Code windows and CLI invocations using the
same credential share recent readings and honor the same rate-limit cooldown.
The cache holds up to eight recent readings or cooldowns, keyed by an opaque
local fingerprint. Tokens and GitHub account names stay out of the cache.
AgentDeck sends the credential only to GitHub's HTTPS entitlement endpoint.
GitHub does not document that endpoint as a public REST API, so quota
availability depends on the plan, token access, and response format.
This collector supports GitHub.com.
[VS Code entitlement endpoint](https://github.com/microsoft/vscode/blob/main/extensions/copilot/CONTRIBUTING.md)

## Antigravity model quotas

The Quotas tab shows the Gemini and Claude/GPT allowances reported by the
running local Antigravity hub. Each pool can report a five-hour limit, a weekly
limit, and their reset times. AgentDeck shares recent reads across VS Code
windows and the CLI, with a two-minute background cache, a 15-second manual
refresh floor, and an early refresh at a known reset.

```text
agentdeck quotas antigravity --refresh
```

By default AgentDeck reads hub discovery files under `~/.gemini/antigravity`
and `~/.gemini/antigravity-cli`. Use `ANTIGRAVITY_HOME` to point both entry
points at a different provider root. The VS Code application setting
`agentDeck.antigravity.dataDirectory` overrides that path for the editor.
Set `agentDeck.antigravity.enable` to `false` to hide the editor row and stop
collection. Hub requests go to loopback and the cache stores normalized quota
readings. [Antigravity model quota documentation](https://antigravity.google/docs/cli/commands/usage)

Enable `agentDeck.antigravity.cliFallback` to run `agy -p /usage` when the
local hub has no reading. Set `AGENTDECK_ANTIGRAVITY_CLI=1` for the
standalone command. The CLI uses its own active sign-in.
[Antigravity headless mode](https://antigravity.google/docs/cli/headless/)

The context dropdown shows up to ten local Antigravity conversations. It adds
fresh and cached input tokens and shows a percentage when the transcript
reports capacity. Chat titles share the same visibility and email masking
settings as Live.

## Local quota history, pace, and context

Codex context usage comes from the latest active token count and the reported
model context capacity in each local rollout. The dashboard can show up to
ten recent conversations by observation time, even when subscription limits
are unavailable. The selector uses the same masked titles and opt-out as the
Live tab, with observation times as the fallback. Prompts, titles, and
transcript paths stay out of quota snapshots.

Codex, Claude Code, and Antigravity keep a bounded budget history under
`AGENTDECK_HOME/quotas/history/`. Each record contains the
window, reset deadline, observation time, and usage percentage. The quota
bars mark the share of the window that has elapsed. Hover over a bar for
the burn rate and forecast when two observations from the same window span
at least five minutes. The estimates withdraw for stale readings and start
over when reported usage drops. History retains older cycle boundaries for
180 days.

**Low quota** alerts use local readings and verified quotas for active and
inactive saved accounts. Codex, Claude Code, and Antigravity can alert when
a reported 5-hour or weekly window reaches 20% or less remaining, and again
at 5% or less. When the first reading is already critical, AgentDeck sends
only the critical alert. Each threshold is recorded once per window and
account. Saved-account warnings include the masked account label. The
**Low quota** toggle shares the desktop, sound, mute, and focus
settings in the Alerts tab. Terminal users can disable this category with
`agentdeck alerts settings lowQuota=false`.

**Automatic account switches** records successful quota-based switches for
Codex and Claude Code, including their masked account labels. Desktop delivery
uses the same settings as other alerts. Turn off delivery for this category
with `agentdeck alerts settings autoSwitch=false`. The history still records
the switch and its delivery status.

## Antigravity hooks

```text
agentdeck hooks plan antigravity --replace-legacy
agentdeck hooks apply antigravity --replace-legacy
agentdeck hooks remove antigravity
agentdeck hooks rollback antigravity <backup-id>
```

The default config is `~/.gemini/config/hooks.json`. Set
`ANTIGRAVITY_CONFIG_DIR` to point AgentDeck at a different config directory.
Use `--workspace <path>` on any of these commands to target that workspace's
`.agents/hooks.json`. Each command operates on the selected file. Use the same
scope when rolling back a backup.

AgentDeck registers `PreInvocation`, `PostToolUse`, and `Stop` in the
`agentdeck` namespace. The cutover identifies Frenemy and Notifier commands by
their launch arguments. It preserves existing `PreInvocation` handlers,
unrelated commands, and other namespaces. A disabled `agentdeck` namespace
must be enabled before cutover. The preview reports the disabled setting.
`PostToolUse` replies with `{}`, including during launcher fallback.
Start with one scope per workspace
while verifying your install. AgentDeck deduplicates callbacks carrying stable
event identifiers. For `Stop` without a turn ID, it also deduplicates matching
execution attempts when the latest input in the local transcript confirms the
callback. When the callback specifies an absolute or home-relative transcript
path, it must match the conversation's transcript inside a configured root.
The CLI can supply `transcript_full.jsonl` and wrap the request in
`<USER_REQUEST>` within the transcript. AgentDeck matches the request text
before assigning a deduplication ID.
Callbacks without that evidence are recorded independently. Prompt
text and transcript paths stay out of AgentDeck's stored events and alerts.
When numbered model invocations are available, Live and the completion alert
timer use invocation zero as the start of the execution.
Live, context readings, and Stop correlation look for transcripts in the
Antigravity app, CLI, and IDE data directories. An explicit `ANTIGRAVITY_HOME`
selects one transcript root. The editor also honors its
`agentDeck.antigravity.dataDirectory` setting.
[Google Antigravity hook reference](https://antigravity.google/docs/hooks)

## Cursor hooks

```text
agentdeck runtime install
agentdeck hooks plan cursor --replace-legacy
agentdeck hooks apply cursor --replace-legacy
```

Cursor uses flat hook arrays in a version 1 `hooks.json`. AgentDeck defaults
to the local user file `~/.cursor/hooks.json`. Set `CURSOR_HOME` to point
AgentDeck at a different directory for testing. To preview and migrate a
local project config, add `--workspace <path>` to the plan and apply commands.
Use the same scope for `hooks remove cursor` and for
`hooks rollback cursor <backup-id>`. The local project config contains an
absolute launcher command, so keep that AgentDeck registration local.

The preview identifies recognized Notifier commands and any matching
AgentDeck entries. Existing unrelated handlers, including approval rules and
their matchers, are preserved. Cursor's Live sessions use conversation and
generation IDs. Subagent stops can be paired with starts when Cursor supplies
a matching ID. When Cursor reports only a subagent transcript path, AgentDeck
uses an opaque ID for the stop entry. Completion and failure alerts feed the
shared history and desktop policy. The Cursor row in Quotas shows local
activity because this hook feed carries session events. Live shows a masked
initial when the Cursor hook supplies a signed-in email. Only that mask is
stored in the session projection. [Cursor hook reference](https://cursor.com/docs/hooks).

## Claude Code Relay staged writes

On Windows, `ask_claude_write_start` and `ask_claude_write` require Claude
Code and a Codex CLI with the native Windows sandbox. Use `CLAUDE_BIN` and
`CODEX_BIN` to point to alternate executables. The sandbox wraps Claude
and its descendants while the Job Object supervises the job. Keep the
changes in staging until they are explicitly reviewed and applied.

## Antigravity Relay consultations

On Windows, Antigravity CLI 1.5.25 or newer enables `ask_agy` and `ask_agy_start`.
Relay consultations on macOS and Linux require verification of private-home sign-in.
Set `AGY_BIN` if the CLI is outside the standard install locations or `PATH`.
Relay starts the CLI with a private home and uses the CLI's existing OS
sign-in. It sends prompts through stdin and supplies one read-only tool for
exact workspace-relative UTF-8 files up to 32 KiB. Links and paths outside
the requested workspace are refused. Keep the AgentDeck runtime home
outside the requested workspace and outside Git worktrees.

## Kimi Code hooks

```text
agentdeck runtime install
agentdeck hooks plan kimi --replace-legacy
agentdeck hooks apply kimi --replace-legacy
```

AgentDeck edits `[[hooks]]` in Kimi Code's `~/.kimi-code/config.toml`, or in
the directory set by `KIMI_CODE_HOME`. The plan identifies recognized Frenemy
launchers. Unrelated hooks, comments, credentials and other TOML settings
are preserved. The migration accepts `[[hooks]]` tables and an empty
`hooks = []` setting. Use `agentdeck hooks remove kimi` to remove AgentDeck
entries or `agentdeck hooks rollback kimi <backup-id>` to restore exact bytes.
Start a new Kimi Code session after applying the config. [Kimi Code hook reference](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html).

Kimi Code reports session activity, completions, failures and approval
requests. Subagents appear when Kimi Code supplies a distinct identifier.
The Quotas tab shows activity from this feed. These hooks add no output or
blocking decisions to Kimi Code sessions.

### Kimi Relay consultations

Use an active Kimi Code sign-in with a managed model that uses the Kimi protocol, or
set both `KIMI_MODEL_NAME` and `KIMI_MODEL_API_KEY` in the Relay server's
environment to enable `ask_kimi` and `ask_kimi_start`. Explicit model
credentials take precedence and support `KIMI_MODEL_PROVIDER_TYPE` and
`KIMI_MODEL_BASE_URL`. AgentDeck looks for the native `kimi` executable on
PATH and falls back to the `@moonshot-ai/kimi-code` package under global npm
prefixes on PATH.
Set `KIMI_BIN` to specify an executable or the npm distribution's
`dist/main.mjs`.
The npm distribution requires Node.js 22.19 or later.

The worker supports model and reasoning overrides and uses only Read, Grep,
and Glob from a private working directory. Prompts pass through stdin and
the authenticated local Kimi API. For native sign-ins, Relay reads a
file-backed, unexpired bearer token from `KIMI_CODE_HOME` and uses the
matching official Kimi Code endpoint. Kimi retains ownership of the source
login and token refresh. If the access token expires, refresh the sign-in
in Kimi and reconnect the Relay server to rediscover its tools. The
installed Relay account path has fixture coverage. A live-account check is
optional and remains unverified.
Organization-managed Kimi installations are ineligible
because their hooks and plugins can run independently of the consult
profile. [Kimi model environment variables](https://moonshotai.github.io/kimi-code/en/configuration/env-vars.html)

On Windows, the same configuration enables `ask_kimi_write_start` and
`ask_kimi_write`. Each takes an absolute project directory and an exact
`allowed_files` list. The worker requests approval for Read, Edit, and Write,
and Relay checks each request against the staged files. Review and
apply the stage separately to update the original project.
