import { analyticsCurrencies, analyticsTimeZone } from '../../shared/analytics-preferences.js';
import { parsePricingOverrides } from '../../shared/analytics-pricing.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch, LocalDataInventoryEntry, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import { formatBytes } from '../../shared/format.js';
import { PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, analyticsPicker, DataTable, textNode, type UsageFormat } from './usage-components.js';
import { AnalyticsViewStore } from './view-store.js';

export type SettingsAction =
  | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch }
  | { type: 'analytics:refreshPricing' }
  | { type: 'analytics:dataAction'; action: 'rebuildIndex' | 'clearQuotaHistory' | 'clearAdvice' | 'clearByokKey' | 'clearImportedBackups' | 'resetUi' | 'clearAllDerived'; provider?: Provider };

const commonTimeZones: readonly (readonly [string, string])[] = [
  ['local', 'System local'],
  ['UTC', 'UTC'],
  ['America/New_York', 'America/New_York'],
  ['America/Chicago', 'America/Chicago'],
  ['America/Los_Angeles', 'America/Los_Angeles'],
  ['Europe/London', 'Europe/London'],
  ['Europe/Berlin', 'Europe/Berlin'],
  ['Europe/Helsinki', 'Europe/Helsinki'],
  ['Asia/Tokyo', 'Asia/Tokyo'],
  ['Asia/Shanghai', 'Asia/Shanghai'],
  ['Asia/Kolkata', 'Asia/Kolkata'],
  ['Australia/Sydney', 'Australia/Sydney'],
];

const decimalsChoices = [['2', '2 decimals'], ['3', '3 decimals'], ['4', '4 decimals']] as const;
const groupings = [['repo', 'Git repo'], ['folder', 'Folder'], ['flat', 'Flat']] as const;
const claudeBackends = [['anthropic', 'Anthropic direct'], ['bedrock', 'AWS Bedrock (+10%)']] as const;
const indexedProviders: readonly Provider[] = ['codex', 'claude', 'antigravity'];

export class SettingsView extends AnalyticsView {
  readonly label = 'Data & Settings';
  private readonly table = new DataTable();
  private syncedPricing: string | undefined;
  private pricingDraft = '';
  private pricingError = '';
  private syncedTimeZone: string | undefined;
  private timeZoneDraft = '';
  private timeZoneError = '';

  constructor(
    private readonly send: (action: SettingsAction) => void,
    private readonly store = new AnalyticsViewStore(),
    private readonly backups?: (update: () => void) => HTMLElement,
  ) { super(); }

  override supports(): boolean {
    return true;
  }

  setInventory(entries: readonly LocalDataInventoryEntry[]): void {
    this.store.setInventory(entries);
  }

  render(_timeline: AnalyticsTimeline, _format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    if (this.syncedPricing !== preferences.customModelPricingJson) {
      this.syncedPricing = preferences.customModelPricingJson;
      this.pricingDraft = preferences.customModelPricingJson;
      this.pricingError = '';
    }
    if (this.syncedTimeZone !== preferences.timeZone) {
      this.syncedTimeZone = preferences.timeZone;
      this.timeZoneDraft = preferences.timeZone;
      this.timeZoneError = '';
    }

    const container = keyed(document.createElement('div'), 'settings-view');
    container.className = 'settings-view';
    container.append(
      this.preferencesCard(preferences, update),
      this.pricingCard(update),
      this.inventoryCard(snapshot.provider),
    );
    if (this.backups) container.append(this.backups(update));
    return [container];
  }

  private preferencesCard(preferences: AnalyticsPreferences, update: () => void): HTMLElement {
    const card = keyed(analyticsCard('Shared preferences'), 'settings-preferences');
    card.append(textNode('p', 'Saved to ~/.agentdeck/analytics/preferences.json and shared with the standalone CLI.'));

    const grid = document.createElement('div');
    grid.className = 'settings-grid';

    const zones = commonTimeZones.some(([id]) => id === preferences.timeZone)
      ? commonTimeZones
      : [...commonTimeZones, [preferences.timeZone, preferences.timeZone] as const];
    grid.append(
      analyticsPicker('Time zone', 'settings-timezone', zones, preferences.timeZone, value => {
        const resolved = analyticsTimeZone(value);
        if (resolved) this.send({ type: 'analytics:patchPreferences', patch: { timeZone: resolved } });
      }),
      analyticsPicker('Display currency', 'settings-currency',
        analyticsCurrencies.map(code => [code, code === 'USD' ? 'USD ($)' : `${code} (≈)`] as const),
        preferences.displayCurrency, value => {
          const currency = analyticsCurrencies.find(code => code === value);
          if (currency) this.send({ type: 'analytics:patchPreferences', patch: { displayCurrency: currency } });
        }),
      analyticsPicker('Cost decimals', 'settings-decimals', decimalsChoices, String(preferences.costDecimals), value => {
        const parsed = Number(value);
        if (parsed === 2 || parsed === 3 || parsed === 4) {
          this.send({ type: 'analytics:patchPreferences', patch: { costDecimals: parsed } });
        }
      }),
      analyticsPicker('Project grouping', 'settings-grouping', groupings, preferences.projectGrouping, value => {
        const grouping = groupings.find(([key]) => key === value)?.[0];
        if (grouping) this.send({ type: 'analytics:patchPreferences', patch: { projectGrouping: grouping } });
      }),
      analyticsPicker('Claude pricing backend', 'settings-claude-backend', claudeBackends, preferences.claudePricingBackend, value => {
        const backend = claudeBackends.find(([key]) => key === value)?.[0];
        if (backend) this.send({ type: 'analytics:patchPreferences', patch: { claudePricingBackend: backend } });
      }),
    );
    card.append(grid);

    const customTz = document.createElement('div');
    customTz.className = 'settings-inline';
    const tzLabel = textNode('label', 'Custom IANA time zone');
    const tzInput = document.createElement('input');
    tzInput.type = 'text';
    tzInput.dataset.focusId = 'settings-timezone-custom';
    tzInput.placeholder = 'e.g. Europe/Helsinki or local';
    tzInput.value = this.timeZoneDraft;
    // Patched handlers run on the retained control, not on this detached template.
    tzInput.oninput = event => {
      if (!(event.currentTarget instanceof HTMLInputElement)) return;
      this.timeZoneDraft = event.currentTarget.value;
      this.timeZoneError = '';
    };
    tzLabel.append(tzInput);
    const tzApply = textNode('button', 'Apply time zone');
    tzApply.type = 'button';
    tzApply.dataset.focusId = 'settings-timezone-apply';
    tzApply.onclick = () => {
      const resolved = analyticsTimeZone(this.timeZoneDraft.trim());
      if (!resolved) {
        this.timeZoneError = 'Enter "local" or a valid IANA time zone name.';
        update();
        return;
      }
      this.timeZoneError = '';
      this.send({ type: 'analytics:patchPreferences', patch: { timeZone: resolved } });
    };
    customTz.append(tzLabel, tzApply);
    card.append(customTz);
    if (this.timeZoneError) {
      const error = textNode('p', this.timeZoneError);
      error.className = 'settings-error';
      error.setAttribute('role', 'alert');
      card.append(error);
    }

    const toggles = document.createElement('div');
    toggles.className = 'settings-toggles';
    toggles.append(
      this.toggle('Compact numbers', 'settings-compact', preferences.compactNumbers,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { compactNumbers: checked } })),
      this.toggle('Show Weekly API-Equivalent Value', 'settings-weekly-value', preferences.showWeeklyEquivalentValue,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { showWeeklyEquivalentValue: checked } })),
      this.toggle('Auto-refresh Explorer while visible', 'settings-auto-refresh', preferences.autoRefreshExplorer,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { autoRefreshExplorer: checked } })),
      this.toggle('Enable Claude content analysis (numeric only)', 'settings-content-analysis', preferences.enableContentAnalysis,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { enableContentAnalysis: checked } })),
      this.toggle('Calibrate Claude content figures to billed totals', 'settings-calibrate-content', preferences.calibrateContentFigures,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { calibrateContentFigures: checked } })),
      this.toggle('Show efficiency chips', 'settings-efficiency', preferences.showEfficiency,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { showEfficiency: checked } })),
      this.toggle('Show deterministic insights', 'settings-insights', preferences.showInsights,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { showInsights: checked } })),
      this.toggle('Show usage diagnostics', 'settings-diagnostics', preferences.showUsageDiagnostics,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { showUsageDiagnostics: checked } })),
      this.toggle('Show costliest Claude turns', 'settings-costliest', preferences.showCostliestTurns,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { showCostliestTurns: checked } })),
      this.toggle('Enable local milestones (vector SVG only)', 'settings-milestones', preferences.enableAchievements,
        checked => this.send({ type: 'analytics:patchPreferences', patch: { enableAchievements: checked } })),
    );
    card.append(toggles);
    card.append(textNode('p', 'Converted display currencies use bundled ECB reference rates with an ≈ prefix (zero network calls). Stored values remain in USD.'));
    return card;
  }

  private pricingCard(update: () => void): HTMLElement {
    const card = keyed(analyticsCard('Pricing catalog and custom overrides'), 'settings-pricing');
    card.append(textNode('p', 'Exact model IDs match before prefix * wildcards. Overrides apply in Strict and Estimated modes, never in Exact mode.'));

    const field = textNode('label', 'Custom model pricing JSON (USD per 1M tokens)');
    field.className = 'settings-textarea-field';
    const textarea = document.createElement('textarea');
    textarea.dataset.focusId = 'settings-custom-pricing';
    textarea.rows = 5;
    textarea.placeholder = '{"my-model": {"input": 3, "output": 15, "cacheRead": 0.3}}';
    textarea.value = this.pricingDraft;
    textarea.oninput = event => {
      if (!(event.currentTarget instanceof HTMLTextAreaElement)) return;
      this.pricingDraft = event.currentTarget.value;
      const parsed = parsePricingOverrides(this.pricingDraft);
      this.pricingError = 'error' in parsed ? parsed.error : '';
    };
    field.append(textarea);
    card.append(field);

    if (this.pricingError) {
      const error = textNode('p', this.pricingError);
      error.className = 'settings-error';
      error.setAttribute('role', 'alert');
      card.append(error);
    }

    const actions = document.createElement('div');
    actions.className = 'analytics-actions settings-actions';
    const save = textNode('button', 'Save pricing overrides');
    save.type = 'button';
    save.dataset.focusId = 'settings-save-pricing';
    save.onclick = () => {
      const parsed = parsePricingOverrides(this.pricingDraft);
      if ('error' in parsed) {
        this.pricingError = parsed.error;
        update();
        return;
      }
      this.pricingError = '';
      this.send({ type: 'analytics:patchPreferences', patch: { customModelPricingJson: this.pricingDraft } });
    };
    const clear = textNode('button', 'Clear overrides');
    clear.type = 'button';
    clear.dataset.focusId = 'settings-clear-pricing';
    clear.onclick = () => {
      this.pricingDraft = '';
      this.pricingError = '';
      update();
      this.send({ type: 'analytics:patchPreferences', patch: { customModelPricingJson: '' } });
    };
    const refreshCatalog = textNode('button', 'Refresh LiteLLM pricing catalog');
    refreshCatalog.type = 'button';
    refreshCatalog.dataset.focusId = 'settings-refresh-pricing';
    refreshCatalog.onclick = () => this.send({ type: 'analytics:refreshPricing' });
    actions.append(save, clear, refreshCatalog);
    card.append(actions);
    card.append(textNode('p', 'LiteLLM pricing refresh is manual only (single-flight, 15s timeout, zero background network calls).'));
    return card;
  }

  private inventoryCard(activeProvider: Provider): HTMLElement {
    const card = keyed(analyticsCard('Local data inventory and maintenance'), 'settings-inventory');
    const inventoryEntries = this.store.inventory;
    if (inventoryEntries === undefined) {
      card.append(textNode('p', 'Loading local data inventory…'));
    } else if (!inventoryEntries.length) {
      card.append(textNode('p', 'No derived analytics files stored under ~/.agentdeck/analytics/.'));
    } else {
      const tableRegion = document.createElement('div');
      tableRegion.className = 'project-summary-scroll';
      tableRegion.setAttribute('role', 'region');
      tableRegion.setAttribute('aria-label', 'Local derived analytics inventory');
      tableRegion.tabIndex = 0;
      tableRegion.append(this.table.render(
        ['Category', 'Provider', 'Files', 'Size', 'Schema', 'Modified', 'Network'],
        inventoryEntries.map(entry => [
          entry.category,
          entry.provider ? PROVIDER_CATALOG[entry.provider].shortName : '—',
          String(entry.count),
          formatBytes(entry.bytes),
          entry.schemaVersion !== undefined ? `v${entry.schemaVersion}` : '—',
          entry.fileModifiedRange ? formatModifiedRange(entry.fileModifiedRange) : '—',
          entry.network === 'manual-pricing-refresh' ? 'Manual pricing refresh' : 'None',
        ]),
      ));
      card.append(tableRegion);
    }

    const actions = document.createElement('div');
    actions.className = 'analytics-actions settings-actions';
    if (indexedProviders.includes(activeProvider)) {
      const rebuildCurrent = textNode('button', `Rebuild ${PROVIDER_CATALOG[activeProvider].shortName} index`);
      rebuildCurrent.type = 'button';
      rebuildCurrent.dataset.focusId = 'settings-rebuild-provider';
      rebuildCurrent.onclick = () => this.send({ type: 'analytics:dataAction', action: 'rebuildIndex', provider: activeProvider });
      actions.append(rebuildCurrent);
    }
    const rebuildAll = textNode('button', 'Rebuild all indexes');
    rebuildAll.type = 'button';
    rebuildAll.dataset.focusId = 'settings-rebuild-all';
    rebuildAll.onclick = () => this.send({ type: 'analytics:dataAction', action: 'rebuildIndex' });
    const resetPrefs = textNode('button', 'Reset UI and sharing');
    resetPrefs.type = 'button';
    resetPrefs.dataset.focusId = 'settings-reset-prefs';
    resetPrefs.onclick = () => this.send({ type: 'analytics:dataAction', action: 'resetUi' });
    const clearAdvice = textNode('button', 'Clear advice data');
    clearAdvice.type = 'button';
    clearAdvice.dataset.focusId = 'settings-clear-advice';
    clearAdvice.onclick = () => this.send({ type: 'analytics:dataAction', action: 'clearAdvice' });
    const clearByokKey = textNode('button', 'Clear BYOK secret');
    clearByokKey.type = 'button';
    clearByokKey.dataset.focusId = 'settings-clear-byok-key';
    clearByokKey.onclick = () => this.send({ type: 'analytics:dataAction', action: 'clearByokKey' });
    const clearImported = textNode('button', 'Clear imported backups');
    clearImported.type = 'button';
    clearImported.dataset.focusId = 'settings-clear-imported';
    clearImported.onclick = () => this.send({ type: 'analytics:dataAction', action: 'clearImportedBackups' });
    const clearAll = textNode('button', 'Clear all derived data');
    clearAll.type = 'button';
    clearAll.dataset.focusId = 'settings-clear-all';
    clearAll.onclick = () => this.send({ type: 'analytics:dataAction', action: 'clearAllDerived' });
    const history = textNode('button', 'Clear quota history…');
    history.type = 'button';
    history.dataset.focusId = 'settings-clear-history';
    history.onclick = () => this.send({ type: 'analytics:dataAction', action: 'clearQuotaHistory', provider: activeProvider });
    actions.append(rebuildAll, history, resetPrefs, clearAdvice, clearByokKey, clearImported, clearAll);
    card.append(actions);
    card.append(textNode('p', 'Rebuild and clear actions require confirmation. Choose a separate history scope to clear quota observations. Provider source logs and credentials are never modified.'));
    return card;
  }

  private toggle(labelText: string, focusId: string, checked: boolean, onChange: (value: boolean) => void): HTMLLabelElement {
    const label = document.createElement('label');
    label.className = 'settings-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.focusId = focusId;
    input.checked = checked;
    input.onchange = event => {
      if (event.currentTarget instanceof HTMLInputElement) onChange(event.currentTarget.checked);
    };
    label.append(input, document.createTextNode(` ${labelText}`));
    return label;
  }
}

function formatModifiedRange(range: { oldest: string; newest: string }): string {
  const oldest = range.oldest.slice(0, 10);
  const newest = range.newest.slice(0, 10);
  return oldest === newest ? oldest : `${oldest} – ${newest}`;
}
