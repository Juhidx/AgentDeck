import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { eventIdentifier } from '../shared/events';
import { LiveSession } from '../shared/sessions';
import { object } from './files';
import { claudeHome, codexHome } from './paths';
import { listCodexRollouts, localDirectory } from './rollouts';

type TitleProvider = 'codex' | 'claude';
const maxTranscriptBytes = 512 * 1024;
const maxTitleCharacters = 80;

export function titleKey(row: Pick<LiveSession, 'provider' | 'sessionId'>): string {
  return `${row.provider}:${row.sessionId}`;
}

export function supportsTitle(row: LiveSession): row is LiveSession & { provider: TitleProvider } {
  return !row.parentSessionId && (row.provider === 'codex' || row.provider === 'claude') && eventIdentifier(row.sessionId) !== undefined;
}

export class SessionTitleReader {
  private readonly transcripts = new Map<string, { path: string; mtime: number; title: string | undefined }>();
  private readonly nextScan = new Map<TitleProvider, number>();

  constructor(private readonly maskEmails: boolean) {}

  async read(rows: LiveSession[]): Promise<Map<string, string>> {
    const candidates = rows.filter(supportsTitle);
    const titles = new Map<string, string>();
    for (const [provider, find] of [['codex', codexFiles], ['claude', claudeFiles]] as const) {
      const missing = candidates.filter(row => row.provider === provider && !this.transcripts.has(titleKey(row)));
      if (!missing.length || Date.now() < (this.nextScan.get(provider) ?? 0)) continue;
      this.nextScan.set(provider, Date.now() + 30_000);
      const matches = await find(new Set(missing.map(row => row.sessionId))).catch(() => new Map<string, string>());
      for (const [id, path] of matches) this.transcripts.set(`${provider}:${id}`, { path, mtime: -1, title: undefined });
    }
    for (const key of this.transcripts.keys()) {
      if (this.transcripts.size <= 200) break;
      this.transcripts.delete(key);
    }
    for (const row of candidates) {
      const key = titleKey(row);
      const transcript = this.transcripts.get(key);
      if (!transcript) continue;
      const info = await lstat(transcript.path).catch(() => undefined);
      if (!info?.isFile()) {
        this.transcripts.delete(key);
        continue;
      }
      if (transcript.mtime !== info.mtimeMs) {
        transcript.title = await readTitle(transcript.path, row.provider, this.maskEmails).catch(() => undefined);
        transcript.mtime = info.mtimeMs;
      }
      if (transcript.title) titles.set(key, transcript.title);
    }
    return titles;
  }
}

async function codexFiles(ids: Set<string>): Promise<Map<string, string>> {
  const matches = new Map<string, string>();
  for (const path of await listCodexRollouts(join(codexHome(), 'sessions'), 30)) {
    const id = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(basename(path))?.[1];
    if (id && ids.delete(id)) matches.set(id, path);
    if (ids.size === 0) break;
  }
  return matches;
}

async function claudeFiles(ids: Set<string>): Promise<Map<string, string>> {
  const projects = join(claudeHome(), 'projects');
  const matches = new Map<string, string>();
  for (const project of await localDirectory(projects)) {
    if (!project.isDirectory()) continue;
    const directory = join(projects, project.name);
    for (const entry of await localDirectory(directory).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = entry.name.slice(0, -6);
      if (ids.delete(id)) matches.set(id, join(directory, entry.name));
    }
    if (ids.size === 0) break;
  }
  return matches;
}

async function readTitle(path: string, provider: TitleProvider, maskEmails: boolean): Promise<string | undefined> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const buffer = Buffer.alloc(Math.min(info.size, maxTranscriptBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!line.includes('"user"') && !line.includes('"user_message"')) continue;
      try {
        const record = object(JSON.parse(line));
        const prompt = provider === 'codex' ? codexPrompt(record) : claudePrompt(record);
        const text = prompt && userText(prompt);
        if (text) return displayTitle(text, maskEmails);
      } catch {
        // A live writer can leave an incomplete JSON line at the end of the file.
      }
    }
  } finally {
    await file.close();
  }
}

function codexPrompt(record: Record<string, unknown> | undefined): string | undefined {
  const payload = object(record?.payload);
  if (record?.type === 'event_msg' && payload?.type === 'user_message' && typeof payload.message === 'string') return payload.message;
  if (record?.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
    return promptContent(payload.content, 'input_text');
  }
}

function claudePrompt(record: Record<string, unknown> | undefined): string | undefined {
  if (!record || record.isMeta || record.isSidechain) return;
  const message = object(record.message);
  if (record.type !== 'user' && message?.role !== 'user') return;
  return promptContent(message?.content ?? record.content, 'text');
}

function promptContent(content: unknown, textType: string): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const block = object(part);
      if (block?.type === textType && typeof block.text === 'string' && userText(block.text)) return block.text;
    }
  }
}

function userText(text: string): string | undefined {
  let prompt = text.trim();
  if (/^# AGENTS\.md\b/i.test(prompt)) {
    const instructions = /^# AGENTS\.md[^\n]*\n\s*<instructions>[\s\S]*?<\/instructions>/i.exec(prompt);
    if (!instructions) return;
    prompt = prompt.slice(instructions[0].length).trimStart();
  }
  const decorations = /^<(environment_context|user_instructions|system-reminder|ide_opened_file|ide_selection|permissions|collaboration_mode|local-command[-\w]*|command-name|command-message|task-notification)\b[^>]*>[\s\S]*?<\/\1>/i;
  for (let match = decorations.exec(prompt); match; match = decorations.exec(prompt)) prompt = prompt.slice(match[0].length).trimStart();
  if (/^<user_request>/i.test(prompt)) return /^<user_request>([\s\S]*?)<\/user_request>/i.exec(prompt)?.[1]?.trim();
  if (prompt && !prompt.startsWith('<')) return prompt;
}

function displayTitle(text: string, maskEmails: boolean): string {
  let title = text.replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, '[redacted]');
  title = title.replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{20,}|Bearer\s+[\w.-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|AIza[\w-]{30,}|AKIA[A-Z\d]{16}|xox[a-z]-[\w-]{12,})\b/gi, '[redacted]');
  if (maskEmails) title = title.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
  const characters = Array.from(title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim());
  return characters.length > maxTitleCharacters ? `${characters.slice(0, maxTitleCharacters - 1).join('')}…` : characters.join('');
}
