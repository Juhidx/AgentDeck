import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch, ExportOptions, LocalDataInventoryEntry, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { isProvider } from '../../shared/providers';
import { UsageAnalyticsCoordinator } from '../analytics/coordinator';
import { SvgArtifactExporter } from '../analytics/exporter';
import { analyticsDirectory } from '../analytics/index-store';
import { isIndexProvider } from '../analytics/index-schema';
import { AnalyticsMaintenance, rebuildAnalyticsIndices, type AnalyticsClearScope } from '../analytics/maintenance';
import { LiteLlmPricingCache } from '../analytics/pricing-cache';
import { builtInPrices } from '../analytics/pricing-rates';
import { PricingCatalog } from '../analytics/pricing';
import { createUsageAnalyticsRegistry } from '../analytics/registry';
import { analyticsCurrencies, analyticsTimeZone } from '../../shared/analytics-preferences';
import { AnalyticsStateStore } from '../analytics/state';
import { errorCode, json, RuntimeError, writeAtomically } from '../files';
import { AnalyticsReports, analyticsTable, selectedProviders, type AnalyticsReportKind, type AnalyticsReportScope } from './analytics-report';
import { print } from './output';

const optionTypes = {
  json: { type: 'boolean' },
  provider: { type: 'string' },
  period: { type: 'string' },
  tz: { type: 'string' },
  currency: { type: 'string' },
  kind: { type: 'string' },
  format: { type: 'string' },
  out: { type: 'string' },
  scope: { type: 'string' },
  yes: { type: 'boolean' },
  'custom-pricing': { type: 'string' },
} as const;

const readOptions = ['provider', 'period', 'tz', 'currency'] as const;
const commandOptions = {
  summary: readOptions, daily: readOptions, monthly: readOptions, sessions: readOptions, projects: readOptions,
  compare: readOptions, insights: readOptions, export: [...readOptions, 'kind', 'format', 'out'],
  pricing: [], config: ['tz', 'currency', 'custom-pricing'], inventory: ['provider'],
  rebuild: ['provider'], clear: ['provider', 'scope', 'yes'],
} as const satisfies Record<string, readonly (keyof typeof optionTypes)[]>;

export async function runAnalytics(args: string[]): Promise<void> {
  const [command, ...options] = args;
  if (!command || command === '--help' || command === '-h') {
    if (options.length) return invalidArguments();
    printHelp();
    return;
  }
  if (!isAnalyticsCommand(command)) return invalidArguments();
  const parsed = readArguments(options);
  if (!parsed) return invalidArguments();
  const { values, positionals } = parsed;
  const allowed: readonly string[] = commandOptions[command];
  if (Object.keys(values).some(key => key !== 'json' && !allowed.includes(key))) return invalidArguments();
  const [action] = positionals;
  if (positionals.length > 1 || (action !== undefined && command !== 'pricing' && command !== 'config')) return invalidArguments();
  const provider = values.provider ?? 'all';
  const period = values.period ?? 'all';
  const timeZone = values.tz === undefined ? undefined : analyticsTimeZone(values.tz);
  const currency = analyticsCurrencies.find(code => code === values.currency);
  if ((provider !== 'all' && !isProvider(provider)) || !isPeriod(period) ||
      (values.tz !== undefined && !timeZone) || (values.currency !== undefined && !currency)) {
    return invalidArguments();
  }

  const asJson = values.json === true;
  switch (command) {
    case 'pricing':
      return pricing(action, asJson);
    case 'config':
      return config(action, {
        ...(timeZone && { timeZone }), ...(currency && { displayCurrency: currency }),
        ...(values['custom-pricing'] !== undefined && { customModelPricingJson: values['custom-pricing'] }),
      }, asJson);
    case 'inventory':
      return inventory(provider, asJson);
    case 'clear':
      return clear(values.scope ?? 'index', provider, values.yes === true, asJson);
    case 'rebuild':
      return rebuild(provider, asJson);
    default: {
      const preferences = await new AnalyticsStateStore().preferences();
      const reportScope: AnalyticsReportScope = {
        provider, period, timeZone: timeZone ?? preferences.timeZone, currency: currency ?? preferences.displayCurrency,
        costDecimals: preferences.costDecimals, weeklyValue: preferences.showWeeklyEquivalentValue,
      };
      return command === 'export' ? exportReport(values, reportScope, preferences, asJson) : report(command, reportScope, asJson);
    }
  }
}

function isAnalyticsCommand(value: string): value is keyof typeof commandOptions {
  return Object.hasOwn(commandOptions, value);
}

function isPeriod(value: string): value is AnalyticsReportScope['period'] {
  return value === 'today' || value === '7d' || value === '30d' || value === 'all';
}

function readArguments(args: string[]) {
  try {
    const parsed = parseArgs({ args, options: optionTypes, allowPositionals: true, tokens: true });
    const names = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== 'option') continue;
      if (names.has(token.name)) return;
      names.add(token.name);
    }
    return parsed;
  } catch (error) {
    if (errorCode(error)?.startsWith('ERR_PARSE_ARGS_')) return;
    throw error;
  }
}

async function report(kind: AnalyticsReportKind, scope: AnalyticsReportScope, asJson: boolean): Promise<void> {
  const view = await new AnalyticsReports().run(kind, scope);
  output(asJson, view.data, asJson ? '' : view.text());
}

async function exportReport(values: { kind?: string; format?: string; out?: string }, scope: AnalyticsReportScope,
  preferences: AnalyticsPreferences, asJson: boolean): Promise<void> {
  const kind = values.kind ?? 'summary-table';
  const format = values.format ?? 'json';
  if (!isExportKind(kind) || !isExportFormat(format) || values.out === '') return invalidArguments();
  if (kind === 'summary-table' && format === 'json') {
    const { data } = await new AnalyticsReports().run('summary', scope);
    const document = { schemaVersion: 1, kind, ...data };
    if (!values.out) return print(document);
    await writeAtomically(resolve(values.out), json(document), { createOnly: true }).catch(error => {
      if (errorCode(error) === 'EEXIST') throw new RuntimeError('The analytics export destination already exists.');
      throw error;
    });
    return output(asJson, { status: 'written', kind, format }, 'Wrote the analytics summary export.');
  }

  const snapshots = await collectExportSnapshots(scope.provider);
  const exporter = new SvgArtifactExporter();
  const options: ExportOptions = {
    provider: scope.provider === 'all' ? 'compare' : scope.provider,
    period: scope.period,
    kind,
    format,
    timeZone: scope.timeZone,
    currency: scope.currency,
    costDecimals: scope.costDecimals,
  };
  const sealed = exporter.preview({ snapshots, options, preferences, dataRevision: 1, pricingRevision: 1 });
  if (!values.out) {
    if (asJson) {
      return print({ status: 'ok', kind, format, previewId: sealed.previewId, bytes: sealed.bytes.byteLength, content: sealed.content });
    }
    process.stdout.write(sealed.content.endsWith('\n') ? sealed.content : `${sealed.content}\n`);
    return;
  }
  await exporter.save(sealed.previewId, resolve(values.out), 1, 1, { createOnly: true }).catch(error => {
    if (errorCode(error) === 'EEXIST') throw new RuntimeError('The analytics export destination already exists.');
    throw error;
  });
  return output(asJson, { status: 'written', kind, format, bytes: sealed.bytes.byteLength, previewId: sealed.previewId },
    `Wrote ${sealed.bytes.byteLength} bytes (${kind}, ${format}).`);
}

function isExportKind(value: string): value is ExportOptions['kind'] {
  return value === 'activity-heatmap' || value === 'amount-heatmap' || value === 'share-card' || value === 'summary-table';
}

function isExportFormat(value: string): value is ExportOptions['format'] {
  return value === 'svg' || value === 'md' || value === 'csv' || value === 'json';
}

async function collectExportSnapshots(provider: AnalyticsReportScope['provider']): Promise<ProviderAnalyticsSnapshot[]> {
  const analytics = new UsageAnalyticsCoordinator(createUsageAnalyticsRegistry());
  const snapshots: ProviderAnalyticsSnapshot[] = [];
  try {
    for (const selected of selectedProviders(provider)) {
      const snapshot = await analytics.refresh(selected);
      if (snapshot) snapshots.push(snapshot);
    }
  } finally {
    analytics.dispose();
  }
  return snapshots;
}

async function pricing(action: string | undefined, asJson: boolean): Promise<void> {
  if (action === 'refresh') {
    const result = await new PricingCatalog().refreshLiteLlm();
    return output(asJson, result, `Refreshed ${result.entryCount} LiteLLM model rates at ${result.fetchedAt}.`);
  }
  if (action !== undefined && action !== 'status') return invalidArguments();
  const cache = await new LiteLlmPricingCache(analyticsDirectory()).load();
  const data = { builtInEntries: builtInPrices.size,
    liteLlm: cache ? { fetchedAt: cache.fetchedAt, entryCount: cache.rates.size } : null };
  output(asJson, data, [`Built-in models ${data.builtInEntries}`, cache
    ? `Cached LiteLLM models ${cache.rates.size}, updated ${cache.fetchedAt}`
    : 'No local LiteLLM pricing cache. Run agentdeck analytics pricing refresh to download it.'].join('\n'));
}

async function config(action: string | undefined, patch: AnalyticsPreferencesPatch, asJson: boolean): Promise<void> {
  const changes = Object.keys(patch).length > 0;
  if ((action !== undefined && action !== 'get' && action !== 'set') ||
      (action === 'get' && changes) || (action === 'set' && !changes)) {
    return invalidArguments();
  }
  const store = new AnalyticsStateStore();
  const preferences = changes ? await store.updatePreferences(patch) : await store.preferences();
  output(asJson, preferences, analyticsTable(['Preference', 'Value'],
    Object.entries(preferences).map(([key, value]) => [key, JSON.stringify(value)])));
}

async function inventory(provider: AnalyticsReportScope['provider'], asJson: boolean): Promise<void> {
  const entries = (await new AnalyticsMaintenance().inventory()).filter(entry => provider === 'all' || entry.provider === provider);
  output(asJson, { entries }, entries.length ? inventoryTable(entries) : 'No matching derived analytics files.');
}

function inventoryTable(entries: readonly LocalDataInventoryEntry[]): string {
  return analyticsTable(['Category', 'Provider', 'Files', 'Bytes'], entries.map(entry => [
    entry.category, entry.provider ?? '—', String(entry.count), String(entry.bytes),
  ]));
}

async function clear(category: string, provider: AnalyticsReportScope['provider'], confirmed: boolean, asJson: boolean): Promise<void> {
  let scope: AnalyticsClearScope;
  if (category === 'index' || category === 'quarantine') {
    if (provider !== 'all' && !isIndexProvider(provider)) return invalidArguments();
    scope = { category, ...(provider !== 'all' && { provider }) };
  } else if ((category === 'preferences' || category === 'pricing' || category === 'advice' || category === 'milestones') && provider === 'all') {
    scope = { category };
  } else return invalidArguments();
  const maintenance = new AnalyticsMaintenance();
  if (confirmed) {
    const removed = await maintenance.clear(scope);
    return output(asJson, { dryRun: false, removed }, `Removed ${removed} derived analytics files.`);
  }
  const targets = (await maintenance.inventory()).filter(entry =>
    entry.category === category && (provider === 'all' || entry.provider === provider));
  const message = targets.length ? `Dry run. Add --yes to clear the listed derived files.\n${inventoryTable(targets)}`
    : 'Dry run. No matching derived analytics files.';
  output(asJson, { dryRun: true, targets }, message);
}

async function rebuild(provider: AnalyticsReportScope['provider'], asJson: boolean): Promise<void> {
  if (provider !== 'all' && !isIndexProvider(provider)) return invalidArguments();
  const rebuilt = await rebuildAnalyticsIndices(createUsageAnalyticsRegistry(),
    selectedProviders(provider).filter(isIndexProvider));
  const results = rebuilt.map(({ provider: selected, snapshot }) => ({ provider: selected, updatedAt: snapshot.updatedAt ?? null }));
  output(asJson, { providers: results }, analyticsTable(['Provider', 'Last rebuilt (UTC)'],
    results.map(result => [result.provider, result.updatedAt ?? 'No configured source root'])));
}

function output(asJson: boolean, data: unknown, text: string): void {
  if (asJson) return print(data);
  process.stdout.write(`${text}\n`);
}

function invalidArguments(): void {
  process.stderr.write('Invalid analytics arguments. Run agentdeck analytics --help for usage.\n');
  process.exitCode = 2;
}

function printHelp(): void {
  process.stdout.write([
    'Usage: agentdeck analytics <summary|daily|monthly|sessions|projects|insights|compare> [report options]',
    '       agentdeck analytics export [--kind <activity-heatmap|amount-heatmap|share-card|summary-table>] [--format <svg|md|csv|json>] [--out <new-file>] [report options]',
    '       agentdeck analytics pricing [status|refresh]',
    '       agentdeck analytics config [get|set] [--tz <iana|local>] [--currency <code>] [--custom-pricing <json>]',
    '       agentdeck analytics inventory [--provider <provider>]',
    '       agentdeck analytics rebuild [--provider <claude|codex|antigravity|all>]',
    '       agentdeck analytics clear [--scope <index|quarantine|preferences|pricing|advice|milestones>] [--provider <provider>] [--yes]',
    'Report options: --provider <claude|codex|antigravity|copilot|cursor|kimi|all>',
    '                --period <today|7d|30d|all> --tz <iana|local> --currency <code>',
    'All commands accept --json. Read reports default to all providers and all indexed time.',
  ].join('\n') + '\n');
}
