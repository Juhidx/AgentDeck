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

  matchNotifierCommand(command: unknown, provider: 'codex' | 'claude' | 'cursor'): 'Notifier' | undefined {
    if (typeof command !== 'string') return;
    // Accept the exact launcher shape used by the inspected Notifier version.
    const match = /^"(?:[^"\\]|\\.)+" ("(?:[^"\\]|\\.)+") dispatch (codex|claude|cursor)$/.exec(command);
    if (!match?.[1] || match[2] !== provider) return;
    try {
      const script = this.normalizePath(JSON.parse(match[1]) as string);
      if (/(?:^|\/)kamalpulaparthi\.notifier-[\w.-]+\/bin\/notifier\.js$/.test(script)) return 'Notifier';
    } catch {
      // Unrecognized commands remain untouched in the config.
    }
  }

  matchFrenemyBeatCommand(
    command: unknown,
    scriptName: 'agent-beat' | 'claude-beat',
    tailPattern: RegExp,
  ): 'Frenemy' | undefined {
    if (typeof command !== 'string') return;
    const match = /^(?:node(?:\.exe)?|'[^'\r\n]+\/node(?:js)?)[' ]* ["']([^"'\r\n]+)["'](?: ([\w ]+))?$/.exec(command);
    if (!match?.[1]) return;
    const script = this.normalizePath(match[1]);
    const tail = match[2] ?? '';
    if (tailPattern.test(tail) && new RegExp(`/frenemy/[\\w.-]+/snitch/hooks/${scriptName}\\.mjs$`).test(script)) {
      return 'Frenemy';
    }
  }

  private normalizePath(path: string): string {
    return path.replaceAll('\\', '/').toLowerCase();
  }
}

export const legacyHookMatcher = new LegacyHookMatcher();
