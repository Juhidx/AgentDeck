import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { alertText, AlertRecord } from '../../shared/alerts';
import { runtimeChildEnv } from '../child-environment';
import { errorCode } from '../files';
import { installedRuntime, launcherPath } from '../install';
import { agentDeckHome } from '../paths';
import { claimAlert, finishAlert } from './router';

interface DesktopCommand {
  executable: string;
  args: string[];
}

export async function queueDesktopAlert(id: string, home = agentDeckHome()): Promise<void> {
  try {
    const runtime = await installedRuntime(home);
    if (runtime) {
      const launcher = launcherPath(home);
      await access(launcher);
      const child = spawn(runtime.node, [launcher, 'deliver-alert', id], {
        detached: true, stdio: 'ignore', windowsHide: true, cwd: tmpdir(), env: runtimeChildEnv(home),
      });
      await once(child, 'spawn');
      child.unref();
      return;
    }
  } catch {
    // Missing or unreadable runtime metadata prevents desktop delivery.
  }
  await finishAlert(id, 'failed', home);
}

export async function deliverDesktopAlert(id: string, home = agentDeckHome()): Promise<void> {
  const claimed = await claimAlert(id, home);
  if (!claimed) return;
  let delivery: 'sent' | 'failed' = 'failed';
  try {
    const command = desktopCommand(claimed.alert, claimed.sound);
    if (command) {
      const run = promisify(execFile);
      const options = { windowsHide: true, timeout: 8000 };
      await run(command.executable, command.args, options).catch(error => {
        if (command.executable !== 'notify-send' || errorCode(error) !== 'ENOENT') throw error;
        return run('/usr/bin/notify-send', command.args, options);
      });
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
      return { executable: 'notify-send', args: ['--app-name=AgentDeck', '--hint', hint, title, body] };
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
  return value.replace(/[\p{Cc}\uFFFE\uFFFF]/gu, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
