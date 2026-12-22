import { join } from 'node:path';
import type { QuotaProvider } from '../shared/providers';
import { object, percentage } from '../shared/validation';
import { errorCode, hash, quarantineCorruptFile, readBoundedFile, writeAtomically } from './files';
import { CorruptJsonStateError, decodeJsonState } from './json-state';
import { withFileLock } from './locks';
import { agentDeckHome } from './paths';

type LegacySample = [observedAt: number, usedPercent: number];

interface LegacySeries {
  id: string;
  provider: QuotaProvider;
  samples: LegacySample[];
}

const providers = new Map<string, QuotaProvider>([
  ['ag', 'antigravity'], ['cc', 'claude'], ['cx', 'codex'], ['cp', 'copilot'],
]);

export function quotaNexusHistoryPath(profile: string, home: string): string {
  return join(home, 'quotas', 'history', `quota-nexus-${hash(profile)}.json`);
}

export async function mergeQuotaNexusHistory(source: unknown, profile: string, home = agentDeckHome()): Promise<void> {
  if (source === undefined || source === null) return;
  const history = object(source);
  if (!history) throw new Error('Quota Nexus history has an invalid format.');
  const incoming = Object.entries(history).flatMap(([key, points]): LegacySeries[] => {
    const separator = key.indexOf(':');
    if (separator <= 0 || separator === key.length - 1) return [];
    const provider = providers.get(key.slice(0, separator));
    if (!provider || !Array.isArray(points)) return [];
    const samples = points.flatMap((point: unknown) => parseSample(point, true));
    // Antigravity series identifiers can contain account email addresses.
    return samples.length ? [{ id: hash(key), provider, samples }] : [];
  });
  if (!incoming.length) return;

  const path = quotaNexusHistoryPath(profile, home);
  await withFileLock(`${path}.lock`, async () => {
    const existing = await readArchive(path);
    const seriesById = new Map(existing.map(series => [series.id, series]));
    for (const series of incoming) {
      const previous = seriesById.get(series.id);
      // Retain the already-imported value when both sources contain the same timestamp.
      const points = new Map([...series.samples, ...(previous?.samples ?? [])]);
      seriesById.set(series.id, { ...series, samples: [...points].sort(([first], [second]) => first - second) });
    }
    const series = [...seriesById.values()];
    const archive = JSON.stringify({ schemaVersion: 1, series });
    if (JSON.stringify({ schemaVersion: 1, series: existing }) !== archive) await writeAtomically(path, `${archive}\n`);
  }, { retries: 3 });
}

async function readArchive(path: string): Promise<LegacySeries[]> {
  const file = await readBoundedFile(path, { maxBytes: 32 * 1024 * 1024, whole: true }).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (!file) return [];
  try {
    return decodeJsonState(file.bytes, parseArchive, 'The saved Quota Nexus archive is invalid.');
  } catch (error) {
    if (!(error instanceof CorruptJsonStateError)) throw error;
    await quarantineCorruptFile(path, error.content);
    return [];
  }
}

function parseArchive(value: unknown): LegacySeries[] | undefined {
  const archive = object(value);
  if (archive?.schemaVersion !== 1 || !Array.isArray(archive.series)) return;
  const series = archive.series.flatMap((entry: unknown): LegacySeries[] => {
    const series = object(entry);
    if (typeof series?.id !== 'string' || !/^[0-9a-f]{64}$/.test(series.id) || !Array.isArray(series.samples)) return [];
    const provider = [...providers.values()].find(value => value === series.provider);
    return provider ? [{ id: series.id, provider, samples: series.samples.flatMap((point: unknown) => parseSample(point, false)) }] : [];
  });
  return series.length === archive.series.length ? series : undefined;
}

function parseSample(point: unknown, remaining: boolean): LegacySample[] {
  if (!Array.isArray(point) || point.length !== 2) return [];
  const [observedAt, percent] = point as unknown[];
  if (typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      observedAt > 8.64e15 || !percentage(percent)) return [];
  return [[observedAt, remaining ? 100 - percent : percent]];
}
