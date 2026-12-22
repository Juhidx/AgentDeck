import { createHash } from 'node:crypto';
import type { Provider } from '../shared/providers';

export function ownerAccountKey(provider: Provider, canonicalId: string): string {
  const id = canonicalId.trim();
  if (!id) return 'unattributed';
  const digest = createHash('sha256').update(`agentdeck-account:v1:${provider}:${id}`).digest('hex').slice(0, 24);
  return `${provider}:${digest}`;
}

function opaqueId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_.:|-]{1,256}$/i.test(value);
}

export function codexOwner(workspace: unknown, user: unknown): string | undefined {
  if (opaqueId(workspace) && opaqueId(user)) return ownerAccountKey('codex', JSON.stringify([workspace, user]));
}

export function claudeOwner(account: unknown): string | undefined {
  if (opaqueId(account)) return ownerAccountKey('claude', account);
}

export function antigravityOwner(subject: unknown): string | undefined {
  if (opaqueId(subject)) return ownerAccountKey('antigravity', subject);
}
