import { basename, join } from 'node:path';
import { QuotaSample, UsageQuotaSnapshot, parseQuotaSample, quotaSample, quotaSeriesKey, sameQuotaReset } from '../shared/quotas';
import { errorCode, object, openRegularFile, readBoundedFile, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';
import { FileReadCache } from './read-cache';

const dayMs = 24 * 60 * 60 * 1000;
const maxSampleAgeMs = 180 * dayMs;
const recentSampleLimit = 256;
const compactionBatch = 64;
type QuotaProvider = UsageQuotaSnapshot['provider'];

interface StoredHistory {
  samples: QuotaSample[];
  malformed: boolean;
  endsWithNewline: boolean;
}

const historyCache = new FileReadCache<StoredHistory | undefined>(32);

export class QuotaHistory {
  constructor(private readonly home = agentDeckHome(), private readonly clock = Date.now) {}

  async read(provider: QuotaProvider, providerHome: string, accountId = defaultQuotaAccount): Promise<QuotaSample[]> {
    const stored = await readCachedHistory(this.path(provider, providerHome, accountId));
    return this.retain(stored?.samples ?? [], this.clock());
  }

  async record(snapshot: UsageQuotaSnapshot, providerHome: string, accountId = defaultQuotaAccount): Promise<void> {
    if (snapshot.status !== 'available') return;
    const samples = snapshot.windows.flatMap(window => {
      const sample = quotaSample(window, snapshot.observedAt);
      return sample ? [sample] : [];
    });
    if (!samples.length) return;
    const path = this.path(snapshot.provider, providerHome, accountId);
    const cached = await readCachedHistory(path).catch(() => undefined);
    if (cached && samples.every(sample => cached.samples.some(entry => sameObservation(entry, sample)))) return;
    try {
      await withFileLock(`${path}.lock`, async () => {
        const stored = await readCachedHistory(path);
        const previous = stored?.samples ?? [];
        const fresh = samples.filter(sample => !previous.some(entry => sameObservation(entry, sample)));
        if (!fresh.length) return;
        const now = this.clock();
        const combined = [...previous, ...fresh];
        const retained = this.retain(combined, now);
        const keep = new Set(retained);
        const additions = fresh.filter(sample => keep.has(sample));
        if (!additions.length) return;
        if (!stored || stored.malformed || combined.length - retained.length >= compactionBatch ||
            previous.some(sample => sample.observedAt < now - maxSampleAgeMs)) {
          await writeAtomically(path, serializeSamples(retained));
          historyCache.delete(path);
          return;
        }
        // The lock serializes writers. Readers can ignore a partial final line after interruption.
        const { file } = await openRegularFile(path, 'append');
        try {
          await file.appendFile(`${stored.endsWithNewline ? '' : '\n'}${serializeSamples(additions)}`);
          historyCache.delete(path);
        } finally {
          await file.close();
        }
      }, { retries: 3 });
    } catch (error) {
      // Another window or statusline process can already be recording this observation.
      if (!(error instanceof LockBusyError)) throw error;
    }
  }

  path(provider: QuotaProvider, providerHome: string, accountId = defaultQuotaAccount): string {
    const stem = basename(quotaSnapshotPath(this.home, provider, providerHome, accountId), '.json');
    return join(this.home, 'quotas', 'history', `${stem}.jsonl`);
  }

  private retain(samples: QuotaSample[], now: number): QuotaSample[] {
    const cutoff = now - maxSampleAgeMs;
    const recent = samples.filter(sample => sample.observedAt >= cutoff)
      .sort((left, right) => left.observedAt - right.observedAt);
    const series = new Map<string, QuotaSample[]>();
    for (const sample of recent) {
      const key = quotaSeriesKey(sample);
      const rows = series.get(key) ?? [];
      rows.push(sample);
      series.set(key, rows);
    }
    return [...series.values()].flatMap(rows => retainSeries(rows, now));
  }
}

async function readCachedHistory(path: string): Promise<StoredHistory | undefined> {
  try {
    return await historyCache.read(path, () => readHistory(path));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function readHistory(path: string): Promise<StoredHistory | undefined> {
  const result = await readBoundedFile(path, { maxBytes: 4 * 1024 * 1024, whole: true }).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (result === undefined) return;
  const content = result.bytes.toString('utf8');
  const samples: QuotaSample[] = [];
  let malformed = false;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const sample = parseSample(line);
    if (sample) samples.push(sample);
    else malformed = true;
  }
  return { samples, malformed, endsWithNewline: content.endsWith('\n') };
}

function serializeSamples(samples: readonly QuotaSample[]): string {
  return samples.map(sample => `${JSON.stringify(sample)}\n`).join('');
}

function retainSeries(rows: QuotaSample[], now: number): QuotaSample[] {
  const boundaries: QuotaSample[] = [];
  let start: QuotaSample | undefined;
  let last: QuotaSample | undefined;
  for (const sample of rows) {
    if (!start || sample.durationMinutes !== start.durationMinutes || !sameQuotaReset(sample.resetsAt, start.resetsAt)) {
      if (last && last !== start) boundaries.push(last);
      start = sample;
      boundaries.push(start);
    }
    last = sample;
  }
  if (last && last !== start) boundaries.push(last);
  // Five-hour cycles can repeat six times a day. Keep enough entries for both boundaries
  // across the retention period while capping unexpected provider rows.
  const cycleBoundaries = new Set(boundaries);
  const recentCutoff = now - 8 * dayMs;
  const recentDetails = rows.filter(sample => sample.observedAt >= recentCutoff && !cycleBoundaries.has(sample))
    .slice(-recentSampleLimit);
  const retained = new Set([...boundaries.slice(-2200), ...recentDetails]);
  return rows.filter(sample => retained.has(sample));
}

function sameObservation(left: QuotaSample, right: QuotaSample): boolean {
  return left.kind === right.kind && left.pool === right.pool && left.durationMinutes === right.durationMinutes && left.resetsAt === right.resetsAt &&
    left.observedAt === right.observedAt && left.usedPercent === right.usedPercent;
}

function parseSample(line: string): QuotaSample | undefined {
  try {
    const value = object(JSON.parse(line));
    if (value) return parseQuotaSample(value);
  } catch {
    // Keep valid rows when a local history record is malformed.
  }
}
