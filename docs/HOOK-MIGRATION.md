# Codex and Claude hook migration

AgentDeck supports an explicit cutover for the user-level Codex and Claude Code
JSON hook files. Use a standalone Node.js 20 or later. The examples use the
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

Remove deletes AgentDeck entries. Rollback restores the previous bytes using
the backup ID returned by apply or remove. It skips restoration if the current
file differs from the result of that operation. Backups live under
`AGENTDECK_HOME/hook-backups` and contain the original config, which may hold
private settings. Keep them local. AgentDeck reclaims locks from processes it
can verify have exited. For an unreadable lock, check its owner before clearing it.

## Local state

By default the launcher and shared state live under `~/.agentdeck`. Use
`AGENTDECK_HOME` to override it and `CODEX_HOME` and `CLAUDE_CONFIG_DIR` to
target temporary provider directories during testing. Hooks point to the
stable `launcher.cjs`. A newer VSIX updates an installed runtime on activation.
Standalone installs and upgrades use `agentdeck runtime install`. Upgrades
replace changed launcher contents at the same path and periodically remove
inactive release directories older than seven days.

The dispatcher records normalized events locally and deduplicates events with
a tool, turn, or subagent identifier. `agentdeck events` returns up to 50 recent
records. Periodic cleanup keeps the newest 1,000 records at most seven days old.
Prompt and tool activity hooks run in the background. The Live tab and
`agentdeck sessions` show recent Codex and Claude Code activity and subagents.
Codex quota snapshots use a shared per-profile cache across the CLI and editor
windows. Use `agentdeck quotas --refresh` to request a fresh read.

The Alerts tab and `agentdeck alerts` share preferences and the latest 200
notification records. Desktop delivery is opt-in. Enable it in the Alerts tab
or run `agentdeck alerts settings desktopEnabled=true`. Settings also cover
mute, sound, alert categories, and a minimum duration for completions with a
known turn start. The companion runtime requests desktop delivery with VS Code
closed. Windows uses the stock Windows PowerShell notification sender. macOS
uses `osascript`, and Linux needs `notify-send` and a desktop notification
service. The OS controls whether the notification is shown or plays sound.
[Windows desktop notifications](https://learn.microsoft.com/en-us/windows/win32/shell/quickstart-sending-desktop-toast),
[macOS notification scripting](https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/DisplayNotifications.html),
and [Linux notification hints](https://gnome.pages.gitlab.gnome.org/libnotify/).
