import { AccountQuotaCardSnapshot, QuotaProvider, QuotaProviderSnapshot, QuotaRefreshResult, QuotaSample, QuotaSnapshots,
  UsageQuotaSnapshot } from '../../shared/quotas';
import { ClaudeCredentialFile, CodexCredentialFile } from '../accounts/credentials';
import { FileAccountVault } from '../accounts/vault';
import { agentDeckHome, claudeHome, codexHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { AntigravityQuotaCollector } from './antigravity';
import { ClaudeQuotaCollector } from './claude';
import { CodexQuotaCollector } from './codex-grants';
import { CopilotQuotaCollector } from './copilot';
import { SavedAccountQuotaCollector, SavedAccountQuotas, SavedQuotaRefresh } from './saved-accounts';

interface QuotaCollector<P extends QuotaProvider> {
  collect(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<QuotaProviderSnapshot<P>>;
  readHistory?(snapshot: QuotaProviderSnapshot<P>): Promise<QuotaSample[]>;
  saved?: SavedAccountQuotaCollector;
}

type QuotaCollectors = { [P in QuotaProvider]: QuotaCollector<P> };

export class QuotaCollectorRegistry {
  constructor(
    private readonly collectors: QuotaCollectors,
    private readonly onFailure: (provider: QuotaProvider) => void = () => undefined,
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
      const saved = await this.collectors[provider].saved?.refreshSet(force).catch(() => {
        this.onFailure(provider);
        return undefined;
      });
      const snapshot = await this.collect(provider, force, saved?.active);
      onProfile(snapshot, await this.readHistory(provider, snapshot));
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
    return this.collectors[provider].saved;
  }

  async readAccountHistory(card: AccountQuotaCardSnapshot): Promise<QuotaSample[]> {
    return await this.savedAccounts(card.provider)?.readHistory(card.accountId) ?? [];
  }

  async readHistory<P extends QuotaProvider>(provider: P, snapshot: QuotaProviderSnapshot<P>): Promise<QuotaSample[]> {
    try {
      return await this.collectors[provider].readHistory?.(snapshot) ?? [];
    } catch {
      return [];
    }
  }
}

interface RegistryOptions {
  copilot?: CopilotQuotaCollector;
  antigravity?: AntigravityQuotaCollector;
  claude?: ClaudeQuotaCollector;
  codex?: CodexQuotaCollector;
  onFailure?: (provider: QuotaProvider) => void;
  allowCodexTokenRefresh?: () => boolean;
}

export function createQuotaCollectorRegistry({
  copilot = new CopilotQuotaCollector(), antigravity = new AntigravityQuotaCollector(),
  claude = new ClaudeQuotaCollector(), codex = new CodexQuotaCollector(), onFailure, allowCodexTokenRefresh,
}: RegistryOptions = {}): QuotaCollectorRegistry {
  const home = agentDeckHome();
  const history = new QuotaHistory(home);
  return new QuotaCollectorRegistry({
    codex: {
      collect: (force, active) => codex.collect(force, active), readHistory: () => history.read('codex', codexHome()),
      saved: new SavedAccountQuotas(new FileAccountVault(new CodexCredentialFile(), home, undefined, undefined, allowCodexTokenRefresh),
        codex, codexHome(), history, home),
    },
    claude: {
      collect: (force, active) => claude.collect(force, active), readHistory: () => history.read('claude', claudeHome()),
      saved: new SavedAccountQuotas(new FileAccountVault(new ClaudeCredentialFile(), home), claude, claudeHome(), history, home),
    },
    copilot,
    antigravity,
  }, onFailure);
}
