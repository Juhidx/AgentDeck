import type { LegacyHookOwner } from './adapter';

export interface LegacyHandlerMatchOptions {
  allowMissingType?: boolean;
  matchCommand: (command: unknown) => LegacyHookOwner | undefined;
}

/**
 * Recognizes legacy Notifier and Frenemy hook commands without affecting user hooks.
 */
export class LegacyHookMatcher {
  matchHandler(handler: Record<string, unknown>, options: LegacyHandlerMatchOptions): LegacyHookOwner | undefined {
    const validType = handler.type === 'command' || (options.allowMissingType === true && handler.type === undefined);
    if (!validType || handler.args !== undefined) return;
    const owner = options.matchCommand(handler.command);
    if (handler.commandWindows === undefined || options.matchCommand(handler.commandWindows) === owner) {
      return owner;
    }
  }

  matchNotifierCommand(command: unknown, provider: 'codex' | 'claude' | 'antigravity' | 'cursor'): 'Notifier' | undefined {
    const invocation = this.parseNodeInvocation(command);
    if (!invocation || invocation.args.length !== 2 || invocation.args[0] !== 'dispatch' || invocation.args[1] !== provider) return;
    if (/(?:^|\/)kamalpulaparthi\.notifier-[\w.-]+\/bin\/notifier\.js$/.test(invocation.script)) return 'Notifier';
  }

  matchFrenemyBeatCommand(
    command: unknown,
    scriptName: 'agent-beat' | 'claude-beat',
    tailPattern: RegExp,
  ): 'Frenemy' | undefined {
    const invocation = this.parseNodeInvocation(command);
    if (invocation && invocation.args.every(arg => /^\w+$/.test(arg)) && tailPattern.test(invocation.args.join(' ')) &&
        new RegExp(`/frenemy/[\\w.-]+/snitch/hooks/${scriptName}\\.mjs$`).test(invocation.script)) {
      return 'Frenemy';
    }
  }

  private parseNodeInvocation(command: unknown): { script: string; args: string[] } | undefined {
    if (typeof command !== 'string' || /[\r\n\0$`%]/.test(command)) return;
    const tokens: string[] = [];
    const word = /(?:"([^"]+)"|'([^']+)'|([^\s"';&|<>()[\]{}*?!^]+))(?=[ \t]|$)[ \t]*/y;
    const input = command.trim();
    while (word.lastIndex < input.length) {
      const match = word.exec(input);
      if (!match) return;
      tokens.push(match[1] ?? match[2] ?? match[3]!);
    }
    const [executable, script, ...args] = tokens;
    if (!script || !executable || !/^(?:(?:[a-z]:)?\/(?:.*\/)?)?node(?:js)?(?:\.exe)?$/.test(this.normalizePath(executable))) return;
    const normalized = this.normalizePath(script);
    if (!/^(?:[a-z]:)?\//.test(normalized)) return;
    return { script: normalized, args };
  }

  private normalizePath(path: string): string {
    return path.replaceAll('\\', '/').replace(/\/{2,}/g, '/').toLowerCase();
  }
}

export const legacyHookMatcher = new LegacyHookMatcher();
