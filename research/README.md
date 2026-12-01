# AgentDeck Research — Extra Capabilities Analysis

> **Branch:** `docs/analyzing-extra-capabilities`  
> **Subject:** Analyzing the installed **Claude Code Usage** extension (`growthjack.claude-code-usage` v2.5.2, MIT) and designing how AgentDeck can deliver full analytical depth while keeping its Activity Bar usage panel simple, fast, and uncluttered.

## Documents

1. **[01-claude-code-usage-analysis.md](./01-claude-code-usage-analysis.md)** *(Subagent 1 — Extension Capabilities & Engine Analyst)*  
   Read-only code-level audit of `C:\Users\juhid\.vscode\extensions\growthjack.claude-code-usage-2.5.2`: full feature matrix across Claude Code, OpenAI Codex, Antigravity, and Compare; incremental indexing engines; Zstd & worker-pool mechanics; opposite token-accounting semantics; 4-mode pricing; privacy/security boundaries; and 4-tier triage.
2. **[02-agentdeck-integration-architecture.md](./02-agentdeck-integration-architecture.md)** *(Subagent 2 — AgentDeck Integration & UX Architect)*  
   UX progressive-disclosure design (dedicated Main Editor `WebviewPanel` vs stretched sidebar), extensible OOP class hierarchy (`src/shared/analytics.ts`, `src/runtime/analytics/`, `src/runtime/sources/`), typed RPC, minimal VS Code commands/settings, standalone CLI surface, and Milestone H phasing.
3. **[03-critic-synthesis-and-blueprint.md](./03-critic-synthesis-and-blueprint.md)** *(Critic / Examiner — Authoritative Combined Synthesis)*  
   Independent verification against AgentDeck's live post-Milestone-A codebase (`1c78858`), cross-examination of both subagent reports, resolution of 8 concrete technical/privacy/UX tensions (including unifying on UTC-hour indices, blocking Claude OAuth write-back, sandboxing transcript previews, and reusing AgentDeck's existing `calculateQuotaPace` & hook session project labels), and the final recommended blueprint for SOL 6.2.

## TL;DR Decision

- **Keep the sidebar simple:** AgentDeck's Activity Bar `WebviewView` (`Quotas | Live | Alerts | Relay`) remains compact and zero-overhead — no charts, tables, or cold-start log indexing.
- **Open deep usage in a dedicated Main Editor `WebviewPanel`:** Matching how Claude Code Usage opens `"Show Usage Details"`, clicking the sidebar's `Analytics` icon or a card's inline `Deep Usage ↗` link opens/reveals a singleton full-width editor tab (`"AgentDeck: Usage Analytics"`), with clean disposal on `Ctrl+W` and full standalone CLI parity (`agentdeck analytics ...`).
- **Build it the AgentDeck way:** Unified timezone-agnostic **UTC-hour incremental index** under `~/.agentdeck/analytics/`, shallow OOP adapters (`UsageAnalyticsCollector` + `UsageAnalyticsRegistry`), zero runtime dependencies, strictly read-only credentials, and **excluding** gamified achievements (~40 modules / 52+ PNGs / ~17 MB bloat), BYOK remote advice, and GitHub OAuth publishing.
