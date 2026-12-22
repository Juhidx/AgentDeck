import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { isClaudeConversationKey } from '../../shared/analytics';
import { eventIdentifier } from '../../shared/events';
import { errorCode, object, readBoundedFile } from '../files';
import { claudeHomes } from '../paths';
import { claudeTranscriptPaths } from '../sources/claude-source';
import { redactPrompt } from '../private-text';
import { promptContent, userText } from '../sources/transcript-prompt';
import { absoluteLocalPath, canonicalDirectory } from '../workspace-paths';
import { claudeUsageHandle, claudeUsageIdentityNamespace, maxClaudeTranscriptFiles } from './claude-identities';
import { AnalyticsStateStore } from './state';

const sessionUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const metadataBytes = 128 * 1024;

interface ClaudeSessionFile {
  id: string;
  path: string;
  profile: string;
}

export interface ClaudeResumeLocation {
  id: string;
  profile: string;
  cwd: string;
}

export class ClaudeSessionSource {
  constructor(private readonly homes: () => readonly string[] = claudeHomes,
    private readonly state: Pick<AnalyticsStateStore, 'handle'> = new AnalyticsStateStore()) {}

  async *files(sessionKey: string, signal: AbortSignal): AsyncIterable<ClaudeSessionFile> {
    if (!isClaudeConversationKey(sessionKey)) return;
    signal.throwIfAborted();
    const namespace = await this.state.handle('home', claudeUsageIdentityNamespace);
    const seen = new Set<string>();
    for (const home of this.homes()) {
      signal.throwIfAborted();
      const profile = await existingPath(home);
      if (!profile || seen.has(profile)) continue;
      seen.add(profile);
      let examined = 0;
      for await (const path of claudeTranscriptPaths(profile)) {
        signal.throwIfAborted();
        if (examined++ >= maxClaudeTranscriptFiles) break;
        const id = eventIdentifier(basename(path, '.jsonl'));
        if (!id || claudeUsageHandle(namespace, 'session', id) !== sessionKey) continue;
        // The configured profile can be linked. Transcript paths inside it must stay canonical.
        if (await existingPath(path) !== path) continue;
        yield { id, path, profile };
      }
    }
  }

  async turnSnippet(sessionKey: string, turnKey: string, signal: AbortSignal): Promise<string | undefined> {
    const namespace = await this.state.handle('home', claudeUsageIdentityNamespace);
    for await (const { id, path } of this.files(sessionKey, signal)) {
      const { offset, bytes } = await readBoundedFile(path, { maxBytes: 2 * 1024 * 1024, tail: true });
      signal.throwIfAborted();
      const lines = bytes.toString('utf8').split('\n');
      if (offset > 0) lines.shift();
      for (const line of lines) {
        const row = claudeTranscriptRecord(line);
        if (!row || row.sessionId !== id || row.type !== 'user' || row.isMeta || row.isCompactSummary) continue;
        const uuid = eventIdentifier(row.uuid);
        if (!uuid || claudeUsageHandle(namespace, 'turn', uuid) !== turnKey) continue;
        const text = userText(promptContent(object(row.message)?.content, 'text') ?? '');
        if (text) return redactPrompt(text).replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]').replace(/\s+/gu, ' ').slice(0, 240);
      }
    }
  }

  async resumeLocation(sessionKey: string, signal: AbortSignal): Promise<ClaudeResumeLocation | undefined> {
    for await (const { id, profile, path } of this.files(sessionKey, signal)) {
      if (!sessionUuid.test(id)) continue;
      const tail = await readBoundedFile(path, { maxBytes: metadataBytes, tail: true });
      signal.throwIfAborted();
      let directory = recordedDirectory(tail, id);
      if (!directory && tail.offset > 0) {
        const head = await readBoundedFile(path, { maxBytes: metadataBytes });
        signal.throwIfAborted();
        directory = recordedDirectory(head, id);
      }
      if (!directory) continue;
      const cwd = await canonicalDirectory(directory).catch(() => undefined);
      signal.throwIfAborted();
      if (cwd) return { id, profile, cwd };
    }
  }
}

export function claudeTranscriptRecord(line: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(line));
  } catch (error) {
    // A byte window or live append can end within a JSON line.
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
  }
}

function recordedDirectory({ bytes, offset }: { bytes: Buffer; offset: number }, sessionId: string): string | undefined {
  const lines = bytes.toString('utf8').split('\n');
  if (offset > 0) lines.shift();
  for (const line of lines.reverse()) {
    const record = claudeTranscriptRecord(line);
    if (record?.sessionId === sessionId && !record.isSidechain && absoluteLocalPath(record.cwd)) return record.cwd;
  }
}

async function existingPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}
