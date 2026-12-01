import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { QuotaSample, UsageQuotaSnapshot, parseQuotaSample, quotaSample } from '../shared/quotas';
import { errorCode, object, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';

const maxSampleAgeMs = 8 * 24 * 60 * 60 * 1000;
const sampleLimitPerKind = 256;
type QuotaProvider = UsageQuotaSnapshot['provider'];

export class QuotaHistory {
  constructor(private readonly home = agentDeckHome(), private readonly clock = Date.now) {}

  async read(provider: QuotaProvider, providerHome: string, accountId = defaultQuotaAccount): Promise<QuotaSample[]> {
    const path = this.path(provider, providerHome, accountId);
    try {
      return this.retain((await readFile(path, 'utf8')).split('\n').flatMap(line => {
        const sample = parseSample(line);
        return sample ? [sample] : [];
      }));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
  }

  async record(snapshot: UsageQuotaSnapshot, providerHome: string, accountId = defaultQuotaAccount): Promise<void> {
    if (snapshot.status !== 'available') return;
    const samples = snapshot.windows.flatMap(window => {
      const sample = quotaSample(window, snapshot.observedAt);
      return sample ? [sample] : [];
    });
    if (!samples.length) return;
    const path = this.path(snapshot.provider, providerHome, accountId);
    try {
      await withFileLock(`${path}.lock`, async () => {
        const previous = await this.read(snapshot.provider, providerHome, accountId);
        const fresh = samples.filter(sample => !previous.some(entry => sameObservation(entry, sample)));
        if (!fresh.length) return;
        const retained = this.retain([...previous, ...fresh]);
        await writeAtomically(path, retained.map(sample => `${JSON.stringify(sample)}\n`).join(''));
      });
    } catch (error) {
      // Another window or statusline process can already be recording this observation.
      if (!(error instanceof LockBusyError)) throw error;
    }
  }

  private path(provider: QuotaProvider, providerHome: string, accountId: string): string {
    const stem = basename(quotaSnapshotPath(this.home, provider, providerHome, accountId), '.json');
    return join(this.home, 'quotas', 'history', `${stem}.jsonl`);
  }

  private retain(samples: QuotaSample[]): QuotaSample[] {
    const cutoff = this.clock() - maxSampleAgeMs;
    const recent = samples.filter(sample => sample.observedAt >= cutoff)
      .sort((left, right) => left.observedAt - right.observedAt);
    return (['primary', 'secondary'] as const).flatMap(kind => {
      const matching = recent.filter(sample => sample.kind === kind);
      return matching.slice(-sampleLimitPerKind);
    });
  }
}

function sameObservation(left: QuotaSample, right: QuotaSample): boolean {
  return left.kind === right.kind && left.durationMinutes === right.durationMinutes && left.resetsAt === right.resetsAt &&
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
