import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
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
  const remaining = new Set(ids);
  const matches = new Map<string, string>();
  for await (const path of claudeTranscriptPaths(claudeHome())) {
    const id = basename(path, '.jsonl');
    if (remaining.delete(id)) matches.set(id, path);
    if (remaining.size === 0) break;
  }
  return matches;
}

export async function* claudeTranscriptPaths(profile: string, includeSubagents = false): AsyncIterable<string> {
  const projects = join(profile, 'projects');
  for (const project of await localDirectory(projects)) {
    if (!project.isDirectory()) continue;
    const directory = join(projects, project.name);
    const listing = localDirectory(directory);
    for (const entry of await (includeSubagents ? listing : listing.catch(() => []))) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) yield join(directory, entry.name);
      if (!includeSubagents || !entry.isDirectory()) continue;
      const sessionDirectory = join(directory, entry.name);
      const subagents = (await localDirectory(sessionDirectory)).find(child => child.name === 'subagents' && child.isDirectory());
      if (!subagents) continue;
      const subagentDirectory = join(sessionDirectory, subagents.name);
      for (const transcript of await localDirectory(subagentDirectory)) {
        if (transcript.isFile() && transcript.name.endsWith('.jsonl')) yield join(subagentDirectory, transcript.name);
        if (transcript.name === 'workflows' && transcript.isDirectory()) {
          yield* workflowTranscripts(join(subagentDirectory, transcript.name));
        }
      }
    }
  }
}

const workflowDirectory = /^wf_[\da-z_-]{1,120}$/i;
const workflowAgentFile = /^agent-[\da-z_-]{1,120}\.jsonl$/i;

async function* workflowTranscripts(directory: string): AsyncIterable<string> {
  for (const run of await localDirectory(directory)) {
    if (!run.isDirectory() || !workflowDirectory.test(run.name)) continue;
    const runDirectory = join(directory, run.name);
    for (const agent of await localDirectory(runDirectory)) {
      if (agent.isFile() && workflowAgentFile.test(agent.name)) yield join(runDirectory, agent.name);
    }
  }
}

export function claudeWorkflowSource(relativePath: string) {
  const [projects, , session, subagents, workflows, run, agent, ...extra] = relativePath.split(/[\\/]/);
  if (projects !== 'projects' || !session || subagents !== 'subagents' || workflows !== 'workflows' ||
      !run || !workflowDirectory.test(run) || !agent || !workflowAgentFile.test(agent) || extra.length) return;
  return { session, run, agent };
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
