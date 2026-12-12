import { eventIdentifier } from '../../shared/events';
import { errorCode, object, readBoundedFile } from '../files';
import { redactCredentials } from '../private-text';
import { userText } from '../sources/transcript-prompt';
import { ClaudeSessionSource, claudeTranscriptRecord } from './claude-session-source';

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
  constructor(private readonly source: Pick<ClaudeSessionSource, 'files'> = new ClaudeSessionSource()) {}

  async read(sessionKey: string, signal: AbortSignal): Promise<ConversationExcerpt | undefined> {
    for await (const { id, path } of this.source.files(sessionKey, signal)) {
      const excerpt = await readExcerpt(path, id, signal);
      if (excerpt) return excerpt;
    }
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
    const record = claudeTranscriptRecord(line);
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

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(part => {
    const block = object(part);
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
  }).join('\n').trim();
}
