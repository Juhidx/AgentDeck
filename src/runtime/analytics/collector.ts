import type { AnalyticsUtcHourIndexV1, IndexedAnalyticsProvider, IndexingProgress, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import { RuntimeError } from '../files';
import type { AnalyticsIndexTarget } from './index-schema';
import { AnalyticsIndexStore } from './index-store';

export interface AnalyticsRefresh {
  signal: AbortSignal;
  reportProgress(progress: IndexingProgress): void;
  rebuild?: boolean;
}

export interface UsageAnalyticsCollector {
  readonly provider: Provider;
  cached?(signal: AbortSignal): Promise<ProviderAnalyticsSnapshot | undefined>;
  refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot>;
  dispose?(): void;
}

export interface AnalyticsRootScan {
  checkpoint: AnalyticsUtcHourIndexV1 | undefined;
  budgetExhausted: boolean;
}

export abstract class IncrementalLogAnalyticsCollector implements UsageAnalyticsCollector {
  protected constructor(readonly provider: IndexedAnalyticsProvider, private readonly store = new AnalyticsIndexStore()) {}

  async cached(signal: AbortSignal): Promise<ProviderAnalyticsSnapshot | undefined> {
    const roots = await this.roots(signal);
    signal.throwIfAborted();
    const loaded = await Promise.all(roots.map(root => this.store.read({ provider: this.provider, homeHash: root.homeHash })));
    signal.throwIfAborted();
    const indices = loaded.filter((index): index is AnalyticsUtcHourIndexV1 => index !== undefined);
    if (indices.length) return this.project(indices);
  }

  async refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot> {
    const indices: AnalyticsUtcHourIndexV1[] = [];
    request.signal.throwIfAborted();
    for (const root of await this.roots(request.signal)) {
      request.signal.throwIfAborted();
      const target = { provider: this.provider, homeHash: root.homeHash };
      const index = request.rebuild
        ? await this.store.rebuild(target, () => this.rebuildRoot(root, request), request.signal)
        : await this.store.update(target, async current => (await this.scanRoot(root, current, request)).checkpoint, request.signal);
      if (index) indices.push(index);
    }
    request.signal.throwIfAborted();
    const snapshot = await this.project(indices);
    request.signal.throwIfAborted();
    return snapshot;
  }

  protected abstract roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]>;
  protected abstract scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    request: AnalyticsRefresh): Promise<AnalyticsRootScan>;
  protected abstract project(indices: readonly AnalyticsUtcHourIndexV1[]): ProviderAnalyticsSnapshot | Promise<ProviderAnalyticsSnapshot>;

  protected requireCompleteManifest(request: AnalyticsRefresh, bounded: boolean): void {
    if (request.rebuild && bounded) {
      throw new RuntimeError('The analytics rebuild exceeded the source file limit. The previous checkpoint for this root was retained.');
    }
  }

  private async rebuildRoot(root: AnalyticsLogRoot, request: AnalyticsRefresh): Promise<AnalyticsUtcHourIndexV1> {
    let current: AnalyticsUtcHourIndexV1 | undefined;
    for (;;) {
      request.signal.throwIfAborted();
      const { checkpoint, budgetExhausted } = await this.scanRoot(root, current, request);
      if (!budgetExhausted) {
        return checkpoint ?? current ?? {
          provider: this.provider, homeHash: root.homeHash, schemaVersion: 1, updatedAt: new Date().toISOString(), files: {},
        };
      }
      if (!checkpoint || (current && !advancesCheckpoint(current, checkpoint))) {
        throw new RuntimeError('The analytics rebuild could not advance. The previous checkpoint for this root was retained.');
      }
      // Reuse private cursors across scan passes and publish only once the root has been rebuilt.
      current = checkpoint;
    }
  }
}

function advancesCheckpoint(previous: AnalyticsUtcHourIndexV1, next: AnalyticsUtcHourIndexV1): boolean {
  return Object.entries(next.files).some(([handle, file]) => {
    const before = previous.files[handle];
    return !before || file.byteOffset > before.byteOffset || (file.content?.offset ?? 0) > (before.content?.offset ?? 0) ||
      file.dev !== before.dev || file.ino !== before.ino || file.size < before.size;
  });
}

export interface AnalyticsLogRoot extends Pick<AnalyticsIndexTarget, 'homeHash'> {
  directory: string;
}

export abstract class HookActivityAnalyticsCollector implements UsageAnalyticsCollector {
  protected constructor(readonly provider: Provider) {}

  async refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot> {
    request.signal.throwIfAborted();
    const activity = await this.readActivity(request.signal);
    const hookSessions = activity.history;
    request.signal.throwIfAborted();
    return {
      provider: this.provider,
      capabilities: {
        tokens: false, costs: false, sessions: true, projects: Boolean(hookSessions), content: false, branches: false, quotaHistory: false,
      },
      ...(hookSessions ? { hookSessions, activity: { sessions: activity.sessions, turns: activity.turns ?? 0 } } : { activity }),
    };
  }

  protected abstract readActivity(signal: AbortSignal): Promise<NonNullable<ProviderAnalyticsSnapshot['activity']> & { history?: ProviderAnalyticsSnapshot['hookSessions'] }>;
}
