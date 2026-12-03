import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { alertPath, readAlerts, updateAlertSettings } from '../runtime/alerts/store';
import { eventChangePath } from '../runtime/event-store';
import { dismissSession, readSessions, SupplementalSessionReader } from '../runtime/live';
import { agentDeckHome, antigravityTranscriptHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { SessionTitleReader, TitleCandidate, supportsTitle, titleKey } from '../runtime/session-titles';
import { AntigravitySubagentReader } from '../runtime/sources/antigravity-source';
import { AlertSettings, AlertSnapshot } from '../shared/alerts';
import { AntigravityQuotaSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot } from '../shared/quotas';
import { LiveTreeNode, liveWorkerTree } from '../shared/live-tree';
import { dismissibleAt, LiveSession } from '../shared/sessions';

type LiveRow = LiveSession & { dismissibleAt: number };
type ActivityMessage = { type: 'live'; rows: LiveRow[]; tree: LiveTreeNode[] } | { type: 'alerts'; snapshot: AlertSnapshot } |
  { type: 'alert-settings-saved'; settings: AlertSettings } |
  { type: 'live-error' | 'live-dismiss-error' | 'alerts-error' | 'alert-settings-error' | 'clear-titles' };
const systemClock = { now: Date.now, set: setTimeout, clear: clearTimeout };

export class ActivityPanel {
  private readonly home = agentDeckHome();
  private watching = false;
  private showingAlerts = false;
  private showingLive = false;
  private reading = false;
  private pendingPoll = false;
  private disposed = false;
  private timer: NodeJS.Timeout | undefined;
  private eventStamp: string | undefined;
  private alertStamp: string | undefined;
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
  private readonly contexts = new Map<string, Map<string, number>>();
  private readonly titles = new Map<string, string>();

  constructor(
    private readonly send: (message: ActivityMessage) => void,
    private readonly antigravityRoots = antigravityTranscriptHomes,
    private supplemental: Pick<SupplementalSessionReader, 'read'> | undefined =
      new SupplementalSessionReader(new AntigravitySubagentReader(antigravityRoots)),
    private readonly clock = systemClock,
  ) {
    this.titleReader = new SessionTitleReader(true, antigravityRoots);
  }

  setVisible(visible: boolean): void {
    if (this.disposed) return;
    this.watching = visible;
    this.clock.clear(this.timer);
    this.timer = undefined;
    if (!visible) this.pendingPoll = false;
    if (visible) {
      this.eventStamp = undefined;
      this.lastLiveRows = undefined;
      this.alertStamp = undefined;
      this.nextSupplementalRead = 0;
      void this.poll();
    }
  }

  selectTab(tab: string): void {
    if (this.disposed) return;
    this.showingAlerts = tab === 'alerts';
    const live = tab === 'live';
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
    this.send({ type: 'clear-titles' });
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
    const next = new Map<string, number>();
    for (const reading of readings) {
      if (reading.sessionId && reading.usedPercent !== null) next.set(reading.sessionId, reading.usedPercent);
    }
    const previous = this.contexts.get(snapshot.provider);
    if (previous?.size === next.size && [...next].every(([id, value]) => previous.get(id) === value)) return;
    this.contexts.set(snapshot.provider, next);
    this.contextVersion++;
    if (this.watching && this.showingLive) void this.poll();
  }

  async saveSettings(update: unknown, reply = this.send): Promise<void> {
    if (this.disposed) return;
    try {
      const settings = await updateAlertSettings(update, this.home);
      if (this.disposed) return;
      void startQuotaResetWatcher(this.home).catch(() => undefined);
      this.alertStamp = undefined;
      reply({ type: 'alert-settings-saved', settings });
      await this.poll();
    } catch {
      if (!this.disposed) reply({ type: 'alert-settings-error' });
    }
  }

  async dismissRow(request: Record<string, unknown>): Promise<void> {
    const { provider, sessionId, lastOccurredAt } = request;
    if (!this.watching || !this.showingLive || typeof provider !== 'string' || typeof sessionId !== 'string') return;
    const row = this.liveRows.get(`${provider}:${sessionId}`);
    if (!row || row.provider !== provider || row.sessionId !== sessionId ||
        row.last.occurredAt !== lastOccurredAt || row.dismissibleAt > this.clock.now()) return;
    try {
      await dismissSession(row, this.home);
      await this.poll();
    } catch {
      if (this.watching) this.send({ type: 'live-dismiss-error' });
    }
  }

  dispose(): void {
    this.setVisible(false);
    this.disposed = true;
    this.titleGeneration++;
    this.titleReader = undefined;
    this.supplemental = undefined;
    this.liveRows.clear();
    this.contexts.clear();
    this.titles.clear();
    this.supplementalRows = [];
    this.lastLiveRows = undefined;
  }

  private async poll(): Promise<void> {
    if (!this.watching) return;
    if (this.reading) {
      this.pendingPoll = true;
      return;
    }
    this.reading = true;
    this.clock.clear(this.timer);
    try {
      await this.updateLive();
      if (this.watching && this.showingAlerts) await this.updateAlerts();
    } finally {
      this.reading = false;
      const again = this.pendingPoll;
      this.pendingPoll = false;
      if (this.watching) {
        if (again) void this.poll();
        else this.timer = this.clock.set(() => { void this.poll(); }, 1500);
      }
    }
  }

  private async updateLive(): Promise<void> {
    try {
      const next = `${await eventStamp(this.home)}:${this.contextVersion}`;
      const liveTab = this.showingLive;
      await this.updateSupplemental();
      const showTitles = liveTab && this.titlesEnabled;
      const readTitles = showTitles && this.clock.now() >= this.nextTitleRead;
      if (next === this.eventStamp && !readTitles) return;
      const generation = this.titleGeneration;
      const rows = await readSessions(this.home, this.supplementalRows);
      if (!this.watching) return;
      if (readTitles && this.showingLive && generation === this.titleGeneration) await this.resolveTitles(rows);
      if (generation !== this.titleGeneration || liveTab !== this.showingLive) return;
      if (!this.watching) return;
      this.eventStamp = next;
      const liveRows = rows.map(row => {
        const displayTitle = showTitles ? this.titles.get(titleKey(row)) : undefined;
        const contextPercent = this.contexts.get(row.provider)?.get(row.sessionId);
        const liveRow = { ...row, dismissibleAt: dismissibleAt(row), ...(contextPercent !== undefined && { contextPercent }) };
        return displayTitle ? { ...liveRow, displayTitle } : liveRow;
      });
      const signature = JSON.stringify(liveRows);
      if (signature === this.lastLiveRows) return;
      this.liveRows = new Map(liveRows.map(row => [titleKey(row), row]));
      this.send({ type: 'live', rows: liveRows, tree: liveWorkerTree(liveRows) });
      this.lastLiveRows = signature;
    } catch {
      if (this.watching) {
        this.eventStamp = undefined;
        this.lastLiveRows = undefined;
        this.send({ type: 'live-error' });
      }
    }
  }

  private async updateSupplemental(): Promise<void> {
    if (!this.supplemental || this.clock.now() < this.nextSupplementalRead) return;
    const rows = await this.supplemental.read();
    if (this.disposed) return;
    this.nextSupplementalRead = this.clock.now() + (this.showingLive ? 3000 : 10_000);
    if (JSON.stringify(this.supplementalRows) === JSON.stringify(rows)) return;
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

  private async updateAlerts(): Promise<void> {
    try {
      const next = await stamp(alertPath(this.home));
      if (next === this.alertStamp) return;
      const snapshot = await readAlerts(this.home);
      if (!this.watching) return;
      this.alertStamp = next;
      this.send({ type: 'alerts', snapshot });
    } catch {
      if (this.watching) this.send({ type: 'alerts-error' });
    }
  }
}

async function eventStamp(home: string): Promise<string> {
  try {
    return await readFile(eventChangePath(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Older runtimes have no change token until the first event is published after upgrade.
    return stamp(join(home, 'events'));
  }
}

async function stamp(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'missing';
  }
}
