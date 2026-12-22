import { join } from 'node:path';
import type { ProviderAnalyticsSnapshot, SessionAnalyticsRow } from '../../shared/analytics';
import { antigravityTranscriptHomes, codexHome } from '../paths';
import { listAntigravityTranscripts, readAntigravityTranscriptPrompt } from '../sources/antigravity-transcripts';
import { listCodexRollouts, readCodexTranscriptPrompt, rolloutSessionId } from '../sources/codex-source';
import { userText } from '../sources/transcript-prompt';
import { ClaudeConversationReader } from './claude-conversation';
import { AccountOwnershipResolver } from './project-identity';
import { redactPrompt } from '../private-text';

type SampleReader = (rows: readonly SessionAnalyticsRow[], signal: AbortSignal) => Promise<string[]>;

export class AdviceSamples {
  private readonly readers: Partial<Record<ProviderAnalyticsSnapshot['provider'], SampleReader>>;

  constructor(roots = antigravityTranscriptHomes, claude = new ClaudeConversationReader()) {
    this.readers = {
      claude: async (rows, signal) => {
        const samples: string[] = [];
        for (const row of rows) {
          const excerpt = await claude.read(row.sessionKey, signal);
          const prompt = excerpt?.rounds.at(-1)?.prompt;
          if (prompt) samples.push(prompt);
        }
        return samples;
      },
      codex: async (rows, signal) => {
        const paths = await listCodexRollouts(join(codexHome(), 'sessions'), 512);
        return matchedSamples(rows, paths.map(path => ({ path, id: rolloutSessionId(path) })),
          'codex', readCodexTranscriptPrompt, signal);
      },
      antigravity: async (rows, signal) => {
        const files = await listAntigravityTranscripts(roots(), undefined, undefined, { limit: 512 });
        return matchedSamples(rows, files.map(file => ({ path: file.path, id: file.sessionId.toLowerCase() })),
          'antigravity', readAntigravityTranscriptPrompt, signal);
      },
    };
  }

  async read(snapshot: ProviderAnalyticsSnapshot, signal: AbortSignal, owner?: string): Promise<string[]> {
    const rows = (snapshot.sessionRows ?? []).filter(row =>
      row.portableSessionDigest && (!owner || row.portableOwner === owner)).slice(0, 3);
    if (!rows.length) return [];
    const samples = await this.readers[snapshot.provider]?.(rows, signal) ?? [];
    return samples.map(sample => redactPrompt(sample)).filter(Boolean);
  }
}

async function matchedSamples(rows: readonly SessionAnalyticsRow[], files: { path: string; id: string | undefined }[],
  provider: 'codex' | 'antigravity', read: (path: string) => Promise<string | undefined>, signal: AbortSignal) {
  const wanted = new Set(rows.map(row => row.portableSessionDigest));
  const samples: string[] = [];
  for (const { id, path } of files) {
    signal.throwIfAborted();
    if (!id || !wanted.delete(AccountOwnershipResolver.entryDigest(provider, id))) continue;
    const prompt = userText(await read(path) ?? '');
    if (prompt) samples.push(prompt);
    if (!wanted.size) break;
  }
  return samples;
}
