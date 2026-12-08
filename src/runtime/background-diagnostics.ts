import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeHookProvider } from '../shared/providers';
import { diagnosticErrorCode, json, writeAtomically } from './files';
import { agentDeckHome } from './paths';

type BackgroundFailure = { component: 'hook'; provider: NativeHookProvider } |
  { component: 'quota-reset-watcher'; phase: 'start' | 'watch' };

export async function recordBackgroundFailure(failure: BackgroundFailure, error: unknown,
  home = agentDeckHome()): Promise<void> {
  const directory = join(home, 'diagnostics');
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomically(join(directory, `${failure.component}.json`),
      json({ ...failure, occurredAt: new Date().toISOString(), code: diagnosticErrorCode(error) }), { sync: false });
  } catch {
    // State I/O may be the cause of the original failure. A diagnostic must
    // never turn a best-effort hook or watcher start into a provider error.
  }
}
