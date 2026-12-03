import { AccountQuotaCardSnapshot, QuotaProvider, QuotaProviderSnapshot, QuotaRefreshResult, QuotaSample, QuotaSnapshots,
  UsageQuotaSnapshot } from '../../shared/quotas';
import { AccountVaultRegistry, createAccountVaultRegistry } from '../accounts/registry';
import { claudeHome, codexHome } from '../paths';
import { AntigravityQuotaCollector } from './antigravity';
import { ProfileQuotaReading } from './base';
import { ClaudeQuotaCollector } from './claude';
import { CodexQuotaCollector } from './codex-grants';
import { CopilotQuotaCollector } from './copilot';
import { SavedAccountQuotaCollector, SavedAccountQuotas, SavedQuotaRefresh } from './saved-accounts';

interface QuotaCollectorAdapter<P extends QuotaProvider> {
  collect(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<QuotaProviderSnapshot<P>>;
  collectWithHistory?(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<ProfileQuotaReading<P>>;
}

type QuotaCollectors = { [P in QuotaProvider]: QuotaCollectorAdapter<P> };

export class QuotaCollectorRegistry {
  constructor(
    private readonly collectors: QuotaCollectors,
    private readonly onFailure: (provider: QuotaProvider) => void = () => undefined,
    private readonly savedCollectors: Partial<Record<QuotaProvider, SavedAccountQuotaCollector>> = {},
  ) {}

  has(provider: string): provider is QuotaProvider {
    return Object.hasOwn(this.collectors, provider);
  }

  async collect<P extends QuotaProvider>(provider: P, force = false, savedActive?: SavedQuotaRefresh['active']): Promise<QuotaProviderSnapshot<P>> {
    try {
      return await this.collectors[provider].collect(force, savedActive);
    } catch {
      this.onFailure(provider);
      return { provider, status: 'unreadable' } as QuotaProviderSnapshot<P>;
    }
  }

  async collectWithSavedAccounts(force: boolean, onProfile: (snapshot: UsageQuotaSnapshot, history: QuotaSample[]) => void): Promise<QuotaRefreshResult> {
    const providers = Object.keys(this.collectors).filter(provider => this.has(provider));
    const results = await Promise.all(providers.map(async provider => {
      const saved = await this.savedAccounts(provider)?.refreshSet(force).catch(() => {
        this.onFailure(provider);
        return undefined;
      });
      const { snapshot, history } = await this.collectProfile(provider, force, saved?.active);
      onProfile(snapshot, history);
      return { snapshot, accounts: await saved?.accounts ?? [] };
    }));
    return {
      profiles: Object.fromEntries(results.map(({ snapshot }) => [snapshot.provider, snapshot])) as QuotaSnapshots,
      accounts: results.flatMap(result => result.accounts),
    };
  }

  async collectAll(force: boolean): Promise<QuotaSnapshots> {
    const providers = Object.keys(this.collectors).filter(provider => this.has(provider));
    const pairs = await Promise.all(providers.map(async provider => [provider, await this.collect(provider, force)] as const));
    return Object.fromEntries(pairs) as QuotaSnapshots;
  }

  savedAccounts(provider: QuotaProvider): SavedAccountQuotaCollector | undefined {
    return this.savedCollectors[provider];
  }

  async readAccountHistory(card: AccountQuotaCardSnapshot): Promise<QuotaSample[]> {
    return await this.savedAccounts(card.provider)?.readHistory(card.accountId) ?? [];
  }

  private async collectProfile<P extends QuotaProvider>(provider: P, force: boolean,
    active?: SavedQuotaRefresh['active']): Promise<ProfileQuotaReading<P>> {
    try {
      return await this.collectors[provider].collectWithHistory?.(force, active) ??
        { snapshot: await this.collect(provider, force, active), history: [] };
    } catch {
      this.onFailure(provider);
      return { snapshot: { provider, status: 'unreadable' } as QuotaProviderSnapshot<P>, history: [] };
    }
  }
}

interface RegistryOptions {
  copilot?: CopilotQuotaCollector;
  antigravity?: AntigravityQuotaCollector;
  claude?: ClaudeQuotaCollector;
  codex?: CodexQuotaCollector;
  onFailure?: (provider: QuotaProvider) => void;
  vaults?: AccountVaultRegistry;
}

export function createQuotaCollectorRegistry({
  vaults = createAccountVaultRegistry(), copilot = new CopilotQuotaCollector(), antigravity,
  claude = new ClaudeQuotaCollector(), codex = new CodexQuotaCollector(), onFailure,
}: RegistryOptions = {}): QuotaCollectorRegistry {
  const codexVault = vaults.capability('codex', 'quotaCredential');
  const claudeVault = vaults.capability('claude', 'quotaCredential');
  const antigravityVault = vaults.capability('antigravity', 'hub');
  const antigravityCollector = antigravity ?? new AntigravityQuotaCollector(antigravityVault ? { vault: antigravityVault } : {});
  return new QuotaCollectorRegistry({ codex, claude, copilot, antigravity: antigravityCollector }, onFailure, {
    ...(codexVault && { codex: new SavedAccountQuotas(codexVault, codex, codexHome()) }),
    ...(claudeVault && { claude: new SavedAccountQuotas(claudeVault, claude, claudeHome()) }),
    ...(antigravityVault && { antigravity: antigravityCollector.saved }),
  });
}
