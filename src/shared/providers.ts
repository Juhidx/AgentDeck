export const PROVIDER_CATALOG = {
  codex: {
    id: 'codex', name: 'Codex', shortName: 'Codex', monogram: 'CX',
    quotas: true, hooks: true, accounts: 'file',
  },
  claude: {
    id: 'claude', name: 'Claude Code', shortName: 'Claude', monogram: 'CC',
    quotas: true, hooks: true, accounts: 'file',
  },
  antigravity: {
    id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', monogram: 'AG',
    quotas: true, hooks: true, accounts: 'hub',
    pools: { gemini: 'Gemini', 'claude-gpt': 'Claude and GPT' },
  },
  copilot: {
    id: 'copilot', name: 'GitHub Copilot', shortName: 'Copilot', monogram: 'CP',
    quotas: true, hooks: false, accounts: false,
  },
  cursor: {
    id: 'cursor', name: 'Cursor', shortName: 'Cursor', monogram: 'CR',
    quotas: false, hooks: true, accounts: false,
  },
  kimi: {
    id: 'kimi', name: 'Kimi Code', shortName: 'Kimi', monogram: 'KM',
    quotas: false, hooks: true, accounts: false,
  },
  shell: {
    id: 'shell', name: 'Shell', shortName: 'Shell', monogram: 'SH',
    quotas: false, hooks: false, accounts: false,
  },
} as const;

export type LiveProvider = keyof typeof PROVIDER_CATALOG;
export type Provider = Exclude<LiveProvider, 'shell'>;
type ProviderDetails = (typeof PROVIDER_CATALOG)[Provider];
export type NativeHookProvider = Extract<ProviderDetails, { hooks: true }>['id'];
export type QuotaProvider = Extract<ProviderDetails, { quotas: true }>['id'];
export type AntigravityQuotaPool = keyof typeof PROVIDER_CATALOG.antigravity.pools;

export const DEFAULT_PROVIDER_ORDER: readonly Provider[] = ['codex', 'claude', 'antigravity', 'copilot', 'cursor', 'kimi'];

export function normalizeProviderOrder(value: unknown): Provider[] {
  const seen = new Set<Provider>();
  const ordered: Provider[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isProvider(item) && !seen.has(item)) {
        seen.add(item);
        ordered.push(item);
      }
    }
  }
  for (const provider of DEFAULT_PROVIDER_ORDER) {
    if (!seen.has(provider)) ordered.push(provider);
  }
  return ordered;
}

export function isLiveProvider(value: unknown): value is LiveProvider {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_CATALOG, value);
}

export function isProvider(value: unknown): value is Provider {
  return isLiveProvider(value) && value !== 'shell';
}

export function isQuotaProvider(value: unknown): value is QuotaProvider {
  return isProvider(value) && PROVIDER_CATALOG[value].quotas;
}

export function normalizeProviderAlias(value: unknown): LiveProvider | undefined {
  if (typeof value !== 'string') return;
  const alias = value.toLowerCase();
  if (alias === 'agy') return 'antigravity';
  if (isLiveProvider(alias)) return alias;
}

export function isAntigravityQuotaPool(value: unknown): value is AntigravityQuotaPool {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_CATALOG.antigravity.pools, value);
}

export function quotaPoolName(pool: AntigravityQuotaPool): string {
  return PROVIDER_CATALOG.antigravity.pools[pool];
}
