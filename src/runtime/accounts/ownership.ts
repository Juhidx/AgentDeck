import { join } from 'node:path';
import type { MultiAccountProvider } from '../../shared/accounts';
import { agentDeckHome } from '../paths';
import { ClaudeCredentialFile, CodexCredentialFile, credentialFileLimit } from './credentials';
import { AccountIndexStore, identityFor } from './index-store';
import { accountDirectory, readAccountFile } from './private-files';

const sources = { claude: new ClaudeCredentialFile(), codex: new CodexCredentialFile() };

/** Only provider-scoped digests leave the credential adapter. */
export async function portableAccountOwners(provider: MultiAccountProvider) {
  const index = new AccountIndexStore(agentDeckHome(), provider);
  const state = await index.list();
  const owners = new Set<string>();
  const source = provider === 'antigravity' ? undefined : sources[provider];
  const active = await source?.capture(Date.now()).catch(() => undefined);
  let activeId = active?.portableOwner;
  if (activeId) owners.add(activeId);
  const legacy = source && state.accounts.some(row => !row.portableOwner);
  const key = legacy && await accountDirectory(agentDeckHome(), ['accounts', provider, 'secrets']).catch(() => false)
    ? await index.readIdentityKey().catch(() => undefined) : undefined;
  for (const account of state.accounts) {
    let owner = account.portableOwner;
    if (!owner && source && key && account.storageMode === 'vault-file') {
      // Old vaults can recover provider identity without rewriting credentials or the index.
      try {
        const path = join(index.directory, 'secrets', account.accountId + '.json');
        const bytes = await readAccountFile(path, credentialFileLimit, true);
        if (!bytes) continue;
        const saved = source.inspect(bytes, Date.now());
        if (identityFor(key, saved.identity) === account.accountId) owner = saved.portableOwner;
      } catch {
        continue;
      }
    }
    if (owner) owners.add(owner);
    if (!source && account.isActive) activeId = owner;
  }
  return { ids: [...owners], activeId };
}
