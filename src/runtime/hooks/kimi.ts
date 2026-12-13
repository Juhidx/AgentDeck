import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentEvent } from '../../shared/events';
import { matchesPosixArguments, matchesWindowsShellArguments, posixQuote, windowsShellCommand } from '../command-line';
import { object, RuntimeError } from '../files';
import { kimiHome } from '../paths';
import { HookChange, HookConfigUpdate, HookPlanContext, HookProviderAdapter } from './adapter';
import { KIMI_EVENT_KINDS, KimiBeatHandler } from './beat-handlers';
import { legacyHookMatcher, LegacyHookMatcher } from './legacy';

export const kimiEvents: readonly string[] = Object.keys(KIMI_EVENT_KINDS);

export class KimiHookAdapter extends HookProviderAdapter {
  readonly provider = 'kimi' as const;
  private readonly beat = new KimiBeatHandler();

  constructor(private readonly legacyMatcher: LegacyHookMatcher = legacyHookMatcher) {
    super();
  }

  override configPath(workspace?: string): string {
    this.assertWorkspaceSupported(workspace);
    return join(kimiHome(), 'config.toml');
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now?: () => string,
  ): AgentEvent | undefined {
    return this.beat.normalizeEvent(name, input, now);
  }

  override planConfig({ snapshot, mode, replaceLegacy, node, launcher }: HookPlanContext): HookConfigUpdate {
    const text = snapshot.content?.toString('utf8') ?? '';
    const source = text.replace(/^\uFEFF/, '');
    const document = this.parseConfig(source);
    const original = this.hooksIn(document);
    const retained: Array<Record<string, unknown>> = [];
    const changes: HookChange[] = [];
    const legacy: HookChange[] = [];

    for (const entry of original) {
      const owner = this.hookOwner(entry, launcher);
      if (!owner || typeof entry.event !== 'string') {
        retained.push(entry);
        continue;
      }
      const matcher = typeof entry.matcher === 'string' ? { matcher: entry.matcher } : {};
      if (owner === 'Frenemy') legacy.push({ action: 'remove', event: entry.event, owner, ...matcher });
      if (owner === 'Frenemy' && (!replaceLegacy || mode === 'remove')) retained.push(entry);
      else changes.push({ action: 'remove', event: entry.event, owner, ...matcher });
    }

    const additions = mode === 'remove' ? [] : kimiEvents.map(event => {
      changes.push({ action: 'add', event, owner: 'AgentDeck' });
      const args = [node, ...this.hookArgs(event, launcher)];
      const command = process.platform === 'win32' ? windowsShellCommand(args) : args.map(posixQuote).join(' ');
      // The TOML parser constructs every table with a null prototype.
      return Object.assign(Object.create(null) as { event: string; command: string; timeout: number }, {
        event,
        command,
        timeout: 5,
      });
    });
    const expectedHooks = [...retained, ...additions];
    if (isDeepStrictEqual(original, expectedHooks)) return { changes: [], legacy };

    let candidate = this.removeHookTables(source, entry => {
      const owner = this.hookOwner(entry, launcher);
      return owner === 'AgentDeck' || (owner === 'Frenemy' && mode !== 'remove' && replaceLegacy);
    });
    if (additions.length) {
      if (document.hooks !== undefined && !original.length) {
        candidate = candidate.replace(/^[ \t]*(?:hooks|"hooks"|'hooks')[ \t]*=[ \t]*\[\s*\][ \t]*(?=#|[\r\n]|$)/m, '');
      }
      const newline = source.includes('\r\n') ? '\r\n' : '\n';
      const tables = additions.map(entry => [
        '[[hooks]]',
        `event = ${JSON.stringify(entry.event)}`,
        `command = ${JSON.stringify(entry.command)}`,
        `timeout = ${entry.timeout}`,
      ].join(newline));
      if (candidate && !candidate.endsWith('\n')) candidate += newline;
      if (candidate) candidate += newline;
      candidate += tables.join(newline + newline) + newline;
    }

    const expected = Object.assign(Object.create(null) as Record<string, unknown>, document);
    if (expectedHooks.length) expected.hooks = expectedHooks;
    else delete expected.hooks;
    if (!isDeepStrictEqual(this.parseCandidate(candidate), expected)) {
      throw new RuntimeError('Kimi hooks could not be updated safely. Use [[hooks]] tables or an empty hooks array.');
    }
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    return { changes, legacy, content: bom + candidate };
  }

  private hookOwner(entry: Record<string, unknown>, launcher: string): 'AgentDeck' | 'Frenemy' | undefined {
    const { event, command } = entry;
    if (typeof event !== 'string' || typeof command !== 'string') return;
    const args = this.hookArgs(event, launcher);
    if (matchesPosixArguments(command, args) || matchesWindowsShellArguments(command, args)) return 'AgentDeck';
    return this.legacyMatcher.matchFrenemyBeatCommand(command, 'agent-beat', /^kimi(?: (?:beat|done|fail))?$/);
  }

  private removeHookTables(source: string, shouldRemove: (entry: Record<string, unknown>) => boolean): string {
    const headers = [...source.matchAll(/^[ \t]*\[{1,2}[^\r\n]*?\]{1,2}[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm)];
    let rest = '';
    let position = 0;
    for (const [index, header] of headers.entries()) {
      if (!/^\[\[[ \t]*(?:hooks|"hooks"|'hooks')[ \t]*\]\][ \t]*(?:#.*)?$/.test(header[0].trim())) continue;
      const start = header.index;
      const end = headers[index + 1]?.index ?? source.length;
      const section = source.slice(start, end);
      const candidate = this.parseCandidate(section);
      const entries = candidate?.hooks;
      if (!Array.isArray(entries) || entries.length !== 1) continue;
      const entry = object(entries[0]);
      if (!entry || !shouldRemove(entry)) continue;

      // Keep trailing comments and blank lines that may introduce the next unrelated table.
      const lines = section.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      let contentEnd = end;
      for (let line = lines.at(-1); line && /^[ \t]*(?:#[^\r\n]*)?(?:\r?\n)?$/.test(line); line = lines.at(-1)) {
        contentEnd -= line.length;
        lines.pop();
      }
      rest += source.slice(position, start);
      position = contentEnd;
    }
    return rest + source.slice(position);
  }

  private parseConfig(text: string): Record<string, unknown> {
    const result = this.parseCandidate(text);
    if (!result) throw new RuntimeError('Kimi config contains invalid TOML.');
    return result;
  }

  private parseCandidate(text: string): Record<string, unknown> | undefined {
    // Lazy-load smol-toml so hot-path hook dispatches never pay TOML parser startup cost.
    const { parse } = require('../vendor/smol-toml') as { parse: (input: string) => unknown };
    try {
      return object(parse(text));
    } catch {
      return undefined;
    }
  }

  private hooksIn(document: Record<string, unknown>): Array<Record<string, unknown>> {
    const entries = document.hooks;
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) throw new RuntimeError('Kimi hooks must be an array of tables.');
    const hooks: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const record = object(entry);
      if (!record) throw new RuntimeError('Kimi hooks must be an array of tables.');
      hooks.push(record);
    }
    return hooks;
  }
}
