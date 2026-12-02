import { FileAccountProvider, fileAccountProviders } from '../../shared/accounts';
import { AccountQuotaCardSnapshot } from '../../shared/quotas';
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
        if (result?.changed) return { provider, account: result.account };
      } catch {
        this.onFailure(provider);
      }
    }));
    return results.filter(result => result !== undefined);
  }
}
