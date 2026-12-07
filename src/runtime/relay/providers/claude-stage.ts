import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import type { RelayModelOverrides } from '../../../shared/relay';
import { recursiveCleanup } from '../../artifact-cleanup';
import { sanitizedChildEnv } from '../../child-environment';
import { executablePath } from '../../executables';
import { errorCode, RuntimeError } from '../../files';
import { installedRuntime, launcherPath } from '../../install';
import { relayRunParts } from '../../relay-metadata';
import { findCodexBinary } from '../../sources/codex-login';
import { readOwnedRun } from '../run-record';
import { StagedRelayWorkspaces } from '../staged-workspaces';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from '../workspace-paths';
import { readRelayOverrides } from './adapter';
import { resolveRelayBinary } from './executable';

const sandboxDirectory = 'claude-sandbox';
export const claudeEfforts = ['low', 'medium', 'high', 'max'] as const;

export async function claudeStageSandbox(): Promise<string | undefined> {
  const executable = await resolveRelayBinary('CODEX_BIN', findCodexBinary).catch(() => undefined);
  if (!executable) return;
  return new Promise(resolve => {
    execFile(executable, ['sandbox', '--help'], { env: sanitizedChildEnv(), timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 },
      (error, output) => resolve(!error && output.includes('Windows restricted token sandbox') ? executable : undefined));
  });
}

export async function prepareClaudeStage(claude: { executable: string; args: string[] }, sandbox: string,
  workingDirectory: string, { model, reasoningEffort }: RelayModelOverrides) {
  const runtime = await installedRuntime();
  if (!runtime) throw new RuntimeError('Install the companion runtime before starting Claude staged writes.');
  const workspace = await canonicalDirectory(workingDirectory);
  const launcher = await realpath(launcherPath());
  return { executable: runtime.node, args: [launcher, 'relay-claude-worker', sandbox, claude.executable,
    claude.args[0] ?? '', workspace, model ?? '', reasoningEffort ?? ''] };
}

export async function runClaudeStagedWorker(args: string[]): Promise<void> {
  const [sandbox, claude, script, workingDirectory, model, effort] = args;
  const jobId = relayJobIdentifier(process.env.AGENTDECK_RELAY_JOB_ID);
  if (process.platform !== 'win32' || args.length !== 6 || !sandbox || !claude || !workingDirectory || !jobId ||
      ![sandbox, script || claude].every(absoluteLocalPath) || !await executablePath(sandbox) || !await executablePath(script || claude)) {
    throw new RuntimeError('Invalid Claude staged worker invocation.');
  }
  const overrides = readRelayOverrides(model || undefined, effort || undefined, claudeEfforts);
  const workspace = await canonicalDirectory(workingDirectory);
  const run = await jobDirectory(workspace, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(run, jobId, 'claude');
  const stageId = relayJobIdentifier(record.stage_id);
  if (!stageId || record.worker_launch !== 'starting' || (record.status !== 'queued' && record.status !== 'running')) {
    throw new RuntimeError('Claude Relay requires an active owned stage.');
  }
  const stage = await new StagedRelayWorkspaces().workerScope(workspace, stageId, jobId);
  if (relative(stage.directory, await canonicalDirectory(process.cwd())) !== '') {
    throw new RuntimeError('Claude Relay did not start in the linked stage.');
  }

  const privateHome = join(run, sandboxDirectory);
  await mkdir(privateHome, { mode: 0o700 });
  const settings = join(privateHome, 'claude-settings.json');
  await writeFile(settings, JSON.stringify({ disableAllHooks: true, permissions: {
    allow: stage.paths.map(path => `Edit(${claudeAbsolutePattern(join(stage.directory, path))})`),
    deny: ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'mcp__*'],
  } }), { flag: 'wx', mode: 0o600 });
  const child = spawn(sandbox, claudeSandboxArguments(stage.directory, script ? process.execPath : claude,
    [...(script ? [script] : []), ...claudeStageArguments(settings, overrides)]), {
    cwd: stage.directory, env: sandboxEnvironment(privateHome), stdio: 'inherit', windowsHide: true,
  });
  const exit = await new Promise<number | null>((resolve, reject) => child.once('error', reject).once('close', resolve));
  if (exit !== 0) throw new RuntimeError('Claude Relay or its Windows sandbox did not complete successfully.');
}

function claudeAbsolutePattern(path: string) {
  return path.replace(/[\\[\]]/g, character => character === '\\' ? '/' : `\\${character}`)
    .replace(/^([a-z]):/i, (_, drive: string) => `//${drive.toLowerCase()}`);
}

export function claudeSandboxArguments(directory: string, executable: string, args: string[]): string[] {
  const project = JSON.stringify(directory).replaceAll('\u007f', '\\u007F');
  const configuration = [
    'windows.sandbox="unelevated"', 'sandbox_mode="workspace-write"', 'project_root_markers=[]',
    `projects={ ${project} = { trust_level = "untrusted" } }`, 'sandbox_workspace_write.writable_roots=[]',
    'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true',
    'sandbox_workspace_write.network_access=true',
  ];
  return ['sandbox', ...configuration.flatMap(value => ['-c', value]), '--', executable, ...args];
}

function claudeStageArguments(settings: string, { model, reasoningEffort }: RelayModelOverrides): string[] {
  const args = ['-p', '--output-format', 'json', '--safe-mode', '--restricted', '--setting-sources', '', '--settings', settings,
    '--no-session-persistence', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', 'Read,Edit,Write', '--disallowedTools', 'mcp__*'];
  if (model) args.push('--model', model);
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  return args;
}

function sandboxEnvironment(home: string): NodeJS.ProcessEnv {
  const variables = /^(?:PATH|SystemRoot|ComSpec|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => variables.test(name)));
  return { ...env, CODEX_HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

export async function cleanupClaudeStageSandbox(run: string) {
  const path = join(run, sandboxDirectory);
  try {
    if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== '') {
      throw new RuntimeError('Claude Relay sandbox cleanup requires an owned directory.');
    }
    await rm(path, recursiveCleanup);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}
