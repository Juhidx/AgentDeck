import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type {
  AnalyticsPreferences, ExportOptions, ExportPalette, ExportScale, ExportTheme,
  ProviderAnalyticsSnapshot,
} from '../../shared/analytics';
import { emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets';
import { formatAnalyticsCost } from '../../shared/analytics-currency';
import { escapeXml } from '../../shared/analytics-milestones';
import { AnalyticsTimeline } from '../../shared/analytics-timeline';
import { PROVIDER_CATALOG } from '../../shared/providers';
import { PricingCatalog, priceUsageTokens } from './pricing';
import { PricingOverrides } from './pricing-rates';
import { writeAtomically } from '../files';

export type PreviewFormat = 'svg-heatmap' | 'svg-amount' | 'svg-card' | 'markdown' | 'csv' | 'json';

export interface SealedExportPreview {
  previewId: string;
  format: PreviewFormat;
  content: string;
  bytes: Buffer;
  dataRevision: number;
  pricingRevision: number;
  suggestedFileName: string;
}

export interface ExportMaterializeInput {
  snapshots: readonly ProviderAnalyticsSnapshot[];
  options: ExportOptions;
  preferences: AnalyticsPreferences;
  dataRevision: number;
  pricingRevision: number;
}

export interface ExportRenderContext {
  pricing: PricingCatalog;
  snapshots: readonly ProviderAnalyticsSnapshot[];
  options: ExportOptions;
  timeZone: string;
  currency: AnalyticsPreferences['displayCurrency'];
  costDecimals: AnalyticsPreferences['costDecimals'];
  rangeDays: 30 | 90 | 365;
  scale: ExportScale;
  palette: ExportPalette;
  theme: ExportTheme;
  now: number;
}

export type ExportRendererKey = ExportOptions['format'] | `${ExportOptions['format']}:${ExportOptions['kind']}`;

export interface ExportRenderer {
  readonly format: PreviewFormat;
  readonly extension: string;
  render(context: ExportRenderContext): string;
}

/**
 * Strategy registry mapping `(format, kind)` export selections to dedicated renderers.
 */
export class ExportRendererRegistry {
  private readonly renderers = new Map<ExportRendererKey, ExportRenderer>();

  register(key: ExportRendererKey, renderer: ExportRenderer): this {
    this.renderers.set(key, renderer);
    return this;
  }

  resolve(options: Pick<ExportOptions, 'format' | 'kind'>): ExportRenderer {
    const renderer =
      this.renderers.get(`${options.format}:${options.kind}`) ??
      this.renderers.get(options.format) ??
      this.renderers.get('json');
    if (!renderer) throw new Error(`No export renderer registered for ${options.format}:${options.kind}.`);
    return renderer;
  }
}

export function createDefaultExportRendererRegistry(): ExportRendererRegistry {
  return new ExportRendererRegistry()
    .register('svg:activity-heatmap', {
      format: 'svg-heatmap',
      extension: 'svg',
      render: ({ snapshots, rangeDays, scale, palette, theme, timeZone, now }) =>
        renderActivityHeatmapSvg(snapshots, { rangeDays, scale, palette, theme, timeZone, now }),
    })
    .register('svg:amount-heatmap', {
      format: 'svg-amount',
      extension: 'svg',
      render: ({ snapshots, rangeDays, scale, palette, theme, timeZone, currency, costDecimals, now, pricing }) =>
        renderAmountHeatmapSvg(snapshots, { pricing, rangeDays, scale, palette, theme, timeZone, currency, costDecimals, now }),
    })
    .register('svg:share-card', {
      format: 'svg-card',
      extension: 'svg',
      render: ({ snapshots, options, theme, timeZone, currency, costDecimals, now }) =>
        renderShareCardSvg(snapshots, { sections: options.sections, period: options.period, theme, timeZone, currency, costDecimals, now }),
    })
    .register('md', {
      format: 'markdown',
      extension: 'md',
      render: ({ snapshots, options, timeZone, currency, costDecimals, now }) =>
        renderMarkdownSummary(snapshots, { period: options.period, timeZone, currency, costDecimals, now }),
    })
    .register('csv', {
      format: 'csv',
      extension: 'csv',
      render: ({ snapshots, options, timeZone, currency, costDecimals, now }) =>
        renderCsvSummary(snapshots, { period: options.period, timeZone, currency, costDecimals, now }),
    })
    .register('json', {
      format: 'json',
      extension: 'json',
      render: ({ snapshots, options, timeZone, currency, costDecimals, now }) =>
        renderJsonSummary(snapshots, { period: options.period, timeZone, currency, costDecimals, now }),
    });
}

const defaultExportRendererRegistry = createDefaultExportRendererRegistry();

const palettes: Record<ExportPalette, readonly [string, string, string, string, string]> = {
  ocean: ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'],
  amber: ['#161b22', '#4a2c0a', '#7c470b', '#b86b11', '#f0a030'],
  violet: ['#161b22', '#2d1b4e', '#4c2889', '#794bc4', '#b180d7'],
};

const lightPalettes: Record<ExportPalette, readonly [string, string, string, string, string]> = {
  ocean: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
  amber: ['#ebedf0', '#fde68a', '#fbbf24', '#d97706', '#92400e'],
  violet: ['#ebedf0', '#ddd6fe', '#a78bfa', '#7c3aed', '#4c1d95'],
};

export class SvgArtifactExporter {
  private readonly previews = new Map<string, SealedExportPreview>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly renderers: ExportRendererRegistry = defaultExportRendererRegistry,
  ) {}

  clearPreviews(): void {
    this.previews.clear();
  }

  async previewWithLocalPrices(input: ExportMaterializeInput): Promise<SealedExportPreview> {
    const pricing = new PricingCatalog(new PricingOverrides(input.preferences.customModelPricingJson));
    await pricing.load();
    return this.preview(input, pricing);
  }

  preview(input: ExportMaterializeInput, pricing = new PricingCatalog(new PricingOverrides(input.preferences.customModelPricingJson))): SealedExportPreview {
    const { snapshots, options, preferences, dataRevision, pricingRevision } = input;
    const timeZone = options.timeZone ?? preferences.timeZone;
    const currency = options.currency ?? preferences.displayCurrency;
    const costDecimals = options.costDecimals ?? preferences.costDecimals;
    const rangeDays = options.rangeDays ?? 90;
    const scale: ExportScale = options.scale ?? 'quantile';
    const palette: ExportPalette = options.palette ?? 'ocean';
    const theme: ExportTheme = options.theme ?? 'dark';
    const now = this.clock();

    const selected = options.provider === 'compare'
      ? snapshots
      : snapshots.filter(snap => snap.provider === options.provider);

    const renderer = this.renderers.resolve(options);
    const { format, extension } = renderer;
    const content = renderer.render({
      pricing,
      snapshots: selected,
      options,
      timeZone,
      currency,
      costDecimals,
      rangeDays,
      scale,
      palette,
      theme,
      now,
    });

    const bytes = Buffer.from(content, 'utf8');
    const specHash = createHash('sha256')
      .update(JSON.stringify({ options, timeZone, currency, costDecimals }))
      .update(bytes)
      .digest('hex');
    const previewId = createHash('sha256')
      .update(`${dataRevision}:${pricingRevision}:${specHash}`)
      .digest('hex')
      .slice(0, 32);

    const suggestedFileName = `agentdeck-${options.provider}-${options.kind}-${options.period}.${extension}`;
    const sealed: SealedExportPreview = {
      previewId, format, content, bytes, dataRevision, pricingRevision, suggestedFileName,
    };
    if (this.previews.size >= 8) {
      const oldest = this.previews.keys().next().value;
      if (oldest) this.previews.delete(oldest);
    }
    this.previews.set(previewId, sealed);
    return sealed;
  }

  getSealed(previewId: string, currentDataRevision: number, currentPricingRevision: number): SealedExportPreview | undefined {
    const sealed = this.previews.get(previewId);
    if (!sealed) return undefined;
    if (sealed.dataRevision !== currentDataRevision || sealed.pricingRevision !== currentPricingRevision) {
      return undefined;
    }
    return sealed;
  }

  async save(
    previewId: string,
    targetPath: string,
    currentDataRevision: number,
    currentPricingRevision: number,
    options: { createOnly?: boolean } = {},
  ): Promise<{ bytesWritten: number; format: PreviewFormat }> {
    const sealed = this.getSealed(previewId, currentDataRevision, currentPricingRevision);
    if (!sealed) {
      throw new Error('Export preview is stale or unknown. Generate a fresh preview before saving.');
    }
    await writeAtomically(targetPath, sealed.bytes, { ...(options.createOnly && { createOnly: true }) });
    const readBack = await readFile(targetPath);
    if (!readBack.equals(sealed.bytes)) {
      throw new Error('Export verification failed: written bytes did not match the sealed preview.');
    }
    return { bytesWritten: sealed.bytes.byteLength, format: sealed.format };
  }
}

function resolveDays(snapshot: ProviderAnalyticsSnapshot, rangeDays: 30 | 90 | 365, timeZone: string, now: number) {
  const timeline = new AnalyticsTimeline(snapshot.buckets ?? {}, { timeZone, now });
  return timeline.recentDays(rangeDays);
}

function quantizeLevel(value: number, nonZeroSorted: readonly number[], scale: ExportScale): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || !nonZeroSorted.length) return 0;
  const max = nonZeroSorted[nonZeroSorted.length - 1] ?? value;
  if (max <= 0) return 0;
  let ratio: number;
  if (scale === 'linear') {
    ratio = value / max;
  } else if (scale === 'log') {
    ratio = Math.log1p(value) / Math.log1p(max);
  } else {
    let rank = 0;
    for (const v of nonZeroSorted) {
      if (v <= value) rank++;
      else break;
    }
    ratio = rank / nonZeroSorted.length;
  }
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function renderActivityHeatmapSvg(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { rangeDays: 30 | 90 | 365; scale: ExportScale; palette: ExportPalette; theme: ExportTheme; timeZone: string; now: number },
): string {
  const indexed = snapshots.filter(s => s.capabilities.tokens && s.buckets);
  const combinedByDay = new Map<string, number>();
  const dayOrder: string[] = [];
  for (const snap of indexed) {
    for (const day of resolveDays(snap, opts.rangeDays, opts.timeZone, opts.now)) {
      if (!combinedByDay.has(day.day)) dayOrder.push(day.day);
      combinedByDay.set(day.day, (combinedByDay.get(day.day) ?? 0) + day.usage.totalTokens);
    }
  }
  dayOrder.sort();
  const values = dayOrder.map(day => ({ day, value: combinedByDay.get(day) ?? 0 }));
  const nonZero = values.map(v => v.value).filter(v => v > 0).sort((a, b) => a - b);

  const cell = 12;
  const gap = 3;
  const cols = Math.max(1, Math.ceil(values.length / 7));
  const width = Math.max(520, cols * (cell + gap) + 40);
  const height = 7 * (cell + gap) + 82;
  const bg = opts.theme === 'dark' ? '#0d1117' : '#ffffff';
  const fg = opts.theme === 'dark' ? '#e6edf3' : '#1f2328';
  const muted = opts.theme === 'dark' ? '#8b949e' : '#656d76';
  const colors = opts.theme === 'dark' ? palettes[opts.palette] : lightPalettes[opts.palette];

  const rects: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const col = Math.floor(i / 7);
    const row = i % 7;
    const item = values[i]!;
    const level = quantizeLevel(item.value, nonZero, opts.scale);
    const x = 20 + col * (cell + gap);
    const y = 38 + row * (cell + gap);
    rects.push(`  <rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2" fill="${colors[level]}"><title>${escapeXml(item.day)}: ${item.value.toLocaleString('en-US')} tokens</title></rect>`);
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="AgentDeck Combined Activity Heatmap">`,
    `  <rect width="${width}" height="${height}" rx="8" fill="${bg}"/>`,
    `  <text x="20" y="24" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600">AgentDeck Activity Heatmap · Last ${opts.rangeDays} Days (${opts.scale})</text>`,
    ...rects,
    `  <text x="20" y="${height - 14}" fill="${muted}" font-family="system-ui, -apple-system, sans-serif" font-size="10">Processed tokens across providers; API-equivalent costs and subscription quotas are never summed.</text>`,
    '</svg>',
  ].join('\n');
}

function renderAmountHeatmapSvg(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: {
    pricing: PricingCatalog; rangeDays: 30 | 90 | 365; scale: ExportScale; palette: ExportPalette; theme: ExportTheme;
    timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number;
  },
): string {
  const indexed = snapshots.filter(s => s.capabilities.costs && s.buckets);
  const cell = 11;
  const gap = 3;
  const panelHeight = 7 * (cell + gap) + 34;
  const cols = Math.max(1, Math.ceil(opts.rangeDays / 7));
  const width = Math.max(560, cols * (cell + gap) + 40);
  const height = Math.max(120, 56 + indexed.length * panelHeight + 24);
  const bg = opts.theme === 'dark' ? '#0d1117' : '#ffffff';
  const fg = opts.theme === 'dark' ? '#e6edf3' : '#1f2328';
  const muted = opts.theme === 'dark' ? '#8b949e' : '#656d76';
  const colors = opts.theme === 'dark' ? palettes[opts.palette] : lightPalettes[opts.palette];

  const panels: string[] = [];
  indexed.forEach((snap, idx) => {
    const yOffset = 44 + idx * panelHeight;
    const provider = snap.provider;
    if (provider !== 'codex' && provider !== 'claude' && provider !== 'antigravity') return;
    const days = resolveDays(snap, opts.rangeDays, opts.timeZone, opts.now).map(({ day, usage }) => {
      let cost = 0;
      let priced = 0;
      for (const [model, row] of Object.entries(usage.byModel)) {
        if (!row.pricingTokens) continue;
        const resolution = opts.pricing.resolve(model, { mode: 'heatmap-estimate', provider });
        const price = priceUsageTokens(row.pricingTokens, resolution);
        cost += price.costUsd;
        priced += price.pricedTokens;
      }
      return { day, cost, priced, total: usage.totalTokens };
    });
    const describe = (cost: number, priced: number, total: number) => {
      if (!total) return 'No usage';
      if (!priced) return 'Unpriced · 0% coverage';
      const amount = formatAnalyticsCost(cost, opts.currency, opts.costDecimals);
      return `${amount} est. · ${(priced / total * 100).toFixed(1)}% coverage`;
    };
    const totalUsd = days.reduce((sum, d) => sum + d.cost, 0);
    const priced = days.reduce((sum, d) => sum + d.priced, 0);
    const total = days.reduce((sum, d) => sum + d.total, 0);
    const nonZero = days.map(d => d.cost).filter(v => v > 0).sort((a, b) => a - b);
    const label = `${PROVIDER_CATALOG[provider].name} · ${describe(totalUsd, priced, total)}`;
    panels.push(`  <text x="20" y="${yOffset + 12}" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600">${escapeXml(label)}</text>`);
    days.forEach((day, i) => {
      const col = Math.floor(i / 7);
      const row = i % 7;
      const level = quantizeLevel(day.cost, nonZero, opts.scale);
      const x = 20 + col * (cell + gap);
      const y = yOffset + 20 + row * (cell + gap);
      const costText = describe(day.cost, day.priced, day.total);
      const outline = day.total && !day.priced ? ` stroke="${muted}" stroke-dasharray="2 2"` : '';
      panels.push(`  <rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2" fill="${colors[level]}"${outline}><title>${escapeXml(day.day)}: ${escapeXml(costText)}</title></rect>`);
    });
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="AgentDeck API-Equivalent Amount Heatmap">`,
    `  <rect width="${width}" height="${height}" rx="8" fill="${bg}"/>`,
    `  <text x="20" y="24" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600">API-Equivalent Amount Heatmap · Separate Provider Panels (${opts.rangeDays}d)</text>`,
    ...panels,
    `  <text x="20" y="${height - 12}" fill="${muted}" font-family="system-ui, -apple-system, sans-serif" font-size="10">Separate API-equivalent estimates per provider (not a bill; never summed across providers).</text>`,
    '</svg>',
  ].join('\n');
}

function summarizeProviderRows(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { period: ExportOptions['period']; timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number },
) {
  return snapshots.map(snap => {
    if (!snap.buckets || !snap.capabilities.tokens) {
      return {
        provider: snap.provider,
        name: PROVIDER_CATALOG[snap.provider].name,
        turns: snap.activity?.turns ?? 0,
        tokens: 0,
        costText: '—',
        coverage: '—',
        sessions: snap.activity?.sessions ?? 0,
      };
    }
    const timeline = new AnalyticsTimeline(snap.buckets, { timeZone: opts.timeZone, now: opts.now });
    const usage = emptyUsageBucket();
    for (const day of timeline.days(opts.period)) mergeUsageBucket(usage, day.usage);
    const costText = usage.pricedTokens > 0
      ? formatAnalyticsCost(usage.costUsd, opts.currency, opts.costDecimals)
      : (usage.totalTokens > 0 ? 'Unpriced' : '—');
    const coverage = usage.totalTokens > 0 ? `${((usage.pricedTokens / usage.totalTokens) * 100).toFixed(1)}%` : '—';
    const sessions = snap.sessionRows
      ? snap.sessionRows.filter(row => timeline.includes(Date.parse(row.lastActiveAt), opts.period)).length
      : usage.sessions;
    return {
      provider: snap.provider,
      name: PROVIDER_CATALOG[snap.provider].name,
      turns: usage.turns,
      tokens: usage.totalTokens,
      costText,
      coverage,
      sessions,
    };
  });
}

function renderShareCardSvg(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { sections?: ExportOptions['sections']; period: ExportOptions['period']; theme: ExportTheme; timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number },
): string {
  const rows = summarizeProviderRows(snapshots, opts);
  const sections = new Set(opts.sections ?? ['tokens', 'cost', 'coverage']);
  if (!sections.size) throw new Error('Select at least one share card section.');
  const width = 560;
  const height = Math.max(140, 84 + rows.length * 32 + 24);
  const bg = opts.theme === 'dark' ? '#161b22' : '#ffffff';
  const border = opts.theme === 'dark' ? '#30363d' : '#d0d7de';
  const fg = opts.theme === 'dark' ? '#e6edf3' : '#1f2328';
  const muted = opts.theme === 'dark' ? '#8b949e' : '#656d76';

  const lines = rows.map((row, idx) => {
    const y = 76 + idx * 32;
    return [
      `  <text x="24" y="${y}" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600">${escapeXml(row.name)}</text>`,
      sections.has('tokens') && `  <text x="220" y="${y}" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="12">${escapeXml(row.tokens.toLocaleString('en-US'))} tok</text>`,
      sections.has('cost') && `  <text x="360" y="${y}" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="12">${escapeXml(row.costText)}</text>`,
      sections.has('coverage') && `  <text x="536" y="${y}" text-anchor="end" fill="${muted}" font-family="system-ui, -apple-system, sans-serif" font-size="12">${escapeXml(row.coverage)}</text>`,
    ].filter(Boolean).join('\n');
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="AgentDeck Usage Share Card">`,
    `  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="10" fill="${bg}" stroke="${border}" stroke-width="1.5"/>`,
    `  <text x="24" y="34" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">AgentDeck Usage Summary (${escapeXml(opts.period)})</text>`,
    `  <line x1="24" y1="48" x2="${width - 24}" y2="48" stroke="${border}"/>`,
    ...lines,
    `  <text x="24" y="${height - 14}" fill="${muted}" font-family="system-ui, -apple-system, sans-serif" font-size="10">Zero PII · Separate provider estimates (never summed across billing regimes).</text>`,
    '</svg>',
  ].join('\n');
}

function renderMarkdownSummary(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { period: ExportOptions['period']; timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number },
): string {
  const rows = summarizeProviderRows(snapshots, opts);
  return [
    `### AgentDeck Usage Summary (${opts.period})`,
    '',
    '| Provider | Turns | Tokens | API-Eq Estimate | Coverage |',
    '| :--- | ---: | ---: | ---: | ---: |',
    ...rows.map(row => `| ${row.name} | ${row.turns} | ${row.tokens.toLocaleString('en-US')} | ${row.costText} | ${row.coverage} |`),
    '',
    '_Provider API-equivalent estimates and subscription quotas are reported separately and never summed._',
  ].join('\n');
}

function renderCsvSummary(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { period: ExportOptions['period']; timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number },
): string {
  const rows = summarizeProviderRows(snapshots, opts);
  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [
    'provider,period,turns,tokens,api_eq_estimate,coverage',
    ...rows.map(row => [row.provider, opts.period, row.turns, row.tokens, row.costText, row.coverage].map(esc).join(',')),
  ].join('\n') + '\n';
}

function renderJsonSummary(
  snapshots: readonly ProviderAnalyticsSnapshot[],
  opts: { period: ExportOptions['period']; timeZone: string; currency: AnalyticsPreferences['displayCurrency']; costDecimals: AnalyticsPreferences['costDecimals']; now: number },
): string {
  const rows = summarizeProviderRows(snapshots, opts);
  return JSON.stringify({
    schemaVersion: 1,
    period: opts.period,
    timeZone: opts.timeZone,
    currency: opts.currency,
    providers: rows.map(({ provider, turns, tokens, costText, coverage, sessions }) => ({
      provider, turns, tokens, displayCost: costText, coverage, sessions,
    })),
  }, null, 2) + '\n';
}
