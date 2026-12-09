import { quotaReadErrorCode, type UsageResetGrant } from '../../shared/quotas.js';
import { createProviderBadge, feedbackText } from '../dom.js';
import { keyed, patch } from '../patch.js';
import { QuotaBarRenderer, resetGrantCountLabel } from './bars.js';
import { ContextSectionRenderer } from './context.js';
import type {
  CardAction,
  CardEmptyState,
  ContextCardModel,
  QuotaCardFooterModel,
  QuotaCardHeaderModel,
  QuotaCardHost,
  QuotaGroupModel,
  QuotaProviderId,
} from './types.js';

const grantExpirationFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

const grantNames: Record<UsageResetGrant['kind'], string> = {
  full: 'Full reset (Weekly + 5 hr)',
  weekly: 'Weekly limit reset',
  'five-hour': '5-hour limit reset',
  fable: 'Fable reset',
  other: 'Usage limit reset',
};

export const savedNoDataMessages: Record<'auth-required' | 'unreadable' | 'unavailable' | 'available' | 'no-data', string> = {
  'auth-required': 'Sign-in required.',
  unreadable: 'Could not read quota data.',
  unavailable: 'Quota service unavailable.',
  available: 'No quota reading.',
  'no-data': 'No quota reading.',
};

export function readQuotaFeedback(snapshot: { status: string; code?: unknown }, message: string): string {
  const code = snapshot.status === 'unreadable' ? quotaReadErrorCode(snapshot.code) : undefined;
  return code ? feedbackText({ message, code }) : message;
}

export function newestObservedAt(...values: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  let bestTime = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > bestTime) {
      best = value;
      bestTime = parsed;
    } else if (!best) {
      best = value;
    }
  }
  return best;
}

export function createRefreshIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const arc = document.createElementNS(ns, 'path');
  arc.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.4-3.7');
  const head = document.createElementNS(ns, 'path');
  head.setAttribute('d', 'M13.5 2.5v2.8h-2.8');
  svg.append(arc, head);
  return svg;
}

function createChevronIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ui-icon quota-chevron-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M4 6.5 8 10.5 12 6.5');
  svg.append(path);
  return svg;
}

export abstract class QuotaCard {
  abstract readonly provider: QuotaProviderId;
  abstract readonly cardKey: string;

  constructor(
    protected readonly host: QuotaCardHost,
    protected readonly bars: QuotaBarRenderer,
    protected readonly contextRenderer: ContextSectionRenderer,
  ) {}

  protected abstract defaultOpen(): boolean;
  protected abstract headerModel(): QuotaCardHeaderModel;
  protected abstract quotaGroups(now: number): QuotaGroupModel[];

  protected contextModel(): ContextCardModel | undefined { return undefined; }
  protected resetGrants(_now: number): UsageResetGrant[] { return []; }
  protected emptyState(): CardEmptyState | undefined { return undefined; }
  protected hintText(): string | undefined { return undefined; }
  protected footerModel(): QuotaCardFooterModel | undefined { return undefined; }
  protected renderCollapsedInlineSummary(_now: number): HTMLElement | undefined { return undefined; }

  render(now = Date.now()): HTMLElement {
    const headerData = this.headerModel();
    const disclosure = `quota:${this.cardKey}`;
    const open = this.host.state.isOpen(disclosure, this.defaultOpen());
    const percentMode = this.host.percentMode();
    const groups = this.quotaGroups(now);
    const allRows = groups.flatMap(group => group.rows);
    const grants = this.resetGrants(now);
    const resetBadgeText = resetGrantCountLabel(grants);
    const context = this.contextModel();
    const empty = this.emptyState();
    const hint = this.hintText();
    const footerData = this.footerModel();
    const inlineSummary = this.renderCollapsedInlineSummary(now);

    const card = keyed(document.createElement('article'), this.cardKey);
    card.className = 'quota-card';
    card.dataset.provider = this.provider;
    card.toggleAttribute('data-active', headerData.isActive);
    card.toggleAttribute('data-expanded', open);

    const bodyId = `quota-body-${this.cardKey}`;
    const header = document.createElement('div');
    header.className = 'quota-card-header';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'quota-card-toggle';
    toggle.dataset.focusId = disclosure;
    toggle.setAttribute('aria-controls', bodyId);
    toggle.setAttribute('aria-expanded', String(open));

    const badge = createProviderBadge(this.provider);
    const titleGroup = document.createElement('span');
    titleGroup.className = 'quota-card-title-group';
    const titleRow = document.createElement('span');
    titleRow.className = 'quota-card-title-row';
    const title = document.createElement('strong');
    title.className = 'quota-card-title';
    title.textContent = headerData.title;
    titleRow.append(title);

    if (headerData.isActive) {
      const active = document.createElement('span');
      active.className = 'badge badge-active';
      active.textContent = 'Active';
      titleRow.append(active);
    }
    if (headerData.planTier) {
      const plan = document.createElement('span');
      plan.className = 'plan-pill';
      plan.textContent = headerData.planTier;
      titleRow.append(plan);
    }
    if (headerData.isCached) {
      const cached = document.createElement('span');
      cached.className = 'badge badge-cached';
      cached.textContent = 'Cached';
      titleRow.append(cached);
    }
    if (resetBadgeText) {
      const resetPill = document.createElement('span');
      resetPill.className = 'badge quota-reset-count';
      resetPill.textContent = resetBadgeText;
      resetPill.hidden = open;
      titleRow.append(resetPill);
    }
    titleGroup.append(titleRow);

    if (headerData.subtitle) {
      const sub = document.createElement('span');
      sub.className = 'quota-card-subtitle muted';
      sub.textContent = headerData.subtitle;
      titleGroup.append(sub);
    }
    toggle.append(badge, titleGroup);
    header.append(toggle);

    if (inlineSummary) {
      inlineSummary.hidden = open;
      header.append(inlineSummary);
    }

    const controls = document.createElement('div');
    controls.className = 'quota-card-controls';

    if (headerData.switchAction) {
      const { accountId, accountLabel } = headerData.switchAction;
      const switchButton = document.createElement('button');
      switchButton.type = 'button';
      switchButton.className = 'saved-quota-switch dashboard-button';
      switchButton.dataset.focusId = `switch:${this.cardKey}`;
      switchButton.textContent = 'Switch';
      switchButton.setAttribute('aria-label', `Switch to ${accountLabel}`);
      this.host.wireAccountAction(switchButton, () => ({
        type: 'accounts:action', action: 'switch', provider: this.provider as 'codex' | 'claude' | 'antigravity', accountId,
      }));
      controls.append(keyed(switchButton, 'switch'));
    }

    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'icon-button card-refresh';
    refreshButton.title = headerData.refreshLabel;
    refreshButton.setAttribute('aria-label', headerData.refreshLabel);
    refreshButton.append(createRefreshIcon());
    this.host.wireRefresh(refreshButton, headerData.refreshTarget);
    controls.append(keyed(refreshButton, 'refresh'));

    const chevron = document.createElement('button');
    chevron.type = 'button';
    chevron.className = 'icon-button quota-card-chevron';
    chevron.tabIndex = -1;
    chevron.setAttribute('aria-hidden', 'true');
    chevron.title = open ? 'Collapse card' : 'Expand card';
    chevron.append(createChevronIcon());
    controls.append(keyed(chevron, 'chevron'));
    header.append(controls);

    const expanded = keyed(document.createElement('div'), 'details');
    expanded.className = 'quota-card-expanded';
    expanded.id = bodyId;
    expanded.hidden = !open;

    if (groups.length) {
      let firstGroup = true;
      for (const group of groups) {
        if (!group.rows.length) continue;
        expanded.append(this.bars.renderGroupHeader(group.title, firstGroup, percentMode, `group:${group.key}`));
        firstGroup = false;
        for (const row of group.rows) {
          expanded.append(this.bars.renderExpandedRow(row, percentMode, now));
        }
      }
    } else if (empty) {
      expanded.append(this.#renderEmptyState(empty));
    }

    const grantDisclosure = this.#renderResetGrants(`grants:${this.cardKey}`, grants);
    if (grantDisclosure) expanded.append(grantDisclosure);

    if (hint) {
      const hintNode = document.createElement('p');
      hintNode.className = 'muted quota-card-hint';
      hintNode.textContent = hint;
      expanded.append(hintNode);
    }

    if (context) {
      const contextSection = keyed(document.createElement('div'), 'context-section');
      contextSection.className = 'quota-card-section';
      contextSection.append(this.contextRenderer.renderExpanded(context, this.host, reading => {
        const previewHost = card.querySelector<HTMLElement>('[data-patch-key="preview-context"]');
        if (previewHost) patch(previewHost, [this.contextRenderer.renderCollapsedReading(reading, context.label)]);
      }));
      expanded.append(contextSection);
    }

    if (footerData) {
      expanded.append(this.#renderFooter(footerData));
    }

    const collapsed = keyed(document.createElement('div'), 'preview');
    collapsed.className = 'quota-card-collapsed';
    collapsed.hidden = open || Boolean(inlineSummary);

    if (!inlineSummary) {
      if (allRows.length) {
        const grid = document.createElement('div');
        grid.className = 'quota-collapsed-grid';
        for (const row of allRows) {
          grid.append(this.bars.renderCollapsedMiniBar(row, percentMode, now));
        }
        collapsed.append(grid);
      } else if (empty) {
        const summary = document.createElement('p');
        summary.className = 'muted quota-collapsed-empty';
        summary.textContent = empty.collapsedSummary ?? empty.message;
        collapsed.append(summary);
      }

      if (context) {
        const previewContext = keyed(document.createElement('div'), 'preview-context');
        previewContext.className = allRows.length || empty ? 'quota-collapsed-context has-divider' : 'quota-collapsed-context';
        previewContext.append(this.contextRenderer.renderCollapsed(context, this.host));
        collapsed.append(previewContext);
      }
    }

    const handleToggle = (event: Event) => {
      const trigger = event.currentTarget;
      if (!(trigger instanceof HTMLElement)) return;
      const root = trigger.closest<HTMLElement>('.quota-card');
      const body = root?.querySelector<HTMLElement>('[data-patch-key="details"]');
      const preview = root?.querySelector<HTMLElement>('[data-patch-key="preview"]');
      const toggleBtn = root?.querySelector<HTMLButtonElement>('.quota-card-toggle');
      if (!root || !body || !preview || !toggleBtn) return;
      const nextOpen = body.hidden;
      this.host.state.setOpen(disclosure, nextOpen);
      root.toggleAttribute('data-expanded', nextOpen);
      toggleBtn.setAttribute('aria-expanded', String(nextOpen));
      body.hidden = !nextOpen;
      const inlineNode = root.querySelector<HTMLElement>('[data-patch-key="inline-summary"]');
      if (inlineNode) inlineNode.hidden = nextOpen;
      preview.hidden = nextOpen || Boolean(inlineNode);
      const resetPill = toggleBtn.querySelector<HTMLElement>('.quota-reset-count');
      if (resetPill) resetPill.hidden = nextOpen;
      const chevronBtn = root.querySelector<HTMLButtonElement>('.quota-card-chevron');
      if (chevronBtn) chevronBtn.title = nextOpen ? 'Collapse card' : 'Expand card';
    };

    toggle.onclick = handleToggle;
    chevron.onclick = handleToggle;

    card.append(header, expanded, collapsed);
    return card;
  }

  protected createActionButton(action: CardAction): HTMLButtonElement {
    const button = keyed(document.createElement('button'), action.key);
    button.type = 'button';
    button.className = 'dashboard-button';
    button.dataset.focusId = action.focusId;
    button.textContent = action.label;
    button.onclick = action.onClick;
    return button;
  }

  #renderEmptyState(empty: CardEmptyState): HTMLElement {
    const block = keyed(document.createElement('div'), 'empty-state');
    block.className = 'quota-card-empty';
    const message = document.createElement('p');
    message.className = 'muted';
    message.textContent = empty.message;
    block.append(message);
    if (empty.actions?.length) {
      const actions = document.createElement('div');
      actions.className = 'quota-card-actions';
      for (const action of empty.actions) actions.append(this.createActionButton(action));
      block.append(actions);
    }
    return block;
  }

  #renderResetGrants(disclosure: string, grants: readonly UsageResetGrant[]): HTMLElement | undefined {
    const [first] = grants;
    if (!first) return;
    const appendDescription = (target: HTMLElement, grant: UsageResetGrant) => {
      const name = Object.hasOwn(grantNames, grant.kind) ? grantNames[grant.kind] : grantNames.other;
      target.append(`${name}${grant.count > 1 ? ` ×${grant.count}` : ''}`);
      if (!grant.expiresAt) return;
      const expires = document.createElement('time');
      expires.dateTime = grant.expiresAt;
      expires.textContent = grantExpirationFormat.format(new Date(grant.expiresAt));
      target.append(' · Expires ', expires);
    };
    const group = keyed(document.createElement('details'), disclosure);
    group.className = 'quota-grants';
    group.dataset.disclosure = disclosure;
    group.open = this.host.state.isOpen(disclosure);
    const summary = document.createElement('summary');
    summary.dataset.focusId = disclosure;
    summary.append('Usage limit resets · ');
    appendDescription(summary, first);
    const list = document.createElement('ul');
    for (const grant of grants) {
      const item = document.createElement('li');
      appendDescription(item, grant);
      list.append(item);
    }
    group.append(summary, list);
    return group;
  }

  #renderFooter(footerData: QuotaCardFooterModel): HTMLElement {
    const footer = keyed(document.createElement('footer'), 'footer');
    footer.className = 'quota-card-footer muted';
    const observation = document.createElement('span');
    const time = document.createElement('time');
    time.dateTime = footerData.observedAt;
    time.textContent = new Date(footerData.observedAt).toLocaleString();
    observation.append(`${footerData.label} `, time);
    footer.append(observation);
    return footer;
  }
}
