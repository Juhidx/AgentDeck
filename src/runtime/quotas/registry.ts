import { AccountQuotaCardSnapshot, QuotaProvider, QuotaProviderSnapshot, quotaReadErrorCode, QuotaRefreshResult, QuotaSample, QuotaSnapshots,
  UsageQuotaSnapshot } from '../../shared/quotas';
import { AccountVaultRegistry, createAccountVaultRegistry } from '../accounts/registry';
import { errorCode } from '../files';
import { AntigravityQuotaCollector } from './antigravity';
import type { ProfileQuotaReading, QuotaCollector } from './base';
import { ClaudeQuotaCollector } from './claude';
import { CodexQuotaCollector } from './codex-grants';
import { CopilotQuotaCollector } from './copilot';
import { SavedAccountQuotaCollector, SavedAccountQuotas, SavedQuotaRefresh } from './saved-accounts';

type QuotaCollectors = { [P in QuotaProvider]: Pick<QuotaCollector<P>, 'collect' | 'collectWithHistory'> };

function disabledSnapshot<P extends QuotaProvider>(provider: P): QuotaProviderSnapshot<P> {
  return { provider, status: 'unavailable', disabled: true } as QuotaProviderSnapshot<P>;
}

function unreadableSnapshot<P extends QuotaProvider>(provider: P, error: unknown): QuotaProviderSnapshot<P> {
  const code = quotaReadErrorCode(errorCode(error));
  return { provider, status: 'unreadable', ...(code && { code }) } as QuotaProviderSnapshot<P>;
}

export class QuotaCollectorRegistry {
  constructor(
    private readonly collectors: QuotaCollectors,
    private readonly onFailure: (provider: QuotaProvider) => void = () => undefined,
    private readonly savedCollectors: Partial<Record<QuotaProvider, SavedAccountQuotaCollector>> = {},
    private readonly enabled: (provider: QuotaProvider) => boolean = () => true,
  ) {}

  has(provider: string): provider is QuotaProvider {
    return Object.hasOwn(this.collectors, provider);
  }

  async collect<P extends QuotaProvider>(provider: P, force = false, savedActive?: SavedQuotaRefresh['active']): Promise<QuotaProviderSnapshot<P>> {
    if (!this.enabled(provider)) return disabledSnapshot(provider);
    try {
      return await this.collectors[provider].collect(force, savedActive);
    } catch (error) {
      this.onFailure(provider);
      return unreadableSnapshot(provider, error);
    }
  }

  async collectWithSavedAccounts(force: boolean, onProfile: (snapshot: UsageQuotaSnapshot, history: QuotaSample[]) => void,
    onAccounts: (provider: QuotaProvider, accounts: AccountQuotaCardSnapshot[]) => Promise<void>): Promise<QuotaRefreshResult> {
    const providers = Object.keys(this.collectors).filter(provider => this.has(provider));
    // Let each publisher finish before releasing the refresh queue, even when a sibling fails.
    const settled = await Promise.allSettled(providers.map(async provider => {
      const result = await this.collectProvider(provider, force, onProfile);
      if (result.accounts && this.savedCollectors[provider]) await onAccounts(provider, result.accounts);
      return result;
    }));
    const results = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    return {
      profiles: Object.fromEntries(results.map(({ snapshot }) => [snapshot.provider, snapshot])) as QuotaSnapshots,
      accounts: results.flatMap(result => result.accounts ?? []),
    };
  }

  async collectProvider(provider: QuotaProvider, force: boolean,
    onProfile: (snapshot: UsageQuotaSnapshot, history: QuotaSample[]) => void) {
    const collector = this.savedAccounts(provider);
    const saved = await collector?.refreshSet(force).catch(() => {
      this.onFailure(provider);
      return undefined;
    });
    const profile = this.collectProfile(provider, force, saved?.active).then(reading => {
      const current = this.enabled(provider) ? reading : { snapshot: disabledSnapshot(provider), history: [] };
      onProfile(current.snapshot, current.history);
      return current.snapshot;
    });
    const [snapshot, accounts] = await Promise.allSettled([profile, collector ? saved?.accounts : []]);
    if (!this.enabled(provider)) {
      const disabled = disabledSnapshot(provider);
      if (snapshot.status === 'fulfilled' && (snapshot.value.status === 'available' || !snapshot.value.disabled)) onProfile(disabled, []);
      return { snapshot: disabled, accounts: [] };
    }
    if (snapshot.status === 'rejected') throw snapshot.reason;
    if (accounts.status === 'rejected') throw accounts.reason;
    return { snapshot: snapshot.value, accounts: accounts.value };
  }

  async collectAll(force: boolean): Promise<QuotaSnapshots> {
    const providers = Object.keys(this.collectors).filter(provider => this.has(provider));
    const pairs = await Promise.all(providers.map(async provider => [provider, await this.collect(provider, force)] as const));
    return Object.fromEntries(pairs) as QuotaSnapshots;
  }

  savedAccounts(provider: QuotaProvider): SavedAccountQuotaCollector | undefined {
    return this.enabled(provider) ? this.savedCollectors[provider] : undefined;
  }

  applyAvailability(result: QuotaRefreshResult): QuotaRefreshResult {
    const providers = Object.keys(result.profiles)
      .filter((provider): provider is QuotaProvider => this.has(provider) && !this.enabled(provider));
    if (!providers.length) return result;
    const profiles = { ...result.profiles };
    for (const provider of providers) {
      const snapshot = profiles[provider];
      if (snapshot.status === 'available' || !snapshot.disabled) Object.assign(profiles, { [provider]: disabledSnapshot(provider) });
    }
    return { profiles, accounts: result.accounts.filter(card => !providers.includes(card.provider)) };
  }

  async readAccountHistory(card: AccountQuotaCardSnapshot): Promise<QuotaSample[]> {
    return await this.savedAccounts(card.provider)?.readHistory(card.accountId) ?? [];
  }

  private async collectProfile<P extends QuotaProvider>(provider: P, force: boolean,
    active?: SavedQuotaRefresh['active']): Promise<ProfileQuotaReading<P>> {
    if (!this.enabled(provider)) return { snapshot: disabledSnapshot(provider), history: [] };
    try {
      return await this.collectors[provider].collectWithHistory(force, active);
    } catch (error) {
      this.onFailure(provider);
      return { snapshot: unreadableSnapshot(provider, error), history: [] };
    }
  }
}

interface RegistryOptions {
  copilot?: CopilotQuotaCollector;
  antigravity?: AntigravityQuotaCollector;
  claude?: ClaudeQuotaCollector;
  codex?: CodexQuotaCollector;
  onFailure?: (provider: QuotaProvider) => void;
  enabled?: (provider: QuotaProvider) => boolean;
  vaults?: AccountVaultRegistry;
}

export function createQuotaCollectorRegistry({
  vaults = createAccountVaultRegistry(), copilot = new CopilotQuotaCollector(), antigravity,
  claude = new ClaudeQuotaCollector(), codex = new CodexQuotaCollector(), onFailure, enabled,
}: RegistryOptions = {}): QuotaCollectorRegistry {
  const codexVault = vaults.capability('codex', 'quotaCredential');
  const claudeVault = vaults.capability('claude', 'quotaCredential');
  const antigravityVault = vaults.capability('antigravity', 'hub');
  const antigravityCollector = antigravity ?? new AntigravityQuotaCollector(antigravityVault ? { vault: antigravityVault } : {});
  return new QuotaCollectorRegistry({ codex, claude, copilot, antigravity: antigravityCollector }, onFailure, {
    ...(codexVault && { codex: new SavedAccountQuotas(codexVault, codex, enabled && (() => enabled('codex'))) }),
    ...(claudeVault && { claude: new SavedAccountQuotas(claudeVault, claude, enabled && (() => enabled('claude'))) }),
    ...(antigravityVault && { antigravity: antigravityCollector.saved }),
  }, enabled);
}
