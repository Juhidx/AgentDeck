import { QuotaProvider, QuotaProviderSnapshot, QuotaSample, QuotaSnapshots } from '../../shared/quotas';
import { claudeHome, codexHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { AntigravityQuotaCollector } from './antigravity';
import { ClaudeQuotaCollector } from './claude';
import { CodexQuotaCollector } from './codex-grants';
import { CopilotQuotaCollector } from './copilot';

interface QuotaCollector<P extends QuotaProvider> {
  collect(force: boolean): Promise<QuotaProviderSnapshot<P>>;
  readHistory?(snapshot: QuotaProviderSnapshot<P>): Promise<QuotaSample[]>;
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

  async collect<P extends QuotaProvider>(provider: P, force = false): Promise<QuotaProviderSnapshot<P>> {
    try {
      return await this.collectors[provider].collect(force);
    } catch {
      this.onFailure(provider);
      return { provider, status: 'unreadable' } as QuotaProviderSnapshot<P>;
    }
  }

  async collectAll(force: boolean): Promise<QuotaSnapshots> {
    const providers = Object.keys(this.collectors).filter(provider => this.has(provider));
    const pairs = await Promise.all(providers.map(async provider => [provider, await this.collect(provider, force)] as const));
    return Object.fromEntries(pairs) as QuotaSnapshots;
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
}

export function createQuotaCollectorRegistry({
  copilot = new CopilotQuotaCollector(), antigravity = new AntigravityQuotaCollector(),
  claude = new ClaudeQuotaCollector(), codex = new CodexQuotaCollector(), onFailure,
}: RegistryOptions = {}): QuotaCollectorRegistry {
  const history = new QuotaHistory();
  return new QuotaCollectorRegistry({
    codex: { collect: force => codex.collect(force), readHistory: () => history.read('codex', codexHome()) },
    claude: { collect: force => claude.collect(force), readHistory: () => history.read('claude', claudeHome()) },
    copilot,
    antigravity,
  }, onFailure);
}
