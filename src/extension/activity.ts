import { randomBytes } from 'node:crypto';
import { alertPath, readAlerts, toggleAlertSnooze, updateAlertSettings } from '../runtime/alerts/store';
import { activityChangeStamp, SessionEventFallback } from '../runtime/event-store';
import { fileStamp } from '../runtime/files';
import { dismissSession, readSessions, SupplementalSessionReader, supplementalSessionSources } from '../runtime/live';
import { agentDeckHome, antigravityTranscriptHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { DurableRelayJobs } from '../runtime/relay/durable-jobs';
import { RelayHealthCache } from '../runtime/relay/health';
import { SessionTitleReader, TitleCandidate, supportsTitle, titleKey } from '../runtime/session-titles';
import { FleetJobReader } from '../runtime/sources/fleet';
import { activeAlertSnooze, type AlertQuietSettings } from '../shared/alerts';
import { AntigravityQuotaSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot, type QuotaRefreshResult } from '../shared/quotas';
import { liveWorkerTree } from '../shared/live-tree';
import { isRelayProvider, type RelayProvider } from '../shared/relay';
import { ActivityMessage, LiveDismissRequest, LiveRow, RelayCancelResult, RelayJobsUpdate, RelayHealthUpdate, RelayRecoverResult,
  RelayRunningCountUpdate, SidebarTab } from '../shared/rpc';
import { dismissibleAt, LiveSession } from '../shared/sessions';
import { object } from '../shared/validation';
import { relayHealthUpdate } from './relay-quota';
import { errorFeedback } from './ui-feedback';

const systemClock = { now: Date.now, set: setTimeout, clear: clearTimeout };

export interface ActivityStatus extends AlertQuietSettings {
  activeCount: number;
}

interface RelayActionTarget {
  actionId: string;
  logsId: string;
  recoverId?: string;
  workspace: string;
  provider: RelayProvider;
  startedAt: string;
  stageId?: string;
}

export class ActivityPanel {
  private readonly home = agentDeckHome();
  private eventFallback: SessionEventFallback | undefined = new SessionEventFallback(this.home);
  private watching = false;
  private showingAlerts = false;
  private showingLive = false;
  private showingRelay = false;
  private reading = false;
  private pendingPoll = false;
  private disposed = false;
  private timer: NodeJS.Timeout | undefined;
  private eventStamp: string | undefined;
  private alertStamp: string | undefined;
  private alertRevision = 0;
  private relayStamp: string | undefined;
  private relayRunningCount: number | undefined;
  private relayHealthStamp: string | undefined;
  private checkingRelayHealth = false;
  private relayQuotas: QuotaRefreshResult | undefined;
  private relayTargets = new Map<string, RelayActionTarget>();
  private readonly pendingRelayCancels = new Set<string>();
  private readonly pendingRelayRecoveries = new Set<string>();
  private supplemental: Pick<SupplementalSessionReader, 'read'> | undefined;
  private nextSupplementalRead = 0;
  private supplementalRows: LiveSession[] = [];
  private liveRows = new Map<string, LiveRow>();
  private lastLiveRows: string | undefined;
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

  constructor(
    private readonly send: (message: ActivityMessage | RelayJobsUpdate | RelayHealthUpdate | RelayRunningCountUpdate) => void,
    private readonly antigravityRoots = antigravityTranscriptHomes,
    supplemental?: Pick<SupplementalSessionReader, 'read'>,
    private readonly clock = systemClock,
    private readonly fleet = new FleetJobReader(undefined, () => clock.now()),
    private readonly relay = new DurableRelayJobs(),
    private readonly relayHealth = new RelayHealthCache(),
  ) {
    this.supplemental = supplemental ?? new SupplementalSessionReader(supplementalSessionSources(antigravityRoots, fleet));
    this.titleReader = new SessionTitleReader(true, antigravityRoots);
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.watching === visible) return;
    this.watching = visible;
    this.clock.clear(this.timer);
    this.timer = undefined;
    this.relayTargets.clear();
    if (!this.shouldPoll) this.pendingPoll = false;
    if (visible) {
      this.eventStamp = undefined;
      this.lastLiveRows = undefined;
      this.alertStamp = undefined;
      this.relayStamp = undefined;
      this.relayRunningCount = undefined;
      this.relayHealthStamp = undefined;
      this.nextSupplementalRead = 0;
    }
    if (this.shouldPoll) void this.poll();
  }

  trackStatus(listener: ((status: ActivityStatus) => void) | undefined): void {
    if (this.disposed || this.statusListener === listener) return;
    this.statusListener = listener;
    listener?.(this.status);
    this.eventStamp = undefined;
    this.alertStamp = undefined;
    this.clock.clear(this.timer);
    this.timer = undefined;
    if (this.shouldPoll) void this.poll();
  }

  private get shouldPoll(): boolean {
    return !this.disposed && (this.watching || this.statusListener !== undefined);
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
      this.relayStamp = undefined;
      this.relayHealthStamp = undefined;
      this.relayTargets.clear();
    }
    this.showingRelay = relay;
    if (live !== this.showingLive) {
      this.eventStamp = undefined;
      this.nextSupplementalRead = 0;
    }
    this.showingLive = live;
    if (this.showingAlerts) this.alertStamp = undefined;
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
      const contextWindow = 'contextWindow' in reading && typeof reading.contextWindow === 'number' ? reading.contextWindow : undefined;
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

  async patchAlertSettings(update: unknown) {
    if (this.disposed) return;
    const settings = await updateAlertSettings(update, this.home);
    if (!this.disposed) {
      this.alertSettingsChanged(settings);
      const patch = object(update);
      if (patch?.desktopEnabled === true || patch?.quotaReset === true) {
        void startQuotaResetWatcher(this.home);
      }
      void this.poll().catch(() => undefined);
    }
    return settings;
  }

  async toggleSnooze(duration?: unknown): Promise<boolean | undefined> {
    if (this.disposed) return;
    const settings = await toggleAlertSnooze(duration, this.home, this.clock.now);
    if (!this.disposed) {
      this.alertSettingsChanged(settings);
      await this.poll();
    }
    return settings.muted;
  }

  private alertSettingsChanged(settings: AlertQuietSettings): void {
    this.alertRevision++;
    this.alertStamp = undefined;
    this.publishAlertQuiet(settings);
  }

  private publishAlertQuiet(settings: AlertQuietSettings): void {
    const { muted } = settings;
    const snoozedUntil = activeAlertSnooze(settings, this.clock.now());
    this.updateStatus({ muted, snoozedUntil });
    if (this.watching) this.send({ type: 'alerts:quiet', settings: { muted, ...(snoozedUntil && { snoozedUntil }) } });
  }

  async dismissRow(request: Omit<LiveDismissRequest, 'type'>): Promise<void> {
    const { provider, sessionId, lastOccurredAt } = request;
    if (!this.watching || !this.showingLive) return;
    const row = this.liveRows.get(`${provider}:${sessionId}`);
    if (!row || row.provider !== provider || row.sessionId !== sessionId ||
        row.last.occurredAt !== lastOccurredAt || row.dismissibleAt > this.clock.now()) return;
    try {
      await dismissSession(row, this.home);
      await this.poll();
    } catch (error) {
      if (this.watching) this.send(errorFeedback('live:dismissSession', 'Could not remove the session row.', error));
    }
  }

  async cancelRelayJob(jobId: string, cancelId: string, reply: (message: RelayCancelResult) => void): Promise<void> {
    if (this.pendingRelayCancels.has(jobId)) return;
    const target = this.relayTargets.get(jobId);
    if (!this.canShowRelayActions || !target || target.stageId || target.actionId !== cancelId) {
      reply({ type: 'relay:cancelResult', jobId, outcome: 'unavailable' });
      return;
    }

    this.pendingRelayCancels.add(jobId);
    let outcome: RelayCancelResult['outcome'] = 'unavailable';
    try {
      const { workspace, provider, startedAt } = target;
      const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
      if (current?.cancelWorkspace === workspace && current.summary.startedAt === startedAt &&
          this.relayTargets.get(jobId)?.actionId === cancelId) {
        const result = await this.relay.requestCancellation(workspace, jobId, provider);
        if (result.cancellationRequested) outcome = 'requested';
      }
    } catch {
      outcome = 'failed';
    } finally {
      this.pendingRelayCancels.delete(jobId);
    }
    await this.refreshRelayJobs().catch(() => undefined);
    reply({ type: 'relay:cancelResult', jobId, outcome });
  }

  async relayReviewTarget(jobId: string, reviewId: string, action: 'review' | 'apply' | 'abandon') {
    const target = this.relayTargets.get(jobId);
    if (!this.watching || !this.showingRelay || !target?.stageId || target.actionId !== reviewId) return;
    const { workspace, provider, startedAt, stageId } = target;
    const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
    if (!current) return;
    const actionWorkspace = action === 'abandon' ? current.abandonWorkspace ?? current.reviewWorkspace : current.reviewWorkspace;
    if (actionWorkspace === workspace && current.summary.stageId === stageId &&
        (action !== 'apply' || current.summary.status !== 'runner_lost') &&
        current.summary.startedAt === startedAt && this.relayTargets.get(jobId)?.actionId === reviewId) {
      return { workspace, stageId, jobId };
    }
  }

  async recoverRelayJob(jobId: string, recoverId: string, reply: (message: RelayRecoverResult) => void): Promise<void> {
    if (this.pendingRelayRecoveries.has(jobId)) return;
    const target = this.relayTargets.get(jobId);
    if (!this.watching || !this.showingRelay || target?.recoverId !== recoverId) {
      reply({ type: 'relay:recoverResult', jobId, outcome: 'unavailable' });
      return;
    }

    this.pendingRelayRecoveries.add(jobId);
    let outcome: RelayRecoverResult['outcome'] = 'unavailable';
    try {
      const { workspace, provider, startedAt } = target;
      const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
      if (current?.recoverWorkspace === workspace && current.summary.startedAt === startedAt &&
          this.relayTargets.get(jobId)?.recoverId === recoverId) {
        const result = await this.relay.recover(workspace, jobId, provider);
        if (result.outcome !== 'unchanged') outcome = result.outcome;
      }
    } catch {
      outcome = 'failed';
    } finally {
      this.pendingRelayRecoveries.delete(jobId);
    }
    await this.refreshRelayJobs().catch(() => undefined);
    reply({ type: 'relay:recoverResult', jobId, outcome });
  }

  async refreshRelayJobs(): Promise<void> {
    if (this.canShowRelayActions) await this.poll();
  }

  updateRelayQuotas(quotas: QuotaRefreshResult): void {
    if (this.disposed) return;
    this.relayQuotas = quotas;
    this.refreshRelayHealth();
  }

  private refreshRelayHealth(): void {
    if (!this.watching || !this.showingRelay || this.checkingRelayHealth) return;
    this.checkingRelayHealth = true;
    void this.relayHealth.read().then(adapters => {
      if (!this.watching || !this.showingRelay) return;
      const update = relayHealthUpdate(adapters, this.relayQuotas, this.clock.now());
      const stamp = JSON.stringify(update);
      if (stamp === this.relayHealthStamp) return;
      this.relayHealthStamp = stamp;
      this.send(update);
    }).catch(() => undefined).finally(() => { this.checkingRelayHealth = false; });
  }

  dispose(): void {
    this.disposed = true;
    this.watching = false;
    this.statusListener = undefined;
    this.relayQuotas = undefined;
    this.clock.clear(this.timer);
    this.timer = undefined;
    this.relayTargets.clear();
    this.eventFallback = undefined;
    this.titleGeneration++;
    this.titleReader = undefined;
    this.supplemental = undefined;
    this.liveRows.clear();
    this.contexts.clear();
    this.titles.clear();
    this.supplementalRows = [];
    this.lastLiveRows = undefined;
  }

  async relayLogsTarget(jobId: string, logsId: string) {
    const target = this.relayTargets.get(jobId);
    if (!this.canShowRelayActions || target?.logsId !== logsId) return;
    const { workspace, provider, startedAt } = target;
    const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
    if (current?.ownedWorkspace === workspace && current.summary.startedAt === startedAt &&
        this.relayTargets.get(jobId)?.logsId === logsId) return { workspace, jobId, provider, startedAt };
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
      if (this.canShowRelayActions) {
        if (this.showingRelay) this.refreshRelayHealth();
        await this.updateRelay();
      }
      if (this.shouldPoll) await this.updateAlerts();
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

  private get canShowRelayActions(): boolean {
    return this.watching && (this.showingRelay || this.showingLive);
  }

  private async updateRelay(): Promise<void> {
    const fullDetails = this.showingRelay;
    const liveJobIds = new Set([...this.liveRows.values()].map(row => row.relayJobId).filter(Boolean));
    const entries = fullDetails || liveJobIds.size
      ? await this.fleet.readRelayEntries({ includeLogSizes: fullDetails }).catch(() => undefined) : [];
    if (!this.canShowRelayActions || fullDetails !== this.showingRelay) return;
    const targets = new Map<string, RelayActionTarget>();
    const displayedEntries = entries?.filter(({ summary }) => fullDetails || liveJobIds.has(summary.jobId));
    const jobs = displayedEntries?.map(({ summary, ownedWorkspace: workspace, cancelWorkspace, recoverWorkspace,
      reviewWorkspace, abandonWorkspace, logSizes }) => {
      if (!workspace) return summary;
      const { jobId, provider, startedAt } = summary;
      const stageId = reviewWorkspace || abandonWorkspace ? summary.stageId : undefined;
      const previous = this.relayTargets.get(jobId);
      const sameJob = previous?.workspace === workspace && previous.startedAt === startedAt && previous.provider === provider;
      const logsId = sameJob ? previous.logsId : randomBytes(8).toString('hex');
      const actionId = sameJob && previous.stageId === stageId ? previous.actionId : randomBytes(8).toString('hex');
      const previousRecoverId = sameJob ? previous.recoverId : undefined;
      const recoverId = fullDetails && recoverWorkspace ? previousRecoverId ?? randomBytes(8).toString('hex') : undefined;
      targets.set(jobId, { actionId, logsId, workspace, provider, startedAt, ...(stageId && { stageId }),
        ...(recoverId && { recoverId }) });
      return { ...summary, logsId, ...(logSizes && { logSizes }),
        ...(fullDetails && stageId && { reviewId: actionId }), ...(cancelWorkspace && { cancelId: actionId }), ...(recoverId && { recoverId }) };
    });
    this.relayTargets = targets;
    const update: RelayJobsUpdate = jobs
      ? { type: 'relay:update', status: 'available', jobs }
      : { type: 'relay:update', status: 'unavailable' };
    const stamp = JSON.stringify(update);
    if (stamp === this.relayStamp) return;
    this.relayStamp = stamp;
    this.send(update);
  }

  private async updateLive(): Promise<void> {
    try {
      const next = `${await activityChangeStamp(this.home)}:${this.contextVersion}`;
      const liveTab = this.watching && this.showingLive;
      await this.updateSupplemental();
      const showTitles = liveTab && this.titlesEnabled;
      const readTitles = showTitles && this.clock.now() >= this.nextTitleRead;
      if (next === this.eventStamp && !readTitles) return;
      const generation = this.titleGeneration;
      const rows = await readSessions(this.home, this.supplementalRows, this.eventFallback);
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
      const signature = JSON.stringify(liveRows);
      if (signature === this.lastLiveRows) return;
      this.liveRows = new Map(liveRows.map(row => [titleKey(row), row]));
      this.send({ type: 'live:update', rows: liveRows, tree: liveWorkerTree(liveRows), activeCount });
      this.lastLiveRows = signature;
    } catch (error) {
      this.eventStamp = undefined;
      this.lastLiveRows = undefined;
      if (this.watching) this.send(errorFeedback('live', 'Could not read local events.', error));
    }
  }

  private async updateSupplemental(): Promise<void> {
    if (!this.supplemental || this.clock.now() < this.nextSupplementalRead) return;
    const rows = await this.supplemental.read();
    if (this.disposed) return;
    this.nextSupplementalRead = this.clock.now() + (this.watching && this.showingLive ? 3000 : 10_000);
    if (this.watching) this.publishRelayRunningCount(rows);
    if (JSON.stringify(this.supplementalRows) === JSON.stringify(rows)) return;
    this.supplementalRows = rows;
    this.eventStamp = undefined;
  }

  private publishRelayRunningCount(rows: readonly LiveSession[]): void {
    // Count Fleet's durable rows before Live can merge a worker into its native session.
    const runningJobs = new Set<string>();
    for (const row of rows) {
      if (row.source === 'fleet' && row.origin === 'relay' && row.relayJobId &&
          row.status === 'active' && isRelayProvider(row.provider)) runningJobs.add(row.relayJobId);
    }
    if (runningJobs.size === this.relayRunningCount) return;
    this.relayRunningCount = runningJobs.size;
    this.send({ type: 'relay:runningCount', count: runningJobs.size });
  }

  private async resolveTitles(rows: LiveSession[]): Promise<void> {
    const candidates = rows.filter(supportsTitle).slice(0, 100);
    const matches = candidates.length ? await this.readTitles(candidates) : new Map<string, string>();
    if (!matches) return;
    this.titles.clear();
    for (const [key, title] of matches) this.titles.set(key, title);
    this.nextTitleRead = this.clock.now() + 5000;
  }

  private async updateAlerts(): Promise<void> {
    try {
      const revision = this.alertRevision;
      const next = await fileStamp(alertPath(this.home)) ?? 'missing';
      if (next === this.alertStamp) {
        if (this.status.snoozedUntil && !activeAlertSnooze(this.status, this.clock.now())) this.publishAlertQuiet(this.status);
        return;
      }
      const snapshot = await readAlerts(this.home);
      if (!this.shouldPoll || revision !== this.alertRevision) return;
      this.alertStamp = next;
      this.publishAlertQuiet(snapshot.settings);
      if (this.watching) {
        const { desktopEnabled, sound } = snapshot.settings;
        const latest = snapshot.history[0]?.event;
        this.send({ type: 'alerts:strip', desktopEnabled, sound, ...(latest && { latest }) });
        if (this.showingAlerts) this.send({ type: 'alerts:update', snapshot });
      }
    } catch (error) {
      if (this.watching && this.showingAlerts) this.send(errorFeedback('alerts', 'Could not read alert history.', error));
    }
  }
}
