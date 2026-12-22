import { projectActivityMatrix, type ProjectMatrixRow, type ProjectMatrixScale } from '../../shared/analytics-projects.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { hookActivity } from './activity-view.js';
import { AnalyticsView } from './analytics-view.js';
import { ProjectMatrix, type ProjectChart } from './project-matrix.js';
import { analyticsCard, analyticsPicker, DataTable, textNode, type UsageFormat } from './usage-components.js';

const ranges = [['30', '30 days'], ['90', '90 days']] as const;
const charts = [['heatmap', 'Heatmap'], ['bars', 'Stacked bars'], ['area', 'Stacked area']] as const;
const scales = [['day', 'Day'], ['week', 'Week'], ['month', 'Month']] as const;
const groupings = [['repo', 'Git repo'], ['folder', 'Folder'], ['flat', 'Flat']] as const;
const sorts = [['tokens', 'Tokens'], ['turns', 'Turns'], ['costUsd', 'API-equivalent cost'], ['name', 'Project name']] as const;
type ProjectGrouping = AnalyticsPreferences['projectGrouping'];
type ProjectSort = (typeof sorts)[number][0];
const summaryPageSize = 12;

export class ProjectsView extends AnalyticsView {
  readonly label = 'Projects';
  private readonly matrix = new ProjectMatrix();
  private readonly table = new DataTable();
  private range: 30 | 90 = 30;
  private chart: ProjectChart = 'heatmap';
  private scale: ProjectMatrixScale = 'day';
  private selectedProject = '';
  private sort: ProjectSort = 'tokens';
  private page = 0;

  constructor(private readonly setGrouping: (grouping: ProjectGrouping) => void) { super(); }

  override supports(snapshot: ProviderAnalyticsSnapshot): boolean { return snapshot.capabilities.projects; }

  override reset(): void {
    this.selectedProject = '';
    this.page = 0;
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    if (snapshot.hookSessions) return [hookActivity(snapshot.hookSessions, timeline, 'all', 'project', format)];
    const matrix = projectActivityMatrix(timeline.recentDays(this.range), this.scale);
    if (!matrix.rows.some(row => row.handle === this.selectedProject)) this.selectedProject = '';
    const rows = this.selectedProject ? matrix.rows.filter(row => row.handle === this.selectedProject) : matrix.rows;
    const content = keyed(document.createElement('div'), 'projects-view');
    content.className = 'projects-view';
    content.append(this.controls(snapshot, preferences.projectGrouping, matrix.rows, update));
    const split = document.createElement('div');
    split.className = 'projects-split';
    split.append(this.matrix.render(matrix, rows, this.chart, format), this.summary(rows, format, update));
    content.append(split);
    return [content];
  }

  private controls(snapshot: ProviderAnalyticsSnapshot, grouping: ProjectGrouping, projects: readonly ProjectMatrixRow[],
    update: () => void): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'project-controls';
    const refresh = () => { this.page = 0; update(); };
    controls.append(
      analyticsPicker('Range', 'project-range', ranges, String(this.range), value => {
        this.range = value === '90' ? 90 : 30;
        refresh();
      }),
      analyticsPicker('Chart', 'project-chart', charts, this.chart, value => {
        const chart = charts.find(([key]) => key === value)?.[0];
        if (chart) { this.chart = chart; update(); }
      }),
      analyticsPicker('Scale', 'project-scale', scales, this.scale, value => {
        const scale = scales.find(([key]) => key === value)?.[0];
        if (scale) { this.scale = scale; update(); }
      }));
    if (snapshot.provider === 'claude' || snapshot.provider === 'codex') {
      controls.append(analyticsPicker('Group by', 'project-grouping', groupings, grouping, value => {
        const selected = groupings.find(([key]) => key === value)?.[0];
        if (selected) this.setGrouping(selected);
      }));
    }
    const options = [...projects].sort((a, b) => a.label.localeCompare(b.label) || a.handle.localeCompare(b.handle));
    const duplicates = new Map<string, number>();
    for (const project of options) duplicates.set(project.label, (duplicates.get(project.label) ?? 0) + 1);
    controls.append(analyticsPicker('Project', 'project-filter', [['', 'All projects'], ...options.map(project =>
      [project.handle, (duplicates.get(project.label) ?? 0) > 1 ? `${project.label} · ${project.handle.slice(0, 7)}` : project.label] as const)],
    this.selectedProject, value => { this.selectedProject = value; refresh(); }));
    return controls;
  }

  private summary(rows: readonly ProjectMatrixRow[], format: UsageFormat, update: () => void): HTMLElement {
    const card = analyticsCard('Project summary');
    card.classList.add('project-summary');
    if (!rows.length) {
      card.append(textNode('p', 'No projects to summarize.'));
      return card;
    }
    card.append(analyticsPicker('Sort by', 'project-sort', sorts, this.sort, value => {
      const sort = sorts.find(([key]) => key === value)?.[0];
      if (!sort) return;
      this.sort = sort;
      this.page = 0;
      update();
    }));
    const sort = this.sort;
    const ordered = [...rows].sort((a, b) => (sort === 'name' ? 0 : b.usage[sort] - a.usage[sort]) ||
      a.label.localeCompare(b.label) || a.handle.localeCompare(b.handle));
    const lastPage = Math.ceil(ordered.length / summaryPageSize) - 1;
    this.page = Math.min(this.page, lastPage);
    const offset = this.page * summaryPageSize;
    const tableRegion = document.createElement('div');
    tableRegion.className = 'project-summary-scroll';
    tableRegion.setAttribute('role', 'region');
    tableRegion.setAttribute('aria-label', 'Project usage summary');
    tableRegion.tabIndex = 0;
    tableRegion.append(this.table.render(['Project', 'Turns', 'Tokens', 'API-equivalent estimate', 'Cost per turn'],
      ordered.slice(offset, offset + summaryPageSize).map(({ label, usage }) => {
        const { tokens, turns, pricedTokens, costUsd } = usage;
        return [label, format.number.format(turns), format.number.format(tokens),
          format.cost({ costUsd, pricedTokens, totalTokens: tokens }),
          tokens > 0 && turns > 0 && pricedTokens === tokens ? format.amount(costUsd / turns) : '—'];
      })));
    card.append(tableRegion);
    if (rows.some(row => row.usage.pricedTokens < row.usage.tokens)) {
      card.append(textNode('p', 'Cost per turn is available where all tokens are priced.'));
    }
    if (lastPage > 0) {
      const navigation = document.createElement('div');
      navigation.className = 'session-pagination analytics-actions';
      navigation.append(textNode('p', `${offset + 1}–${Math.min(offset + summaryPageSize, rows.length)} of ${rows.length} projects`));
      for (const [label, step] of [['Previous', -1], ['Next', 1]] as const) {
        const button = textNode('button', label);
        button.type = 'button';
        button.dataset.focusId = `project-page-${label}`;
        const next = this.page + step;
        const available = next >= 0 && next <= lastPage;
        button.setAttribute('aria-disabled', String(!available));
        if (available) button.onclick = () => { this.page = next; update(); };
        navigation.append(button);
      }
      card.append(navigation);
    }
    return card;
  }
}
