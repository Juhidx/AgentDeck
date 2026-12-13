import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { ClaudeBranchUsage, ClaudeWorkflowUsage, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, analyticsPicker, DataTable, textNode, type UsageFormat } from './usage-components.js';

type BranchSort = 'recent' | 'tokens' | 'cost' | 'turns';

const sortOptions: readonly (readonly [BranchSort, string])[] = [
  ['recent', 'Most recent'],
  ['tokens', 'Tokens'],
  ['cost', 'API-eq cost'],
  ['turns', 'Turns'],
];

export class BranchesView extends AnalyticsView {
  readonly label = 'Branches';
  private readonly table = new DataTable();
  private sort: BranchSort = 'recent';

  override supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.branches;
  }

  override reset(): void {
    this.sort = 'recent';
  }

  render(_timeline: AnalyticsTimeline, format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot): HTMLElement[] {
    const branches = sortRows(snapshot.branchRows ?? [], this.sort);
    const workflows = sortRows(snapshot.workflowRows ?? [], this.sort);
    const controls = keyed(document.createElement('div'), 'branches-controls');
    controls.className = 'projects-controls';
    controls.append(analyticsPicker('Sort by', 'branches-sort', sortOptions, this.sort, value => {
      const next = sortOptions.find(([id]) => id === value)?.[0];
      if (!next) return;
      this.sort = next;
      update();
    }));

    return [controls, this.branchesCard(branches, format), this.workflowsCard(workflows, format)];
  }

  private branchesCard(rows: readonly ClaudeBranchUsage[], format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard('Git branches'), 'branches-table');
    if (!rows.length) {
      card.append(textNode('p', 'No Git branch attribution recorded in indexed Claude transcripts.'));
      return card;
    }
    card.append(scrollableTable('Git branches', this.table.render(
      ['Branch', 'Project', 'Turns', 'Tokens', 'API-Eq Cost', 'Last active'],
      rows.map(row => [
        row.label,
        row.projectLabel,
        format.number.format(row.turns),
        format.number.format(row.tokens),
        formatCost(row.costUsd, row.pricedTokens, row.tokens, format),
        row.lastActiveAt.slice(0, 16).replace('T', ' '),
      ]),
    )));
    return card;
  }

  private workflowsCard(rows: readonly ClaudeWorkflowUsage[], format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard('Workflow runs'), 'workflows-table');
    if (!rows.length) {
      card.append(textNode('p', 'No workflow runs recorded in indexed Claude transcripts.'));
      return card;
    }
    card.append(scrollableTable('Workflow runs', this.table.render(
      ['Workflow run', 'Agents', 'Turns', 'Tokens', 'API-Eq Cost', 'Last active'],
      rows.map(row => [
        row.handle.slice(0, 12),
        format.number.format(row.agents.length),
        format.number.format(row.turns),
        format.number.format(row.tokens),
        formatCost(row.costUsd, row.pricedTokens, row.tokens, format),
        row.lastActiveAt.slice(0, 16).replace('T', ' '),
      ]),
    )));
    for (const run of rows.slice(0, 5)) {
      if (!run.agents.length) continue;
      const details = keyed(document.createElement('details'), `workflow-${run.handle}`);
      details.append(
        textNode('summary', `Workflow ${run.handle.slice(0, 12)} · ${run.agents.length} agent${run.agents.length === 1 ? '' : 's'}`),
        this.table.render(
          ['Agent', 'Turns', 'Tokens', 'API-Eq Cost'],
          run.agents.map(agent => [
            agent.handle.slice(0, 12),
            format.number.format(agent.turns),
            format.number.format(agent.tokens),
            formatCost(agent.costUsd, agent.pricedTokens, agent.tokens, format),
          ]),
        ),
      );
      card.append(details);
    }
    return card;
  }
}

function sortRows<T extends { lastActiveAt: string; tokens: number; costUsd: number; turns: number; handle: string }>(
  rows: readonly T[], sort: BranchSort,
): T[] {
  return [...rows].sort((left, right) => {
    if (sort === 'tokens') return right.tokens - left.tokens || left.handle.localeCompare(right.handle);
    if (sort === 'cost') return right.costUsd - left.costUsd || left.handle.localeCompare(right.handle);
    if (sort === 'turns') return right.turns - left.turns || left.handle.localeCompare(right.handle);
    return right.lastActiveAt.localeCompare(left.lastActiveAt) || left.handle.localeCompare(right.handle);
  });
}

function formatCost(costUsd: number, pricedTokens: number, tokens: number, format: UsageFormat): string {
  return format.cost({ costUsd, pricedTokens, totalTokens: tokens });
}

function scrollableTable(label: string, table: HTMLElement): HTMLElement {
  const region = document.createElement('div');
  region.className = 'project-summary-scroll';
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', label);
  region.tabIndex = 0;
  region.append(table);
  return region;
}
