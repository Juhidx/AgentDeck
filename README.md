# AgentDeck

AgentDeck brings quota usage, live agent activity, saved accounts, and desktop
alerts into a VS Code sidebar. Its companion runtime handles hooks and alerts
with VS Code closed.

- View quotas for Codex, Claude Code, Antigravity, and GitHub Copilot.
  AgentDeck shows reported reset times and quota pace when it has enough local
  samples.
- See separate quota cards for saved Codex, Claude Code, and
  Antigravity accounts. Switch through the local vault or Antigravity's guided
  sign-in flow.
- Follow hook activity from Codex, Claude Code, Antigravity, Cursor,
  and Kimi Code, including supported subagent and worker activity.
- Run durable no-kill Relay consultations across Codex, Claude Code,
  Antigravity, GitHub Copilot, and Kimi Code (plus Windows isolated staged
  writes for Codex, Claude Code, and Kimi Code), manage MCP registrations with
  `agentdeck mcp`, and track cross-workspace jobs in the Relay tab.
- Enable desktop alerts for completion, input requests, failures,
  low quota, and reported 5-hour or weekly reset deadlines.
- Run `agentdeck analytics --help` for standalone usage reports, JSON exports,
  pricing controls, and local index maintenance. For example, run
  `agentdeck analytics summary --provider codex --period 7d`.

Open **AgentDeck** from the VS Code Activity Bar. For standalone hooks and
alerts, install Node.js 20 or later. Open the
[hook migration guide](docs/HOOK-MIGRATION.md) for runtime setup, provider
configuration, and rollback commands.

The [product requirements](https://github.com/Juhidx/AgentDeck/blob/main/REQUIREMENTS.md)
track the remaining Milestone H Deep Usage Analytics work (Milestones A–G are
complete on `main`).
