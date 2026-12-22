import { bucketInputStats, cacheWriteTokens } from '../../shared/analytics-buckets.js';
import { formatAnalyticsCost } from '../../shared/analytics-currency.js';
import type { AnalyticsPreferences, UtcBucketAggregate } from '../../shared/analytics.js';

export function textNode<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function analyticsCard(title: string): HTMLElement {
  const card = document.createElement('section');
  card.className = 'analytics-card';
  card.append(textNode('h2', title));
  return card;
}

export function analyticsPicker(label: string, focusId: string, choices: readonly (readonly [string, string])[],
  selected: string, selectValue: (value: string) => void): HTMLLabelElement {
  const field = textNode('label', label);
  const select = document.createElement('select');
  select.dataset.focusId = focusId;
  for (const [value, name] of choices) {
    const option = textNode('option', name);
    option.value = value;
    option.selected = value === selected;
    select.append(option);
  }
  select.onchange = event => {
    if (event.currentTarget instanceof HTMLSelectElement) selectValue(event.currentTarget.value);
  };
  field.append(select);
  return field;
}

export class UsageFormat {
  readonly number: Intl.NumberFormat;
  readonly percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

  constructor(private readonly preferences: AnalyticsPreferences) {
    this.number = new Intl.NumberFormat(undefined, preferences.compactNumbers
      ? { notation: 'compact', maximumFractionDigits: 1 } : {});
  }

  cost(usage: Pick<UtcBucketAggregate, 'costUsd' | 'totalTokens' | 'pricedTokens'>): string {
    if (!usage.pricedTokens) return usage.totalTokens ? 'Unpriced' : '—';
    return this.amount(usage.costUsd);
  }

  amount(usd: number): string {
    return formatAnalyticsCost(usd, this.preferences.displayCurrency, this.preferences.costDecimals);
  }
}

export class KpiStrip {
  render(usage: UtcBucketAggregate, format: UsageFormat): HTMLElement {
    const strip = document.createElement('dl');
    strip.className = 'kpi-strip';
    const uncached = usage.totalTokens - usage.cacheReadTokens;
    const coverage = usage.totalTokens ? format.percent.format(usage.pricedTokens / usage.totalTokens) : '—';
    const { totalInput } = bucketInputStats(usage);
    const hitRate = totalInput ? format.percent.format(usage.cacheReadTokens / totalInput) : '—';
    const metrics = [
      ['API-equivalent estimate', format.cost(usage), usage.totalTokens ? `${coverage} pricing coverage` : ''],
      ['Processed tokens', format.number.format(usage.totalTokens), ''],
      ['Uncached tokens', format.number.format(uncached), ''],
      ['Input cache hit rate', hitRate, ''],
    ];
    for (const [label = '', value = '', note] of metrics) {
      const card = document.createElement('div');
      card.className = 'analytics-card';
      card.append(textNode('dt', label), textNode('dd', value));
      if (note) card.append(textNode('dd', note));
      strip.append(card);
    }
    return strip;
  }
}

const segments = [
  { id: 'input', label: 'Fresh input', value: (usage: UtcBucketAggregate) => bucketInputStats(usage).freshInput },
  { id: 'read', label: 'Cache read', value: (usage: UtcBucketAggregate) => usage.cacheReadTokens },
  { id: 'write', label: 'Cache write', value: cacheWriteTokens },
  { id: 'output', label: 'Output', value: (usage: UtcBucketAggregate) => usage.outputTokens },
] as const;

export const usageMetrics = [
  { id: 'composition', label: 'Token composition' },
  { id: 'tokens', label: 'Processed tokens', value: (usage: UtcBucketAggregate) => usage.totalTokens },
  ...segments,
  { id: 'cost', label: 'API-equivalent cost', value: (usage: UtcBucketAggregate) => usage.costUsd },
] as const;

export type UsageMetric = (typeof usageMetrics)[number]['id'];

export interface ChartPoint {
  label: string;
  usage: UtcBucketAggregate;
  approximate?: boolean;
  select?: () => void;
  selected?: boolean;
}

export class StackedBarChart {
  render(title: string, points: readonly ChartPoint[], format: UsageFormat, metric: UsageMetric = 'composition'): HTMLElement {
    const card = analyticsCard(title);
    if (!points.length) {
      card.append(textNode('p', 'No indexed usage in this period.'));
      return card;
    }
    const series = metric === 'composition' ? segments : usageMetrics.filter(entry => entry.id === metric && 'value' in entry);
    const legend = document.createElement('ul');
    legend.className = 'chart-legend';
    for (const entry of series) {
      const item = textNode('li', entry.label);
      item.dataset.series = entry.id;
      legend.append(item);
    }
    const chart = document.createElement('div');
    chart.className = 'usage-chart';
    chart.setAttribute('role', 'group');
    chart.setAttribute('aria-label', title);
    let maximum = 1;
    for (const point of points) {
      maximum = Math.max(maximum, series.reduce((sum, entry) => sum + ('value' in entry ? entry.value(point.usage) : 0), 0));
    }
    for (const point of points) {
      chart.append(this.bar(point, metric, maximum, series, format));
    }
    const range = document.createElement('div');
    range.className = 'chart-range';
    range.append(textNode('span', points[0]?.label ?? ''), textNode('span', points.at(-1)?.label ?? ''));
    card.append(legend, chart, range);
    if (points.some(point => point.approximate)) {
      card.append(textNode('p', 'Some usage crosses local calendar boundaries. Its placement is approximate.'));
    }
    return card;
  }

  private bar(point: ChartPoint, metric: UsageMetric, maximum: number, series: readonly (typeof usageMetrics)[number][],
    format: UsageFormat): HTMLButtonElement {
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'chart-bar';
    bar.dataset.focusId = `chart-${point.label}`;
    const values = series.flatMap(entry => 'value' in entry ? [{ ...entry, amount: entry.value(point.usage) }] : []);
    const detail = metric === 'cost' ? format.cost(point.usage) :
      values.map(entry => `${entry.label} ${format.number.format(entry.amount)}`).join(', ');
    const label = `${point.label}${point.approximate ? ' (approximate)' : ''} — ${detail}`;
    bar.title = label;
    bar.setAttribute('aria-label', label);
    if (point.select) {
      bar.onclick = point.select;
      bar.setAttribute('aria-pressed', String(Boolean(point.selected)));
    } else {
      // The tooltip and accessible label remain available for zero-height bars.
      bar.setAttribute('aria-disabled', 'true');
    }
    for (const entry of values) {
      if (!entry.amount) continue;
      const segment = document.createElement('span');
      segment.dataset.series = entry.id;
      segment.style.blockSize = `${entry.amount / maximum * 100}%`;
      bar.append(segment);
    }
    return bar;
  }
}

export class DataTable {
  responsive(columns: readonly string[], rows: readonly (readonly (string | HTMLElement)[])[]): HTMLTableElement {
    const table = this.render(columns, rows);
    table.className = 'responsive-table';
    table.setAttribute('role', 'table');
    for (const group of [table.tHead, ...table.tBodies]) group?.setAttribute('role', 'rowgroup');
    for (const row of table.rows) {
      row.setAttribute('role', 'row');
      for (const [index, cell] of Array.from(row.cells).entries()) {
        const header = cell.tagName === 'TH';
        cell.setAttribute('role', header ? 'columnheader' : 'cell');
        if (!header) cell.dataset.column = columns[index];
      }
    }
    return table;
  }

  render(columns: readonly string[], rows: readonly (readonly (string | HTMLElement)[])[]): HTMLTableElement {
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const title of columns) {
      const cell = textNode('th', title);
      cell.scope = 'col';
      header.append(cell);
    }
    const body = table.createTBody();
    for (const row of rows) {
      const element = body.insertRow();
      for (const value of row) element.insertCell().append(value);
    }
    return table;
  }
}

const utf8Encoder = new TextEncoder();
const base64ChunkSize = 0x8000;

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function utf8ToBase64(value: string): string {
  const bytes = utf8Encoder.encode(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += base64ChunkSize) {
    const chunk = bytes.subarray(offset, offset + base64ChunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
