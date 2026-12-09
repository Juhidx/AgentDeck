import type { NativeHookProvider } from '../../shared/providers';

// The launcher bundles this policy so it can answer when a release cannot load.
const responses: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  // Codex stop hooks require neutral JSON even when recording fails.
  ['codex', new Map([['Stop', '{}'], ['SubagentStop', '{}']])],
  // Antigravity expects an empty object after a tool call.
  ['antigravity', new Map([['PostToolUse', '{}']])],
  // Silence on beforeSubmitPrompt lets Cursor retain another handler's decision.
  ['cursor', new Map([['subagentStart', '{"permission":"allow"}'], ['stop', '{}'], ['subagentStop', '{}']])],
] satisfies [NativeHookProvider, ReadonlyMap<string, string>][]);

export function hookStdoutResponse(provider: string, event: string): string | undefined {
  return responses.get(provider)?.get(event);
}
