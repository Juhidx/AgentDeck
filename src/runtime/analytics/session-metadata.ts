import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderAnalyticsSnapshot, SessionDisplayMetadata } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import { mapConcurrent } from '../concurrency';
import { codexHome } from '../paths';
import { sessionDisplayTitle } from '../session-titles';
import { scanAntigravityTranscriptRoot, transcriptRole } from '../sources/antigravity-transcripts';
import { readThreadIndex } from '../sources/codex-source';
import { AccountOwnershipResolver } from './project-identity';

type Metadata = Record<string, SessionDisplayMetadata>;
type Reader = (keys: Map<string, string>, signal: AbortSignal) => Promise<Metadata>;

// Resolve display-only metadata after indexing. Raw IDs and titles never enter usage snapshots.
export class SessionMetadataReader {
  private readonly readers: Partial<Record<Provider, Reader>> = {
    codex: keys => this.codexTitles(keys),
    antigravity: (keys, signal) => this.antigravityRoles(keys, signal),
  };

  constructor(private readonly privacy: () => { enabled: boolean; maskEmails: boolean },
    private readonly roots: () => readonly string[], private readonly home = codexHome) {}

  async read(snapshot: ProviderAnalyticsSnapshot, signal: AbortSignal): Promise<Metadata> {
    const keys = new Map<string, string>();
    for (const row of snapshot.sessionRows ?? []) {
      if (row.portableSessionDigest) keys.set(row.portableSessionDigest, row.sessionKey);
    }
    const reader = this.readers[snapshot.provider];
    return reader && keys.size ? reader(keys, signal) : {};
  }

  private async codexTitles(keys: Map<string, string>): Promise<Metadata> {
    const result: Metadata = {};
    if (!this.privacy().enabled) return result;
    const names = await readThreadIndex(join(this.home(), 'session_index.jsonl'));
    const { enabled, maskEmails } = this.privacy();
    if (!enabled) return result;
    for (const [id, name] of names) {
      const key = keys.get(AccountOwnershipResolver.entryDigest('codex', id));
      if (!key) continue;
      const title = sessionDisplayTitle(name, maskEmails);
      if (title) result[key] = { title };
    }
    return result;
  }

  private async antigravityRoles(keys: Map<string, string>, signal: AbortSignal): Promise<Metadata> {
    const result: Metadata = {};
    for (const root of this.roots()) {
      signal.throwIfAborted();
      // Resolve the configured root like the indexer before rejecting links below it.
      const manifest = await realpath(root).then(scanAntigravityTranscriptRoot).catch(() => undefined);
      await mapConcurrent(manifest?.files ?? [], 4, async file => {
        signal.throwIfAborted();
        const key = keys.get(AccountOwnershipResolver.entryDigest('antigravity', file.sessionId.toLowerCase()));
        if (!key) return;
        const role = await transcriptRole(file.path).catch(() => undefined);
        if (role) result[key] = { role };
      });
    }
    return result;
  }
}
