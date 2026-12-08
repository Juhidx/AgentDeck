import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isProvider, PROVIDER_CATALOG, type NativeHookProvider } from '../shared/providers';
import { isoTimestamp } from '../shared/validation';
import { diagnosticCode, errorCode, json, object, readBoundedFile, writeAtomically } from './files';
import { agentDeckHome } from './paths';

type BackgroundFailure = { component: 'hook'; provider: NativeHookProvider } |
  { component: 'quota-reset-watcher'; phase: 'start' | 'watch' };
type RecordedFailure = BackgroundFailure & { occurredAt: string; code?: string };
const components = ['hook', 'quota-reset-watcher'] as const;

export async function recordBackgroundFailure(failure: BackgroundFailure, error: unknown,
  home = agentDeckHome()): Promise<void> {
  const directory = join(home, 'diagnostics');
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomically(join(directory, `${failure.component}.json`),
      json({ ...failure, occurredAt: new Date().toISOString(), code: diagnosticCode(errorCode(error)) }), { sync: false });
  } catch {
    // State I/O may be the cause of the original failure. A diagnostic must
    // never turn a best-effort hook or watcher start into a provider error.
  }
}

export async function readBackgroundFailures(home = agentDeckHome()): Promise<RecordedFailure[]> {
  const records = await Promise.all(components.map(async (component): Promise<RecordedFailure | undefined> => {
    try {
      const { bytes } = await readBoundedFile(join(home, 'diagnostics', `${component}.json`),
        { maxBytes: 1024, whole: true });
      const value = object(JSON.parse(bytes.toString('utf8')));
      if (value?.component !== component) return;
      const occurredAt = isoTimestamp(value.occurredAt);
      if (!occurredAt) return;
      const code = diagnosticCode(value.code);
      const details = { occurredAt, ...(code && { code }) };
      const provider = isProvider(value.provider) ? PROVIDER_CATALOG[value.provider] : undefined;
      if (component === 'hook' && provider?.hooks) {
        return { component, provider: provider.id, ...details };
      }
      if (component === 'quota-reset-watcher' && (value.phase === 'start' || value.phase === 'watch')) {
        return { component, phase: value.phase, ...details };
      }
    } catch {
      // Missing or damaged optional records must not prevent a diagnostics report.
    }
  }));
  return records.filter(record => record !== undefined);
}
