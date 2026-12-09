import { PROVIDER_CATALOG } from '../../shared/providers.js';
import { displayedQuotaPercent } from '../../shared/quotas.js';
import { QuotaBarRenderer } from './bars.js';
import { QuotaCard, readQuotaFeedback } from './base.js';
import { ContextSectionRenderer } from './context.js';
import type {
  CardEmptyState,
  QuotaCardFooterModel,
  QuotaCardHeaderModel,
  QuotaCardHost,
  QuotaFor,
  QuotaGroupModel,
  QuotaRowModel,
} from './types.js';

const amountFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const resetDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

export class CopilotQuotaCard extends QuotaCard {
  readonly provider = 'copilot' as const;
  readonly cardKey = 'copilot:default';

  constructor(
    private readonly profile: QuotaFor<'copilot'>,
    host: QuotaCardHost,
    bars: QuotaBarRenderer,
    contextRenderer: ContextSectionRenderer,
  ) {
    super(host, bars, contextRenderer);
  }

  protected override defaultOpen(): boolean {
    return true;
  }

  protected override headerModel(): QuotaCardHeaderModel {
    return {
      title: PROVIDER_CATALOG.copilot.name,
      isActive: this.profile.status === 'available',
      refreshTarget: { provider: 'copilot' },
      refreshLabel: `Refresh ${PROVIDER_CATALOG.copilot.name} quotas`,
    };
  }

  protected override quotaGroups(): QuotaGroupModel[] {
    const row = this.#primaryRow();
    return row ? [{ key: 'limits', title: 'Usage limits', rows: [row] }] : [];
  }

  protected override renderCollapsedInlineSummary(now: number): HTMLElement | undefined {
    const row = this.#primaryRow();
    if (!row) return;
    return this.bars.renderInlineSummary(row, this.host.percentMode(), now);
  }

  protected override emptyState(): CardEmptyState | undefined {
    if (this.profile.status === 'available') return;
    if (this.profile.status === 'auth-required') {
      return {
        message: 'Connect GitHub to see Copilot usage.',
        collapsedSummary: 'Sign-in required',
        actions: [{
          key: 'copilot-sign-in',
          label: 'Connect GitHub',
          focusId: 'copilot:sign-in',
          onClick: () => this.host.postMessage({ type: 'copilot:signIn' }),
        }],
      };
    }
    const base = this.profile.status === 'unreadable'
      ? 'Could not read Copilot Premium usage.'
      : 'Copilot Premium usage is unavailable.';
    return {
      message: readQuotaFeedback(this.profile, base),
      collapsedSummary: 'Usage unavailable',
      actions: [{
        key: 'diagnostics',
        label: 'Diagnostics',
        focusId: 'ui:showDiagnostics:copilot',
        onClick: () => this.host.postMessage({ type: 'ui:showDiagnostics' }),
      }],
    };
  }

  protected override footerModel(): QuotaCardFooterModel | undefined {
    if (this.profile.status === 'available') {
      return { label: 'Last received', observedAt: this.profile.observedAt };
    }
  }

  #primaryRow(): QuotaRowModel | undefined {
    if (this.profile.status !== 'available') return;
    const { used, limit, unit, resetDate } = this.profile.premium;
    const percentMode = this.host.percentMode();
    const expandedName = unit === 'credits' ? 'AI credits' : 'Premium';
    const collapsedName = unit === 'credits' ? 'Credits' : 'Premium';
    const pct = displayedQuotaPercent(this.profile.windows[0].usedPercent, percentMode);
    const usageOverride = used === null || percentMode === 'left'
      ? `${pct}%`
      : `${amountFormat.format(used)} / ${amountFormat.format(limit)}`;
    const extraNote = resetDate ? `Reset date ${resetDateFormat.format(new Date(resetDate))}` : undefined;
    return {
      key: 'primary',
      window: this.profile.windows[0],
      scope: PROVIDER_CATALOG.copilot.name,
      expandedName,
      collapsedName,
      usageOverride,
      collapsedUsageOverride: `${collapsedName} ${pct}% ${percentMode}`,
      ...(extraNote && { extraNote }),
    };
  }
}

export function buildCopilotCards(
  profile: QuotaFor<'copilot'> | undefined,
  host: QuotaCardHost,
  bars: QuotaBarRenderer,
  contextRenderer: ContextSectionRenderer,
): QuotaCard[] {
  return profile ? [new CopilotQuotaCard(profile, host, bars, contextRenderer)] : [];
}
