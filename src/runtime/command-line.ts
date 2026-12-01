import { RuntimeError } from './files';
import { join } from 'node:path';

export function posixQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new RuntimeError('A command path contains an unsupported control character.');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function matchesPosixArguments(command: string, args: string[]): boolean {
  const suffix = ` ${args.map(posixQuote).join(' ')}`;
  return command.endsWith(suffix) && /^'(?:[^'\r\n]|'\\'')+'$/.test(command.slice(0, -suffix.length));
}

export function windowsShellCommand(args: string[]): string {
  const direct = args.map(value => value.replaceAll('\\', '/'));
  if (direct.every(isPortableWindowsToken)) return direct.join(' ');
  // The encoded script keeps literal path quoting identical under Windows shells and Git Bash.
  const script = `& ${args.map(powerShellQuote).join(' ')}\nexit $LASTEXITCODE`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const root = process.env.SystemRoot;
  const shell = root ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').replaceAll('\\', '/') : '';
  const executable = /^[a-z]:\/[\w./-]+$/i.test(shell) ? shell : 'powershell.exe';
  return `${executable} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function matchesWindowsShellArguments(command: string, args: string[]): boolean {
  const [executable, ...directArgs] = command.split(' ');
  if (executable && /^[a-z]:\//i.test(executable) && isPortableWindowsToken(executable) &&
      directArgs.every(isPortableWindowsToken) &&
      directArgs.join(' ') === args.map(value => value.replaceAll('\\', '/')).join(' ')) return true;
  const encoded = /^(?:[^\s]*[/\\])?powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([\w+/=]+)$/i.exec(command)?.[1];
  if (!encoded) return false;
  const script = Buffer.from(encoded, 'base64').toString('utf16le');
  const suffix = ` ${args.map(powerShellQuote).join(' ')}\nexit $LASTEXITCODE`;
  return script.endsWith(suffix) && /^& '(?:[^'\r\n]|'')+'$/.test(script.slice(0, -suffix.length));
}

function isPortableWindowsToken(value: string): boolean {
  return /^[\w./:-]+$/.test(value) && !value.startsWith('//');
}
