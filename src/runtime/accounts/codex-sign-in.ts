import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountSummary } from '../../shared/accounts';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { RuntimeError } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { CodexBrowserLogin } from '../sources/codex-login';
import { CodexCredentialFile } from './credentials';
import { accountLabel } from './index-store';
import { accountDirectory, warnWindowsVaultLocation } from './private-files';
import type { CredentialImportVault } from './capabilities';

type CodexSignInResult = { status: 'saved'; account: AccountSummary } | { status: 'already-saved' };

export class CodexAccountSignIn {
  constructor(
    private readonly vault: CredentialImportVault,
    private readonly home = agentDeckHome(),
    private readonly runLogin: Pick<CodexBrowserLogin, 'run'> = new CodexBrowserLogin(),
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  async add(label?: string, signal?: AbortSignal): Promise<CodexSignInResult | undefined> {
    if (this.vault.provider !== 'codex') throw new RuntimeError('Browser sign-in requires the Codex account vault.');
    if (signal?.aborted) return;
    const displayLabel = label === undefined ? undefined : accountLabel(label);
    await warnWindowsVaultLocation(this.home, this.warn);
    await accountDirectory(this.home, ['accounts', 'codex'], true);
    const directory = join(this.home, 'accounts', 'codex');
    let content: Buffer | undefined;
    try {
      content = await withFileLock(join(directory, 'login.lock'), () => this.capture(directory, signal),
        { verifyOwnerIdentity: true, sweepStaging: true });
    } catch (error) {
      if (error instanceof LockBusyError) throw new RuntimeError('Another AgentDeck window or command is signing in to Codex.');
      throw error;
    }
    if (!content || signal?.aborted) return;
    const { accounts } = await this.vault.importSavedCredentials([{ content, ...(displayLabel && { label: displayLabel }) }]);
    const [account] = accounts;
    return account ? { status: 'saved', account } : { status: 'already-saved' };
  }

  private async capture(directory: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    if (signal?.aborted) return;
    // A previous owner may have died before deleting its profile. Keep recent
    // profiles in case a Codex child outlived its AgentDeck process.
    await sweepStaleArtifacts(directory, /^\.codex-login-[a-zA-Z0-9]{6}$/, 'directory').catch(() => undefined);
    if (signal?.aborted) return;
    // Codex login manages and may clear its previous sign-in. Give it a new file-based profile.
    const profile = await mkdtemp(join(directory, '.codex-login-'));
    try {
      await writeFile(join(profile, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600, flag: 'wx' });
      if (!(await this.runLogin.run(profile, signal)) || signal?.aborted) return;
      const credential = await new CodexCredentialFile(() => profile).capture(Date.now());
      if (credential.authState !== 'ok') throw new RuntimeError('Codex returned an expired sign-in. Start a new browser sign-in.');
      return credential.content;
    } finally {
      await rm(profile, recursiveCleanup);
    }
  }
}
