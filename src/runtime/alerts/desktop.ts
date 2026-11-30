import { execFile, spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { alertText, AlertRecord } from '../../shared/alerts';
import { agentDeckHome } from '../paths';
import { claimAlert, finishAlert } from './router';

interface DesktopCommand {
  executable: string;
  args: string[];
}

export function queueDesktopAlert(id: string, home = agentDeckHome()): void {
  const child = spawn(process.execPath, [join(__dirname, '..', 'cli.js'), 'deliver-alert', id], {
    detached: true, stdio: 'ignore', windowsHide: true, cwd: home, env: { ...process.env, AGENTDECK_HOME: home },
  });
  child.once('error', () => { void finishAlert(id, 'failed', home).catch(() => undefined); });
  child.unref();
}

export async function deliverDesktopAlert(id: string, home = agentDeckHome()): Promise<void> {
  const claimed = await claimAlert(id, home);
  if (!claimed) return;
  let delivery: 'sent' | 'failed' = 'failed';
  try {
    const command = desktopCommand(claimed.alert, claimed.sound);
    if (command) {
      await promisify(execFile)(command.executable, command.args, { windowsHide: true, timeout: 8000 });
      delivery = 'sent';
    }
  } catch {
    // Desktop services can be missing, disabled, or unavailable in the current session.
  }
  await finishAlert(id, delivery, home);
}

export function desktopCommand(alert: AlertRecord, sound: boolean, platform = process.platform): DesktopCommand | undefined {
  const { title, body } = alertText(alert.event);
  switch (platform) {
    case 'win32': return windowsToast(title, body, sound);
    case 'darwin': {
      const command = `on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)${sound ? ' sound name "Glass"' : ''}\nend run`;
      return { executable: '/usr/bin/osascript', args: ['-e', command, title, body] };
    }
    case 'linux': {
      const hint = sound ? 'string:sound-name:message-new-instant' : 'bool:suppress-sound:true';
      return { executable: '/usr/bin/notify-send', args: ['--app-name=AgentDeck', '--hint', hint, title, body] };
    }
    default: return undefined;
  }
}

function windowsToast(title: string, body: string, sound: boolean): DesktopCommand | undefined {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return;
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
  return {
    executable: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  };
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
