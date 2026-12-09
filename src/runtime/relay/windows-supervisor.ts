import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { sanitizedChildEnv } from '../child-environment';
import { executablePath } from '../executables';
import { errorCodeSuffix, hash, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome, runtimeDistributionDirectory } from '../paths';

const compile = promisify(execFile);
const sourceFile = 'windows-job-supervisor.cs';
const maxExecutableBytes = 1024 * 1024;
const compilerArguments = ['/nologo', '/target:exe', '/optimize+', '/platform:anycpu'];
const buildStageName = /^\.supervisor-build-[a-zA-Z0-9]{6}$/;

/** Builds the native Job Object supervisor lazily and shares it across workspaces. */
export class WindowsJobSupervisor {
  constructor(
    private readonly home = agentDeckHome(),
    private readonly source = join(runtimeDistributionDirectory, 'relay', 'native', sourceFile),
  ) {}

  async prepare(): Promise<string> {
    if (process.platform !== 'win32') {
      throw new RuntimeError('The Windows Job Object supervisor is available only on Windows.');
    }
    const { bytes } = await readBoundedFile(this.source, { maxBytes: 128 * 1024, whole: true, stable: true });
    const build = hash(Buffer.concat([Buffer.from(compilerArguments.join('\n') + '\n'), bytes]));
    const directory = join(this.home, 'bin');
    const binary = join(directory, `windows-job-supervisor-${build}.exe`);
    const checksum = `${binary}.sha256`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new RuntimeError('The AgentDeck supervisor cache must be a local directory.');
    return withFileLock(`${binary}.lock`, async () => {
      await sweepStaleArtifacts(directory, buildStageName, 'directory').catch(() => undefined);
      if (await verifiedCacheEntry(binary, checksum)) return binary;
      const compiler = await findCompiler();
      if (!compiler) throw new RuntimeError('The .NET Framework C# compiler is required for Windows Relay supervision.');
      const stage = await mkdtemp(join(directory, '.supervisor-build-'));
      try {
        const source = join(stage, sourceFile);
        const output = join(stage, 'supervisor.exe');
        await writeFile(source, bytes, { flag: 'wx', mode: 0o600 });
        await compile(compiler, [...compilerArguments, `/out:${output}`, source], {
          cwd: stage, env: sanitizedChildEnv(), windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024,
        }).catch((error: unknown) => {
          throw new RuntimeError(`Could not compile the Windows Job Object supervisor${errorCodeSuffix(error)}.`);
        });
        const executable = await readExecutable(output);
        await writeAtomically(binary, executable);
        await writeAtomically(checksum, hash(executable) + '\n');
        return binary;
      } finally {
        await rm(stage, recursiveCleanup).catch(() => undefined);
      }
    }, { waitMs: 35_000, verifyOwnerIdentity: true });
  }
}

async function findCompiler(): Promise<string | undefined> {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  if (!isAbsolute(windows) || parse(windows).root.length <= 1) return;
  for (const framework of ['Framework64', 'Framework']) {
    const path = await executablePath(join(windows, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe'));
    if (path) return path;
  }
}

async function readExecutable(path: string): Promise<Buffer> {
  const { bytes } = await readBoundedFile(path, { maxBytes: maxExecutableBytes, whole: true, stable: true });
  if (bytes.length <= 64 || bytes.toString('ascii', 0, 2) !== 'MZ') {
    throw new RuntimeError('The Windows Job Object supervisor build did not produce an executable.');
  }
  return bytes;
}

async function verifiedCacheEntry(path: string, checksum: string): Promise<boolean> {
  try {
    const { bytes } = await readBoundedFile(checksum, { maxBytes: 65, whole: true, stable: true });
    return bytes.toString('ascii') === hash(await readExecutable(path)) + '\n';
  } catch {
    return false;
  }
}
