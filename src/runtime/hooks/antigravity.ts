import { lstat } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentEvent, eventIdentifier } from '../../shared/events';
import { matchesPosixArguments, matchesWindowsShellArguments, posixQuote, windowsShellCommand } from '../command-line';
import { errorCode, json, object, RuntimeError } from '../files';
import { agentDeckHome, antigravityConfigDirectory } from '../paths';
import { workspaceLabel } from '../project-label';
import { readSessionEvents } from '../session-store';
import type { readAntigravityStopIdentity } from '../sources/antigravity-transcripts';
import { HookChange, HookConfigUpdate, HookPlanContext, JsonHookAdapter } from './adapter';
import { legacyHookMatcher, LegacyHookMatcher } from './legacy';

const managedEvents = ['PreInvocation', 'PostToolUse', 'Stop'] as const;
const legacyEvents = ['PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
const groupedEvents = new Set<string>(['PreToolUse', 'PostToolUse']);
const disabledNamespace = 'The Antigravity agentdeck hook namespace is disabled. Enable it before applying this cutover.';
type HookEntry = Record<string, unknown>;

export class AntigravityHookAdapter extends JsonHookAdapter {
  readonly provider = 'antigravity' as const;
  override readonly supportsWorkspace = true;

  constructor(
    private readonly configDirectory = antigravityConfigDirectory,
    private readonly legacyMatcher: LegacyHookMatcher = legacyHookMatcher,
    private readonly readStopIdentity?: typeof readAntigravityStopIdentity,
  ) {
    super();
  }

  override stdoutResponse(eventName: string): string | undefined {
    // Antigravity expects an empty JSON object after a tool call.
    if (eventName === 'PostToolUse') return '{}';
  }

  override async resolveEvent(event: AgentEvent, input: unknown): Promise<AgentEvent> {
    if (event.sourceEvent !== 'Stop' || event.turnId) return event;
    const payload = object(input);
    const execution = sequence(payload?.executionNum);
    if (execution === undefined) return event;
    const prompt = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : undefined;
    if (!prompt?.trim()) return event;
    const transcript = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : undefined;
    const readIdentity = this.readStopIdentity ?? (await import('../sources/antigravity-transcripts.js')).readAntigravityStopIdentity;
    const identity = await readIdentity(event.sessionId, execution, prompt, transcript).catch(() => undefined);
    if (!identity) return event;
    // A newer model invocation can precede a transcript flush when the user
    // resubmits the same prompt. Include the observed invocation when available.
    const history = await readSessionEvents(event, agentDeckHome()).catch(() => []);
    let invocation: AgentEvent | undefined;
    for (const entry of history) {
      if (entry.sourceEvent === 'PreInvocation' && entry.toolCallId && entry.occurredAt <= event.occurredAt &&
          (!invocation || entry.occurredAt >= invocation.occurredAt)) invocation = entry;
    }
    return { ...event, dedupeId: invocation ? `${identity}:${invocation.toolCallId}` : identity };
  }

  override configPath(workspace?: string): string {
    return workspace === undefined
      ? join(this.configDirectory(), 'hooks.json')
      : join(resolve(workspace), '.agents', 'hooks.json');
  }

  override async verifyWorkspace(workspace?: string): Promise<void> {
    if (workspace === undefined) return;
    const root = resolve(workspace);
    const directory = await lstat(root).catch(() => undefined);
    if (root === parse(root).root || !directory?.isDirectory()) {
      throw new RuntimeError('Select an existing Antigravity workspace directory.');
    }
    const agents = await lstat(join(root, '.agents')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (agents && !agents.isDirectory()) throw new RuntimeError('The workspace .agents path must be a directory.');
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now: () => string = () => new Date().toISOString(),
  ): AgentEvent | undefined {
    const payload = object(input);
    const sessionId = eventIdentifier(payload?.conversationId);
    if (!payload || !sessionId || (payload.hookEventName !== undefined && payload.hookEventName !== name)) return;
    const tool = object(payload.toolCall);
    const failed = typeof payload.error === 'string' && payload.error.trim().length > 0;
    let kind: AgentEvent['kind'];
    switch (name) {
      case 'PreInvocation': if (tool) return; kind = 'agent.active'; break;
      case 'PostToolUse': if (!tool) return; kind = failed ? 'tool.failed' : 'agent.active'; break;
      case 'Stop':
        if (tool || payload.fullyIdle === false) return;
        if (payload.terminationReason === 'USER_CANCELED') kind = 'agent.interrupted';
        else kind = failed || payload.terminationReason === 'ERROR' ? 'agent.failed' : 'agent.finished';
        break;
      default: return;
    }

    const event: AgentEvent = { provider: this.provider, kind, sourceEvent: name, occurredAt: now(), sessionId };
    const roots = payload.workspacePaths;
    const projectLabel = workspaceLabel(Array.isArray(roots) && roots.length === 1 ? roots[0] : payload.cwd);
    if (projectLabel) event.projectLabel = projectLabel;
    const turnId = eventIdentifier(payload.turnId);
    if (turnId) event.turnId = turnId;
    if (name === 'PostToolUse') {
      const step = sequence(payload.stepIdx);
      const toolCallId = eventIdentifier(tool?.id) ?? (step === undefined ? undefined : `step:${step}`);
      if (toolCallId) event.toolCallId = toolCallId;
    }
    if (name === 'PreInvocation') {
      const step = sequence(payload.initialNumSteps);
      const invocation = sequence(payload.invocationNum);
      if (invocation !== undefined) event.startsTurn = invocation === 0;
      if (step !== undefined && invocation !== undefined) event.toolCallId = `invocation:${step}:${invocation}`;
    }
    return event;
  }

  override planConfig({ snapshot, mode, replaceLegacy, node, launcher }: HookPlanContext): HookConfigUpdate {
    const original = this.parseJsonDocument(snapshot);
    const document = { ...original };
    const changes: HookChange[] = [];
    const legacy: HookChange[] = [];
    const owned = object(original.agentdeck);
    if (Object.hasOwn(original, 'agentdeck') && !owned) throw new RuntimeError('The AgentDeck hook namespace must be an object.');
    if (owned?.enabled === false && mode === 'apply') throw new RuntimeError(disabledNamespace);
    const agentdeck = { ...owned };

    for (const event of managedEvents) {
      const args = this.hookArgs(event, launcher);
      const words = [node, ...args];
      const command = process.platform === 'win32' ? windowsShellCommand(words) : words.map(posixQuote).join(' ');
      const desired = { type: 'command', command, timeout: 5 };
      let found = false;
      const entries = this.entriesFor(agentdeck[event], event);
      const next = this.rewrite(entries, event, (handler, matcher, grouped) => {
        const command = handler.command;
        if (handler.args !== undefined || (handler.type !== undefined && handler.type !== 'command') ||
            typeof command !== 'string' || !(matchesPosixArguments(command, args) || matchesWindowsShellArguments(command, args))) {
          return handler;
        }
        const correctShape = groupedEvents.has(event) ? grouped && matcher === '*' : !grouped;
        const change = { event, owner: 'AgentDeck' as const, ...(matcher === undefined ? {} : { matcher }) };
        if (mode !== 'remove' && !found && correctShape) {
          found = true;
          if (!isDeepStrictEqual(handler, desired)) changes.push({ ...change, action: 'remove' }, { ...change, action: 'add' });
          return desired;
        }
        changes.push({ ...change, action: 'remove' });
      });
      if (mode !== 'remove' && !found) {
        const grouped = groupedEvents.has(event);
        next.push(grouped ? { matcher: '*', hooks: [desired] } : desired);
        changes.push({ action: 'add', event, owner: 'AgentDeck', ...(grouped ? { matcher: '*' } : {}) });
      }
      this.updateEvent(agentdeck, event, entries, next);
    }
    if (Object.keys(agentdeck).length) document.agentdeck = agentdeck;
    else delete document.agentdeck;

    // Notifier used a flat layout in older releases. Check both shapes without
    // claiming the whole namespace, and remove Frenemy's PreInvocation beat
    // handler alongside Stop so cutover does not leave orphaned running fleet jobs.
    for (const namespace of ['snitch', 'notifier', 'Notifier', undefined]) {
      const originalScope = namespace === undefined ? original : object(original[namespace]);
      if (!originalScope) continue;
      const scope = namespace === undefined ? document : { ...originalScope };
      for (const event of legacyEvents) {
        const value = originalScope[event];
        if (!Array.isArray(value)) continue;
        const next = this.rewrite(value, event, (handler, matcher) => {
          const owner = this.legacyMatcher.matchHandler(handler, {
            allowMissingType: true,
            matchCommand: command => this.legacyMatcher.matchNotifierCommand(command, this.provider) ??
              (namespace === 'snitch'
                ? this.legacyMatcher.matchFrenemyBeatCommand(command, 'agent-beat', /^agy(?: beat| done)?$/)
                : undefined),
          });
          if (!owner) return handler;
          const change: HookChange = { action: 'remove', event, owner, ...(matcher === undefined ? {} : { matcher }) };
          if (originalScope.enabled !== false) legacy.push(change);
          if (mode !== 'remove' && replaceLegacy) {
            changes.push(change);
            return;
          }
          return handler;
        });
        this.updateEvent(scope, event, value, next);
      }
      if (namespace !== undefined && !isDeepStrictEqual(scope, originalScope)) {
        if (Object.keys(scope).length) document[namespace] = scope;
        else delete document[namespace];
      }
    }
    return {
      changes, legacy,
      ...(changes.length > 0 && { content: json(document) }),
      ...(owned?.enabled === false && mode === 'plan' && { notice: disabledNamespace }),
    };
  }

  private entriesFor(value: unknown, event: string): HookEntry[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new RuntimeError(`Antigravity AgentDeck handlers for ${event} have an unsupported shape.`);
    const entries: HookEntry[] = [];
    for (const entry of value) {
      const record = object(entry);
      if (!record) throw new RuntimeError(`Antigravity AgentDeck handlers for ${event} have an unsupported shape.`);
      entries.push(record);
    }
    return entries;
  }

  private rewrite(
    entries: unknown[], event: string,
    visit: (handler: HookEntry, matcher: string | undefined, grouped: boolean) => HookEntry | undefined,
  ): unknown[] {
    return entries.flatMap(entry => {
      const record = object(entry);
      if (!record) return [entry];
      if (Array.isArray(record.hooks)) {
        const groupHandlers = record.hooks.map(handler => object(handler));
        if (groupHandlers.every((handler): handler is HookEntry => handler !== undefined)) {
          const matcher = typeof record.matcher === 'string' ? record.matcher : undefined;
          const handlers = groupHandlers.flatMap(handler => visit(handler, matcher, true) ?? []);
          if (isDeepStrictEqual(handlers, groupHandlers)) return [entry];
          if (!handlers.length && Object.keys(record).every(key => key === 'hooks' || key === 'matcher')) return [];
          return [{ ...record, hooks: handlers }];
        }
      }
      // Some legacy releases represented Stop as a group, while native tool
      // handlers require groups. Preserve unrecognized entries in either form.
      if (groupedEvents.has(event) && record.hooks !== undefined) return [entry];
      return visit(record, undefined, false) ?? [];
    });
  }

  private updateEvent(scope: HookEntry, event: string, before: unknown[], after: unknown[]): void {
    if (isDeepStrictEqual(before, after)) return;
    if (after.length) scope[event] = after;
    else delete scope[event];
  }
}

function sequence(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}
