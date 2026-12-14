import { PROVIDER_CATALOG, type AntigravityQuotaPool } from '../../shared/providers.js';
import {
  activeQuotaAccount,
  displayedQuotaPercent,
  localQuotaWindows,
  type QuotaWindow,
} from '../../shared/quotas.js';
import { QuotaBarRenderer, describeShortDuration } from './bars.js';
import { QuotaCard, newestObservedAt, readQuotaFeedback, savedNoDataMessages } from './base.js';
import { ContextSectionRenderer } from './context.js';
import type {
  CardEmptyState,
  ContextCardModel,
  QuotaCardFooterModel,
  QuotaCardHeaderModel,
  QuotaCardHost,
  QuotaFor,
  QuotaGroupModel,
  QuotaRowModel,
  SavedQuotaCard,
} from './types.js';

const poolLabels = PROVIDER_CATALOG.antigravity.pools;
const poolShortLabels: Record<AntigravityQuotaPool, string> = {
  gemini: 'Gemini',
  'claude-gpt': 'Claude',
};

type AntigravityCardInput =
  | { kind: 'saved'; card: SavedQuotaCard; profile: QuotaFor<'antigravity'> | undefined; mergeLocal: boolean }
  | { kind: 'local'; profile: QuotaFor<'antigravity'> | undefined; hasSavedCards: boolean };

export class AntigravityQuotaCard extends QuotaCard {
  readonly provider = 'antigravity' as const;
  readonly cardKey: string;

  constructor(
    private readonly input: AntigravityCardInput,
    host: QuotaCardHost,
    bars: QuotaBarRenderer,
    contextRenderer: ContextSectionRenderer,
  ) {
    super(host, bars, contextRenderer);
    this.cardKey = input.kind === 'saved' ? `antigravity:${input.card.accountId}` : 'antigravity:local';
  }

  protected override defaultOpen(): boolean {
    return this.input.kind === 'saved' ? this.input.card.isActive : true;
  }

  protected override headerModel(): QuotaCardHeaderModel {
    if (this.input.kind === 'saved') {
      const { card } = this.input;
      const scope = `${PROVIDER_CATALOG.antigravity.name} ${card.accountLabel}`;
      return {
        title: card.accountLabel,
        isActive: card.isActive,
        isCached: card.source === 'cached-inactive' && card.windows.length > 0,
        ...(card.planTier && { planTier: card.planTier }),
        ...(!card.isActive && { switchAction: { provider: 'antigravity', accountId: card.accountId, accountLabel: card.accountLabel } }),
        refreshTarget: { provider: 'antigravity', accountId: card.accountId },
        refreshLabel: `Refresh ${scope} quota`,
      };
    }
    const fromCli = this.input.profile?.status === 'available' && this.input.profile.source === 'cli';
    const title = this.input.hasSavedCards
      ? (fromCli ? 'Antigravity · CLI' : 'Antigravity · Local')
      : PROVIDER_CATALOG.antigravity.name;
    return {
      title,
      isActive: this.input.profile?.status === 'available',
      ...(fromCli && !this.input.hasSavedCards && { planTier: 'CLI' }),
      refreshTarget: { provider: 'antigravity' },
      refreshLabel: `Refresh ${PROVIDER_CATALOG.antigravity.name} quotas`,
    };
  }

  protected override quotaGroups(now: number): QuotaGroupModel[] {
    if (this.input.kind === 'saved') {
      const { card, profile, mergeLocal } = this.input;
      const scope = `${PROVIDER_CATALOG.antigravity.name} ${card.accountLabel}`;
      const extra = mergeLocal && profile?.status === 'available'
        ? localQuotaWindows(profile.windows, card.status === 'available' ? card : undefined, now)
        : [];
      return this.#groupPools(
        [...card.windows, ...extra],
        scope,
        key => card.pace?.[key] ?? (profile?.status === 'available' ? profile.pace?.[key] : undefined),
      );
    }
    const { profile } = this.input;
    if (!profile || profile.status !== 'available' || !profile.windows.length) return [];
    return this.#groupPools(profile.windows, PROVIDER_CATALOG.antigravity.name, key => profile.pace?.[key]);
  }

  protected override contextModel(): ContextCardModel | undefined {
    const profile = this.input.profile;
    if (profile?.status !== 'available' || !profile.context) return;
    if (this.input.kind === 'saved' && !this.input.mergeLocal) return;
    return {
      kind: 'conversations',
      provider: 'antigravity',
      label: PROVIDER_CATALOG.antigravity.name,
      snapshot: profile.context,
    };
  }

  protected override emptyState(): CardEmptyState | undefined {
    if (this.input.kind === 'saved') {
      const { card } = this.input;
      const message = readQuotaFeedback(card, savedNoDataMessages[card.status] ?? 'No quota reading.');
      const showDiagnostics = card.status === 'unreadable' || card.status === 'unavailable';
      return {
        message,
        ...(showDiagnostics && {
          actions: [{
            key: 'diagnostics',
            label: 'Diagnostics',
            focusId: `ui:showDiagnostics:${this.cardKey}`,
            onClick: () => this.host.postMessage({ type: 'ui:showDiagnostics' }),
          }],
        }),
      };
    }
    const { profile } = this.input;
    if (!profile) return { message: 'Reading Antigravity quotas…' };
    if (profile.status === 'available') {
      return profile.context ? { message: 'Quota usage is unavailable from the local Antigravity hub.' } : undefined;
    }
    const message = profile.status === 'unreadable'
      ? 'Could not read Antigravity quota data.'
      : 'Quota usage is unavailable from the local Antigravity hub.';
    return {
      message: readQuotaFeedback(profile, message),
      actions: [{
        key: 'diagnostics',
        label: 'Diagnostics',
        focusId: 'ui:showDiagnostics:antigravity',
        onClick: () => this.host.postMessage({ type: 'ui:showDiagnostics' }),
      }],
    };
  }

  protected override hintText(): string | undefined {
    return this.input.kind === 'saved' ? this.input.card.hint : undefined;
  }

  protected override footerModel(): QuotaCardFooterModel | undefined {
    if (this.input.kind === 'saved') {
      const observedAt = this.input.mergeLocal && this.input.profile?.status === 'available'
        ? newestObservedAt(this.input.card.observedAt, this.input.profile.observedAt)
        : this.input.card.observedAt;
      return observedAt ? { label: 'Last received', observedAt } : undefined;
    }
    const { profile } = this.input;
    if (profile?.status === 'available') {
      return {
        label: profile.source === 'cli' ? 'Last received from Antigravity CLI' : 'Last received',
        observedAt: profile.observedAt,
      };
    }
  }

  #groupPools(
    windows: readonly QuotaWindow[],
    scope: string,
    paceFor: (key: string) => QuotaRowModel['pace'],
  ): QuotaGroupModel[] {
    const groups: QuotaGroupModel[] = [];
    for (const [pool, poolLabel] of Object.entries(poolLabels) as [AntigravityQuotaPool, string][]) {
      const matching = windows.filter(window => window.pool === pool);
      if (!matching.length) continue;
      const shortPool = poolShortLabels[pool];
      groups.push({
        key: `pool:${pool}`,
        title: poolLabel,
        rows: matching.map(window => {
          const duration = describeShortDuration(window);
          const key = `${pool}:${window.kind}`;
          const pace = paceFor(key);
          const pct = displayedQuotaPercent(window.usedPercent, this.host.percentMode());
          const isFiveHour = window.durationMinutes === 300;
          const isWeekly = window.durationMinutes === 10_080;
          const collapsedName = isFiveHour ? shortPool : isWeekly ? `${shortPool} wk` : `${shortPool} ${duration}`;
          return {
            key,
            window,
            scope: `${scope} ${poolLabel}`,
            ...(pace && { pace }),
            expandedName: duration,
            collapsedName,
            ...(isFiveHour && { collapsedUsageOverride: `5h ${pct}%` }),
          };
        }),
      });
    }
    return groups;
  }
}

export function buildAntigravityCards(
  savedCards: readonly SavedQuotaCard[],
  profile: QuotaFor<'antigravity'> | undefined,
  host: QuotaCardHost,
  bars: QuotaBarRenderer,
  contextRenderer: ContextSectionRenderer,
): QuotaCard[] {
  const accounts = savedCards.filter(card => card.provider === 'antigravity');
  if (!accounts.length) {
    return profile ? [new AntigravityQuotaCard({ kind: 'local', profile, hasSavedCards: false }, host, bars, contextRenderer)] : [];
  }
  // A saved account with isActive: true has already matched the live hub's identity, so local
  // context belongs to it even if the hub's quota endpoint temporarily falls back to cached data
  // (e.g. during a 5-hour window reset).
  const active = activeQuotaAccount(accounts, 'antigravity') ?? accounts.find(card => card.isActive);
  const cards: QuotaCard[] = accounts.map(card => new AntigravityQuotaCard(
    { kind: 'saved', card, profile, mergeLocal: card.accountId === active?.accountId },
    host, bars, contextRenderer,
  ));
  // Option A (strict attribution): when no saved account is active and the local CLI or
  // transcript reader has live data, render it as its own independent collapsible QuotaCard.
  if (!active && profile?.status === 'available' && (profile.windows.length > 0 || Boolean(profile.context))) {
    cards.unshift(new AntigravityQuotaCard({ kind: 'local', profile, hasSavedCards: true }, host, bars, contextRenderer));
  }
  return cards;
}
