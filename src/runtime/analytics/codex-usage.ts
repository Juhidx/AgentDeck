import { codexOwner } from '../portable-owner';
import { createHash } from 'node:crypto';
import type { CodexAnalyticsResume, CodexProjectIdentity, CodexRolloutLineage } from '../../shared/analytics';
import { eventIdentifier } from '../../shared/events';
import { object, zonedIsoTimestamp } from '../../shared/validation';
import { codexSessionRole, codexSubagentParent } from '../sources/codex-rollout-metadata';
import type { ClaudeProjectResolver } from './claude-projects';
import { CodexStructureCounter, rolloutActivityKind, rolloutCallId, type CodexStructureKind, type CodexStructureRecord } from './codex-structure';
import { modelId } from './pricing-rates';
import { AccountOwnershipResolver } from './project-identity';

export interface CodexUsageRecord {
  kind: 'usage';
  observedAt: string;
  model?: string;
  effort?: string;
  inputTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  startsTurn?: true;
  inherited?: true;
}

export type CodexAnalyticsRecord = CodexUsageRecord | CodexStructureRecord;

function safeCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}

function tokenVector(raw: unknown) {
  const usage = object(raw);
  const input = safeCount(usage?.input_tokens);
  const output = safeCount(usage?.output_tokens);
  if (input === undefined || output === undefined || !Number.isSafeInteger(input + output)) return;
  return [input, Math.min(input, safeCount(usage?.cached_input_tokens) ?? 0), output,
    Math.min(output, safeCount(usage?.reasoning_output_tokens) ?? 0)] as const;
}

function tag(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value === 'string' && pattern.test(value)) return value;
}

function readRecord(line: Buffer) {
  try {
    return object(JSON.parse(line.toString('utf8')));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
  }
}

export class CodexUsageDecoder {
  private context: CodexAnalyticsResume['context'];
  private readonly replayKeys: Set<string>;
  private countedTurn: string | undefined;
  private readonly lineage: CodexRolloutLineage;
  private readonly structure: CodexStructureCounter;
  private readonly pendingProofs: Set<number> | undefined;
  private readonly found: Record<string, string> = {};
  private project: CodexProjectIdentity | undefined;

  constructor(previous: CodexAnalyticsResume = {}, proofTargets?: readonly number[],
    private readonly sessionNamespace?: string, private readonly projects?: Pick<ClaudeProjectResolver, 'resolve'>) {
    this.context = previous.context;
    this.replayKeys = new Set(previous.recentReplayKeys);
    this.countedTurn = previous.countedTurn;
    this.lineage = structuredClone(previous.lineage ?? {});
    this.structure = new CodexStructureCounter(previous.structure);
    this.pendingProofs = proofTargets && new Set(proofTargets);
    this.project = previous.project ? structuredClone(previous.project) : undefined;
  }

  state(): CodexAnalyticsResume {
    return {
      ...(this.context && { context: this.context }),
      ...(this.replayKeys.size > 0 && { recentReplayKeys: [...this.replayKeys] }),
      ...(this.countedTurn && { countedTurn: this.countedTurn }),
      lineage: this.lineage,
      structure: this.structure.state(),
      ...(this.project && { project: this.project }),
    };
  }

  get proofsComplete(): boolean {
    return this.pendingProofs?.size === 0;
  }

  proofs(): Record<string, string> | undefined {
    if (this.pendingProofs) return this.found;
  }

  decode(line: Buffer): CodexAnalyticsRecord | undefined {
    const record = readRecord(line);
    const payload = object(record?.payload);
    if (record && !this.lineage.inspected) this.inspectHeader(record, payload);
    if (record?.type === 'session_meta') {
      this.context = undefined;
      this.replayKeys.clear();
      this.countedTurn = undefined;
      this.structure.resetTurn();
    }
    if (!payload) return;
    const activity = rolloutActivityKind(record?.type, payload);
    if (activity) return this.readStructure(activity, payload, record?.timestamp);
    if (record?.type === 'turn_context') {
      if (!this.project && payload.cwd !== undefined) this.observeProject(payload.cwd);
      const model = tag(payload.model, /^[a-z\d][a-z\d._-]{0,127}$/i);
      const effort = tag(payload.effort, /^[a-z\d_-]{1,32}$/i);
      // Match the following usage record without retaining the provider's raw ID.
      const turnId = turnHandle(payload.turn_id);
      if (turnId && this.context?.turnId && this.context.turnId !== turnId) this.structure.resetTurn();
      this.context = { ...(model && modelId(model) && { model }), ...(effort && { effort }), ...(turnId && { turnId }) };
      return;
    }
    if (record?.type !== 'event_msg') return;

    switch (payload.type) {
      case 'task_started': case 'turn_started':
        if (!this.context?.turnId || this.context.turnId !== turnHandle(payload.turn_id)) this.context = undefined;
        this.structure.resetTurn();
        return;
      case 'task_complete': case 'turn_complete': case 'turn_aborted':
        this.context = undefined;
        this.structure.resetTurn();
        return;
      case 'thread_rolled_back':
        this.context = undefined;
        this.replayKeys.clear();
        this.countedTurn = undefined;
        this.structure.resetTurn();
        return;
      case 'token_count':
        return this.readUsage(payload, record.timestamp);
    }
  }

  private inspectHeader(record: Record<string, unknown>, payload: Record<string, unknown> | undefined): void {
    this.lineage.inspected = true;
    if (record.type !== 'session_meta' || (record.ordinal !== undefined && record.ordinal !== 0)) return;
    this.observeProject(payload?.cwd);
    const id = eventIdentifier(payload?.id);
    const startedAt = zonedIsoTimestamp(payload?.timestamp) ?? zonedIsoTimestamp(record.timestamp);
    if (!id || !startedAt) return;
    this.lineage.session = this.sessionHandle(id);
    this.lineage.portableSession = AccountOwnershipResolver.entryDigest('codex', id);
    const owner = codexOwner(payload?.chatgpt_account_id ?? payload?.account_id, payload?.chatgpt_user_id);
    if (owner) this.lineage.portableOwner = owner;
    this.lineage.startedAt = startedAt;
    const role = codexSessionRole(payload);
    this.lineage.role = role;
    const controlParent = codexSubagentParent(payload) ?? (role === 'approval-reviewer' ? eventIdentifier(payload?.parent_thread_id) : undefined);
    const historyParent = eventIdentifier(payload?.forked_from_id) ?? controlParent;
    const parent = controlParent ?? historyParent;
    if (parent && parent !== id) this.lineage.parent = this.sessionHandle(parent);
    if (historyParent && historyParent !== id) this.lineage.fork = { parent: this.sessionHandle(historyParent) };
  }

  private observeProject(cwd: unknown): void {
    if (this.project || !this.projects) return;
    const resolved = this.projects.resolve(cwd);
    if (resolved) this.project = { handle: resolved.handle, ...resolved.attribution };
  }

  private sessionHandle(id: string): string {
    return fingerprint(['session', this.sessionNamespace, id]);
  }

  private recordHistory(observedAt: string, event: readonly unknown[]): boolean {
    const previous = this.lineage.history;
    const count = (previous?.count ?? 0) + 1;
    const digest = fingerprint(['history', previous?.digest, observedAt, event]);
    this.lineage.history = { count, digest };
    if (this.pendingProofs?.delete(count)) this.found[String(count)] = digest;
    const fork = this.lineage.fork;
    if (!fork || fork.closed) return false;
    if (this.lineage.startedAt && observedAt < this.lineage.startedAt) {
      fork.inherited = this.lineage.history;
      return true;
    }
    fork.closed = true;
    // The local thread can restart cumulative counters at the fork boundary.
    this.replayKeys.clear();
    this.countedTurn = undefined;
    this.structure.resetTurn();
    return false;
  }

  private readStructure(kind: CodexStructureKind, payload: Record<string, unknown>, timestamp: unknown): CodexStructureRecord | undefined {
    const observedAt = zonedIsoTimestamp(timestamp);
    if (!observedAt) return;
    const id = rolloutCallId(payload);
    const callKey = kind !== 'compaction' && id ? fingerprint(['call', id]) : undefined;
    const inherited = this.recordHistory(observedAt, [kind, callKey ?? fingerprint(payload)]);
    if (!this.pendingProofs) return this.structure.record(kind, observedAt, inherited, callKey);
  }

  private readUsage(payload: Record<string, unknown>, timestamp: unknown): CodexUsageRecord | undefined {
    const observedAt = zonedIsoTimestamp(timestamp);
    const info = object(payload.info);
    const last = tokenVector(info?.last_token_usage);
    if (!observedAt || !last) return;

    // The rollout's total_tokens fields are not billable usage. Only use the
    // normalized cumulative counters for replay identity alongside the last delta.
    const totals = tokenVector(info?.total_token_usage);
    const explicitTurn = turnHandle(payload.turn_id);
    const inherited = this.recordHistory(observedAt, ['usage', last, totals, explicitTurn]);
    if (this.pendingProofs) return;
    const replayKey = fingerprint([totals ?? observedAt, last]);
    if (this.replayKeys.has(replayKey)) return;
    this.replayKeys.add(replayKey);
    const oldest = this.replayKeys.values().next().value;
    if (oldest && this.replayKeys.size > 32) this.replayKeys.delete(oldest);

    const [inputTokens, cacheReadTokens, outputTokens, reasoningTokens] = last;
    const context = !explicitTurn || this.context?.turnId === explicitTurn ? this.context : undefined;
    const turn = explicitTurn ?? context?.turnId;
    const startsTurn = turn !== undefined && turn !== this.countedTurn;
    if (startsTurn) this.countedTurn = turn;
    if (!inherited) this.structure.observeActivity(observedAt);
    return {
      kind: 'usage', observedAt, inputTokens, freshInputTokens: inputTokens - cacheReadTokens, cacheReadTokens, outputTokens, reasoningTokens,
      ...(context?.model && { model: context.model }), ...(context?.effort && { effort: context.effort }),
      ...(startsTurn && { startsTurn: true }),
      ...(inherited && { inherited: true }),
    };
  }
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

function turnHandle(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0 && value.length <= 200) return fingerprint(value);
}
