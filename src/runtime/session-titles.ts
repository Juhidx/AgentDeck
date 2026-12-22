import { lstat } from 'node:fs/promises';
import { eventIdentifier } from '../shared/events';
import { LiveSession } from '../shared/sessions';
import { statStamp } from './files';
import { mapConcurrent } from './concurrency';
import { antigravityTranscriptHomes } from './paths';
import { redactPrompt } from './private-text';
import { FileReadCache, LruCache } from './read-cache';
import { listAntigravityTranscripts, readAntigravitySubagentLabels, readAntigravityTranscriptPrompt } from './sources/antigravity-transcripts';
import { findClaudeTranscripts, readClaudeTranscriptPrompt } from './sources/claude-source';
import { findCodexTranscripts, readCodexThreadNames, readCodexTranscriptPrompt } from './sources/codex-source';
import { userText } from './sources/transcript-prompt';

type TitleProvider = 'codex' | 'claude' | 'antigravity';
export type TitleCandidate = Pick<LiveSession, 'provider' | 'sessionId' | 'parentSessionId' | 'source' | 'isSubagent'>;
const maxTitleCharacters = 80;
const cacheCapacity = 200;

export interface TitleSource {
  provider: TitleProvider;
  findTranscripts(ids: ReadonlySet<string>): Promise<Map<string, string>>;
  readPrompt(path: string, allowSubagent?: boolean): Promise<string | undefined>;
  readIndex?(ids: ReadonlySet<string>): Promise<Map<string, string>>;
}

function titleSources(antigravityRoots: () => readonly string[], clock: () => number): readonly TitleSource[] {
  return [
    { provider: 'codex', findTranscripts: findCodexTranscripts, readPrompt: readCodexTranscriptPrompt, readIndex: readCodexThreadNames },
    { provider: 'claude', findTranscripts: findClaudeTranscripts, readPrompt: readClaudeTranscriptPrompt },
    {
      provider: 'antigravity',
      readPrompt: readAntigravityTranscriptPrompt,
      readIndex: ids => readAntigravitySubagentLabels(ids, antigravityRoots(), clock),
      findTranscripts: async ids => new Map(
        (await listAntigravityTranscripts(antigravityRoots(), ids)).map(file => [file.sessionId, file.path]),
      ),
    },
  ];
}

export function titleKey(row: Pick<LiveSession, 'provider' | 'sessionId'>): string {
  return `${row.provider}:${row.sessionId}`;
}

export function supportsTitle(row: TitleCandidate): row is TitleCandidate & { provider: TitleProvider } {
  return row.source !== 'fleet' &&
    (row.provider === 'codex' || row.provider === 'claude' || row.provider === 'antigravity') &&
    eventIdentifier(row.sessionId) !== undefined;
}

export class SessionTitleReader {
  private readonly paths = new LruCache<string, string>(cacheCapacity);
  private readonly transcripts = new FileReadCache<string | undefined>(cacheCapacity);
  private readonly missingRetryAt = new LruCache<string, number>(cacheCapacity);

  constructor(
    private readonly maskEmails: boolean,
    antigravityRoots = antigravityTranscriptHomes,
    private readonly sources?: readonly TitleSource[],
    private readonly clock = Date.now,
  ) {
    this.sources ??= titleSources(antigravityRoots, this.clock);
  }

  async read(rows: readonly TitleCandidate[]): Promise<Map<string, string>> {
    const candidates = rows.filter(supportsTitle);
    const titles = new Map<string, string>();
    for (const source of this.sources!) {
      const providerRows = candidates.filter(row => row.provider === source.provider);
      const ids = new Set(providerRows.map(row => row.sessionId));
      if (!ids.size) continue;
      const subagentKeys = new Set(providerRows
        .filter(row => row.isSubagent || row.parentSessionId)
        .map(row => titleKey(row)));
      for (const [id, name] of await source.readIndex?.(ids).catch(() => undefined) ?? []) {
        const title = this.format(name);
        if (!title) continue;
        titles.set(titleKey({ provider: source.provider, sessionId: id }), title);
        ids.delete(id);
      }
      const paths = await this.findPaths(source, ids);
      await mapConcurrent([...paths.entries()], 6, async ([key, path]) => {
        const info = await lstat(path).catch(() => undefined);
        if (!info?.isFile()) {
          this.paths.delete(key);
          return;
        }
        const allowSubagent = subagentKeys.has(key);
        const stamp = `${statStamp(info)}:${allowSubagent ? '1' : '0'}`;
        const title = await this.transcripts.read(path, async () => this.format(await source.readPrompt(path, allowSubagent)),
          stamp).catch(() => undefined);
        if (title) titles.set(key, title);
      });
    }
    return titles;
  }

  private async findPaths(source: TitleSource, ids: ReadonlySet<string>): Promise<Map<string, string>> {
    const missing = new Set<string>();
    const paths = new Map<string, string>();
    const now = this.clock();
    for (const id of ids) {
      const key = titleKey({ provider: source.provider, sessionId: id });
      const path = this.paths.get(key);
      if (path) paths.set(key, path);
      else if (now >= (this.missingRetryAt.get(key) ?? 0)) {
        missing.add(id);
        this.missingRetryAt.set(key, now + 30_000);
      }
    }
    if (missing.size) {
      const found = await source.findTranscripts(missing).catch(() => undefined);
      for (const [id, path] of found ?? []) {
        const key = titleKey({ provider: source.provider, sessionId: id });
        this.missingRetryAt.delete(key);
        this.paths.set(key, path);
        paths.set(key, path);
      }
    }
    return paths;
  }

  private format(prompt: string | undefined): string | undefined {
    return sessionDisplayTitle(prompt, this.maskEmails);
  }
}

export function sessionDisplayTitle(prompt: string | undefined, maskEmails: boolean): string | undefined {
  const text = prompt && userText(prompt);
  if (!text) return;
  let title = redactPrompt(text);
  if (maskEmails) title = title.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
  // An unquoted path can include spaces, so its ending cannot be inferred safely.
  title = title.replace(/(^|[\s`"'(=])(?:[a-z]:[\\/]|\\\\|~?[\\/]|[\w.-]+[\\/])\S[\s\S]*/i, '$1[path]');
  const cleaned = title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!cleaned || cleaned === '[path]') return;
  const characters = Array.from(cleaned);
  return characters.length > maxTitleCharacters ? `${characters.slice(0, maxTitleCharacters - 1).join('')}…` : characters.join('');
}
