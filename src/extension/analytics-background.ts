import type * as vscode from 'vscode';
import type { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { indexedAnalyticsProviders } from '../runtime/analytics/maintenance';
import type { IndexedAnalyticsProvider } from '../shared/analytics';
import type { AnalyticsBackgroundIndexMode } from './settings';

type BackgroundCoordinator = Pick<UsageAnalyticsCoordinator, 'refresh' | 'cancel' | 'dispose'>;

export interface AnalyticsBackgroundIndexerOptions {
  idleDelayMs?: number;
  intervalMs?: number;
  onError?: (provider: IndexedAnalyticsProvider, error: unknown) => void;
}

const defaultIdleDelayMs = 30_000;
const defaultIntervalMs = 300_000;

export class AnalyticsBackgroundIndexer implements vscode.Disposable {
  private readonly idleDelayMs: number;
  private readonly intervalMs: number;
  private readonly onError: ((provider: IndexedAnalyticsProvider, error: unknown) => void) | undefined;
  private coordinator: BackgroundCoordinator | undefined;
  private timer: NodeJS.Timeout | undefined;
  private activePass: AbortController | undefined;
  private activeProvider: IndexedAnalyticsProvider | undefined;
  private focused: boolean;
  private paused = false;
  private disposed = false;

  constructor(
    private readonly enabled: () => boolean,
    private readonly mode: () => AnalyticsBackgroundIndexMode,
    private readonly createCoordinator: () => BackgroundCoordinator,
    focused: boolean,
    options: AnalyticsBackgroundIndexerOptions = {},
  ) {
    this.focused = focused;
    this.idleDelayMs = options.idleDelayMs ?? defaultIdleDelayMs;
    this.intervalMs = options.intervalMs ?? defaultIntervalMs;
    this.onError = options.onError;
    this.schedule(this.idleDelayMs);
  }

  setFocused(focused: boolean): void {
    if (this.disposed || this.focused === focused) return;
    this.focused = focused;
    if (!focused) {
      this.pauseActive();
      return;
    }
    this.schedule(this.idleDelayMs);
  }

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.pauseActive();
      return;
    }
    this.schedule(this.idleDelayMs);
  }

  cancelActive(): void {
    if (this.disposed) return;
    this.pauseActive();
    if (this.canRun()) this.schedule(this.intervalMs);
  }

  reconfigure(): void {
    if (this.disposed) return;
    if (!this.canRun()) {
      this.stopAndRelease();
      return;
    }
    if (!this.activePass && !this.timer) this.schedule(this.idleDelayMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAndRelease();
  }

  private canRun(): boolean {
    return !this.disposed && this.enabled() && this.mode() === 'idle' && this.focused && !this.paused;
  }

  private schedule(delayMs: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.canRun() || this.activePass) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runPass();
    }, delayMs);
  }

  private pauseActive(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.activePass) return;
    this.activePass.abort();
    this.activePass = undefined;
    if (this.activeProvider) {
      this.coordinator?.cancel(this.activeProvider);
      this.activeProvider = undefined;
    }
  }

  private stopAndRelease(): void {
    this.pauseActive();
    if (!this.coordinator) return;
    const coordinator = this.coordinator;
    this.coordinator = undefined;
    coordinator.dispose();
  }

  private async runPass(): Promise<void> {
    if (!this.canRun() || this.activePass) return;
    const pass = new AbortController();
    this.activePass = pass;
    const coordinator = this.coordinator ??= this.createCoordinator();
    try {
      for (const provider of indexedAnalyticsProviders) {
        if (pass.signal.aborted || !this.canRun()) return;
        this.activeProvider = provider;
        try {
          await coordinator.refresh(provider);
        } catch (error) {
          if (!pass.signal.aborted && !this.disposed) this.onError?.(provider, error);
        } finally {
          if (this.activeProvider === provider) this.activeProvider = undefined;
        }
      }
    } finally {
      if (this.activePass === pass) this.activePass = undefined;
      if (this.canRun()) this.schedule(this.intervalMs);
    }
  }
}
