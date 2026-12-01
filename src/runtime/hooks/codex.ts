import { join } from 'node:path';
import { matchesPosixArguments, posixQuote, powerShellQuote } from '../command-line';
import { codexHome } from '../paths';
import {
  COMMON_GROUPED_EVENT_KINDS,
  GroupedJsonHookAdapter,
  HookMode,
  LegacyHookOwner,
} from './adapter';
import { legacyHookMatcher, LegacyHookMatcher } from './legacy';

export class CodexHookAdapter extends GroupedJsonHookAdapter {
  readonly provider = 'codex' as const;

  protected readonly eventKinds = {
    ...COMMON_GROUPED_EVENT_KINDS,
    Interrupt: 'agent.interrupted',
  } as const;

  constructor(private readonly legacyMatcher: LegacyHookMatcher = legacyHookMatcher) {
    super();
  }

  override configPath(workspace?: string): string {
    this.assertWorkspaceSupported(workspace);
    return join(codexHome(), 'hooks.json');
  }

  override stdoutResponse(eventName: string): string | undefined {
    // Codex's stop hooks require neutral JSON even when the event could not be recorded.
    if (eventName === 'Stop' || eventName === 'SubagentStop') return '{}';
  }

  override inputTimeoutMs(eventName: string): number {
    return eventName === 'SessionEnd' || eventName === 'Interrupt' ? 1000 : super.inputTimeoutMs(eventName);
  }

  protected override buildHandler(event: string, node: string, launcher: string): Record<string, unknown> {
    const args = this.hookArgs(event, launcher);
    const options = this.baseHandlerOptions(event);
    const command = this.posixCommand(node, args);
    if (process.platform !== 'win32') return { ...options, command };
    return { ...options, command, commandWindows: this.windowsCommand(node, args) };
  }

  protected override isOwnedHandler(handler: Record<string, unknown>, event: string, launcher: string): boolean {
    return handler.type === 'command' &&
      typeof handler.command === 'string' &&
      matchesPosixArguments(handler.command, this.hookArgs(event, launcher));
  }

  protected override detectLegacyOwner(handler: Record<string, unknown>): LegacyHookOwner | undefined {
    return this.legacyMatcher.matchHandler(handler, {
      matchCommand: command =>
        this.legacyMatcher.matchNotifierCommand(command, 'codex') ??
        this.legacyMatcher.matchFrenemyBeatCommand(command, 'agent-beat', /^codex(?: (?:beat|done))?$/),
    });
  }

  protected override planNotice(mode: HookMode, changed: boolean): string | undefined {
    if (changed && mode !== 'remove') {
      return 'Open /hooks in Codex to review and trust new or changed definitions. Existing trust hashes are preserved.';
    }
  }

  private posixCommand(program: string, args: string[]): string {
    return [program, ...args].map(posixQuote).join(' ');
  }

  private windowsCommand(program: string, args: string[]): string {
    // Current Codex runs Windows command hooks in PowerShell. Use literal arguments and stdin inherited by Node.
    return `& ${[program, ...args].map(powerShellQuote).join(' ')}`;
  }
}
