import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsWebviewToExtension } from '../../shared/analytics-rpc.js';
import type { AnalyticsSessionRole, ProviderAnalyticsSnapshot, SessionAnalyticsRow } from '../../shared/analytics.js';
import { isClaudeConversationKey } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { hookActivity } from './activity-view.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, analyticsPicker, DataTable, textNode, type UsageFormat } from './usage-components.js';

const pageSize = 50;
const roles: Record<AnalyticsSessionRole, string> = {
  root: 'Root', subagent: 'Subagent', 'approval-reviewer': 'Reviewer', unknown: 'Unknown',
};
const periods = { '7d': 'Last 7 days', '30d': 'Last 30 days', all: 'All time' } as const;
const sorts = { recent: 'Last active', tokens: 'Most tokens', cost: 'Highest estimated cost' } as const;
type Period = keyof typeof periods;
type Sort = keyof typeof sorts;
export type ClaudeSessionAction = Extract<AnalyticsWebviewToExtension, { type: 'analytics:openConversation' | 'analytics:resumeSession' }>;

interface IndexedSessionRow {
  row: SessionAnalyticsRow;
  lastActiveMs: number;
  search: string;
}

export class SessionsView extends AnalyticsView {
  readonly label = 'Sessions';
  private readonly table = new DataTable();
  private period: Period = '7d';
  private sort: Sort = 'recent';
  private model = '';
  private query = '';
  private page = 0;
  private cachedDateFormat?: { timeZone: string; formatter: Intl.DateTimeFormat };
  private cachedRows: { rows: readonly SessionAnalyticsRow[]; models: string[]; entries: IndexedSessionRow[] } | undefined;

  constructor(private readonly sendSessionAction: (request: ClaudeSessionAction) => void,
    private readonly store?: import('./view-store.js').AnalyticsViewStore) { super(); }

  override supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.sessions;
  }

  override reset(): void {
    this.model = '';
    this.query = '';
    this.page = 0;
    this.cachedRows = undefined;
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void, snapshot: ProviderAnalyticsSnapshot): HTMLElement[] {
    if (snapshot.hookSessions) return [hookActivity(snapshot.hookSessions, timeline, 'all', 'session', format)];
    const card = keyed(analyticsCard(this.label), 'sessions-view');
    const rows = snapshot.sessionRows;
    if (!rows) {
      card.append(textNode('p', snapshot.activity
        ? `${format.number.format(snapshot.activity.sessions)} sessions across retained hook events. Session details are unavailable.`
        : 'No indexed session details are available for this provider.'));
      return [card];
    }

    const { models, entries } = this.indexedRows(rows);
    if (this.model && !models.includes(this.model)) this.model = '';
    card.append(this.controls(snapshot.provider, models, update),
      textNode('p', 'Dates filter by last activity. Each row shows whole-session usage.'));
    const query = this.query.trim().toLocaleLowerCase();
    const matching = entries
      .filter(entry => timeline.includes(entry.lastActiveMs, this.period) &&
        (!this.model || Object.hasOwn(entry.row.usage.byModel, this.model)) && (!query || entry.search.includes(query) ||
          this.store?.sessionMetadata[entry.row.sessionKey]?.title?.toLocaleLowerCase().includes(query)))
      .map(entry => entry.row);
    matching.sort((left, right) => compareSessions(left, right, this.sort));
    if (!matching.length) {
      card.append(textNode('p', rows.length ? 'No sessions match these filters.' : 'No sessions have been indexed.'));
      return [card];
    }
    const lines = this.sort === 'recent' ? sessionLines(matching) : matching.map(row => ({ row, depth: 0 }));
    const pages = Math.ceil(lines.length / pageSize);
    this.page = Math.min(this.page, pages - 1);
    const offset = this.page * pageSize;
    const dateTime = this.dateTimeFormat(timeline.timeZone);
    const structural = snapshot.provider === 'codex';
    const showConversation = snapshot.provider === 'claude';
    const columns = ['Session', 'Last active', 'Model and effort', 'Turns', 'Tokens', 'API-equivalent estimate'];
    if (snapshot.provider === 'antigravity') columns.push('Checkpoints');
    if (structural) columns.push('Tools / patches / compactions');
    if (showConversation) columns.push('Actions');
    const table = this.table.responsive(columns, lines.slice(offset, offset + pageSize).map(line => {
      const cells = sessionCells(line, dateTime, format, structural, this.store?.sessionMetadata[line.row.sessionKey]);
      if (snapshot.provider === 'antigravity') cells.push(line.row.checkpoints?.toString() ?? '—');
      if (showConversation) cells.push(this.sessionActions(line.row.sessionKey));
      return cells;
    }));
    table.classList.add('sessions-table');
    card.append(table);
    card.append(this.pagination(pages, lines.length, format, update));
    return [card];
  }

  private indexedRows(rows: readonly SessionAnalyticsRow[]): { models: string[]; entries: IndexedSessionRow[] } {
    if (this.cachedRows?.rows === rows) return this.cachedRows;
    const modelSet = new Set<string>();
    const entries: IndexedSessionRow[] = rows.map(row => {
      for (const model of Object.keys(row.usage.byModel)) modelSet.add(model);
      return { row, lastActiveMs: Date.parse(row.lastActiveAt), search: searchable(row) };
    });
    const indexed = { rows, models: [...modelSet].sort(), entries };
    this.cachedRows = indexed;
    return indexed;
  }

  private dateTimeFormat(timeZone: string): Intl.DateTimeFormat {
    if (this.cachedDateFormat?.timeZone === timeZone) return this.cachedDateFormat.formatter;
    const formatter = new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'short' });
    this.cachedDateFormat = { timeZone, formatter };
    return formatter;
  }

  private sessionActions(sessionKey: string): HTMLElement | string {
    if (!isClaudeConversationKey(sessionKey)) return '—';
    const group = document.createElement('div');
    group.className = 'session-actions';
    const scope = { provider: 'claude', sessionKey } as const;
    const actions = [
      ['View conversation', { ...scope, type: 'analytics:openConversation' }],
      ['Resume in Claude Code', { ...scope, type: 'analytics:resumeSession', target: 'extension' }],
      ['Resume in terminal', { ...scope, type: 'analytics:resumeSession', target: 'cli' }],
    ] as const satisfies readonly (readonly [string, ClaudeSessionAction])[];
    for (const [label, request] of actions) {
      const button = textNode('button', label);
      button.className = 'session-open';
      button.type = 'button';
      button.dataset.focusId = `${label}-${sessionKey}`;
      button.setAttribute('aria-label', `${label} for session ${sessionKey.slice(0, 12)}`);
      button.onclick = () => this.sendSessionAction(request);
      group.append(button);
    }
    return group;
  }

  private controls(provider: string, models: readonly string[], update: () => void): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'session-controls';
    const searchLabel = textNode('label', 'Search sessions');
    const search = keyed(document.createElement('input'), `session-search-${provider}`);
    search.type = 'search';
    search.maxLength = 200;
    search.dataset.focusId = 'session-search';
    search.value = this.query;
    search.placeholder = 'Title, ID, project, model, or role';
    // Patched handlers run on the retained control, not on this detached template.
    search.oninput = event => {
      if (!(event.currentTarget instanceof HTMLInputElement)) return;
      this.query = event.currentTarget.value;
      this.page = 0;
      update();
    };
    searchLabel.append(search);
    controls.append(searchLabel, this.picker('Period', Object.entries(periods), this.period, value => {
      if (Object.hasOwn(periods, value)) this.period = value as Period;
    }, update), this.picker('Model', [['', 'All models'], ...models.map(model => [model, model] as const)], this.model,
      value => { this.model = value; }, update), this.picker('Sort by', Object.entries(sorts), this.sort, value => {
      if (Object.hasOwn(sorts, value)) this.sort = value as Sort;
    }, update));
    return controls;
  }

  private picker(label: string, choices: readonly (readonly [string, string])[], selected: string,
    selectValue: (value: string) => void, update: () => void): HTMLLabelElement {
    return analyticsPicker(label, `session-${label}`, choices, selected, value => {
      selectValue(value);
      this.page = 0;
      update();
    });
  }

  private pagination(pages: number, total: number, format: UsageFormat, update: () => void): HTMLElement {
    const section = document.createElement('div');
    section.className = 'session-pagination analytics-actions';
    const first = this.page * pageSize + 1;
    const range = textNode('p', `${format.number.format(first)}–${format.number.format(Math.min(total, first + pageSize - 1))} of ${format.number.format(total)} sessions`);
    range.setAttribute('role', 'status');
    section.append(range);
    if (pages <= 1) return section;
    for (const [label, step] of [['Previous', -1], ['Next', 1]] as const) {
      const button = textNode('button', label);
      button.dataset.focusId = `sessions-${label}`;
      button.type = 'button';
      const next = this.page + step;
      const available = next >= 0 && next < pages;
      button.setAttribute('aria-disabled', String(!available));
      if (available) button.onclick = () => { this.page = next; update(); };
      section.append(button);
    }
    return section;
  }
}

function searchable(row: SessionAnalyticsRow): string {
  return [row.sessionKey, roles[row.role], ...Object.keys(row.usage.byModel),
    ...Object.values(row.usage.byProjectHandle ?? {}).map(project => project.label)].join('\n').toLocaleLowerCase();
}

function compareSessions(left: SessionAnalyticsRow, right: SessionAnalyticsRow, sort: Sort): number {
  const metric = sort === 'recent' ? 0 : sort === 'tokens' ? right.usage.totalTokens - left.usage.totalTokens :
    right.usage.costUsd - left.usage.costUsd;
  return metric || right.lastActiveAt.localeCompare(left.lastActiveAt) || left.sessionKey.localeCompare(right.sessionKey);
}

interface SessionLine {
  row: SessionAnalyticsRow;
  depth: number;
}

function sessionLines(rows: readonly SessionAnalyticsRow[]): SessionLine[] {
  const byKey = new Map(rows.map(row => [row.sessionKey, row]));
  const children = new Map<string, SessionAnalyticsRow[]>();
  const roots: SessionAnalyticsRow[] = [];
  for (const row of rows) {
    const parent = row.parentSessionKey && byKey.get(row.parentSessionKey);
    if (!parent || parent === row) {
      roots.push(row);
      continue;
    }
    const siblings = children.get(parent.sessionKey) ?? [];
    siblings.push(row);
    children.set(parent.sessionKey, siblings);
  }
  const seen = new Set<string>();
  const lines: SessionLine[] = [];
  for (const row of [...roots, ...rows]) {
    const stack: SessionLine[] = [{ row, depth: 0 }];
    while (stack.length) {
      const line = stack.pop()!;
      if (seen.has(line.row.sessionKey)) continue;
      seen.add(line.row.sessionKey);
      lines.push(line);
      for (const child of [...(children.get(line.row.sessionKey) ?? [])].reverse()) {
        stack.push({ row: child, depth: Math.min(line.depth + 1, 2) });
      }
    }
  }
  return lines;
}

function sessionCells({ row, depth }: SessionLine, calendar: Intl.DateTimeFormat, format: UsageFormat,
  structural: boolean, display?: import('../../shared/analytics.js').SessionDisplayMetadata): (string | HTMLElement)[] {
  const title = document.createElement('div');
  title.className = 'session-identity';
  title.style.paddingInlineStart = `${depth * 0.65}rem`;
  const id = textNode('code', display?.title ?? row.sessionKey.slice(0, 12));
  id.title = row.sessionKey;
  if (row.parentSessionKey) id.setAttribute('aria-label', `Session ${row.sessionKey}, parent ${row.parentSessionKey}`);
  title.append(id, badge(roles[display?.role ?? row.role]));
  const models = document.createElement('div');
  models.className = 'session-models';
  const entries = Object.entries(row.usage.byModel).sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
  for (const [name, usage] of entries) {
    const model = textNode('div', name);
    if (usage.effort) {
      model.append(badge(usage.effort));
    } else if (usage.efforts) {
      const labels = Object.entries(usage.efforts)
        .filter(([, tokens]) => tokens > 0)
        .sort(([l, a], [r, b]) => b - a || l.localeCompare(r))
        .map(([label]) => label);
      for (const label of labels) model.append(badge(label));
    }
    models.append(model);
  }
  if (!entries.length) models.textContent = '—';
  const observed = Date.parse(row.lastActiveAt);
  const { usage } = row;
  const cells: (string | HTMLElement)[] = [title, Number.isFinite(observed) ? calendar.format(observed) : '—', models,
    format.number.format(usage.turns), format.number.format(usage.totalTokens), format.cost(usage)];
  if (structural) cells.push([usage.toolCalls, usage.patchCalls, usage.compactions]
    .map(count => count === undefined ? '—' : format.number.format(count)).join(' / '));
  return cells;
}

function badge(label: string): HTMLElement {
  const node = textNode('span', label);
  node.className = 'session-badge';
  return node;
}
