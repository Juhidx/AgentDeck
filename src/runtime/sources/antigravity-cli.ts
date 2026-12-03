import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { sanitizedChildEnv } from '../child-environment';
import { findExecutable, pathDirectories } from '../executables';

const usageArguments = ['-p', '/usage', '--output-format', 'json'];
export const antigravityCliTimeoutMs = 8000;

export function agyUsageInvocation(binary: string, platform = process.platform, systemRoot = process.env.SystemRoot) {
  const absolute = platform === 'win32' ? win32.isAbsolute(binary) : isAbsolute(binary);
  if (!absolute || /[\r\n\0]/.test(binary)) return;
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(binary)) return { file: binary, args: usageArguments.slice() };
  if (!/^[a-z]:\\/i.test(binary) || /[&|<>^()%!"`]/.test(binary)) return;
  const shell = systemRoot && /^[a-z]:\\/i.test(systemRoot) ? win32.join(systemRoot, 'System32', 'cmd.exe') : 'cmd.exe';
  return {
    file: shell, args: ['/d', '/s', '/c', `""${binary}" ${usageArguments.join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

export class AntigravityCliQuotaSource {
  async findBinary(): Promise<string | undefined> {
    const windows = process.platform === 'win32';
    const home = homedir();
    const paths = pathDirectories();
    if (windows) {
      paths.push(join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'Antigravity', 'bin'));
    } else {
      paths.push(join(home, '.local', 'bin'), '/Applications/Antigravity.app/Contents/Resources/app/bin');
    }
    return findExecutable(paths, windows ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'], path => !!agyUsageInvocation(path));
  }

  async readUsage(binary: string): Promise<unknown> {
    const invocation = agyUsageInvocation(binary);
    if (!invocation) return;
    const stdout = await new Promise<string | undefined>(resolve => {
      const child = execFile(invocation.file, invocation.args, {
        cwd: homedir(), env: sanitizedChildEnv(), encoding: 'utf8', windowsHide: true,
        timeout: antigravityCliTimeoutMs, maxBuffer: 512 * 1024,
        ...(invocation.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
      }, (error, output) => resolve(error ? undefined : output));
      child.stdin?.end();
    });
    if (!stdout) return;
    return JSON.parse(stdout);
  }
}
