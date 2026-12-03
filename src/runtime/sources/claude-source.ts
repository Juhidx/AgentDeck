import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { providerUsageTimestamp, validBearer } from '../../shared/validation';
import { localDirectory, object } from '../files';
import { providerResponseLimit } from '../http';
import { claudeHome, useClaudeKeychain } from '../paths';
import { readProviderJson } from '../quota-credentials';
import { promptContent, readTranscriptPrompt } from './transcript-prompt';

export async function readClaudeCredentials(profile: string, {
  platform = process.platform, home = homedir(), readKeychain = readDefaultKeychain, clock = Date.now,
} = {}): Promise<unknown> {
  if (useClaudeKeychain(profile, platform, home)) {
    const stored = await readKeychain();
    const oauth = object(object(stored)?.claudeAiOauth);
    const expiry = providerUsageTimestamp(oauth?.expiresAt);
    if (validBearer(oauth?.accessToken) && (!expiry || Date.parse(expiry) > clock() + 60_000)) return stored;
  }
  return readProviderJson(join(profile, '.credentials.json'));
}

async function readDefaultKeychain(): Promise<unknown> {
  const raw = await new Promise<string | undefined>(resolveOutput => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], {
      cwd: homedir(), encoding: 'utf8', timeout: 3000, maxBuffer: providerResponseLimit,
    }, (error, stdout) => resolveOutput(error ? undefined : stdout));
  });
  try {
    if (raw) return JSON.parse(raw);
  } catch {
    // An unsupported Keychain entry leaves the local status line available.
  }
}

export async function findClaudeTranscripts(ids: ReadonlySet<string>): Promise<Map<string, string>> {
  const projects = join(claudeHome(), 'projects');
  const remaining = new Set(ids);
  const matches = new Map<string, string>();
  for (const project of await localDirectory(projects)) {
    if (!project.isDirectory()) continue;
    const directory = join(projects, project.name);
    for (const entry of await localDirectory(directory).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = entry.name.slice(0, -6);
      if (remaining.delete(id)) matches.set(id, join(directory, entry.name));
    }
    if (remaining.size === 0) break;
  }
  return matches;
}

export function readClaudeTranscriptPrompt(path: string): Promise<string | undefined> {
  return readTranscriptPrompt(path, claudePrompt);
}

function claudePrompt(record: Record<string, unknown> | undefined): string | undefined {
  if (!record || record.isMeta || record.isSidechain) return;
  const message = object(record.message);
  if (record.type !== 'user' && message?.role !== 'user') return;
  return promptContent(message?.content ?? record.content, 'text');
}
