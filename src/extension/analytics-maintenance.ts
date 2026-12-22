import * as vscode from 'vscode';
import { isIndexProvider } from '../runtime/analytics/index-schema';
import { AnalyticsMaintenance, indexedAnalyticsProviders, rebuildAnalyticsIndices, type AnalyticsClearScope } from '../runtime/analytics/maintenance';
import type { ByokSecretProvider } from '../runtime/analytics/advice';
import { PricingCatalog } from '../runtime/analytics/pricing';
import { createUsageAnalyticsRegistry, type UsageAnalyticsRegistry } from '../runtime/analytics/registry';
import type { IndexedAnalyticsProvider, IndexingProgress, LocalDataInventoryEntry } from '../shared/analytics';
import { formatBytes } from '../shared/format';
import { PROVIDER_CATALOG, type Provider } from '../shared/providers';

export interface AnalyticsMutationEvent {
  providers?: readonly IndexedAnalyticsProvider[];
  preferencesChanged?: boolean;
  resetUi?: boolean;
  adviceChanged?: boolean;
  importedChanged?: boolean;
  cancelOnly?: boolean;
}

export interface AnalyticsMaintenanceOutcome {
  level: 'info' | 'warn';
  message: string;
  changed: boolean;
}

type MaintenanceUi = Pick<typeof vscode.window, 'showQuickPick' | 'showWarningMessage' | 'showInformationMessage' | 'withProgress'>;

interface ClearSelection {
  label: string;
  description: string;
  scopes: readonly AnalyticsClearScope[];
  providers: readonly IndexedAnalyticsProvider[];
  preferencesChanged: boolean;
}

export class AnalyticsMaintenanceController implements vscode.Disposable {
  private activeRebuild: AbortController | undefined;
  private activeRebuildTask: Promise<void> | undefined;
  private disposed = false;

  constructor(
    private readonly enabled: () => boolean,
    private readonly createRegistry: () => Pick<UsageAnalyticsRegistry, 'get'> & Partial<Pick<UsageAnalyticsRegistry, 'dispose'>> = () => createUsageAnalyticsRegistry(),
    private readonly maintenance: Pick<AnalyticsMaintenance, 'inventory' | 'clear'> = new AnalyticsMaintenance(),
    private readonly pricing: Pick<PricingCatalog, 'refreshLiteLlm'> = new PricingCatalog(),
    private readonly onDidMutate: (event: AnalyticsMutationEvent) => void = () => undefined,
    private readonly ui: MaintenanceUi = vscode.window,
    private readonly byokSecrets?: Pick<ByokSecretProvider, 'delete'>,
  ) {}

  inventory(): Promise<LocalDataInventoryEntry[]> {
    return this.maintenance.inventory();
  }

  async refreshPricing(notify = false): Promise<AnalyticsMaintenanceOutcome> {
    if (!this.enabled() || this.disposed) {
      return { level: 'warn', message: 'Usage analytics is disabled.', changed: false };
    }
    try {
      const result = await this.pricing.refreshLiteLlm();
      if (this.disposed) return { level: 'info', message: 'Pricing refresh cancelled.', changed: false };
      this.onDidMutate({ providers: indexedAnalyticsProviders });
      const message = `Refreshed ${result.entryCount} LiteLLM model rates.`;
      if (notify) void this.ui.showInformationMessage(message);
      return { level: 'info', message, changed: true };
    } catch {
      const message = 'Could not refresh the LiteLLM pricing catalog. Existing local rates remain active.';
      if (notify) void this.ui.showWarningMessage(message);
      return { level: 'warn', message, changed: false };
    }
  }

  async rebuildIndex(provider?: Provider | 'all', options: { notify?: boolean;
    onProgress?: (provider: IndexedAnalyticsProvider, progress: IndexingProgress) => void } = {}): Promise<AnalyticsMaintenanceOutcome> {
    if (!this.enabled() || this.disposed) {
      return { level: 'warn', message: 'Usage analytics is disabled.', changed: false };
    }
    const targets = await this.resolveRebuildTargets(provider);
    if (!targets) return { level: 'info', message: 'Index rebuild cancelled.', changed: false };
    if (!targets.length) {
      const message = 'Only Codex, Claude Code, and Antigravity have derived usage indices to rebuild.';
      if (options.notify) void this.ui.showInformationMessage(message);
      return { level: 'warn', message, changed: false };
    }

    const names = targets.map(target => PROVIDER_CATALOG[target].name).join(', ');
    const confirm = 'Rebuild Index';
    const choice = await this.ui.showWarningMessage(
      `Rebuild derived usage analytics index for ${names} under ~/.agentdeck/analytics/? Provider source logs are read-only and will not be modified.`,
      { modal: true },
      confirm,
    );
    if (choice !== confirm || this.disposed) return { level: 'info', message: 'Index rebuild cancelled.', changed: false };

    const previousRebuild = this.activeRebuild;
    const previousTask = this.activeRebuildTask;
    previousRebuild?.abort();
    const controller = new AbortController();
    this.activeRebuild = controller;
    this.onDidMutate({ providers: targets, cancelOnly: true });
    if (previousTask) {
      await previousTask.catch(() => undefined);
    }
    if (this.disposed || this.activeRebuild !== controller || controller.signal.aborted) {
      return { level: 'info', message: 'Index rebuild cancelled.', changed: false };
    }
    let finishTask: (() => void) | undefined;
    const currentTask = new Promise<void>(resolve => { finishTask = resolve; });
    this.activeRebuildTask = currentTask;
    try {
      const run = async () => {
        const registry = this.createRegistry();
        try {
          return await rebuildAnalyticsIndices(registry, targets, {
            signal: controller.signal,
            ...(options.onProgress && { onProgress: options.onProgress }),
          });
        } finally {
          registry.dispose?.();
        }
      };
      if (options.notify) {
        await this.ui.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: `AgentDeck: Rebuilding usage index (${names})`,
          cancellable: true,
        }, async (_progress, token) => {
          const cancelListener = token.onCancellationRequested(() => controller.abort());
          try {
            return await run();
          } finally {
            cancelListener?.dispose();
          }
        });
      } else {
        await run();
      }
      if (this.disposed || controller.signal.aborted) {
        return { level: 'info', message: 'Index rebuild cancelled.', changed: false };
      }
      this.onDidMutate({ providers: targets });
      const message = `Rebuilt usage analytics index for ${names}.`;
      if (options.notify) void this.ui.showInformationMessage(message);
      return { level: 'info', message, changed: true };
    } catch {
      if (controller.signal.aborted || this.disposed) {
        return { level: 'info', message: 'Index rebuild cancelled.', changed: false };
      }
      const message = `Could not rebuild usage analytics index for ${names}.`;
      if (options.notify) void this.ui.showWarningMessage(message);
      return { level: 'warn', message, changed: false };
    } finally {
      finishTask?.();
      if (this.activeRebuildTask === currentTask) this.activeRebuildTask = undefined;
      if (this.activeRebuild === controller) this.activeRebuild = undefined;
    }
  }

  async clearDerivedData(mode: 'pick' | 'all' | 'resetUi' | 'clearAdvice' | 'clearByokKey' | 'clearImportedBackups' = 'pick', provider?: Provider,
    notify = false): Promise<AnalyticsMaintenanceOutcome> {
    if (!this.enabled() || this.disposed) {
      return { level: 'warn', message: 'Usage analytics is disabled.', changed: false };
    }
    if (mode === 'clearByokKey') {
      const confirm = 'Clear BYOK Secret';
      const choice = await this.ui.showWarningMessage(
        'Remove the stored BYOK AI Advice API key from VS Code SecretStorage? Analytics indices and preferences will not be modified.',
        { modal: true },
        confirm,
      );
      if (choice !== confirm || this.disposed) return { level: 'info', message: 'Clear BYOK secret cancelled.', changed: false };
      try {
        await this.byokSecrets?.delete();
      } catch {
        const message = 'Could not remove BYOK API key from VS Code SecretStorage. Try again.';
        if (notify) void this.ui.showWarningMessage(message);
        return { level: 'warn', message, changed: false };
      }
      this.onDidMutate({ adviceChanged: true });
      const message = 'Removed BYOK API key from VS Code SecretStorage.';
      if (notify) void this.ui.showInformationMessage(message);
      return { level: 'info', message, changed: true };
    }
    let entries: LocalDataInventoryEntry[];
    try {
      entries = await this.maintenance.inventory();
    } catch {
      const message = 'Could not read local analytics inventory. Try again.';
      if (notify) void this.ui.showWarningMessage(message);
      return { level: 'warn', message, changed: false };
    }
    if (this.disposed) return { level: 'info', message: 'Clear derived data cancelled.', changed: false };

    const selection = await this.resolveClearSelection(mode, provider, entries);
    if (!selection) return { level: 'info', message: 'Clear derived data cancelled.', changed: false };
    if (!selection.scopes.length && mode !== 'resetUi') {
      const message = 'No matching derived analytics files under ~/.agentdeck/analytics/.';
      if (notify) void this.ui.showInformationMessage(message);
      return { level: 'info', message, changed: false };
    }

    const reset = mode === 'resetUi';
    const confirm = reset ? 'Reset UI and sharing' : 'Clear Derived Data';
    const choice = await this.ui.showWarningMessage(
      reset ? 'Reset shared analytics display, timezone, pricing overrides, grouping, analysis, advice settings and auto-refresh to defaults? This clears Explorer filters, sharing destinations and pending previews. Stored API keys, imported backups and provider logs are preserved.' :
        `Clear ${selection.label} (${selection.description}) under ~/.agentdeck/analytics/? Provider source logs and credentials will not be modified.`,
      { modal: true },
      confirm,
    );
    if (choice !== confirm || this.disposed || !this.enabled()) return { level: 'info', message: 'Clear derived data cancelled.', changed: false };

    if (selection.providers.length) this.onDidMutate({ providers: selection.providers, cancelOnly: true });
    let removed = 0;
    try {
      for (const scope of selection.scopes) {
        removed += await this.maintenance.clear(scope);
      }
      if (this.disposed) return { level: 'info', message: 'Clear derived data cancelled.', changed: false };
      const adviceChanged = selection.scopes.some(scope => scope.category === 'advice');
      const importedChanged = selection.scopes.some(scope => scope.category === 'imported');
      this.onDidMutate({
        providers: selection.providers,
        preferencesChanged: selection.preferencesChanged,
        ...(reset && { resetUi: true }),
        adviceChanged,
        importedChanged,
      });
      if (reset) return { level: 'info', message: 'Analytics UI and sharing preferences reset.', changed: true };
      const message = removed > 0
        ? `Cleared ${removed} derived analytics ${removed === 1 ? 'file' : 'files'}.`
        : 'No matching derived analytics files were present.';
      if (notify) void this.ui.showInformationMessage(message);
      return { level: 'info', message, changed: removed > 0 };
    } catch {
      const message = 'Could not clear derived analytics data. Try again.';
      if (notify) void this.ui.showWarningMessage(message);
      return { level: 'warn', message, changed: false };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.activeRebuild?.abort();
    this.activeRebuild = undefined;
  }

  private async resolveRebuildTargets(provider?: Provider | 'all'): Promise<readonly IndexedAnalyticsProvider[] | undefined> {
    if (provider === 'all') return indexedAnalyticsProviders;
    if (provider !== undefined) return isIndexProvider(provider) ? [provider] : [];
    const items: (vscode.QuickPickItem & { targets: readonly IndexedAnalyticsProvider[] })[] = [
      { label: 'All indexed providers', description: 'Codex, Claude Code, Antigravity', targets: indexedAnalyticsProviders },
      ...indexedAnalyticsProviders.map(id => ({
        label: PROVIDER_CATALOG[id].name,
        description: `Rebuild ${PROVIDER_CATALOG[id].shortName} derived index`,
        targets: [id] as const,
      })),
    ];
    const picked = await this.ui.showQuickPick(items, { placeHolder: 'Choose which derived analytics index to rebuild' });
    return picked?.targets;
  }

  private async resolveClearSelection(mode: 'pick' | 'all' | 'resetUi' | 'clearAdvice' | 'clearImportedBackups', provider: Provider | undefined,
    entries: readonly LocalDataInventoryEntry[]): Promise<ClearSelection | undefined> {
    const clearable = entries.filter(entry => entry.category !== 'salt');
    if (mode === 'clearImportedBackups') {
      const imported = clearable.filter(entry => entry.category === 'imported');
      return {
        label: 'imported portable analytics backups',
        description: summarizeEntries(imported),
        scopes: imported.length ? [{ category: 'imported' }] : [],
        providers: [],
        preferencesChanged: false,
      };
    }
    if (mode === 'clearAdvice') {
      const adviceEntries = clearable.filter(entry => entry.category === 'advice');
      return {
        label: 'saved BYOK advice feedback data',
        description: summarizeEntries(adviceEntries),
        scopes: adviceEntries.length ? [{ category: 'advice' }] : [],
        providers: [],
        preferencesChanged: false,
      };
    }
    if (mode === 'resetUi') {
      const prefs = clearable.filter(entry => entry.category === 'preferences');
      return {
        label: 'shared analytics preferences',
        description: summarizeEntries(prefs),
        scopes: prefs.length ? [{ category: 'preferences' }] : [],
        providers: indexedAnalyticsProviders,
        preferencesChanged: true,
      };
    }
    if (mode === 'all') {
      if (provider !== undefined) {
        if (!isIndexProvider(provider)) return { label: '', description: '', scopes: [], providers: [], preferencesChanged: false };
        const matched = clearable.filter(entry =>
          (entry.category === 'index' || entry.category === 'quarantine') && entry.provider === provider);
        const scopes: AnalyticsClearScope[] = [];
        if (matched.some(entry => entry.category === 'index')) scopes.push({ category: 'index', provider });
        if (matched.some(entry => entry.category === 'quarantine')) scopes.push({ category: 'quarantine', provider });
        return {
          label: `${PROVIDER_CATALOG[provider].name} derived index data`,
          description: summarizeEntries(matched),
          scopes,
          providers: [provider],
          preferencesChanged: false,
        };
      }
      const scopes = scopesForEntries(clearable);
      return {
        label: 'all derived analytics data',
        description: summarizeEntries(clearable),
        scopes,
        providers: indexedAnalyticsProviders,
        preferencesChanged: clearable.some(entry => entry.category === 'preferences'),
      };
    }

    if (!clearable.length) return { label: '', description: '', scopes: [], providers: [], preferencesChanged: false };
    const options: (vscode.QuickPickItem & { selection: ClearSelection })[] = [{
      label: 'All derived analytics data',
      description: summarizeEntries(clearable),
      selection: {
        label: 'all derived analytics data',
        description: summarizeEntries(clearable),
        scopes: scopesForEntries(clearable),
        providers: indexedAnalyticsProviders,
        preferencesChanged: clearable.some(entry => entry.category === 'preferences'),
      },
    }];
    for (const entry of clearable) {
      const selection = entryToSelection(entry);
      if (selection) options.push({ label: selection.label, description: selection.description, selection });
    }
    const picked = await this.ui.showQuickPick(options, { placeHolder: 'Select derived analytics files to clear' });
    return picked?.selection;
  }
}

function scopesForEntries(entries: readonly LocalDataInventoryEntry[]): AnalyticsClearScope[] {
  const scopes: AnalyticsClearScope[] = [];
  if (entries.some(entry => entry.category === 'index')) scopes.push({ category: 'index' });
  if (entries.some(entry => entry.category === 'quarantine')) scopes.push({ category: 'quarantine' });
  if (entries.some(entry => entry.category === 'pricing')) scopes.push({ category: 'pricing' });
  if (entries.some(entry => entry.category === 'advice')) scopes.push({ category: 'advice' });
  if (entries.some(entry => entry.category === 'milestones')) scopes.push({ category: 'milestones' });
  if (entries.some(entry => entry.category === 'imported')) scopes.push({ category: 'imported' });
  if (entries.some(entry => entry.category === 'preferences')) scopes.push({ category: 'preferences' });
  return scopes;
}

function entryToSelection(entry: LocalDataInventoryEntry): ClearSelection | undefined {
  const description = summarizeEntries([entry]);
  if (entry.category === 'index') {
    const label = entry.provider ? `${PROVIDER_CATALOG[entry.provider].name} derived index` : 'Derived usage indices';
    return {
      label, description,
      scopes: [{ category: 'index', ...(entry.provider && { provider: entry.provider }) }],
      providers: entry.provider ? [entry.provider] : indexedAnalyticsProviders,
      preferencesChanged: false,
    };
  }
  if (entry.category === 'quarantine') {
    const label = entry.provider ? `${PROVIDER_CATALOG[entry.provider].name} quarantined files` : 'Quarantined analytics files';
    return {
      label, description,
      scopes: [{ category: 'quarantine', ...(entry.provider && { provider: entry.provider }) }],
      providers: [],
      preferencesChanged: false,
    };
  }
  if (entry.category === 'pricing') {
    return { label: 'Cached LiteLLM pricing catalog', description, scopes: [{ category: 'pricing' }],
      providers: indexedAnalyticsProviders, preferencesChanged: false };
  }
  if (entry.category === 'preferences') {
    return { label: 'Shared analytics preferences', description, scopes: [{ category: 'preferences' }],
      providers: indexedAnalyticsProviders, preferencesChanged: true };
  }
  if (entry.category === 'advice') {
    return { label: 'Saved advice feedback', description, scopes: [{ category: 'advice' }],
      providers: [], preferencesChanged: false };
  }
  if (entry.category === 'milestones') {
    return { label: 'Local milestone records', description, scopes: [{ category: 'milestones' }],
      providers: [], preferencesChanged: false };
  }
  if (entry.category === 'imported') {
    return { label: 'Imported portable analytics backups', description, scopes: [{ category: 'imported' }],
      providers: [], preferencesChanged: false };
  }
}

function summarizeEntries(entries: readonly LocalDataInventoryEntry[]): string {
  const files = entries.reduce((sum, entry) => sum + entry.count, 0);
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  return `${files} ${files === 1 ? 'file' : 'files'}, ${formatBytes(bytes)}`;
}
