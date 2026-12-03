import { AccountSummary, AutoSwitchPolicy, AutoSwitchSettings, DesktopRestartMode,
  isDesktopRestartMode, MultiAccountProvider } from '../../shared/accounts';
import { RuntimeError } from '../files';

type PolicyFields = Pick<AutoSwitchPolicy, 'codexBackgroundTokenRefresh' | 'codexDesktopRestart'>;

interface AccountProviderPolicy {
  storageModes: readonly AccountSummary['storageMode'][];
  defaults?: PolicyFields;
  parseFields?: (input: Record<string, unknown>) => PolicyFields;
  desktopRestart?: (policy: AutoSwitchPolicy) => DesktopRestartMode;
  tokenRefreshEnabled?: (policy: AutoSwitchPolicy) => boolean;
}

export const accountProviderPolicies: Readonly<Record<MultiAccountProvider, AccountProviderPolicy>> = {
  codex: {
    storageModes: ['vault-file'],
    defaults: { codexBackgroundTokenRefresh: false, codexDesktopRestart: 'manual' },
    parseFields: input => ({
      ...(typeof input.codexBackgroundTokenRefresh === 'boolean' && { codexBackgroundTokenRefresh: input.codexBackgroundTokenRefresh }),
      ...(isDesktopRestartMode(input.codexDesktopRestart) && { codexDesktopRestart: input.codexDesktopRestart }),
    }),
    desktopRestart: policy => policy.codexDesktopRestart ?? 'manual',
    tokenRefreshEnabled: policy => policy.codexBackgroundTokenRefresh === true,
  },
  claude: { storageModes: ['vault-file', 'macos-keychain'] },
  antigravity: { storageModes: ['hub-managed'] },
};

export function validateProviderPolicy(provider: MultiAccountProvider, settings: AutoSwitchSettings): void {
  const { desktopRestart, tokenRefreshEnabled } = accountProviderPolicies[provider];
  if ((!desktopRestart && settings.codexDesktopRestart !== undefined) ||
      (!tokenRefreshEnabled && settings.codexBackgroundTokenRefresh !== undefined)) {
    throw new RuntimeError('Desktop restart settings and background token refresh are available for Codex.');
  }
}
