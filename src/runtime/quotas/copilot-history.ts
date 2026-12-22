import { join } from 'node:path';
import type { CopilotPremiumObservation } from '../../shared/analytics';
import type { CopilotQuotaSnapshot } from '../../shared/quotas';
import { isoTimestamp, object, percentage } from '../../shared/validation';
import { json, RuntimeError, writeAtomically } from '../files';
import { CorruptJsonStateError, readJsonState } from '../json-state';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';

const retentionMs = 180 * 24 * 60 * 60 * 1000;
const recentObservationLimit = 256;
const seriesLimit = 8;
const credentialScope = /^[a-f0-9]{64}$/;

export function copilotHistoryPath(home: string): string {
  return join(home, 'quotas', 'history', 'copilot-premium.json');
}

export class CopilotPremiumHistory {
  private readonly path: string;

  constructor(home = agentDeckHome(), private readonly clock = Date.now) {
    this.path = copilotHistoryPath(home);
  }

  async read(): Promise<CopilotPremiumObservation[][]> {
    try {
      return this.retainedSeries(await this.load()).map(([, observations]) => observations);
    } catch (error) {
      if (error instanceof CorruptJsonStateError) return [];
      throw error;
    }
  }

  async record(scope: string, snapshot: CopilotQuotaSnapshot): Promise<void> {
    if (snapshot.status !== 'available' || !credentialScope.test(scope)) return;
    const [{ usedPercent, resetsAt }] = snapshot.windows;
    const observation = parseObservation({ ...snapshot.premium, observedAt: snapshot.observedAt, usedPercent, resetsAt });
    if (!observation) return;
    await withFileLock(`${this.path}.lock`, async () => {
      const current = await this.load(true);
      (current[scope] ??= []).push(observation);
      const series = Object.fromEntries(this.retainedSeries(current));
      await writeAtomically(this.path, json({ schemaVersion: 1, series }));
    }, { retries: 3 });
  }

  private async load(recover = false): Promise<Record<string, CopilotPremiumObservation[]>> {
    return await readJsonState(this.path, parseHistory, 'Invalid Copilot Premium quota history.', recover) ?? {};
  }

  private retainedSeries(history: Record<string, CopilotPremiumObservation[]>): [string, CopilotPremiumObservation[]][] {
    const now = this.clock();
    const series: [string, CopilotPremiumObservation[]][] = [];
    for (const [scope, observations] of Object.entries(history)) {
      const retained = retainObservations(observations, now);
      if (retained.length) series.push([scope, retained]);
    }
    return series.sort((left, right) => latest(right[1]).localeCompare(latest(left[1])) || left[0].localeCompare(right[0]))
      .slice(0, seriesLimit);
  }
}

function latest(observations: CopilotPremiumObservation[]): string {
  return observations.at(-1)?.observedAt ?? '';
}

function retainObservations(observations: CopilotPremiumObservation[], now: number): CopilotPremiumObservation[] {
  const distinct = new Map<string, CopilotPremiumObservation>();
  for (const observation of observations) {
    const observed = Date.parse(observation.observedAt);
    if (observed >= now - retentionMs && observed <= now) distinct.set(observation.observedAt, observation);
  }
  const ordered = [...distinct.values()].sort((left, right) => left.observedAt.localeCompare(right.observedAt));
  const recent = ordered.slice(-recentObservationLimit);
  const earlier = new Map<string, CopilotPremiumObservation>();
  for (const observation of ordered.slice(0, -recentObservationLimit)) earlier.set(observation.observedAt.slice(0, 10), observation);
  return [...earlier.values(), ...recent];
}

function parseHistory(value: unknown): Record<string, CopilotPremiumObservation[]> | undefined {
  const envelope = object(value);
  if (typeof envelope?.schemaVersion === 'number' && envelope.schemaVersion > 1) {
    throw new RuntimeError('Copilot Premium quota history requires a newer AgentDeck version.');
  }
  const series = object(envelope?.series);
  if (envelope?.schemaVersion !== 1 || !series) return;
  const history: Record<string, CopilotPremiumObservation[]> = {};
  for (const [scope, values] of Object.entries(series)) {
    if (!credentialScope.test(scope) || !Array.isArray(values)) continue;
    history[scope] = values.flatMap(value => {
      const observation = parseObservation(value);
      return observation ? [observation] : [];
    });
  }
  return history;
}

function parseObservation(value: unknown): CopilotPremiumObservation | undefined {
  const record = object(value);
  if (!record) return;
  const { used, limit, unit, usedPercent } = record;
  const observedAt = isoTimestamp(record.observedAt);
  const resetsAt = record.resetsAt === null ? null : isoTimestamp(record.resetsAt);
  if (!observedAt || resetsAt === undefined || !percentage(usedPercent) ||
      typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 ||
      (used !== null && (typeof used !== 'number' || !Number.isFinite(used) || used < 0)) ||
      (unit !== 'requests' && unit !== 'credits')) return;
  const resetDate = resetsAt === null && typeof record.resetDate === 'string' &&
    isoTimestamp(record.resetDate)?.slice(0, 10) === record.resetDate ? record.resetDate : undefined;
  return { observedAt, usedPercent, resetsAt, used, limit, unit, ...(resetDate && { resetDate }) };
}
