import { UsageQuotaSnapshot, quotaSample, resetWindow } from '../shared/quotas';
import { queueDesktopAlert } from './alerts/desktop';
import { routeLowQuota } from './alerts/router';
import { hash, json } from './files';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, isQuotaAccountId } from './quota-scope';

export async function checkLowQuota(snapshot: UsageQuotaSnapshot, providerHome: string, home = agentDeckHome(),
  accountId = defaultQuotaAccount, now = Date.now()): Promise<void> {
  if (snapshot.status !== 'available' || !isQuotaAccountId(accountId)) return;
  for (const reading of snapshot.windows) {
    const window = resetWindow(reading.durationMinutes);
    const sample = quotaSample(reading, snapshot.observedAt);
    if (!window || !sample || sample.resetsAt <= now || sample.observedAt > now) continue;
    const pool = reading.pool;
    const scope = hash(json([snapshot.provider, providerHome, accountId, window, ...(pool ? [pool] : [])]));
    const alert = await routeLowQuota({
      kind: 'quota.low', provider: snapshot.provider, occurredAt: new Date(now).toISOString(), window,
      resetsAt: new Date(sample.resetsAt).toISOString(), usedPercent: sample.usedPercent,
      ...(accountId !== defaultQuotaAccount && { accountId }),
      ...(pool && { pool }),
    }, scope, home, now);
    if (alert?.delivery === 'queued') await queueDesktopAlert(alert.id, home);
  }
}
