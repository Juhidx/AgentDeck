import * as vscode from 'vscode';
import { object } from '../shared/validation';

export const codexAccountsManager = 'wannanbigpig.codex-accounts-manager';
const knownExtensions = [
  { id: 'kamalpulaparthi.notifier', name: 'Notifier', warning: 'Agent completion and input alerts can arrive twice.' },
  { id: 'quota-nexus.quota-nexus', name: 'Quota Nexus', warning: 'Quota reads and low-quota alerts can run twice.' },
  { id: 'local.snitch', name: 'Snitch', warning: 'Both extensions can scan agent logs and show the same activity.' },
  { id: codexAccountsManager, name: 'Codex Accounts Manager', warning: 'Disable Codex Accounts Manager before using AgentDeck auto-switch or token refresh.' },
  { id: 'growthjack.claude-code-usage', name: 'Claude Code Usage', warning: 'Both extensions can scan Claude logs. If Claude Code Usage refreshes OAuth credentials, it can write back to the same credential store.' },
] as const;

type ExtensionCatalog = Pick<typeof vscode.extensions, 'getExtension' | 'all'>;
type ExtensionState = 'active' | 'enabled' | 'inactive';

function extensionState(catalog: ExtensionCatalog, id: string): ExtensionState {
  const [publisher, name] = id.split('.');
  const exact = catalog.getExtension(id);
  const extension = exact ?? catalog.all.find(entry => {
    const manifest = object(entry.packageJSON);
    if (typeof manifest?.name !== 'string' || manifest.name.toLowerCase() !== name) return false;
    const installedPublisher = typeof manifest.publisher === 'string' ? manifest.publisher.trim().toLowerCase() : '';
    return !installedPublisher || installedPublisher === 'undefined_publisher' || installedPublisher === publisher;
  });
  return extension?.isActive ? 'active' : extension ? 'enabled' : 'inactive';
}

export function codexAccountsManagerStatus(): ExtensionState {
  return extensionState(vscode.extensions, codexAccountsManager);
}

export function coexistingExtensions(catalog: ExtensionCatalog = vscode.extensions) {
  return knownExtensions.map(item => ({ ...item, state: extensionState(catalog, item.id) }));
}
