import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { isClaudeConversationKey } from '../../shared/analytics';
import { errorCode, object, readBoundedFile } from '../files';
import { claudeHomes } from '../paths';
import { redactCredentials } from '../private-text';
import { claudeTranscriptPaths } from '../sources/claude-source';
import { userText } from '../sources/transcript-prompt';
import { claudeUsageHandle, claudeUsageIdentityNamespace, maxClaudeTranscriptFiles } from './claude-identities';
import { AnalyticsStateStore } from './state';

const maxTranscriptBytes = 2 * 1024 * 1024;
const maxExcerptCharacters = 12_000;
export const conversationRoundLimit = 10;
const namedSecret = /(\b(?:[a-z][a-z0-9]*[_-])*(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)["']?\s*[:=]\s*)(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s,;"']+)/gi;

export interface ConversationExcerpt {
  readonly rounds: readonly { readonly prompt: string; readonly reply?: string }[];
  readonly limited: boolean;
}

interface TranscriptRound {
  prompt: string;
  replies: Map<string | number, string>;
}

export class ClaudeConversationReader {
  constructor(private readonly homes: () => readonly string[] = claudeHomes,
    private readonly state: Pick<AnalyticsStateStore, 'handle'> = new AnalyticsStateStore()) {}

  async read(sessionKey: string, signal: AbortSignal): Promise<ConversationExcerpt | undefined> {
    if (!isClaudeConversationKey(sessionKey)) return;
    signal.throwIfAborted();
    const namespace = await this.state.handle('home', claudeUsageIdentityNamespace);
    const seen = new Set<string>();
    for (const home of this.homes()) {
      signal.throwIfAborted();
      const root = await existingPath(home);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      let examined = 0;
      for await (const path of claudeTranscriptPaths(root)) {
        signal.throwIfAborted();
        if (examined++ >= maxClaudeTranscriptFiles) break;
        const id = eventIdentifier(basename(path, '.jsonl'));
        if (!id || claudeUsageHandle(namespace, 'session', id) !== sessionKey) continue;
        // The configured profile can be linked. Transcript paths inside it must stay canonical.
        if (await existingPath(path) !== path) continue;
        const excerpt = await readExcerpt(path, id, signal);
        if (excerpt) return excerpt;
      }
    }
  }
}

async function existingPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

async function readExcerpt(path: string, sessionId: string, signal: AbortSignal): Promise<ConversationExcerpt | undefined> {
  let tail;
  try {
    tail = await readBoundedFile(path, { maxBytes: maxTranscriptBytes, tail: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  signal.throwIfAborted();
  const lines = tail.bytes.toString('utf8').split('\n');
  if (tail.offset > 0) lines.shift();
  let limited = tail.offset > 0;
  const rounds: TranscriptRound[] = [];
  for (const [index, line] of lines.entries()) {
    const record = transcriptRecord(line);
    if (!record || record.sessionId !== sessionId || record.isMeta || record.isSidechain ||
        record.isCompactSummary || record.isVisibleInTranscriptOnly) continue;
    const message = object(record.message);
    if (!message || (message.role !== undefined && message.role !== record.type)) continue;
    if (record.type === 'user') {
      const prompt = userText(messageText(message.content));
      if (!prompt) continue;
      rounds.push({ prompt, replies: new Map() });
      if (rounds.length > conversationRoundLimit) {
        rounds.shift();
        limited = true;
      }
    } else if (record.type === 'assistant') {
      const reply = messageText(message.content);
      if (reply) rounds.at(-1)?.replies.set(eventIdentifier(message.id) ?? index, reply);
    }
  }
  if (!rounds.length) return;
  const redact = (text: string) => {
    const plain = text.replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' || char === '\t' ? char : '');
    const clean = redactCredentials(plain, { clippedStart: tail.offset > 0 }).replace(namedSecret, '$1[redacted]');
    if (clean.length <= maxExcerptCharacters) return clean;
    limited = true;
    return `${clean.slice(0, maxExcerptCharacters)}…`;
  };
  const result = rounds.map(({ prompt, replies }) => {
    const reply = redact([...replies.values()].join('\n\n'));
    return { prompt: redact(prompt), ...(reply && { reply }) };
  });
  return { rounds: result, limited };
}

function transcriptRecord(line: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(line));
  } catch (error) {
    // The byte window and live appends can end in a partial JSON line.
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
  }
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(part => {
    const block = object(part);
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
  }).join('\n').trim();
}
