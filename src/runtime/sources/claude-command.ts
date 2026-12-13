import { homedir } from 'node:os';
import { join } from 'node:path';
import { executablePath, findExecutable, pathDirectories, resolveConfiguredExecutable } from '../executables';
import { installedRuntime } from '../install';

export async function resolveClaudeCommand(): Promise<{ executable: string; args: string[] } | undefined> {
  const directories = pathDirectories();
  const packages = directories.map(directory => join(directory, 'node_modules', '@anthropic-ai', 'claude-code'));
  const native = await resolveConfiguredExecutable('CLAUDE_BIN', 'Claude', () => findClaudeBinary(directories, packages));
  if (native) return { executable: native, args: [] };
  if (process.platform !== 'win32') return;

  // The global npm install can ship JavaScript instead of a native binary.
  const script = await findExecutable(packages, ['cli.js']);
  if (!script) return;
  const node = process.versions.electron ? (await installedRuntime())?.node ?? await findExecutable(directories, ['node.exe']) :
    await executablePath(process.execPath, true);
  if (node) return { executable: node, args: [script] };
}

async function findClaudeBinary(directories: readonly string[], packages: readonly string[]): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const name = windows ? 'claude.exe' : 'claude';
  const native = await findExecutable(directories, [name]);
  if (native) return native;
  if (windows) {
    const npm = await findExecutable(packages.map(directory => join(directory, 'bin')), [name]);
    if (npm) return npm;
  }
  return findExecutable([join(homedir(), '.local', 'bin')], [name]);
}
