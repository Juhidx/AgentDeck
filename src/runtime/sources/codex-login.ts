import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { sanitizedChildEnv } from '../child-environment';
import { RuntimeError } from '../files';

const loginTimeoutMs = 10 * 60_000;

export class CodexBrowserLogin {
  async run(profile: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const binary = await findCodexBinary();
    if (signal?.aborted) return false;
    if (!binary) throw new RuntimeError('Install the Codex CLI and make it available on PATH to sign in.');

    return new Promise((resolve, reject) => {
      const child = spawn(binary, ['login'], {
        cwd: profile, env: isolatedLoginEnvironment(profile), stdio: 'ignore', windowsHide: true,
      });
      let failedToStart = false;
      let timedOut = false;
      const stop = () => { child.kill('SIGKILL'); };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, loginTimeoutMs);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      child.once('error', () => { failedToStart = true; });
      child.once('close', code => {
        // Wait for Codex to release its files before reading or deleting the temporary profile.
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        if (signal?.aborted) resolve(false);
        else if (timedOut) reject(new RuntimeError('Codex browser sign-in timed out. Start it again to retry.'));
        else if (failedToStart) reject(new RuntimeError('AgentDeck could not start the installed Codex CLI.'));
        else if (code !== 0) reject(new RuntimeError('Codex browser sign-in did not finish. Close any other Codex sign-in and try again.'));
        else resolve(true);
      });
    });
  }
}

function isolatedLoginEnvironment(profile: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(sanitizedChildEnv()).filter(([name]) =>
    !/^(?:CODEX_|OPENAI_|CHATGPT_|RUST_LOG$|RUST_BACKTRACE$)/i.test(name)));
  return { ...env, CODEX_HOME: profile };
}

async function findCodexBinary(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const name = windows ? 'codex.exe' : 'codex';
  const directories = (process.env.PATH ?? '').split(delimiter)
    .map(directory => windows ? directory.trim().replace(/^"(.*)"$/, '$1') : directory)
    .filter(directory => isAbsolute(directory));
  if (windows) {
    directories.push(join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin'));
  } else {
    directories.push(join(homedir(), '.local', 'bin'));
  }
  for (const directory of new Set(directories)) {
    const direct = await executable(join(directory, name));
    if (direct && basename(direct) === name) return direct;
    // npm points at a JavaScript launcher. Run its native binary directly so cancelling
    // also stops the OAuth callback server, including on Windows.
    const launcher = windows ? await executable(join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')) : direct;
    if (launcher && basename(launcher).toLowerCase() === 'codex.js') {
      const native = await npmCodexBinary(launcher, name);
      if (native) return native;
    }
    if (direct && basename(direct).toLowerCase() !== 'codex.js') return direct;
  }
}

async function executable(path: string): Promise<string | undefined> {
  try {
    const target = await realpath(path);
    if (!(await stat(target)).isFile()) return;
    if (process.platform !== 'win32') await access(target, constants.X_OK);
    return target;
  } catch {
    // Check the next installed candidate.
  }
}

async function npmCodexBinary(launcher: string, name: string): Promise<string | undefined> {
  const { platform, arch } = process;
  if (arch !== 'x64' && arch !== 'arm64') return;
  const os = { win32: 'pc-windows-msvc', darwin: 'apple-darwin', linux: 'unknown-linux-musl' }[platform as string];
  if (!os) return;
  const target = `${arch === 'x64' ? 'x86_64' : 'aarch64'}-${os}`;
  const roots = [dirname(dirname(launcher))];
  try {
    const metadata = createRequire(launcher).resolve(`@openai/codex-${platform}-${arch}/package.json`);
    roots.unshift(dirname(metadata));
  } catch {
    // Older npm releases bundle vendor binaries in the main package.
  }
  for (const root of roots) {
    for (const directory of ['bin', 'codex']) {
      const native = await executable(join(root, 'vendor', target, directory, name));
      if (native) return native;
    }
  }
}
