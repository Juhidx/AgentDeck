import { resolve } from 'node:path';
import { executablePath } from '../../executables';
import { RuntimeError } from '../../files';
import { absoluteLocalPath } from '../workspace-paths';

const relayExecutableNames = {
  CODEX_BIN: 'Codex', CLAUDE_BIN: 'Claude', COPILOT_BIN: 'Copilot', KIMI_BIN: 'Kimi Code', AGY_BIN: 'Antigravity',
} as const;

export async function resolveRelayBinary(variable: keyof typeof relayExecutableNames,
  discover: () => Promise<string | undefined>): Promise<string | undefined> {
  const override = process.env[variable]?.trim();
  if (!override) {
    const discovered = await discover();
    return discovered && absoluteLocalPath(discovered) ? discovered : undefined;
  }
  const resolved = resolve(override);
  const native = absoluteLocalPath(resolved) ? await executablePath(resolved, true) : undefined;
  if (!native || !absoluteLocalPath(native) || (process.platform === 'win32' && !/\.exe$/i.test(native))) {
    const provider = relayExecutableNames[variable];
    throw new RuntimeError(`${variable} must point to an executable ${provider} binary.`);
  }
  return native;
}
