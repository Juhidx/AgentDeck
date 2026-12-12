import { addProjectTotals, emptyProjectTotals, type ProjectMatrixData, type ProjectMatrixRow } from '../../shared/analytics-projects.js';
import { analyticsCard, textNode, type UsageFormat } from './usage-components.js';

export type ProjectChart = 'heatmap' | 'bars' | 'area';

const svgNamespace = 'http://www.w3.org/2000/svg';
const visibleProjects = 5;

export class ProjectMatrix {
  render(matrix: ProjectMatrixData, rows: readonly ProjectMatrixRow[], mode: ProjectChart, format: UsageFormat): HTMLElement {
    const card = analyticsCard(mode === 'heatmap' ? 'Project activity heatmap' :
      (mode === 'bars' ? 'Project activity · Stacked bars' : 'Project activity · Stacked area'));
    const series = visibleSeries(rows, matrix.periods.length, format);
    if (!series.length) {
      card.append(textNode('p', 'No project activity in this range.'));
      return card;
    }

    if (mode === 'heatmap') {
      card.append(this.heatmap(matrix.periods, series, format));
    } else {
      const chart = this.stacked(matrix.periods, series, mode, format);
      card.append(this.legend(series), chart);
    }
    if (matrix.approximate) card.append(textNode('p', 'Some usage crosses local calendar boundaries. Its placement is approximate.'));
    return card;
  }

  private heatmap(periods: readonly string[], rows: readonly ProjectMatrixRow[], format: UsageFormat): HTMLElement {
    const scroller = document.createElement('div');
    scroller.className = 'project-heatmap-scroll';
    scroller.tabIndex = 0;
    scroller.dataset.focusId = 'project-heatmap';
    scroller.setAttribute('role', 'region');
    scroller.setAttribute('aria-label', 'Project usage in processed tokens');
    const table = document.createElement('table');
    table.className = 'project-heatmap';
    const header = table.createTHead().insertRow();
    header.append(columnHeader('Project'));
    for (const [index, period] of periods.entries()) {
      const cell = columnHeader(period);
      const last = periods.length - 1;
      if (periods.length > 12 && index !== last && (index % 7 !== 0 || last - index < 5)) {
        cell.className = 'project-hidden-tick';
      }
      header.append(cell);
    }
    let maximum = 1;
    for (const row of rows) {
      for (const cell of row.cells) maximum = Math.max(maximum, cell?.tokens ?? 0);
    }
    const body = table.createTBody();
    for (const row of rows) {
      const line = body.insertRow();
      const heading = textNode('th', row.label);
      heading.scope = 'row';
      line.append(heading);
      for (const [index, period] of periods.entries()) {
        const value = row.cells[index]?.tokens ?? 0;
        const cell = line.insertCell();
        const detail = `${period} · ${format.number.format(value)} tokens`;
        cell.dataset.intensity = String(Math.ceil(Math.sqrt(value / maximum) * 5));
        cell.title = detail;
        cell.setAttribute('aria-label', detail);
        cell.append(document.createElement('span'));
      }
    }
    scroller.append(table);
    const wrapper = document.createElement('div');
    const legend = document.createElement('div');
    legend.className = 'project-heatmap-legend';
    legend.append(textNode('span', 'Fewer tokens'));
    for (let level = 0; level <= 5; level++) {
      const swatch = document.createElement('i');
      swatch.dataset.intensity = String(level);
      swatch.setAttribute('aria-hidden', 'true');
      legend.append(swatch);
    }
    legend.append(textNode('span', 'More tokens'));
    wrapper.append(scroller, legend);
    return wrapper;
  }

  private stacked(periods: readonly string[], rows: readonly ProjectMatrixRow[], mode: 'bars' | 'area', format: UsageFormat): HTMLElement {
    const wrapper = document.createElement('div');
    const counts = periods.map((_, index) => rows.reduce((total, row) => total + (row.cells[index]?.tokens ?? 0), 0));
    const max = Math.max(1, ...counts);
    wrapper.append(mode === 'bars' ? this.bars(periods, rows, counts, max, format) : this.area(periods, rows, max));
    const range = document.createElement('div');
    range.className = 'chart-range';
    range.append(textNode('span', periods[0] ?? ''), textNode('span', periods.at(-1) ?? ''));
    wrapper.append(range);
    return wrapper;
  }

  private bars(periods: readonly string[], rows: readonly ProjectMatrixRow[], counts: number[], max: number,
    format: UsageFormat): HTMLElement {
    const chart = document.createElement('div');
    chart.className = 'usage-chart project-stacks';
    chart.setAttribute('role', 'list');
    chart.setAttribute('aria-label', 'Stacked project tokens by period');
    for (const [index, period] of periods.entries()) {
      const bar = document.createElement('div');
      const detail = [`${period} · ${format.number.format(counts[index] ?? 0)} tokens`, ...rows.flatMap(row => {
        const value = row.cells[index]?.tokens ?? 0;
        return value ? [`${row.label} ${format.number.format(value)}`] : [];
      })].join(' · ');
      bar.className = 'chart-bar';
      bar.title = detail;
      bar.setAttribute('role', 'listitem');
      bar.setAttribute('aria-label', detail);
      for (const [seriesIndex, row] of rows.entries()) {
        const value = row.cells[index]?.tokens ?? 0;
        if (!value) continue;
        const segment = document.createElement('span');
        segment.dataset.projectColor = String(seriesIndex);
        segment.style.blockSize = `${value / max * 100}%`;
        bar.append(segment);
      }
      chart.append(bar);
    }
    return chart;
  }

  private area(periods: readonly string[], rows: readonly ProjectMatrixRow[], max: number): SVGSVGElement {
    const svg = document.createElementNS(svgNamespace, 'svg');
    svg.setAttribute('class', 'project-area');
    svg.setAttribute('viewBox', '0 0 1000 200');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Stacked project token totals. Use Heatmap for individual period values.');
    const baseline = periods.map(() => 0);
    for (const [index, row] of rows.entries()) {
      const lower = [...baseline];
      for (const [column, value] of lower.entries()) baseline[column] = value + (row.cells[column]?.tokens ?? 0);
      const band = document.createElementNS(svgNamespace, 'polygon');
      const points = (values: number[]) => periods.length === 1
        ? [`0,${200 * (1 - (values[0] ?? 0) / max)}`, `1000,${200 * (1 - (values[0] ?? 0) / max)}`]
        : values.map((value, column) => `${column * 1000 / (periods.length - 1)},${200 * (1 - value / max)}`);
      band.setAttribute('points', [...points(baseline), ...points(lower).reverse()].join(' '));
      band.setAttribute('data-project-color', String(index));
      const title = document.createElementNS(svgNamespace, 'title');
      title.textContent = row.label;
      band.append(title);
      svg.append(band);
    }
    return svg;
  }

  private legend(rows: readonly ProjectMatrixRow[]): HTMLElement {
    const legend = document.createElement('ul');
    legend.className = 'chart-legend project-legend';
    for (const [index, row] of rows.entries()) {
      const item = textNode('li', row.label);
      item.dataset.projectColor = String(index);
      legend.append(item);
    }
    return legend;
  }
}

function columnHeader(label: string): HTMLTableCellElement {
  const header = textNode('th', '');
  header.append(textNode('span', label));
  header.scope = 'col';
  return header;
}

function visibleSeries(rows: readonly ProjectMatrixRow[], count: number, format: UsageFormat): ProjectMatrixRow[] {
  const ranked = [...rows].sort((a, b) => b.usage.tokens - a.usage.tokens || a.handle.localeCompare(b.handle));
  if (ranked.length <= visibleProjects) return ranked;
  const visible = ranked.slice(0, visibleProjects - 1);
  const rest = ranked.slice(visibleProjects - 1);
  const cells = Array.from({ length: count }, emptyProjectTotals);
  const usage = emptyProjectTotals();
  for (const row of rest) {
    addProjectTotals(usage, row.usage);
    row.cells.forEach((value, index) => { if (value) addProjectTotals(cells[index]!, value); });
  }
  return [...visible, { handle: '', label: `Other projects (${format.number.format(rest.length)})`, usage, cells }];
}
