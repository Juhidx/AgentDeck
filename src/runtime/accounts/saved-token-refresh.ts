import { join } from 'node:path';
import { AccountSummary, AutoSwitchPolicy } from '../../shared/accounts';
import { RuntimeError, writeAtomically } from '../files';
import { lockIsHeld, withFileLock } from '../locks';
import { TokenRefreshStrategy } from '../sources/codex-refresh';
import { CapturedCredential, CredentialFileSource, credentialFileLimit } from './credentials';
import { AccountIndexStore, identityFor } from './index-store';
import { accountDirectory, readAccountFile } from './private-files';
import { CredentialSwitch } from './switch';

interface SavedCredentialFiles {
  path(accountId: string): string;
  read(key: Buffer, account: AccountSummary): Promise<CapturedCredential | undefined>;
  verify(key: Buffer, account: AccountSummary, content: Buffer): CapturedCredential;
}

export class SavedTokenRefresh {
  constructor(
    private readonly home: string,
    private readonly index: AccountIndexStore,
    private readonly switching: CredentialSwitch,
    private readonly source: Pick<CredentialFileSource, 'name' | 'switchPath' | 'inspectBackup'>,
    private readonly strategy: TokenRefreshStrategy,
    private readonly files: SavedCredentialFiles,
    private readonly enabled: (policy: AutoSwitchPolicy) => boolean,
    private readonly allowTokenRefresh: () => boolean,
    private readonly clock: () => number,
  ) {}

  async refresh(accountId: string, credential: CapturedCredential): Promise<CapturedCredential | undefined> {
    if (!this.allowTokenRefresh() || !this.strategy.candidate(credential.content, this.clock()) ||
        !this.enabled((await this.index.list()).policy)) return;
    await accountDirectory(this.home, ['accounts', this.index.provider, 'refresh-attempts'], true);
    return withFileLock(this.refreshLock(accountId), async () => {
      const prepared = await this.index.withWriteLock(() => this.prepareRefresh(accountId));
      if (!prepared) return;
      const { candidate, saved } = prepared;
      // Only this account's lock stays held during network I/O.
      const refreshed = await this.strategy.exchange(candidate, this.clock);
      if (!refreshed || refreshed.byteLength > credentialFileLimit) return;
      return this.index.withWriteLock(async () => {
        const state = await this.index.loadForWrite();
        const account = state.accounts.find(row => row.accountId === accountId);
        const key = await this.index.identityKey(true);
        if (state.activeAccountId === accountId) return;
        await this.switching.requireSettled();
        const target = await this.inactiveRefreshTarget(accountId, key, candidate.refreshToken);
        if (!target) return;
        const latest = account ? await this.files.read(key, account) : undefined;
        if (!account || !latest?.content.equals(saved.content)) return latest;
        const verified = this.files.verify(key, account, refreshed);
        await writeAtomically(this.files.path(accountId), refreshed, {
          beforePublish: () => this.switching.assertCurrent(target.path, target.current),
        });
        return verified;
      });
    }, { verifyOwnerIdentity: true, sweepStaging: true });
  }

  private async prepareRefresh(accountId: string) {
    const state = await this.index.loadForWrite();
    if (!this.enabled(state.policy) || !this.allowTokenRefresh() || state.activeAccountId === accountId) return;
    await this.switching.requireSettled();
    const account = state.accounts.find(row => row.accountId === accountId);
    const key = await this.index.identityKey(true);
    const saved = account ? await this.files.read(key, account) : undefined;
    if (!saved) return;
    const candidate = this.strategy.candidate(saved.content, this.clock());
    if (!candidate) return;
    const target = await this.inactiveRefreshTarget(accountId, key, candidate.refreshToken);
    if (!target) return;

    const attemptPath = join(this.index.directory, 'refresh-attempts', accountId);
    const fingerprint = identityFor(key, candidate.refreshToken);
    const previous = await readAccountFile(attemptPath, 2048, true);
    const attempted = previous?.toString('utf8').trim().split('\n') ?? [];
    if (attempted.includes(fingerprint)) return;
    // A timeout or crash can happen after the issuer consumes a refresh token.
    await writeAtomically(attemptPath, [fingerprint, ...attempted.slice(0, 15)].join('\n') + '\n', {
      beforePublish: async () => {
        await this.switching.assertCurrent(target.path, target.current);
        if (!this.allowTokenRefresh()) throw new RuntimeError(`${this.source.name} token refresh was canceled.`);
      },
    });
    return { candidate, saved };
  }

  private async inactiveRefreshTarget(accountId: string, key: Buffer, refreshToken: string) {
    const path = await this.source.switchPath();
    const current = await this.switching.current(path);
    const active = current && this.source.inspectBackup(current, this.clock());
    if (active && (identityFor(key, active.identity) === accountId || this.strategy.usesRefreshToken(active.content, refreshToken))) return;
    return { path, current };
  }

  private refreshLock(accountId: string): string {
    return join(this.index.directory, 'refresh-attempts', `${accountId}.lock`);
  }

  async requireSettled(accountId: string): Promise<void> {
    if (await lockIsHeld(this.refreshLock(accountId), true)) {
      throw new RuntimeError(`This ${this.source.name} account is refreshing its credentials. Try again shortly.`);
    }
  }
}
