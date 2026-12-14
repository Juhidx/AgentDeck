import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch, ExportOptions, LocalDataInventoryEntry, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import type { AnalyticsPortableBundleV1, OverlapPolicy, PortableBucketFallback, PortableUsageEntry } from '../../shared/analytics-portable';
import { isProvider, type Provider } from '../../shared/providers';
import { UsageAnalyticsCoordinator } from '../analytics/coordinator';
import { SvgArtifactExporter } from '../analytics/exporter';
import { createImportedUsageOverlay } from '../analytics/imported-overlay';
import { analyticsDirectory } from '../analytics/index-store';
import { isIndexProvider } from '../analytics/index-schema';
import { AnalyticsMaintenance, rebuildAnalyticsIndices, type AnalyticsClearScope } from '../analytics/maintenance';
import { AnalyticsArchiveStore } from '../analytics/portable-archive';
import { PortableUsageExtractor } from '../analytics/portable-extractor';
import { LiteLlmPricingCache } from '../analytics/pricing-cache';
import { builtInPrices } from '../analytics/pricing-rates';
import { PricingCatalog } from '../analytics/pricing';
import { CrossProviderProjectAggregator } from '../analytics/project-aggregator';
import { AccountOwnershipResolver, GitProjectResolver, type PortableProjectIdentity } from '../analytics/project-identity';
import { createUsageAnalyticsRegistry } from '../analytics/registry';
import { analyticsCurrencies, analyticsTimeZone } from '../../shared/analytics-preferences';
import { AnalyticsStateStore } from '../analytics/state';
import { errorCode, json, RuntimeError, writeAtomically } from '../files';
import { repositoryRoot } from '../project-label';
import { AnalyticsReports, analyticsTable, mapConcurrent, selectedProviders, type AnalyticsReportKind, type AnalyticsReportScope } from './analytics-report';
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
  in: { type: 'string' },
  project: { type: 'string' },
  repo: { type: 'string' },
  combined: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  overlap: { type: 'string' },
  scope: { type: 'string' },
  yes: { type: 'boolean' },
  'custom-pricing': { type: 'string' },
} as const;

const readOptions = ['provider', 'period', 'tz', 'currency'] as const;
const commandOptions = {
  summary: readOptions, daily: readOptions, monthly: readOptions, sessions: readOptions,
  projects: [...readOptions, 'combined', 'project'],
  compare: readOptions, insights: readOptions, export: [...readOptions, 'kind', 'format', 'out'],
  archive: ['out', 'in', 'project', 'dry-run', 'overlap'],
  ledger: ['repo'],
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
  if (positionals.length > 1 || (action !== undefined && command !== 'pricing' && command !== 'config' &&
      command !== 'archive' && command !== 'ledger')) return invalidArguments();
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
    case 'archive':
      return archiveCommand(action, values, asJson);
    case 'ledger':
      return ledgerCommand(action, values.repo, asJson);
    default: {
      if (command === 'projects' && values.combined) {
        return combinedProjects(values.project, asJson);
      }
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

async function collectExportSnapshots(
  provider: AnalyticsReportScope['provider'],
  options: { includeImportedOverlay?: boolean } = {},
): Promise<ProviderAnalyticsSnapshot[]> {
  const analytics = new UsageAnalyticsCoordinator(
    createUsageAnalyticsRegistry(),
    undefined,
    options.includeImportedOverlay === false ? undefined : createImportedUsageOverlay(),
  );
  try {
    const results = await mapConcurrent(selectedProviders(provider), 3, selected => analytics.refresh(selected));
    return results.filter((snapshot): snapshot is ProviderAnalyticsSnapshot => snapshot !== undefined);
  } finally {
    analytics.dispose();
  }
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
  } else if ((category === 'preferences' || category === 'pricing' || category === 'advice' || category === 'milestones' || category === 'imported') && provider === 'all') {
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
  const registry = createUsageAnalyticsRegistry();
  const rebuilt = await (async () => {
    try {
      return await rebuildAnalyticsIndices(registry, selectedProviders(provider).filter(isIndexProvider));
    } finally {
      registry.dispose();
    }
  })();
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
    '       agentdeck analytics projects --combined [--project <name>] [--json]',
    '       agentdeck analytics export [--kind <activity-heatmap|amount-heatmap|share-card|summary-table>] [--format <svg|md|csv|json>] [--out <new-file>] [report options]',
    '       agentdeck analytics archive export --out <file> [--project <path-or-name>]',
    '       agentdeck analytics archive import --in <file> [--dry-run] [--overlap <keep-higher|combine>]',
    '       agentdeck analytics ledger <enable|disable|sync|status> [--repo <path>]',
    '       agentdeck analytics pricing [status|refresh]',
    '       agentdeck analytics config [get|set] [--tz <iana|local>] [--currency <code>] [--custom-pricing <json>]',
    '       agentdeck analytics inventory [--provider <provider>]',
    '       agentdeck analytics rebuild [--provider <claude|codex|antigravity|all>]',
    '       agentdeck analytics clear [--scope <index|quarantine|preferences|pricing|advice|milestones|imported>] [--provider <provider>] [--yes]',
    'Report options: --provider <claude|codex|antigravity|copilot|cursor|kimi|all>',
    '                --period <today|7d|30d|all> --tz <iana|local> --currency <code>',
    'All commands accept --json. Read reports default to all providers and all indexed time.',
  ].join('\n') + '\n');
}

async function collectPortableLiveEntries(
  originId: string,
  myAccountKeys: ReadonlySet<string>,
  activeAccountKeys?: ReadonlyMap<Provider, string>,
): Promise<PortableUsageEntry[]> {
  const snapshots = await collectExportSnapshots('all', { includeImportedOverlay: false });
  return new PortableUsageExtractor().extract(snapshots, originId, myAccountKeys, activeAccountKeys);
}

async function isExistingDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(resolve(candidate))).isDirectory();
  } catch {
    return false;
  }
}

async function resolveProjectSelection(
  selector: string,
  entries: readonly PortableUsageEntry[],
  fallbacks: readonly PortableBucketFallback[] = [],
): Promise<PortableProjectIdentity> {
  if (await isExistingDirectory(selector)) {
    return new GitProjectResolver().resolve(resolve(selector));
  }
  const exactKey = entries.find(entry => entry.projectKey === selector) ??
    fallbacks.find(fb => fb.projectKey === selector);
  if (exactKey) return { projectKey: exactKey.projectKey, label: exactKey.projectLabel };

  const normalized = selector.trim().toLowerCase();
  const byLabel = entries.find(entry => entry.projectLabel.toLowerCase() === normalized) ??
    fallbacks.find(fb => fb.projectLabel.toLowerCase() === normalized);
  if (byLabel) return { projectKey: byLabel.projectKey, label: byLabel.projectLabel };

  return new GitProjectResolver().resolve(selector);
}

async function readLedgerFromDirectory(
  archive: AnalyticsArchiveStore,
  directory: string,
): Promise<{ bundle: AnalyticsPortableBundleV1; ledgerEnabled: boolean } | undefined> {
  const bundle = await archive.readProjectLedger(directory).catch(() => undefined);
  if (!bundle) return undefined;
  const ledgerEnabled = await archive.isLedgerEnabled(directory).catch(() => false);
  return { bundle, ledgerEnabled };
}

async function combinedProjects(projectFilter: string | undefined, asJson: boolean): Promise<void> {
  const archive = new AnalyticsArchiveStore();
  const origin = await archive.originId();
  const { myAccountKeys, activeAccountKeys } = await new AccountOwnershipResolver().resolveOwnership();
  const [live, imported] = await Promise.all([
    collectPortableLiveEntries(origin, myAccountKeys, activeAccountKeys),
    archive.loadImported(),
  ]);
  const cwd = resolve(process.cwd());
  const cwdRoot = repositoryRoot(cwd);
  const ledgerDirs = new Set<string>([cwdRoot ?? cwd]);
  let resolvedFilterKey: string | undefined;
  if (projectFilter && await isExistingDirectory(projectFilter)) {
    const dir = resolve(projectFilter);
    const filterRoot = repositoryRoot(dir);
    ledgerDirs.add(filterRoot ?? dir);
    resolvedFilterKey = (await new GitProjectResolver().resolve(dir)).projectKey;
  }
  const projectLedgers = (await Promise.all([...ledgerDirs].map(dir => readLedgerFromDirectory(archive, dir))))
    .filter((entry): entry is { bundle: AnalyticsPortableBundleV1; ledgerEnabled: boolean } => entry !== undefined);
  const aggregator = new CrossProviderProjectAggregator();
  const all = aggregator.aggregate({
    myEntries: [...live, ...imported.entries],
    myFallbacks: imported.bucketFallbacks,
    myAccountKeys,
    projectLedgers,
  });
  const projects = projectFilter
    ? all.filter(p =>
      p.projectKey === projectFilter ||
      (resolvedFilterKey !== undefined && p.projectKey === resolvedFilterKey) ||
      p.label.toLowerCase() === projectFilter.toLowerCase())
    : all;
  output(asJson, { projects }, projects.length
    ? analyticsTable(['Project', 'Providers', 'Turns', 'Processed Tokens'], projects.map(p => [
      p.label, p.myUsage.combined.providersPresent.join(', '), String(p.myUsage.combined.turns), String(p.myUsage.combined.processedTokens),
    ]))
    : 'No combined cross-provider projects found.');
}

async function archiveCommand(action: string | undefined,
  values: { out?: string; in?: string; project?: string; 'dry-run'?: boolean; overlap?: string }, asJson: boolean): Promise<void> {
  const archive = new AnalyticsArchiveStore();
  const { myAccountKeys, activeAccountKeys } = await new AccountOwnershipResolver().resolveOwnership();
  if (action === 'export') {
    if (!values.out) return invalidArguments();
    const origin = await archive.originId();
    const [live, imported] = await Promise.all([
      collectPortableLiveEntries(origin, myAccountKeys, activeAccountKeys),
      archive.loadImported(),
    ]);
    const entries = [...live, ...imported.entries];
    if (values.project) {
      const identity = await resolveProjectSelection(values.project, entries, imported.bucketFallbacks);
      const result = await archive.exportProject(identity, entries, values.out, imported.bucketFallbacks, { createOnly: true });
      return output(asJson, { status: 'exported', scope: 'project', project: identity, entries: result.bundle.entries.length, bytes: result.bytesWritten },
        `Exported ${result.bundle.entries.length} entries (${result.bytesWritten} bytes) for ${identity.label}.`);
    }
    const result = await archive.exportOverall(entries, values.out, imported.bucketFallbacks, { createOnly: true });
    return output(asJson, { status: 'exported', scope: 'overall', entries: result.bundle.entries.length, bytes: result.bytesWritten },
      `Exported ${result.bundle.entries.length} portable entries (${result.bytesWritten} bytes).`);
  }
  if (action === 'import') {
    if (!values.in) return invalidArguments();
    const overlap: OverlapPolicy = values.overlap === 'combine' ? 'combine' : 'keep-higher';
    if (values.overlap !== undefined && values.overlap !== 'keep-higher' && values.overlap !== 'combine') return invalidArguments();
    const origin = await archive.originId();
    const [bundle, liveEntries] = await Promise.all([
      archive.readBundleFile(values.in),
      collectPortableLiveEntries(origin, myAccountKeys, activeAccountKeys),
    ]);
    const preview = await archive.previewImport(bundle, myAccountKeys, liveEntries);
    if (values['dry-run']) {
      return output(asJson, { dryRun: true, preview },
        `Dry run: +${preview.addedCells} added, ${preview.updatedCells} updated, ${preview.skippedDuplicates} duplicates skipped, ${preview.skippedForeignAccountCells} foreign skipped, ${preview.ambiguousOverlaps} ambiguous.`);
    }
    const committed = await archive.commitImport(preview.importSealId, overlap);
    return output(asJson, { dryRun: false, preview: committed },
      `Imported portable archive: +${committed.addedCells} added, ${committed.updatedCells} updated, ${committed.skippedDuplicates} duplicates skipped.`);
  }
  return invalidArguments();
}

async function ledgerCommand(action: string | undefined, repoPath: string | undefined, asJson: boolean): Promise<void> {
  const repo = resolve(repoPath ?? process.cwd());
  const archive = new AnalyticsArchiveStore();
  if (action === 'enable' || action === 'disable') {
    const project = await archive.setLedgerEnabled(repo, action === 'enable');
    return output(asJson, { enabled: action === 'enable', project },
      `${action === 'enable' ? 'Enabled' : 'Disabled'} portable project ledger for ${project.label} (${project.projectKey}).`);
  }
  if (action === 'status') {
    const project = await new GitProjectResolver().resolve(repo);
    const enabled = await archive.isLedgerEnabled(repo);
    const existing = await archive.readProjectLedger(repo).catch(() => undefined);
    return output(asJson, { enabled, project, entries: existing?.entries.length ?? 0 },
      `Ledger for ${project.label}: ${enabled ? 'enabled' : 'disabled'} (${existing?.entries.length ?? 0} entries in .agentdeck/usage.json).`);
  }
  if (action === 'sync') {
    const origin = await archive.originId();
    const { myAccountKeys, activeAccountKeys } = await new AccountOwnershipResolver().resolveOwnership();
    const [live, imported] = await Promise.all([
      collectPortableLiveEntries(origin, myAccountKeys, activeAccountKeys),
      archive.loadImported(),
    ]);
    const result = await archive.syncProjectLedger(repo, [...live, ...imported.entries], myAccountKeys);
    if (result.status === 'disabled') {
      return output(asJson, result, 'Portable project ledger is disabled for this repository. Run agentdeck analytics ledger enable first.');
    }
    return output(asJson, result,
      `Synced ${result.ownedEntries ?? 0} owned entries (preserved ${result.preservedForeignEntries ?? 0} foreign entries) to ${result.ledgerPath}.`);
  }
  return invalidArguments();
}
