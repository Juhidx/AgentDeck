import { execFile } from 'node:child_process';
import { isAbsolute, win32 } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { object } from '../files';
import { isProcessId, processStatus } from '../processes';

export type DesktopRestartOutcome = 'reopen-requested' | 'instance-changed' | 'still-running' | 'reopen-failed' | 'unavailable';

interface RunningDesktop {
  pid: number;
  startedAt: string;
  path?: string;
}

export interface CodexDesktopSource {
  find(): Promise<RunningDesktop | undefined>;
  restart(instance: RunningDesktop): Promise<DesktopRestartOutcome>;
}

const exec = promisify(execFile);
const quitTimeoutMs = 8000;
const macBundleId = 'com.openai.codex';
const macSignature = `identifier "${macBundleId}" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"`;
const macProbe = `
ObjC.import('AppKit');
function run(argv) {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${macBundleId}');
  if (apps.count !== 1) return 'instance-changed';
  const app = apps.objectAtIndex(0);
  const pid = app.processIdentifier;
  const startedAt = String(Math.round(app.launchDate.timeIntervalSince1970 * 1000));
  const path = ObjC.unwrap(app.bundleURL.path);
  if (!argv.length) return JSON.stringify({ pid, startedAt, path });
  if (String(pid) !== argv[0] || startedAt !== argv[1] || path !== argv[2]) return 'instance-changed';
  return app.terminate ? 'closing' : 'still-running';
}
`;

const windowsProbe = String.raw`
$ErrorActionPreference = 'Stop'
$package = Get-AppxPackage -Name OpenAI.Codex | Where-Object {
  $_.PackageFamilyName -ceq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.Status -eq 'Ok'
} | Select-Object -First 1
if (-not $package) { return }
$manifest = Get-AppxPackageManifest -Package $package.PackageFullName
$app = $manifest.Package.Applications.Application | Where-Object { $_.Id -ceq 'App' }
if (-not $app.Executable) { return }

$folder = [IO.Path]::GetFullPath($package.InstallLocation).TrimEnd('\') + '\'
$executable = [IO.Path]::GetFullPath([IO.Path]::Combine($folder, $app.Executable))
if (-not $executable.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase)) { return }
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = [IO.Path]::GetFileNameWithoutExtension($executable)
$windows = @([Diagnostics.Process]::GetProcessesByName($name) | Where-Object {
  try {
    if ($_.SessionId -eq $session -and $_.MainWindowHandle -ne 0 -and
        [string]::Equals($_.MainModule.FileName, $executable, [StringComparison]::OrdinalIgnoreCase)) {
      $processInfo = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $_.Id)
      $owner = Invoke-CimMethod -InputObject $processInfo -MethodName GetOwnerSid
      $owner.ReturnValue -eq 0 -and $owner.Sid -ceq $userSid
    }
  } catch { $false }
})
if ($windows.Count -ne 1) { return }
$window = $windows[0]
$startedAt = [string]$window.StartTime.ToUniversalTime().Ticks
`;

export function createCodexDesktopSource(platform = process.platform): CodexDesktopSource | undefined {
  if (platform === 'win32') return new WindowsCodexDesktop();
  if (platform === 'darwin') return new MacCodexDesktop();
}

class WindowsCodexDesktop implements CodexDesktopSource {
  async find(): Promise<RunningDesktop | undefined> {
    return parseInstance(await this.run(windowsProbe + `
@{ pid = $window.Id; startedAt = $startedAt } | ConvertTo-Json -Compress
`));
  }

  async restart(instance: RunningDesktop): Promise<DesktopRestartOutcome> {
    if (!isProcessId(instance.pid) || !validStart(instance.startedAt)) return 'instance-changed';
    const outcome = await this.run(windowsProbe + `
if ($window.Id -ne ${instance.pid} -or $startedAt -cne '${instance.startedAt}') { 'instance-changed'; return }
if (-not $window.CloseMainWindow() -or -not $window.WaitForExit(${quitTimeoutMs})) { 'still-running'; return }
try {
  $target = 'shell:AppsFolder\\' + $package.PackageFamilyName + '!' + $app.Id
  Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList $target -WindowStyle Hidden
  'reopen-requested'
} catch { 'reopen-failed' }
`);
    if (outcome === undefined) return 'unavailable';
    if (outcome === 'reopen-requested' || outcome === 'still-running' || outcome === 'reopen-failed') return outcome;
    return 'instance-changed';
  }

  private run(script: string): Promise<string | undefined> {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !win32.isAbsolute(systemRoot)) return Promise.resolve(undefined);
    const systemFolder = process.arch === 'ia32' && process.env.PROCESSOR_ARCHITEW6432 ? 'Sysnative' : 'System32';
    const powershell = win32.join(systemRoot, systemFolder, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return command(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], 20_000);
  }
}

class MacCodexDesktop implements CodexDesktopSource {
  async find(): Promise<RunningDesktop | undefined> {
    const instance = parseInstance(await this.probe());
    if (instance?.path && await this.signed(instance.path)) return instance;
  }

  async restart(instance: RunningDesktop): Promise<DesktopRestartOutcome> {
    if (!instance.path || !(await this.signed(instance.path))) return 'unavailable';
    const result = await this.probe([String(instance.pid), instance.startedAt, instance.path]);
    if (result === 'instance-changed' || result === 'still-running') return result;
    if (result !== 'closing') return 'unavailable';
    for (let elapsed = 0; elapsed < quitTimeoutMs; elapsed += 250) {
      const status = processStatus(instance.pid);
      if (status === 'exited') {
        if (parseInstance(await this.probe())) return 'instance-changed';
        if (!(await this.signed(instance.path))) return 'reopen-failed';
        return (await command('/usr/bin/open', ['-a', instance.path])) !== undefined ? 'reopen-requested' : 'reopen-failed';
      }
      if (status !== 'running') return 'unavailable';
      await setTimeout(250);
    }
    return 'still-running';
  }

  private probe(args: string[] = []): Promise<string | undefined> {
    return command('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macProbe, '--', ...args]);
  }

  private async signed(path: string): Promise<boolean> {
    // eslint-disable-next-line no-control-regex -- Reject control characters in app paths before invoking codesign.
    return isAbsolute(path) && /\.app$/i.test(path) && !/[\x00-\x1f]/.test(path) &&
      (await command('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${macSignature}`, path], 8000)) !== undefined;
  }
}

async function command(path: string, args: string[], timeout = 5000): Promise<string | undefined> {
  try {
    const { stdout } = await exec(path, args, { timeout, maxBuffer: 8 * 1024, windowsHide: true });
    return stdout.trim();
  } catch {
    // Platform failures stay out of routine logs and never affect the credential swap.
  }
}

function parseInstance(output: string | undefined): RunningDesktop | undefined {
  if (!output || !output.startsWith('{')) return;
  try {
    const value = object(JSON.parse(output));
    if (!isProcessId(value?.pid) || !validStart(value?.startedAt)) return;
    return { pid: value.pid, startedAt: value.startedAt, ...(typeof value.path === 'string' && { path: value.path }) };
  } catch {
    // A changed or unavailable app does not supply a restart target.
  }
}

function validStart(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,20}$/.test(value);
}
