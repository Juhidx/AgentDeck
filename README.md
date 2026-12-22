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
- Open **Usage Analytics** in a dedicated main editor tab to explore local
  usage across Today, 7 Days, 30 Days, All Time (with Weekly API-Equivalent Value),
  Sessions, Projects, Insights & Branches (with optional BYOK AI Advice),
  Side-by-Side Compare & Cross-Provider Git Projects, Preview-First Exports
  (SVG heatmaps, share cards, Markdown/CSV/JSON, optional public GitHub
  publish), Vector Milestones, and Data & Settings.
- Export, preview and import portable backups with Matrix Compare and opt in to
  per-repository `.agentdeck/usage.json` ledgers. Portable ownership requires
  matching provider identity and recorded usage evidence. Review the import
  preview for legacy keys and sessions with missing ownership evidence.
- Run `agentdeck analytics --help` for standalone usage reports, cross-provider
  Git project rollups (`projects --combined`), portable archives (`archive`),
  project ledgers (`ledger`), exports, pricing controls, and local index
  maintenance (with native Node `>=22.15` Codex `.jsonl.zst` archive support).

Open **AgentDeck** from the VS Code Activity Bar. For standalone hooks and
alerts, install Node.js 20 or later. Open the
[hook migration guide](docs/HOOK-MIGRATION.md) for runtime setup, provider
configuration, and rollback commands.

See [REQUIREMENTS.md](https://github.com/Juhidx/AgentDeck/blob/main/REQUIREMENTS.md)
and [docs/ACCEPTANCE.md](https://github.com/Juhidx/AgentDeck/blob/main/docs/ACCEPTANCE.md)
for product requirements and regression gates. The
[design parity milestones](https://github.com/Juhidx/AgentDeck/blob/main/docs/DESIGN-PARITY.md)
record the implementation and release checks.

## 0.1.0 release candidate

The Explorer distinguishes active and viewed accounts, shows weekly evidence and
usage trends, and supports privacy-aware session labels, configurable SVG
exports and opt-in project ledgers. Re-enabling a quota provider now queues a
new reading even when a previous manual refresh is still running.

See the [release verification record](https://github.com/Juhidx/AgentDeck/blob/main/docs/RELEASE-VERIFICATION.md)
for test coverage, archive hashes and unverified external integrations.
