import { resolveConfiguredExecutable } from '../../executables';

const relayExecutableNames = {
  CODEX_BIN: 'Codex', CLAUDE_BIN: 'Claude', COPILOT_BIN: 'Copilot', KIMI_BIN: 'Kimi Code', AGY_BIN: 'Antigravity',
} as const;

export function resolveRelayBinary(variable: keyof typeof relayExecutableNames,
  discover: () => Promise<string | undefined>): Promise<string | undefined> {
  return resolveConfiguredExecutable(variable, relayExecutableNames[variable], discover);
}
