import { lowQuotaThresholds } from '../shared/alerts';
import { UsageQuotaSnapshot, quotaSample, resetWindow } from '../shared/quotas';
import { queueDesktopAlert } from './alerts/desktop';
import { LowQuotaReading, routeLowQuotaReadings } from './alerts/router';
import { hash, json } from './files';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, isQuotaAccountId, quotaAccountLabel, ScopedQuotaReading } from './quota-scope';

export async function checkLowQuota(snapshot: UsageQuotaSnapshot, providerHome: string, home = agentDeckHome(),
  accountId = defaultQuotaAccount, now = Date.now()): Promise<void> {
  if (snapshot.status !== 'available') return;
  await checkLowQuotaReadings([{ ...snapshot, accountId }], providerHome, home, now);
}

export async function checkLowQuotaReadings(readings: readonly ScopedQuotaReading[], providerHome: string,
  home = agentDeckHome(), now = Date.now()): Promise<void> {
  const observations: LowQuotaReading[] = [];
  for (const reading of readings) {
    const { provider, accountId = defaultQuotaAccount } = reading;
    if (!isQuotaAccountId(accountId)) continue;
    const named = accountId !== defaultQuotaAccount;
    const mirrorsProfile = named && reading.mirrorsProfile;
    const accountLabel = quotaAccountLabel(reading.accountLabel, accountId);
    for (const quota of reading.windows) {
      const window = resetWindow(quota.durationMinutes);
      const sample = quotaSample(quota, reading.observedAt);
      if (!window || !sample || sample.resetsAt <= now || sample.observedAt > now ||
          (!mirrorsProfile && 100 - sample.usedPercent > lowQuotaThresholds[0])) continue;
      const pool = quota.pool;
      const suffix = [window, ...(pool ? [pool] : [])];
      const scope = hash(json([provider, providerHome, accountId, ...suffix]));
      observations.push({
        event: {
          kind: 'quota.low', provider, occurredAt: new Date(now).toISOString(), window,
          resetsAt: new Date(sample.resetsAt).toISOString(), usedPercent: sample.usedPercent,
          ...(named && { accountId }), ...(accountLabel && { accountLabel }), ...(pool && { pool }),
        },
        scope, ...(mirrorsProfile && { profileScope: hash(json([provider, providerHome, defaultQuotaAccount, ...suffix])) }),
      });
    }
  }
  for (const alert of await routeLowQuotaReadings(observations, home, now)) {
    if (alert.delivery === 'queued') await queueDesktopAlert(alert.id, home);
  }
}
