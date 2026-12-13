import { join } from 'node:path';
import { claudeHome } from '../paths';
import {
  GroupedJsonHookAdapter,
  HookRegistration,
  LegacyHookOwner,
} from './adapter';
import { ClaudeBeatHandler } from './beat-handlers';
import { legacyHookMatcher, LegacyHookMatcher } from './legacy';

export class ClaudeHookAdapter extends GroupedJsonHookAdapter {
  readonly provider = 'claude' as const;
  protected readonly beat = new ClaudeBeatHandler();

  constructor(private readonly legacyMatcher: LegacyHookMatcher = legacyHookMatcher) {
    super();
  }

  override configPath(workspace?: string): string {
    this.assertWorkspaceSupported(workspace);
    return join(claudeHome(), 'settings.json');
  }

  protected override registrations(): HookRegistration[] {
    return Object.keys(this.eventKinds).flatMap(event => event === 'Notification'
      ? [{ event, matcher: 'permission_prompt' }, { event, matcher: 'idle_prompt' }]
      : [{ event }]);
  }

  protected override buildHandler(event: string, node: string, launcher: string): Record<string, unknown> {
    return {
      ...this.baseHandlerOptions(event),
      command: node,
      args: this.hookArgs(event, launcher),
    };
  }

  protected override isOwnedHandler(handler: Record<string, unknown>, event: string, launcher: string): boolean {
    if (handler.type !== 'command' || typeof handler.command !== 'string' || !Array.isArray(handler.args)) {
      return false;
    }
    const args = this.hookArgs(event, launcher);
    return handler.args.length === args.length && args.every((value, index) => value === (handler.args as unknown[])[index]);
  }

  protected override detectLegacyOwner(handler: Record<string, unknown>): LegacyHookOwner | undefined {
    return this.legacyMatcher.matchHandler(handler, {
      matchCommand: command =>
        this.legacyMatcher.matchNotifierCommand(command, 'claude') ??
        this.legacyMatcher.matchFrenemyBeatCommand(command, 'claude-beat', /^(?:beat|done|substart|subdone)?$/),
    });
  }
}
