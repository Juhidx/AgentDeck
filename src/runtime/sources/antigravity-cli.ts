import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import { sanitizedChildEnv } from '../child-environment';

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
    const paths = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
    if (windows) {
      paths.push(join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'Antigravity', 'bin'));
    } else {
      paths.push(join(home, '.local', 'bin'), '/Applications/Antigravity.app/Contents/Resources/app/bin');
    }
    for (const directory of new Set(paths)) {
      for (const name of windows ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy']) {
        const path = join(directory, name);
        if (!agyUsageInvocation(path)) continue;
        try {
          if (!(await stat(path)).isFile()) continue;
          if (!windows) await access(path, constants.X_OK);
          return path;
        } catch {
          // Check the next installed candidate.
        }
      }
    }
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
