import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
  return !row.parentSessionId && (row.provider === 'codex' || row.provider === 'claude') && /^[a-z0-9_-]{1,200}$/i.test(row.sessionId);
}

export async function readSessionTitles(rows: LiveSession[], maskEmails: boolean): Promise<Map<string, string>> {
  const candidates = rows.filter(supportsTitle);
  const codexIds = new Set(candidates.filter(row => row.provider === 'codex').map(row => row.sessionId));
  const claudeIds = new Set(candidates.filter(row => row.provider === 'claude').map(row => row.sessionId));
  const [codex, claude] = await Promise.all([
    codexIds.size > 0 ? codexFiles(codexIds).catch(() => new Map<string, string>()) : new Map<string, string>(),
    claudeIds.size > 0 ? claudeFiles(claudeIds).catch(() => new Map<string, string>()) : new Map<string, string>(),
  ]);
  const titles = new Map<string, string>();
  for (const row of candidates) {
    const file = (row.provider === 'codex' ? codex : claude).get(row.sessionId);
    if (!file) continue;
    const title = await readTitle(file, row.provider, maskEmails).catch(() => undefined);
    if (title) titles.set(titleKey(row), title);
  }
  return titles;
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
  if (!(await lstat(path)).isFile()) return;
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const buffer = Buffer.alloc(Math.min(info.size, maxTranscriptBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!(provider === 'codex' ? line.includes('"user_message"') : line.includes('"user"'))) continue;
      try {
        const record = object(JSON.parse(line));
        const prompt = provider === 'codex' ? codexPrompt(record) : claudePrompt(record);
        if (!prompt || !isUserText(prompt)) continue;
        return displayTitle(prompt, maskEmails);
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
}

function claudePrompt(record: Record<string, unknown> | undefined): string | undefined {
  if (!record || record.isMeta || record.isSidechain) return;
  const message = object(record.message);
  if (record.type !== 'user' && message?.role !== 'user') return;
  const content = message?.content ?? record.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const block = object(part);
      if (block?.type === 'text' && typeof block.text === 'string' && isUserText(block.text)) return block.text;
    }
  }
}

function isUserText(text: string): boolean {
  const normalized = text.trim();
  return normalized.length > 0 && !/^(?:<(?:environment_context|user_instructions|system-reminder|local-command[-\w]*|command-name|command-message|task-notification)\b|# AGENTS\.md instructions\b)/i.test(normalized);
}

function displayTitle(text: string, maskEmails: boolean): string {
  let title = text.replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{20,}|Bearer\s+[\w.-]{12,})\b/gi, '[redacted]');
  if (maskEmails) title = title.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
  const characters = Array.from(title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim());
  return characters.length > maxTitleCharacters ? `${characters.slice(0, maxTitleCharacters - 1).join('')}…` : characters.join('');
}
