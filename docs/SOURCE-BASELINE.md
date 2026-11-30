# AgentDeck source baseline

The installed versions below are the behavioral references for integration.
Use local builds when verifying parity, especially where they differ from an
upstream release. The initial scaffold and Codex quota reader contain original
AgentDeck code and artwork.

| Installed reference | License in the installed package | Behavior to carry forward |
| --- | --- | --- |
| Quota Nexus 1.2.10 | MIT, Quota Nexus | Quotas, context, Antigravity hub discovery, Copilot, pace ticks, and reset grants. |
| Frenemy 2.0.0 and Snitch 0.1.1 | MIT, Zakariya Syed | Local live feeds, native hooks, delegation adapters, and durable workers. The installed Frenemy files differ from their manifest at 17 of 109 entries. |
| Notifier 0.3.1 | MIT, Kamal Pulaparthi | Provider hooks, desktop alerts, sound, and notification preferences. |
| Codex Accounts Manager 0.1.22 | MIT, wannanbigpig | Account imports, switching, per-account usage and resets, and backup/restore. |

When reusing upstream code, preserve its full license text and copyright notice
in the repository and release artifacts that contain it. Carry over applicable
Frenemy third-party notices and check media rights before including any assets.
