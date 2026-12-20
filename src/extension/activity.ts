import { activityChangeStamp } from '../runtime/event-store';
import { LiveSessionService, SupplementalSessionReader, supplementalSessionSources, type LiveSessionSource } from '../runtime/live';
import { agentDeckHome, antigravityTranscriptHomes } from '../runtime/paths';
import { DurableRelayJobs } from '../runtime/relay/durable-jobs';
import { RelayHealthCache } from '../runtime/relay/health';
import { SessionTitleReader, TitleCandidate, supportsTitle, titleKey } from '../runtime/session-titles';
import { FleetJobReader } from '../runtime/sources/fleet';
import type { AlertQuietSettings } from '../shared/alerts';
import { AntigravityQuotaSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot, type QuotaRefreshResult } from '../shared/quotas';
import { liveWorkerTree } from '../shared/live-tree';
import { ActivityMessage, LiveDismissRequest, LiveRow, RelayCancelResult, RelayJobsUpdate, RelayHealthUpdate, RelayRecoverResult,
  RelayRunningCountUpdate, SidebarTab } from '../shared/rpc';
import { dismissibleAt, LiveSession } from '../shared/sessions';
import { AlertActivityCoordinator } from './activity-alerts';
import { RelayActivityCoordinator } from './activity-relay';
import { errorFeedback } from './ui-feedback';

const systemClock = { now: Date.now, set: setTimeout, clear: clearTimeout };

export interface ActivityStatus extends AlertQuietSettings {
  activeCount: number;
}

export class ActivityPanel {
  private readonly home = agentDeckHome();
  private sessions: LiveSessionService | undefined;
  private watching = false;
  private focused = true;
  private pauseWhenUnfocused = true;
  private showingAlerts = false;
  private showingLive = false;
  private showingRelay = false;
  private reading = false;
  private pendingPoll = false;
  private disposed = false;
  private timer: NodeJS.Timeout | undefined;
  private eventStamp: string | undefined;
  private nextSupplementalRead = 0;
  private supplementalRows: readonly LiveSession[] = [];
  private liveRows = new Map<string, LiveRow>();
  private lastLiveRows: readonly LiveRow[] | undefined;
  private titlesEnabled = true;
  private maskTitleEmails = true;
  private titleReader: SessionTitleReader | undefined;
  private titleGeneration = 0;
  private nextTitleRead = 0;
  private contextVersion = 0;
  private readonly contexts = new Map<string, Map<string, { usedTokens?: number; contextWindow?: number; usedPercent?: number }>>();
  private readonly titles = new Map<string, string>();
  private status: ActivityStatus = { activeCount: 0, muted: false };
  private statusListener: ((status: ActivityStatus) => void) | undefined;
  private readonly relayCoordinator: RelayActivityCoordinator;
  private readonly alertCoordinator: AlertActivityCoordinator;

  constructor(
    private readonly send: (message: ActivityMessage | RelayJobsUpdate | RelayHealthUpdate | RelayRunningCountUpdate) => void,
    private readonly antigravityRoots = antigravityTranscriptHomes,
    supplemental?: LiveSessionSource,
    private readonly clock = systemClock,
    fleet = new FleetJobReader(undefined, () => clock.now()),
    relay = new DurableRelayJobs(),
    relayHealth = new RelayHealthCache(),
  ) {
    this.sessions = new LiveSessionService(this.home,
      supplemental ?? new SupplementalSessionReader(supplementalSessionSources(antigravityRoots, fleet)),
      undefined, undefined, () => clock.now());
    this.titleReader = new SessionTitleReader(true, antigravityRoots);
    this.relayCoordinator = new RelayActivityCoordinator({
      isDisposed: () => this.disposed,
      isWatching: () => this.watching,
      isShowingRelay: () => this.showingRelay,
      isShowingLive: () => this.showingLive,
      now: () => this.clock.now(),
      send: message => this.send(message),
      poll: () => this.poll(),
    }, fleet, relay, relayHealth);
    this.alertCoordinator = new AlertActivityCoordinator(this.home, {
      isDisposed: () => this.disposed,
      isWatching: () => this.watching,
      shouldPoll: () => this.shouldPoll,
      isShowingAlerts: () => this.showingAlerts,
      now: () => this.clock.now(),
      currentQuiet: () => this.status,
      updateQuietStatus: update => this.updateStatus(update),
      send: message => this.send(message),
      poll: () => this.poll(),
    });
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.watching === visible) return;
    this.watching = visible;
    this.clock.clear(this.timer);
    this.timer = undefined;
    this.relayCoordinator.onVisibilityChange(visible);
    if (!this.shouldPoll) this.pendingPoll = false;
    if (visible) {
      this.eventStamp = undefined;
      this.lastLiveRows = undefined;
      this.alertCoordinator.invalidateStamp();
      this.nextSupplementalRead = 0;
    }
    if (this.shouldPoll) void this.poll();
  }

  trackStatus(listener: ((status: ActivityStatus) => void) | undefined): void {
    if (this.disposed || this.statusListener === listener) return;
    this.statusListener = listener;
    listener?.(this.status);
    this.eventStamp = undefined;
    this.alertCoordinator.invalidateStamp();
    this.clock.clear(this.timer);
    this.timer = undefined;
    if (this.shouldPoll) void this.poll();
  }

  setFocused(focused: boolean): void {
    if (this.disposed || this.focused === focused) return;
    this.focused = focused;
    this.applyFocusState();
  }

  setPauseWhenUnfocused(pause: boolean): void {
    if (this.disposed || this.pauseWhenUnfocused === pause) return;
    this.pauseWhenUnfocused = pause;
    this.applyFocusState();
  }

  private applyFocusState(): void {
    this.clock.clear(this.timer);
    this.timer = undefined;
    if (!this.shouldPoll) {
      this.pendingPoll = false;
      return;
    }
    this.eventStamp = undefined;
    this.nextSupplementalRead = 0;
    this.alertCoordinator.invalidateStamp();
    void this.poll();
  }

  private get shouldPoll(): boolean {
    return !this.disposed && !(this.pauseWhenUnfocused && !this.focused) &&
      (this.watching || this.statusListener !== undefined);
  }

  private updateStatus(update: Partial<Omit<ActivityStatus, 'snoozedUntil'>> & { snoozedUntil?: string | undefined }): void {
    const { snoozedUntil, ...status } = { ...this.status, ...update };
    const next = { ...status, ...(snoozedUntil && { snoozedUntil }) };
    if (next.activeCount === this.status.activeCount && next.muted === this.status.muted &&
        next.snoozedUntil === this.status.snoozedUntil) return;
    this.status = next;
    this.statusListener?.(next);
  }

  selectTab(tab: SidebarTab): void {
    if (this.disposed) return;
    this.showingAlerts = tab === 'alerts';
    const relay = tab === 'relay';
    const live = tab === 'live';
    if (relay !== this.showingRelay || live !== this.showingLive) {
      this.relayCoordinator.invalidateView();
    }
    this.showingRelay = relay;
    if (live !== this.showingLive) {
      this.eventStamp = undefined;
      this.nextSupplementalRead = 0;
    }
    this.showingLive = live;
    if (this.showingAlerts) this.alertCoordinator.invalidateStamp();
    if (this.watching) void this.poll();
  }

  setTitleOptions(enabled: boolean, maskEmails: boolean): void {
    if (enabled === this.titlesEnabled && maskEmails === this.maskTitleEmails) return;
    this.titlesEnabled = enabled;
    this.maskTitleEmails = maskEmails;
    this.resetTitles();
  }

  resetTitles(): void {
    if (this.disposed) return;
    this.titleGeneration++;
    this.titles.clear();
    this.titleReader = new SessionTitleReader(this.maskTitleEmails, this.antigravityRoots);
    this.nextTitleRead = 0;
    this.eventStamp = undefined;
    this.lastLiveRows = undefined;
    this.send({ type: 'live:clearTitles' });
    if (this.watching) void this.poll();
  }

  async readTitles(candidates: readonly TitleCandidate[]): Promise<Map<string, string> | undefined> {
    if (!this.titlesEnabled || !this.titleReader) return;
    const generation = this.titleGeneration;
    const matches = await this.titleReader.read(candidates);
    if (generation === this.titleGeneration) return matches;
  }

  updateContext(snapshot: AntigravityQuotaSnapshot | ClaudeQuotaSnapshot | CodexQuotaSnapshot): void {
    if (this.disposed) return;
    const context = snapshot.status === 'available' ? snapshot.context : undefined;
    const readings = context ? 'conversations' in context ? context.conversations : [context] : [];
    const next = new Map<string, { usedTokens?: number; contextWindow?: number; usedPercent?: number }>();
    for (const reading of readings) {
      if (!reading.sessionId) continue;
      const usedTokens = 'usedTokens' in reading && typeof reading.usedTokens === 'number' ? reading.usedTokens : undefined;
      const contextWindow = typeof reading.capacityTokens === 'number' ? reading.capacityTokens : undefined;
      const usedPercent = reading.usedPercent !== null ? reading.usedPercent : undefined;
      if (usedTokens !== undefined || usedPercent !== undefined) {
        next.set(reading.sessionId, {
          ...(usedTokens !== undefined && { usedTokens }),
          ...(contextWindow !== undefined && { contextWindow }),
          ...(usedPercent !== undefined && { usedPercent }),
        });
      }
    }
    const previous = this.contexts.get(snapshot.provider);
    if (previous?.size === next.size && [...next].every(([id, value]) => {
      const prev = previous.get(id);
      return prev?.usedTokens === value.usedTokens && prev?.contextWindow === value.contextWindow && prev?.usedPercent === value.usedPercent;
    })) return;
    this.contexts.set(snapshot.provider, next);
    this.contextVersion++;
    if (this.watching && this.showingLive) void this.poll();
  }

  patchAlertSettings(update: unknown) {
    return this.alertCoordinator.patchSettings(update);
  }

  toggleSnooze(duration?: unknown): Promise<boolean | undefined> {
    return this.alertCoordinator.toggleSnooze(duration);
  }

  async dismissRow(request: Omit<LiveDismissRequest, 'type'>): Promise<void> {
    const { provider, sessionId, lastOccurredAt } = request;
    if (!this.watching || !this.showingLive) return;
    const row = this.liveRows.get(`${provider}:${sessionId}`);
    if (!row || row.provider !== provider || row.sessionId !== sessionId ||
        row.last.occurredAt !== lastOccurredAt || row.dismissibleAt > this.clock.now()) return;
    try {
      await this.sessions?.dismiss(row);
      await this.poll();
    } catch (error) {
      if (this.watching) this.send(errorFeedback('live:dismissSession', 'Could not remove the session row.', error));
    }
  }

  cancelRelayJob(jobId: string, cancelId: string, reply: (message: RelayCancelResult) => void): Promise<void> {
    return this.relayCoordinator.cancelJob(jobId, cancelId, reply);
  }

  relayReviewTarget(jobId: string, reviewId: string, action: 'review' | 'apply' | 'abandon') {
    return this.relayCoordinator.reviewTarget(jobId, reviewId, action);
  }

  recoverRelayJob(jobId: string, recoverId: string, reply: (message: RelayRecoverResult) => void): Promise<void> {
    return this.relayCoordinator.recoverJob(jobId, recoverId, reply);
  }

  refreshRelayJobs(): Promise<void> {
    return this.relayCoordinator.refreshJobs();
  }

  updateRelayQuotas(quotas: QuotaRefreshResult): void {
    this.relayCoordinator.updateQuotas(quotas);
  }

  relayLogsTarget(jobId: string, logsId: string) {
    return this.relayCoordinator.logsTarget(jobId, logsId);
  }

  dispose(): void {
    this.disposed = true;
    this.watching = false;
    this.statusListener = undefined;
    this.relayCoordinator.dispose();
    this.clock.clear(this.timer);
    this.timer = undefined;
    this.sessions = undefined;
    this.titleGeneration++;
    this.titleReader = undefined;
    this.liveRows.clear();
    this.contexts.clear();
    this.titles.clear();
    this.supplementalRows = [];
    this.lastLiveRows = undefined;
  }

  private async poll(): Promise<void> {
    if (!this.shouldPoll) return;
    if (this.reading) {
      this.pendingPoll = true;
      return;
    }
    this.reading = true;
    this.clock.clear(this.timer);
    try {
      if (this.shouldPoll) await this.updateLive();
      if (this.relayCoordinator.canShowActions) {
        if (this.showingRelay) this.relayCoordinator.refreshHealth();
        await this.relayCoordinator.update(this.liveRows);
      }
      if (this.shouldPoll) await this.alertCoordinator.update();
    } finally {
      this.reading = false;
      const again = this.pendingPoll;
      this.pendingPoll = false;
      if (this.shouldPoll) {
        if (again) void this.poll();
        else this.timer = this.clock.set(() => { void this.poll(); }, this.watching ? 1500 : 5000);
      }
    }
  }

  private async updateLive(): Promise<void> {
    try {
      const next = `${await activityChangeStamp(this.home)}:${this.contextVersion}`;
      const liveTab = this.watching && this.showingLive;
      await this.updateSupplemental();
      const showTitles = liveTab && this.titlesEnabled;
      const readTitles = showTitles && this.clock.now() >= this.nextTitleRead;
      if (!this.sessions || (next === this.eventStamp && !readTitles)) return;
      const generation = this.titleGeneration;
      const rows = await this.sessions.read(this.supplementalRows);
      if (!this.shouldPoll) return;
      const activeCount = rows.filter(row => row.status === 'active' || row.status === 'waiting').length;
      this.updateStatus({ activeCount });
      if (readTitles && this.watching && this.showingLive && generation === this.titleGeneration) await this.resolveTitles(rows);
      if (!this.shouldPoll || generation !== this.titleGeneration || liveTab !== (this.watching && this.showingLive)) return;
      this.eventStamp = next;
      if (!this.watching) return;
      const liveRows = rows.map(row => {
        const displayTitle = showTitles ? this.titles.get(titleKey(row)) : undefined;
        const ctx = this.contexts.get(row.provider)?.get(row.sessionId);
        const liveRow = {
          ...row,
          dismissibleAt: dismissibleAt(row),
          ...(ctx?.usedPercent !== undefined && { contextPercent: ctx.usedPercent }),
          ...(ctx?.usedTokens !== undefined && { contextUsedTokens: ctx.usedTokens }),
          ...(ctx?.contextWindow !== undefined && { contextWindowTokens: ctx.contextWindow }),
        };
        return displayTitle ? { ...liveRow, displayTitle } : liveRow;
      });
      if (this.lastLiveRows && sameLiveRows(this.lastLiveRows, liveRows)) return;
      this.liveRows = new Map(liveRows.map(row => [titleKey(row), row]));
      this.send({ type: 'live:update', rows: liveRows, tree: liveWorkerTree(liveRows), activeCount });
      this.lastLiveRows = liveRows;
    } catch (error) {
      this.eventStamp = undefined;
      this.lastLiveRows = undefined;
      if (this.watching) this.send(errorFeedback('live', 'Could not read local events.', error));
    }
  }

  private async updateSupplemental(): Promise<void> {
    if (!this.sessions || this.clock.now() < this.nextSupplementalRead) return;
    const rows = await this.sessions.readSupplemental();
    if (this.disposed) return;
    const supplementalInterval = this.watching ? (this.showingLive ? 3000 : 10_000) : 30_000;
    this.nextSupplementalRead = this.clock.now() + supplementalInterval;
    if (this.watching) this.relayCoordinator.publishRunningCount(rows);
    if (sameLiveSessions(this.supplementalRows, rows)) return;
    this.supplementalRows = rows;
    this.eventStamp = undefined;
  }

  private async resolveTitles(rows: LiveSession[]): Promise<void> {
    const candidates = rows.filter(supportsTitle).slice(0, 100);
    const matches = candidates.length ? await this.readTitles(candidates) : new Map<string, string>();
    if (!matches) return;
    this.titles.clear();
    for (const [key, title] of matches) this.titles.set(key, title);
    this.nextTitleRead = this.clock.now() + 5000;
  }
}

function sameEventSummary(left: LiveSession['last'] | undefined, right: LiveSession['last'] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.kind === right.kind && left.sourceEvent === right.sourceEvent && left.occurredAt === right.occurredAt;
}

function sameEventTrail(left: readonly LiveSession['last'][] | undefined, right: readonly LiveSession['last'][] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!sameEventSummary(left[i], right[i])) return false;
  }
  return true;
}

function sameLiveSession(left: LiveSession, right: LiveSession): boolean {
  if (left === right) return true;
  return left.provider === right.provider &&
    left.sessionId === right.sessionId &&
    left.parentSessionId === right.parentSessionId &&
    left.parentProvider === right.parentProvider &&
    left.parentJobId === right.parentJobId &&
    left.relayJobId === right.relayJobId &&
    left.detachedFromParent === right.detachedFromParent &&
    left.isSubagent === right.isSubagent &&
    left.origin === right.origin &&
    left.displayTitle === right.displayTitle &&
    left.projectLabel === right.projectLabel &&
    left.accountLabel === right.accountLabel &&
    left.contextPercent === right.contextPercent &&
    left.contextUsedTokens === right.contextUsedTokens &&
    left.contextWindowTokens === right.contextWindowTokens &&
    left.source === right.source &&
    Boolean(left.progress) === Boolean(right.progress) &&
    left.progress?.step === right.progress?.step &&
    left.progress?.total === right.progress?.total &&
    left.heartbeatAt === right.heartbeatAt &&
    left.status === right.status &&
    left.startedAt === right.startedAt &&
    left.turnStartedAt === right.turnStartedAt &&
    sameEventSummary(left.last, right.last) &&
    sameEventSummary(left.previous, right.previous) &&
    sameEventTrail(left.trail, right.trail);
}

export function sameLiveSessions(left: readonly LiveSession[], right: readonly LiveSession[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!sameLiveSession(left[i]!, right[i]!)) return false;
  }
  return true;
}

export function sameLiveRows(left: readonly LiveRow[], right: readonly LiveRow[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.dismissibleAt !== b.dismissibleAt || !sameLiveSession(a, b)) return false;
  }
  return true;
}
