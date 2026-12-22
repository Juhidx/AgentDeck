import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { MultiAccountProvider } from '../../shared/accounts';
import { PROVIDER_CATALOG, type Provider } from '../../shared/providers';
import { errorCode, statStamp, unlinkWithRetry } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { quotaNexusHistoryPath } from '../quota-nexus-history';
import { copilotHistoryPath } from '../quotas/copilot-history';
import { AnalyticsQuotaEvidence } from './quota-evidence';

export interface HistoryScope {
  provider: Provider;
  accountId: string;
  accountLabel?: string;
}

export interface HistoryChoice {
  label: string;
  clear: (current: () => boolean) => Promise<boolean>;
}

export class HistoryClear {
  constructor(private readonly home = agentDeckHome(), private readonly legacyProfile?: string,
    private readonly evidence = new AnalyticsQuotaEvidence()) {}

  async choices({ provider, accountId, accountLabel }: HistoryScope): Promise<HistoryChoice[]> {
    const targets: { label: string; path: () => string }[] = [];
    if (provider === 'copilot') {
      targets.push({ label: 'GitHub Copilot premium history · all credential series', path: () => copilotHistoryPath(this.home) });
    } else if (provider === 'codex' || provider === 'claude' || provider === 'antigravity') {
      const account = accountId === 'all' ? 'current profile only' : `${accountLabel} (${accountId.slice(-8)})`;
      targets.push({ label: `${PROVIDER_CATALOG[provider].name} native history · ${account}`,
        path: () => this.nativePath(provider, accountId) });
    }
    const profile = this.legacyProfile;
    if (profile) targets.push({ label: 'Imported Quota Nexus history · all providers and accounts in this VS Code profile',
      path: () => quotaNexusHistoryPath(profile, this.home) });
    const choices: HistoryChoice[] = [];
    for (const target of targets) {
      const path = target.path();
      const stamp = await this.stamp(path);
      if (!stamp) continue;
      choices.push({ label: target.label, clear: async current => {
        const valid = async () => target.path() === path && await this.stamp(path) === stamp && current();
        if (!await valid()) return false;
        return withFileLock(`${path}.lock`, async () => {
          if (!await valid()) return false;
          await unlinkWithRetry(path, async () => {
            if (!await valid()) throw new Error('Quota history changed.');
          });
          return true;
        }, { retries: 3 });
      } });
    }
    return choices;
  }

  private nativePath(provider: MultiAccountProvider, accountId: string): string {
    return new QuotaHistory(this.home).path(provider, this.evidence.profileFor(provider), accountId === 'all' ? undefined : accountId);
  }

  private async stamp(path: string): Promise<string | undefined> {
    try {
      for (const directory of [this.home, join(this.home, 'quotas'), join(this.home, 'quotas', 'history')]) {
        if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid quota history directory.');
      }
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid quota history file.');
      return statStamp(info);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}
