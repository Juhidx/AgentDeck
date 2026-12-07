import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { object, RuntimeError } from '../../files';
import { readHttpText } from '../../http';

const maxBannerBytes = 8192;
const maxResponseBytes = 2 * 1024 * 1024;
const serverArgs = ['web', '--json', '--no-open', '--host', '127.0.0.1', '--port', '0'];

export type KimiFileTool = 'Read' | 'Grep' | 'Glob' | 'Edit' | 'Write';

interface KimiFilePermissions {
  tools: readonly KimiFileTool[];
  approve(tool: KimiFileTool, path: string): Promise<boolean>;
}

/** Owns one loopback KAP server for one fresh, isolated consultation. */
export class KimiKap {
  async consult(executable: string, prefix: string[], workspace: string, env: NodeJS.ProcessEnv,
    profile: string, prompt: string, files: KimiFilePermissions): Promise<string> {
    const child = spawn(executable, [...prefix, ...serverArgs],
      { cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new AbortController();
    const stopped = once(child, 'close').catch(() => undefined).finally(() => exited.abort());
    const startupTimer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try {
      const { origin, token } = await readBanner(child.stdout);
      clearTimeout(startupTimer);
      child.stdout.resume();
      const request = (path: string, body?: object) => requestKap(origin, token, path, exited.signal, body);
      // Confirm all file tools require approval before the server sees the prompt.
      const config = await request('/api/v1/config');
      const rules = object(config?.permission)?.rules;
      const asked = Array.isArray(rules) ? rules.map(object) : [];
      if (asked.length !== files.tools.length || files.tools.some(tool =>
        !asked.some(rule => rule?.decision === 'ask' && rule.pattern === tool))) {
        throw new RuntimeError('Kimi did not load the required Relay file permissions.');
      }
      const session = await request('/api/v1/sessions', {
        workspace_root: workspace, environment_id: 'local', environment_cwd: workspace,
        agent_config: { profile, permission_mode: 'manual' },
      });
      if (typeof session?.id !== 'string' || !/^session_[a-f0-9-]{36}$/.test(session.id)) {
        throw new RuntimeError('Kimi did not create an isolated Relay session.');
      }
      if (typeof session.environment_cwd !== 'string' || !isAbsolute(session.environment_cwd) ||
          relative(workspace, session.environment_cwd) !== '') {
        throw new RuntimeError('Kimi did not bind the Relay session to its private working directory.');
      }
      const path = `/api/v1/sessions/${session.id}`;
      const submitted = await request(`${path}/prompts`, { content: [{ type: 'text', text: prompt }] });
      if (submitted?.status === 'blocked' || submitted?.status === 'failed') {
        throw new RuntimeError('Kimi did not start the Relay turn.');
      }
      const approved = new Set<string>();
      for (;;) {
        const history = await request(`${path}/agents/main/turns`);
        if (!Array.isArray(history?.turns)) throw new RuntimeError('Kimi returned invalid turn history.');
        const turns = history.turns.map(object);
        const turn = turns.find(item => item?.status === 'ended');
        if (turn) return completedText(turn);
        if (turns.some(item => item?.status !== 'running')) {
          throw new RuntimeError('Kimi returned an unsupported Relay turn status.');
        }
        const items = turns.flatMap(item => Array.isArray(item?.items) ? item.items.map(object) : []);
        for (const call of items) {
          if (typeof call?.stage !== 'string' || !call.stage.startsWith('awaiting_')) continue;
          if (call.stage !== 'awaiting_approval') {
            throw new RuntimeError('Kimi requested an unsupported Relay interaction.');
          }
          const display = object(call.display);
          const id = call.interaction_id;
          if (typeof id === 'string' && approved.has(id)) continue;
          const tool = files.tools.find(name => name === call.name);
          if (call.type !== 'tool_call' || !tool || display?.kind !== 'file_io' ||
              display.operation !== tool.toLowerCase() || typeof display.path !== 'string' ||
              typeof id !== 'string' || !/^approval_[a-f0-9-]{36}$/.test(id) || !await files.approve(tool, display.path)) {
            throw new RuntimeError('Kimi requested approval for an operation outside the assigned Relay permissions.');
          }
          // Omit scope so this approval cannot apply to another operation.
          const response = await request(`${path}/interactions/${id}`, { kind: 'approval', decision: 'approved' });
          if (response?.outcome !== 'approved') throw new RuntimeError('Kimi did not approve the scoped file operation.');
          approved.add(id);
        }
        await delay(350, undefined, { signal: exited.signal });
      }
    } finally {
      clearTimeout(startupTimer);
      child.stdout.resume();
      child.kill();
      const stopTimer = setTimeout(() => child.kill('SIGKILL'), 2500);
      try {
        await stopped;
      } finally {
        clearTimeout(stopTimer);
      }
    }
  }
}

async function readBanner(stdout: Readable): Promise<{ origin: string; token: string }> {
  let banner = Buffer.alloc(0);
  for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    const newline = bytes.indexOf(10);
    const firstLine = newline === -1 ? bytes : bytes.subarray(0, newline);
    if (banner.length + firstLine.length > maxBannerBytes) break;
    banner = Buffer.concat([banner, firstLine]);
    if (newline === -1) continue;
    const config = object(JSON.parse(banner.toString('utf8')));
    const { origin, token, kimi_agent_protocol_version: version } = config ?? {};
    if (typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) &&
        typeof token === 'string' && /^[A-Za-z0-9._~-]{16,512}$/.test(token) && version === '1.0.0') {
      // Check the port range without following redirects or using the
      // separately supplied WebSocket URL.
      if (new URL(origin).origin === origin) return { origin, token };
    }
    break;
  }
  throw new RuntimeError('Kimi did not start a supported authenticated loopback server.');
}

async function requestKap(origin: string, token: string, path: string, stopped: AbortSignal, body?: object) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.any([stopped, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new RuntimeError('The local Kimi server refused a Relay request.');
  }
  const text = await readHttpText(response, maxResponseBytes);
  if (text === undefined) throw new RuntimeError('Kimi returned no usable Relay response body.');
  const envelope = object(JSON.parse(text));
  if (envelope?.code !== 0) throw new RuntimeError('The local Kimi server could not complete a Relay request.');
  return object(envelope.data);
}

function completedText(turn: Record<string, unknown>): string {
  if (turn.outcome !== 'completed' || !Array.isArray(turn.items)) {
    throw new RuntimeError('Kimi did not complete the Relay consultation.');
  }
  const answer = turn.items.map(object).filter(item => item?.type === 'assistant_message')
    .map(item => item?.text).filter((text): text is string => typeof text === 'string' && !!text.trim()).join('\n');
  if (!answer) throw new RuntimeError('Kimi did not return a usable Relay answer.');
  return answer;
}
