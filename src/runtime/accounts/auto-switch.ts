import { randomUUID } from 'node:crypto';
import { FileAccountProvider, fileAccountProviders } from '../../shared/accounts';
import { AutoSwitchEvent } from '../../shared/alerts';
import { AccountQuotaCardSnapshot } from '../../shared/quotas';
import { queueDesktopAlert } from '../alerts/desktop';
import { routeAutoSwitch } from '../alerts/router';
import { hash, json } from '../files';
import { agentDeckHome } from '../paths';
import { AccountVaultRegistry } from './registry';

export class AutoSwitchCoordinator {
  constructor(
    private readonly vaults: AccountVaultRegistry,
    private readonly allowed: (provider: FileAccountProvider) => boolean,
    private readonly onFailure: (provider: FileAccountProvider) => void = () => undefined,
  ) {}

  async evaluate(cards: readonly AccountQuotaCardSnapshot[]) {
    const results = await Promise.all(fileAccountProviders.map(async provider => {
      if (!this.allowed(provider)) return;
      const vault = this.vaults.fileVault(provider);
      if (!vault) return;
      const scoped = cards.filter(card => card.provider === provider);
      try {
        const result = await vault.switchForQuota(scoped, () => this.allowed(provider));
        if (!result?.changed) return;
        const event: AutoSwitchEvent = {
          kind: 'account.switched', provider, reason: 'auto', occurredAt: result.occurredAt,
          switchId: hash(json(['account.switched', provider, result.backupId ?? randomUUID()])),
          fromAccountLabel: result.fromAccountLabel, toAccountLabel: result.account.label,
        };
        return { provider, account: result.account, event };
      } catch {
        this.onFailure(provider);
      }
    }));
    return results.filter(result => result !== undefined);
  }
}

export async function publishAutoSwitchAlert(event: AutoSwitchEvent, home = agentDeckHome()): Promise<boolean> {
  const alert = await routeAutoSwitch(event, home);
  if (alert.delivery !== 'queued') return false;
  await queueDesktopAlert(alert.id, home);
  return true;
}
