import { QuotaEvidenceView, type WeeklyValueMessage } from './quota-evidence.js';
import { bucketInputStats, emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets.js';
import type { CrossProviderProjectSnapshot } from '../../shared/analytics-portable.js';
import { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics.js';
import { DEFAULT_PROVIDER_ORDER, isProvider, PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import { keyed } from '../patch.js';
import { analyticsCard, DataTable, textNode, type UsageFormat } from './usage-components.js';

export class CompareView {
  private section: 'overview' | 'projects' = 'overview';
  private readonly table = new DataTable();
  private readonly evidence = new QuotaEvidenceView();
  readonly weekly = new Map<Provider, WeeklyValueMessage['outcome']>();
  private readonly timelines = new WeakMap<Readonly<Record<string, UtcBucketAggregate>>, { timeZone: string; timeline: AnalyticsTimeline }>();

  constructor(
    private readonly openProvider: (provider: Provider) => void,
    private readonly openExport: () => void,
    private readonly exportProject: (projectKey: string) => void = () => undefined,
    private readonly clock: () => number = () => Date.now(),
    private readonly syncProjectLedger: (projectKey: string) => void = () => undefined,
  ) {}

  render(
    snapshots: ReadonlyMap<Provider, ProviderAnalyticsSnapshot>,
    preferences: AnalyticsPreferences,
    format: UsageFormat,
    crossProjects: readonly CrossProviderProjectSnapshot[] = [],
    update: () => void = () => undefined,
  ): HTMLElement[] {
    const container = keyed(document.createElement('div'), 'compare-view');
    container.className = 'compare-view';

    const banner = keyed(document.createElement('section'), 'compare-honesty');
    banner.className = 'analytics-card compare-banner';
    const bannerHead = document.createElement('div');
    bannerHead.className = 'compare-banner-head';
    const bannerText = document.createElement('div');
    bannerText.append(
      textNode('h2', this.section === 'projects' ? 'Cross-Provider Git Projects' : 'Side-by-Side Provider Comparison'),
      textNode('p', this.section === 'projects'
        ? 'Personal usage combines your own accounts across providers. Whole-project API-equivalent cost is an all-accounts aggregate (not a bill) and never exposes per-teammate breakdowns.'
        : 'Providers are never summed into a single USD or quota total. Each card uses its own local pricing model, coverage, and log scope.'),
    );
    const actions = document.createElement('div');
    actions.className = 'analytics-actions';
    const overviewBtn = textNode('button', 'Overview');
    overviewBtn.type = 'button';
    overviewBtn.dataset.focusId = 'compare-section-overview';
    overviewBtn.setAttribute('aria-pressed', String(this.section === 'overview'));
    overviewBtn.onclick = () => { this.section = 'overview'; update(); };

    const projectsBtn = textNode('button', `Projects (${crossProjects.length})`);
    projectsBtn.type = 'button';
    projectsBtn.dataset.focusId = 'compare-section-projects';
    projectsBtn.setAttribute('aria-pressed', String(this.section === 'projects'));
    projectsBtn.onclick = () => { this.section = 'projects'; update(); };

    const exportBtn = textNode('button', 'Export Combined Heatmap…');
    exportBtn.type = 'button';
    exportBtn.dataset.focusId = 'compare-open-export';
    exportBtn.onclick = () => this.openExport();
    actions.append(overviewBtn, projectsBtn, exportBtn);
    bannerHead.append(bannerText, actions);
    banner.append(bannerHead);
    container.append(banner);

    if (this.section === 'projects') {
      container.append(this.projectsSection(crossProjects, format));
      return [container];
    }

    const grid = document.createElement('div');
    grid.className = 'compare-grid';

    const present = DEFAULT_PROVIDER_ORDER
      .map(id => snapshots.get(id))
      .filter((snap): snap is ProviderAnalyticsSnapshot => snap !== undefined && hasAnyData(snap));

    if (!present.length) {
      const empty = analyticsCard('No provider data yet');
      empty.append(textNode('p', 'Index at least two providers to compare their local usage side by side.'));
      container.append(empty);
      return [container];
    }

    for (const snapshot of present) {
      const card = this.providerCard(snapshot, preferences.timeZone, format);
      if (preferences.showWeeklyEquivalentValue && snapshot.capabilities.tokens && snapshot.buckets) {
        const timeline = this.timelineFor(snapshot.buckets, preferences.timeZone);
        card.append(this.evidence.weekly(this.weekly.get(snapshot.provider), timeline, format));
      }
      grid.append(card);
    }
    container.append(grid);
    return [container];
  }

  private providerCard(snapshot: ProviderAnalyticsSnapshot, timeZone: string, format: UsageFormat): HTMLElement {
    const info = PROVIDER_CATALOG[snapshot.provider];
    const card = keyed(document.createElement('section'), `compare-card-${snapshot.provider}`);
    card.className = 'analytics-card compare-card';

    const header = document.createElement('div');
    header.className = 'compare-card-header';
    const title = textNode('h3', info.name);
    const badge = textNode('span', capabilityBadge(snapshot));
    badge.className = 'compare-badge';
    header.append(title, badge);
    card.append(header);

    if (snapshot.buckets && Object.keys(snapshot.buckets).length > 0) {
      const timeline = this.timelineFor(snapshot.buckets, timeZone);
      const today = timeline.day(timeline.asOfDay).usage;
      const days30 = timeline.recentDays(30);
      const usage30 = sumUsage(days30.map(d => d.usage));
      const coverage = usage30.totalTokens > 0
        ? format.percent.format(usage30.pricedTokens / usage30.totalTokens)
        : '—';
      const inputStats = bucketInputStats(usage30);
      const cacheHit = inputStats.totalInput > 0 ? format.percent.format(inputStats.cacheRead / inputStats.totalInput) : '—';

      const stats = document.createElement('dl');
      stats.className = 'compare-stats';
      stats.append(
        statItem('30d API-equivalent', format.cost(usage30), usage30.totalTokens ? `${coverage} priced` : ''),
        statItem('30d processed tokens', format.number.format(usage30.totalTokens), `${format.number.format(usage30.turns)} turns`),
        statItem('Today', format.number.format(today.totalTokens), format.cost(today)),
        statItem('30d cache hit', cacheHit, `${Object.keys(usage30.byModel).length} models`),
      );
      card.append(stats);

      const recent14 = days30.slice(-14);
      const maxTokens = Math.max(1, ...recent14.map(d => d.usage.totalTokens));
      const spark = document.createElement('div');
      spark.className = 'compare-spark';
      spark.setAttribute('aria-label', `${info.name} 14-day token activity`);
      for (const day of recent14) {
        const bar = document.createElement('span');
        bar.className = 'compare-spark-bar';
        const pct = day.usage.totalTokens > 0 ? Math.max(8, Math.round((day.usage.totalTokens / maxTokens) * 100)) : 3;
        bar.style.height = `${pct}%`;
        bar.title = `${day.day}: ${format.number.format(day.usage.totalTokens)} tokens`;
        spark.append(bar);
      }
      card.append(spark);

      if (snapshot.provider === 'antigravity') {
        card.append(textNode('p', 'Antigravity tracks Gemini and Claude quota pools separately.'));
      }
    } else if (snapshot.quotaHistory) {
      const observations = snapshot.quotaHistory.series.reduce((sum, s) => sum + s.length, 0);
      const latest = snapshot.quotaHistory.series
        .flatMap(s => s)
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
      const stats = document.createElement('dl');
      stats.className = 'compare-stats';
      stats.append(
        statItem('Observations', format.number.format(observations), 'Premium requests'),
        statItem('Latest used', latest ? format.percent.format(latest.usedPercent / 100) : '—', 'Quota only'),
      );
      card.append(stats, textNode('p', 'Premium request quota history only — no local token or cost logs.'));
    } else if (snapshot.activity) {
      const stats = document.createElement('dl');
      stats.className = 'compare-stats';
      stats.append(
        statItem('Observed sessions', format.number.format(snapshot.activity.sessions), 'Hook activity'),
        statItem('Observed turns', snapshot.activity.turns !== undefined ? format.number.format(snapshot.activity.turns) : '—', 'Activity only'),
      );
      card.append(stats, textNode('p', 'Retained hook activity only — no local token or cost logs.'));
    }

    const footer = document.createElement('div');
    footer.className = 'compare-card-footer';
    const open = textNode('button', `Open ${info.shortName}`);
    open.type = 'button';
    open.dataset.focusId = `compare-open-${snapshot.provider}`;
    open.onclick = () => this.openProvider(snapshot.provider);
    footer.append(open);
    card.append(footer);
    return card;
  }

  private timelineFor(buckets: Readonly<Record<string, UtcBucketAggregate>>, timeZone: string): AnalyticsTimeline {
    const now = this.clock();
    const cached = this.timelines.get(buckets);
    if (cached && cached.timeZone === timeZone && cached.timeline.includes(now, 'today')) return cached.timeline;
    const timeline = new AnalyticsTimeline(buckets, { timeZone, now });
    this.timelines.set(buckets, { timeZone, timeline });
    return timeline;
  }

  private projectsSection(projects: readonly CrossProviderProjectSnapshot[], format: UsageFormat): HTMLElement {
    const wrap = keyed(document.createElement('div'), 'compare-projects');
    wrap.className = 'compare-grid';
    if (!projects.length) {
      const empty = analyticsCard('No cross-provider Git projects yet');
      empty.append(textNode('p', 'Index provider logs or import a portable backup to view combined personal and whole-project cost aggregates per Git project.'));
      wrap.append(empty);
      return wrap;
    }
    for (const project of projects) {
      const card = keyed(document.createElement('section'), `cross-project-${project.projectKey}`);
      card.className = 'analytics-card compare-card';
      const header = document.createElement('div');
      header.className = 'compare-card-header';
      header.append(textNode('h3', project.label), textNode('span', project.projectKey));
      card.append(header);

      const stats = document.createElement('dl');
      stats.className = 'compare-stats';
      stats.append(
        statItem('My tokens', format.number.format(project.myUsage.combined.processedTokens),
          `${format.number.format(project.myUsage.combined.turns)} turns · ${project.myUsage.combined.activeDays} active day(s)`),
        statItem('My providers', String(project.myUsage.combined.providersPresent.length),
          project.myUsage.combined.providersPresent.map(id => PROVIDER_CATALOG[id]?.shortName ?? id).join(', ') || '—'),
      );
      if (project.wholeProjectCost) {
        stats.append(
          statItem('Whole-project API-equivalent', format.amount(project.wholeProjectCost.combinedEstimatedCostUsd),
            `${project.wholeProjectCost.accountCount} account(s) · estimate, not a bill`),
        );
      }
      card.append(stats);

      const rows = Object.entries(project.myUsage.byProvider).map(([provider, entry]) => [
        isProvider(provider) ? PROVIDER_CATALOG[provider].name : provider,
        format.number.format(entry.processedTokens),
        format.number.format(entry.turns),
        entry.costUsd !== undefined ? format.amount(entry.costUsd) : '—',
      ]);
      if (rows.length) {
        card.append(this.table.render(['Provider', 'My Tokens', 'Turns', 'My Cost'], rows));
      }

      const footer = document.createElement('div');
      footer.className = 'compare-card-footer';
      const exportBtn = textNode('button', 'Export Project File…');
      exportBtn.type = 'button';
      exportBtn.dataset.focusId = `compare-export-project-${project.projectKey}`;
      exportBtn.onclick = () => this.exportProject(project.projectKey);
      footer.append(exportBtn);
      if (project.projectKey !== 'unattributed') {
        const syncBtn = textNode('button', project.ledgerEnabled ? 'Sync .agentdeck/usage.json' : 'Sync to .agentdeck/usage.json');
        syncBtn.type = 'button';
        syncBtn.dataset.focusId = `compare-sync-ledger-${project.projectKey}`;
        syncBtn.onclick = () => this.syncProjectLedger(project.projectKey);
        footer.append(syncBtn);
      }
      card.append(footer);
      wrap.append(card);
    }
    return wrap;
  }
}

function hasAnyData(snapshot: ProviderAnalyticsSnapshot): boolean {
  if (snapshot.buckets && Object.keys(snapshot.buckets).length > 0) return true;
  if (snapshot.quotaHistory && snapshot.quotaHistory.series.some(s => s.length > 0)) return true;
  if (snapshot.activity && snapshot.activity.sessions > 0) return true;
  return false;
}

function capabilityBadge(snapshot: ProviderAnalyticsSnapshot): string {
  if (snapshot.capabilities.tokens) return 'Indexed tokens';
  if (snapshot.capabilities.quotaHistory) return 'Quota history';
  return 'Activity only';
}

function sumUsage(items: readonly UtcBucketAggregate[]): UtcBucketAggregate {
  const total = emptyUsageBucket();
  for (const item of items) mergeUsageBucket(total, item);
  return total;
}

function statItem(label: string, value: string, note: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'compare-stat';
  wrap.append(textNode('dt', label), textNode('dd', value));
  if (note) {
    const sub = textNode('dd', note);
    sub.className = 'compare-stat-note';
    wrap.append(sub);
  }
  return wrap;
}
