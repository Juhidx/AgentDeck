import { PROVIDER_CATALOG, type AntigravityQuotaPool } from '../../shared/providers.js';
import {
  availableResetGrants,
  displayedQuotaPercent,
  quotaPaceDetails,
  quotaResetTiming,
  quotaWarning,
  type QuotaPace,
  type QuotaPercentMode,
  type QuotaWindow,
  type UsageResetGrant,
} from '../../shared/quotas.js';
import type { QuotaOptIns } from '../../shared/rpc.js';
import { keyed } from '../patch.js';
import type { QuotaRowModel, SavedQuotaCard } from './types.js';

const antigravityShortPools: Record<AntigravityQuotaPool, string> = {
  gemini: 'Gemini',
  'claude-gpt': 'Claude',
};

export function describeShortDuration(window: QuotaWindow): string {
  if (window.durationMinutes === null) return window.kind === 'primary' ? 'Primary' : 'Secondary';
  if (window.durationMinutes === 10080) return 'Weekly';
  if (window.durationMinutes === 1440) return 'Daily';
  const units = [[10080, 'week'], [1440, 'day'], [60, 'hour'], [1, 'min']] as const;
  for (const [minutes, unit] of units) {
    if (window.durationMinutes % minutes === 0) {
      return `${window.durationMinutes / minutes}-${unit}`;
    }
  }
  return `${window.durationMinutes}m`;
}

export function visibleResetGrants(
  provider: SavedQuotaCard['provider'],
  grants: readonly UsageResetGrant[] | undefined,
  optIns: QuotaOptIns | undefined,
  now: number,
): UsageResetGrant[] {
  if ((provider === 'codex' && optIns?.codexResetGrants === false) ||
      (provider === 'claude' && optIns?.claudeUsageLimits === false)) return [];
  return availableResetGrants(grants ?? [], now);
}

export function resetGrantCountLabel(grants: readonly UsageResetGrant[]): string {
  const count = grants.reduce((total, grant) => total + grant.count, 0);
  return count ? `${count} ${count === 1 ? 'reset' : 'resets'}` : '';
}

export class QuotaBarRenderer {
  renderGroupHeader(title: string, showColumns: boolean, percentMode: QuotaPercentMode, key: string): HTMLElement {
    const header = keyed(document.createElement('div'), key);
    header.className = 'quota-group-header';
    const heading = document.createElement('span');
    heading.className = 'quota-group-title';
    heading.textContent = title;
    header.append(heading);
    if (showColumns) {
      const cols = document.createElement('span');
      cols.className = 'quota-group-cols';
      cols.textContent = `${percentMode === 'left' ? 'Left' : 'Used'} · Resets in`;
      header.append(cols);
    }
    return header;
  }

  renderExpandedRow(row: QuotaRowModel, percentMode: QuotaPercentMode, now: number): HTMLElement {
    const { window, scope, pace, expandedName } = row;
    const reset = quotaResetTiming(window.resetsAt, now);
    const resetDue = Boolean(reset?.due);
    const group = keyed(document.createElement('div'), row.key);
    group.className = 'quota-row';

    const pct = displayedQuotaPercent(window.usedPercent, percentMode);
    const pctText = resetDue ? 'Reset due' : (row.usageOverride ?? `${pct}%`);
    const warning = resetDue ? undefined : quotaWarning(window.usedPercent);
    const resetText = reset && (resetDue ? `${reset.summary} ${reset.localTime}` : `${reset.summary} (${reset.localTime})`);
    const timingDetails = [resetText, pace && !resetDue && quotaPaceDetails(pace)].filter(Boolean).join(' · ');
    const summaryLabel = resetDue ? 'Reset due' : [row.usageOverride ?? `${pct}% ${percentMode}`, warning].filter(Boolean).join(' · ');
    group.title = [`${expandedName}: ${summaryLabel}`, timingDetails].filter(Boolean).join(' · ');

    const period = document.createElement('span');
    period.className = 'quota-name';
    period.textContent = expandedName;
    group.append(period);

    if (!resetDue) {
      group.append(this.#createTrack(window, scope, expandedName, percentMode, pace, timingDetails));
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'quota-track-empty';
      spacer.setAttribute('aria-hidden', 'true');
      group.append(spacer);
    }

    const usage = document.createElement('strong');
    usage.className = 'quota-pct';
    if (warning) usage.dataset.warning = 'true';
    usage.textContent = pctText;
    group.append(usage);

    const resetNode = document.createElement('span');
    resetNode.className = 'quota-reset muted';
    if (reset && window.resetsAt) {
      const time = document.createElement('time');
      time.dateTime = window.resetsAt;
      time.textContent = resetDue ? 'Due' : reset.summary.replace(/^Resets in\s+/i, '');
      if (resetText) time.title = resetText;
      resetNode.append(time);
    } else {
      resetNode.textContent = '–';
    }
    group.append(resetNode);

    if (row.extraNote) {
      const note = document.createElement('p');
      note.className = 'quota-row-note muted';
      note.textContent = row.extraNote;
      group.append(note);
    }

    return group;
  }

  renderCollapsedMiniBar(row: QuotaRowModel, percentMode: QuotaPercentMode, now: number): HTMLElement {
    const { window, scope, pace, collapsedName } = row;
    const reset = quotaResetTiming(window.resetsAt, now);
    const resetDue = Boolean(reset?.due);
    const group = keyed(document.createElement('div'), `mini:${row.key}`);
    group.className = 'quota-mini';

    const pct = displayedQuotaPercent(window.usedPercent, percentMode);
    const fullUsageText = resetDue ? 'Reset due' : `${pct}% ${percentMode}`;
    const compactUsageText = resetDue ? 'Due' : (row.collapsedUsageOverride ?? `${pct}%`);
    const warning = resetDue ? undefined : quotaWarning(window.usedPercent);
    const resetText = reset && (resetDue ? `${reset.summary} ${reset.localTime}` : `${reset.summary} (${reset.localTime})`);
    const timingDetails = [resetText, pace && !resetDue && quotaPaceDetails(pace)].filter(Boolean).join(' · ');
    group.title = [`${collapsedName}: ${[fullUsageText, warning].filter(Boolean).join(' · ')}`, timingDetails].filter(Boolean).join(' · ');

    const name = document.createElement('span');
    name.className = 'quota-mini-name';
    name.textContent = collapsedName;
    group.append(name);

    if (!resetDue) {
      group.append(this.#createTrack(window, scope, collapsedName, percentMode, pace, timingDetails));
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'quota-track-empty';
      spacer.setAttribute('aria-hidden', 'true');
      group.append(spacer);
    }

    const value = document.createElement('strong');
    value.className = 'quota-mini-pct';
    if (warning) value.dataset.warning = 'true';
    value.textContent = compactUsageText;
    group.append(value);
    return group;
  }

  renderInlineSummary(row: QuotaRowModel, percentMode: QuotaPercentMode, now: number): HTMLElement {
    const { window, scope, pace, collapsedName } = row;
    const reset = quotaResetTiming(window.resetsAt, now);
    const resetDue = Boolean(reset?.due);
    const pct = displayedQuotaPercent(window.usedPercent, percentMode);
    const usageText = resetDue ? 'Reset due' : `${pct}% ${percentMode}`;
    const resetText = reset && (resetDue ? `${reset.summary} ${reset.localTime}` : `${reset.summary} (${reset.localTime})`);

    const wrapper = keyed(document.createElement('div'), 'inline-summary');
    wrapper.className = 'quota-inline-summary';
    wrapper.title = [`${collapsedName}: ${usageText}`, resetText].filter(Boolean).join(' · ');

    const text = document.createElement('span');
    text.className = 'quota-inline-summary-text';
    text.textContent = row.collapsedUsageOverride ?? `${collapsedName} ${usageText}`;
    wrapper.append(text);
    if (!resetDue) {
      wrapper.append(this.#createTrack(window, scope, collapsedName, percentMode, pace, resetText));
    }
    return wrapper;
  }

  renderAccountPreview(
    card: SavedQuotaCard,
    label: string,
    percentMode: QuotaPercentMode,
    optIns: QuotaOptIns | undefined,
    now: number,
  ): HTMLElement | undefined {
    const resets = resetGrantCountLabel(visibleResetGrants(card.provider, card.resetGrants, optIns, now));
    if (!card.windows.length && !resets) return;
    const preview = keyed(document.createElement('div'), 'quota-preview');
    preview.className = 'account-quota-preview';
    const cached = card.source === 'cached-inactive' && card.windows.length > 0;
    if (cached || resets) {
      const status = document.createElement('p');
      status.className = 'muted';
      status.textContent = [cached ? 'Cached reading' : '', resets].filter(Boolean).join(' · ');
      preview.append(status);
    }
    if (card.windows.length) {
      const grid = document.createElement('div');
      grid.className = 'quota-collapsed-grid';
      const scope = `${PROVIDER_CATALOG[card.provider].name} ${label}`;
      for (const window of card.windows) {
        const poolShort = window.pool ? antigravityShortPools[window.pool] : undefined;
        const duration = describeShortDuration(window);
        const key = window.pool ? `${window.pool}:${window.kind}` : window.kind;
        grid.append(this.renderCollapsedMiniBar({
          key, window, scope,
          pace: card.pace?.[key],
          expandedName: duration,
          collapsedName: poolShort ? `${poolShort} ${duration}` : duration,
        }, percentMode, now));
      }
      preview.append(grid);
    }
    return preview;
  }

  #createTrack(
    window: QuotaWindow,
    scope: string,
    name: string,
    percentMode: QuotaPercentMode,
    pace: QuotaPace | undefined,
    timingDetails: string | undefined,
  ): HTMLElement {
    const track = document.createElement('div');
    track.className = 'quota-track';
    const progress = document.createElement('progress');
    progress.className = 'quota-bar';
    if (window.usedPercent >= 90) progress.dataset.level = 'critical';
    else if (window.usedPercent >= 65) progress.dataset.level = 'warning';
    progress.value = displayedQuotaPercent(window.usedPercent, percentMode);
    progress.max = 100;
    progress.setAttribute('aria-label', `${scope} ${name} ${percentMode === 'left' ? 'remaining' : 'usage'}`);
    if (timingDetails) progress.setAttribute('aria-description', timingDetails);
    track.append(progress);
    if (pace) {
      const tick = document.createElement('span');
      tick.className = 'quota-pace-tick';
      const tickPercent = percentMode === 'left' ? 100 - pace.elapsedPercent : pace.elapsedPercent;
      tick.style.left = `${tickPercent}%`;
      tick.setAttribute('aria-hidden', 'true');
      track.append(tick);
    }
    return track;
  }
}
