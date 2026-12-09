import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { errorCode } from '../files';

type DesktopCommandRunner = (executable: string, args: string[]) => Promise<unknown>;

export interface DesktopSender {
  send(title: string, body: string, sound: boolean): Promise<boolean>;
}

export class WindowsDesktopSender implements DesktopSender {
  constructor(
    private readonly run: DesktopCommandRunner,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  async send(title: string, body: string, sound: boolean): Promise<boolean> {
    const root = this.environment.SystemRoot;
    if (!root || !win32.isAbsolute(root)) return false;
    const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await this.run(executable, windowsToastArgs(title, body, sound));
    return true;
  }
}

export class MacDesktopSender implements DesktopSender {
  constructor(private readonly run: DesktopCommandRunner) {}

  async send(title: string, body: string, sound: boolean): Promise<boolean> {
    const script = `on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)${sound ? ' sound name "Glass"' : ''}\nend run`;
    await this.run('/usr/bin/osascript', ['-e', script, '--', title, body]);
    return true;
  }
}

export class LinuxDesktopSender implements DesktopSender {
  constructor(private readonly run: DesktopCommandRunner) {}

  async send(title: string, body: string, sound: boolean): Promise<boolean> {
    const hint = sound ? 'string:sound-name:message-new-instant' : 'bool:suppress-sound:true';
    const args = ['--app-name=AgentDeck', '--hint', hint, '--', title, body];
    try {
      await this.run('notify-send', args);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      await this.run('/usr/bin/notify-send', args);
    }
    return true;
  }
}

const runCommand = promisify(execFile);
const runDesktopCommand: DesktopCommandRunner = (executable, args) =>
  runCommand(executable, args, { windowsHide: true, timeout: 8000 });

const desktopSenders: Partial<Record<NodeJS.Platform, DesktopSender>> = {
  win32: new WindowsDesktopSender(runDesktopCommand, process.env),
  darwin: new MacDesktopSender(runDesktopCommand),
  linux: new LinuxDesktopSender(runDesktopCommand),
};

export const systemDesktopSender = desktopSenders[process.platform];

function windowsToastArgs(title: string, body: string, sound: boolean): string[] {
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual>${sound ? '' : '<audio silent="true"/>'}</toast>`;
  const encodedXml = Buffer.from(xml, 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]',
    '$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType=WindowsRuntime]',
    '$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()',
    `$xml.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedXml}')))`,
    '$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml)',
    // This is the Start-menu shortcut ID of the stock Windows PowerShell notification sender.
    "$sender = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($sender).Show($toast)',
  ].join('\n');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function escapeXml(value: string): string {
  return value.replace(/[\p{Cc}\uFFFE\uFFFF]/gu, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
