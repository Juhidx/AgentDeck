import type { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { indexedAnalyticsProviders } from '../runtime/analytics/maintenance';
import type { AnalyticsStateStore } from '../runtime/analytics/state';
import type { AnalyticsPreferences, ProviderAnalyticsSnapshot } from '../shared/analytics';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import type { AnalyticsExtensionToWebview } from '../shared/rpc';
import { sameDataValue } from '../shared/validation';
import type { AnalyticsBackgroundIndexMode } from './settings';

export type AnalyticsReader = Pick<UsageAnalyticsCoordinator, 'hydrate' | 'snapshot' | 'refresh' | 'invalidate' | 'cancel' | 'dispose'> &
  Partial<Pick<UsageAnalyticsCoordinator, 'liveSnapshot' | 'reapplyImportedOverlay'>>;

export type RefreshReason = 'automatic' | 'manual' | 'projection';
export type SnapshotReadMode = 'merged' | 'live';

const defaultRefreshIntervalMs = 60_000;

export interface AnalyticsRefreshSession {
  readonly provider: Provider | 'compare';
  readonly ready: boolean;
  readonly reader: AnalyticsReader;
  preferences: AnalyticsPreferences;
  preferencesLoaded?: boolean;
  pass?: AbortController;
  timer?: NodeJS.Timeout;
}

export interface AnalyticsRefreshHost<TSession extends AnalyticsRefreshSession = AnalyticsRefreshSession> {
  isVisible(session: TSession): boolean;
  post(session: TSession, message: AnalyticsExtensionToWebview): void;
  sendSnapshot(session: TSession, snapshot: ProviderAnalyticsSnapshot): void;
  onSnapshotRefreshed(session: TSession): void;
  onCachedSnapshotPresent(session: TSession): void;
  onCompareUpdated(session: TSession): void;
  onPreferencesUpdated?(session: TSession): void;
}

/**
 * Coordinates cached hydration, incremental indexing passes, Compare hydration,
 * periodic refresh timers, and imported-overlay reapplication for `AnalyticsPanel`.
 */
export class AnalyticsRefreshController<TSession extends AnalyticsRefreshSession = AnalyticsRefreshSession> {
  constructor(
    private readonly host: AnalyticsRefreshHost<TSession>,
    private readonly createReader: () => AnalyticsReader,
    private readonly state: Pick<AnalyticsStateStore, 'preferences'>,
    private readonly backgroundIndexMode: () => AnalyticsBackgroundIndexMode,
    private readonly refreshIntervalMs = defaultRefreshIntervalMs,
  ) {}

  reconfigureBackgroundIndex(session: TSession | undefined): void {
    if (!session) return;
    if (this.backgroundIndexMode() === 'off') {
      this.clearTimer(session);
    } else if (session.ready && this.host.isVisible(session) && !session.pass && session.preferences.autoRefreshExplorer) {
      this.startRefresh(session);
    }
  }

  clearTimer(session: TSession): void {
    clearTimeout(session.timer);
    delete session.timer;
  }

  stopRefresh(session: TSession): void {
    this.clearTimer(session);
    if (!session.pass) return;
    session.pass.abort();
    delete session.pass;
    if (session.provider === 'compare') {
      for (const provider of DEFAULT_PROVIDER_ORDER) session.reader.cancel(provider);
    } else {
      session.reader.cancel(session.provider);
    }
  }

  startRefresh(session: TSession, reason: RefreshReason = 'automatic'): void {
    if (!session.ready || !this.host.isVisible(session) || session.pass) return;
    if (session.provider === 'compare') {
      this.startCompareHydration(session, reason);
      return;
    }
    this.clearTimer(session);
    const pass = new AbortController();
    session.pass = pass;
    const provider = session.provider;
    const isCurrent = () => this.host.isVisible(session) && session.pass === pass && session.provider === provider;
    void this.refresh(session, provider, pass.signal, isCurrent, reason).catch(() => {
      if (isCurrent()) {
        this.host.post(session, {
          type: 'analytics:feedback',
          scope: 'indexing',
          level: 'error',
          message: 'Could not load usage analytics. Try refreshing.',
        });
      }
    }).finally(() => {
      if (!isCurrent()) return;
      delete session.pass;
      if (session.preferences.autoRefreshExplorer && this.backgroundIndexMode() !== 'off') {
        session.timer = setTimeout(() => this.startRefresh(session), this.refreshIntervalMs);
      }
    });
  }

  refreshImportedOverlay(session: TSession): void {
    if (typeof session.reader.reapplyImportedOverlay === 'function') {
      const before = session.provider === 'compare' ? undefined : session.reader.snapshot(session.provider);
      void session.reader.reapplyImportedOverlay().then(() => {
        if (!this.host.isVisible(session)) return;
        if (session.provider === 'compare') {
          this.host.post(session, { type: 'analytics:compare', compare: { providers: this.collectSnapshots(session, 'merged') } });
          return;
        }
        const updated = session.reader.snapshot(session.provider);
        if (updated && (!before || (updated !== before && !sameDataValue(before, updated)))) {
          this.host.sendSnapshot(session, updated);
        }
      }, () => undefined);
      return;
    }
    for (const provider of indexedAnalyticsProviders) session.reader.invalidate(provider);
    if (this.host.isVisible(session)) this.startRefresh(session, 'projection');
  }

  collectSnapshots(session: TSession, mode: SnapshotReadMode = 'merged'): ProviderAnalyticsSnapshot[] {
    const snapshots: ProviderAnalyticsSnapshot[] = [];
    for (const provider of DEFAULT_PROVIDER_ORDER) {
      const snap = readSnapshot(session.reader, provider, mode);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  async collectSnapshotsWithHydration(
    session: TSession | undefined,
    mode: SnapshotReadMode = 'merged',
  ): Promise<ProviderAnalyticsSnapshot[]> {
    if (session) {
      if (typeof session.reader.hydrate === 'function') {
        const controller = new AbortController();
        for (const provider of DEFAULT_PROVIDER_ORDER) {
          if (readSnapshot(session.reader, provider, mode)) continue;
          await session.reader.hydrate(provider, controller.signal).catch(() => undefined);
        }
      }
      return this.collectSnapshots(session, mode);
    }
    const reader = this.createReader();
    const controller = new AbortController();
    try {
      const snapshots: ProviderAnalyticsSnapshot[] = [];
      for (const provider of DEFAULT_PROVIDER_ORDER) {
        const hydrated = typeof reader.hydrate === 'function'
          ? await reader.hydrate(provider, controller.signal).catch(() => undefined)
          : undefined;
        const snap = mode === 'live' ? readSnapshot(reader, provider, 'live') : (hydrated ?? reader.snapshot(provider));
        if (snap) snapshots.push(snap);
      }
      return snapshots;
    } finally {
      reader.dispose();
    }
  }

  private async refresh(
    session: TSession,
    provider: Provider,
    signal: AbortSignal,
    isCurrent: () => boolean,
    reason: RefreshReason,
  ): Promise<void> {
    const previousPreferences = session.preferences;
    const wasPreferencesLoaded = Boolean(session.preferencesLoaded);
    const preferences = await this.state.preferences();
    if (!isCurrent()) return;
    const preferencesChanged = !wasPreferencesLoaded || !sameDataValue(previousPreferences, preferences);
    session.preferences = preferences;
    session.preferencesLoaded = true;
    if (preferencesChanged) {
      this.host.post(session, { type: 'analytics:preferences', preferences });
      this.host.onPreferencesUpdated?.(session);
    }
    let beforeRefresh = session.reader.snapshot(provider);
    if (!beforeRefresh) {
      const cached = await session.reader.hydrate(provider, signal);
      if (!isCurrent()) return;
      if (cached) {
        beforeRefresh = cached;
        this.host.sendSnapshot(session, cached);
      }
    } else if (preferencesChanged || reason !== 'automatic') {
      this.host.onCachedSnapshotPresent(session);
    }
    if (reason === 'projection' ||
        (reason === 'automatic' && (!preferences.autoRefreshExplorer || this.backgroundIndexMode() === 'off'))) return;
    const snapshot = await session.reader.refresh(provider, progress => {
      if (isCurrent()) this.host.post(session, { type: 'analytics:progress', provider, progress });
    });
    if (snapshot && isCurrent()) {
      if (!beforeRefresh || (snapshot !== beforeRefresh && !sameDataValue(beforeRefresh, snapshot))) {
        this.host.sendSnapshot(session, snapshot);
      }
      this.host.onSnapshotRefreshed(session);
    }
  }

  private startCompareHydration(session: TSession, reason: RefreshReason): void {
    if (typeof session.reader.hydrate !== 'function' && reason !== 'manual' && reason !== 'projection' && session.preferencesLoaded) return;
    this.clearTimer(session);
    const pass = new AbortController();
    session.pass = pass;
    const isCurrent = () => this.host.isVisible(session) && session.pass === pass && session.provider === 'compare';
    void (async () => {
      if (!session.preferencesLoaded) {
        const preferences = await this.state.preferences().catch(() => undefined);
        if (!isCurrent()) return;
        if (preferences) {
          session.preferences = preferences;
          session.preferencesLoaded = true;
          this.host.post(session, { type: 'analytics:preferences', preferences });
        }
      }
      let updated = reason === 'projection';
      for (const provider of DEFAULT_PROVIDER_ORDER) {
        if (!isCurrent()) return;
        if (!session.reader.snapshot(provider) && typeof session.reader.hydrate === 'function') {
          const cached = await session.reader.hydrate(provider, pass.signal).catch(() => undefined);
          if (cached) updated = true;
        }
        if (reason === 'manual' && isCurrent() && typeof session.reader.refresh === 'function') {
          const refreshed = await session.reader.refresh(provider, () => undefined).catch(() => undefined);
          if (refreshed) updated = true;
        }
      }
      if (updated && isCurrent()) {
        this.host.post(session, { type: 'analytics:compare', compare: { providers: this.collectSnapshots(session, 'merged') } });
        this.host.onCompareUpdated(session);
      }
    })().finally(() => {
      if (isCurrent()) delete session.pass;
    });
  }
}

function readSnapshot(reader: AnalyticsReader, provider: Provider, mode: SnapshotReadMode): ProviderAnalyticsSnapshot | undefined {
  return mode === 'live' ? (reader.liveSnapshot?.(provider) ?? reader.snapshot(provider)) : reader.snapshot(provider);
}
