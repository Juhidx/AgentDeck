import { quotaRefreshKey, type QuotaRefreshResult, type QuotaRefreshTarget } from '../shared/quotas';

export interface QuotaRefreshSettings {
  activeIntervalMs: number;
  pauseWhenUnfocused: boolean;
}

const resetRetryMs = 15_000;
const systemTimers = { now: Date.now, set: setTimeout, clear: clearTimeout };

export class QuotaRefreshScheduler {
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<QuotaRefreshResult> | undefined;
  private pendingForce = false;
  private queuedForce: Promise<QuotaRefreshResult> | undefined;
  private collectionTail: Promise<void> | undefined;
  private readonly scoped = new Map<string, Promise<QuotaRefreshResult>>();
  private completedAt: number | undefined;
  private nextReset: number | undefined;
  private retryDelay: number | undefined;
  private disposed = false;

  constructor(
    private readonly collect: (force: boolean) => Promise<QuotaRefreshResult>,
    private settings: QuotaRefreshSettings,
    private focused: boolean,
    private readonly timers = systemTimers,
    private readonly onBackgroundFailure?: (error: unknown) => void,
  ) {}

  refresh(force = true): Promise<QuotaRefreshResult> {
    if (force && this.pending && !this.pendingForce) {
      return this.queuedForce ??= this.pending.catch(() => undefined).then(() => {
        this.queuedForce = undefined;
        if (this.disposed) throw new Error('The quota refresh scheduler was disposed before the queued refresh.');
        return this.refresh(true);
      });
    }
    if (this.pending) return this.pending;
    if (this.queuedForce) return this.queuedForce;
    this.clearTimer();
    this.pendingForce = force;
    this.pending = this.enqueue(async () => {
      const result = await this.collect(force);
      this.updateDeadlines(result, true);
      return result;
    }).catch(error => {
      const resetDue = this.nextReset !== undefined && this.nextReset <= this.timers.now();
      if (resetDue) this.nextReset = undefined;
      if (resetDue || this.retryDelay !== undefined) this.backOffResetRetry();
      throw error;
    }).finally(() => {
      this.pending = undefined;
      this.pendingForce = false;
      this.completedAt = this.timers.now();
      this.schedule();
    });
    return this.pending;
  }

  refreshTarget(target: QuotaRefreshTarget, collect: () => Promise<QuotaRefreshResult>): Promise<QuotaRefreshResult> {
    const key = quotaRefreshKey(target);
    const existing = this.scoped.get(key);
    if (existing) return existing;
    const pending = this.enqueue(async () => {
      const result = await collect();
      this.updateDeadlines(result, false);
      this.schedule();
      return result;
    }).finally(() => this.scoped.delete(key));
    this.scoped.set(key, pending);
    return pending;
  }

  async refreshAfterCurrent(): Promise<void> {
    if (this.disposed) return;
    // The running collection predates a settings or account change. Manual callers
    // must join the queued refresh, even when the previous request was forced.
    if (this.pending) this.pendingForce = false;
    await this.refresh();
  }

  setFocus(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    if (focused && this.settings.pauseWhenUnfocused && !this.disposed) this.refreshInBackground();
    else this.schedule();
  }

  configure(settings: QuotaRefreshSettings): void {
    this.settings = settings;
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private enqueue(collect: () => Promise<QuotaRefreshResult>): Promise<QuotaRefreshResult> {
    const run = async () => {
      if (this.disposed) throw new Error('The quota refresh scheduler was disposed before collection.');
      return collect();
    };
    const result = this.collectionTail ? this.collectionTail.then(run) : run();
    const tail = result.then(() => undefined, () => undefined);
    this.collectionTail = tail;
    void tail.then(() => { if (this.collectionTail === tail) this.collectionTail = undefined; });
    return result;
  }

  private updateDeadlines(result: QuotaRefreshResult, full: boolean): void {
    const now = this.timers.now();
    let next = Infinity;
    let expired = false;
    const liveAccounts = result.accounts.filter(card => card.source !== 'cached-inactive');
    for (const snapshot of [...Object.values(result.profiles), ...liveAccounts]) {
      if (snapshot.status !== 'available') continue;
      for (const window of snapshot.windows) {
        const reset = Date.parse(window.resetsAt ?? '');
        if (!Number.isFinite(reset)) continue;
        if (reset <= now) expired = true;
        else next = Math.min(next, reset);
      }
    }
    // A card refresh can introduce an earlier deadline without advancing the full refresh backoff.
    if (expired && !full && this.retryDelay === undefined) next = now;
    this.nextReset = Number.isFinite(next) ? next : undefined;
    if (!expired) this.retryDelay = undefined;
    else if (full) this.backOffResetRetry();
  }

  private backOffResetRetry(): void {
    this.retryDelay = this.retryDelay === undefined ? resetRetryMs :
      Math.min(this.retryDelay * 2, this.settings.activeIntervalMs);
  }

  private schedule(): void {
    this.clearTimer();
    if (this.disposed || this.pending || this.queuedForce || this.completedAt === undefined ||
        (!this.focused && this.settings.pauseWhenUnfocused)) return;
    const interval = Math.min(this.settings.activeIntervalMs, this.retryDelay ?? Infinity);
    const due = Math.min(this.completedAt + interval, this.nextReset ?? Infinity);
    this.timer = this.timers.set(() => this.refreshInBackground(), Math.max(1, due - this.timers.now()));
  }

  private refreshInBackground(): void {
    const resetDue = this.nextReset !== undefined && this.nextReset <= this.timers.now();
    void this.refresh(resetDue || this.retryDelay !== undefined).catch(error => {
      if (!this.disposed) this.onBackgroundFailure?.(error);
    });
  }

  private clearTimer(): void {
    this.timers.clear(this.timer);
    this.timer = undefined;
  }
}
