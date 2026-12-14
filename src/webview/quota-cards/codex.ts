import { PROVIDER_CATALOG } from '../../shared/providers.js';
import {
  activeQuotaAccount,
  localQuotaWindows,
  type QuotaWindow,
  type UsageResetGrant,
} from '../../shared/quotas.js';
import { QuotaBarRenderer, describeShortDuration, visibleResetGrants } from './bars.js';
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

type CodexCardInput =
  | { kind: 'saved'; card: SavedQuotaCard; profile: QuotaFor<'codex'> | undefined; mergeLocal: boolean }
  | { kind: 'local'; profile: QuotaFor<'codex'> | undefined; hasSavedCards: boolean };

export class CodexQuotaCard extends QuotaCard {
  readonly provider = 'codex' as const;
  readonly cardKey: string;

  constructor(
    private readonly input: CodexCardInput,
    host: QuotaCardHost,
    bars: QuotaBarRenderer,
    contextRenderer: ContextSectionRenderer,
  ) {
    super(host, bars, contextRenderer);
    this.cardKey = input.kind === 'saved' ? `codex:${input.card.accountId}` : 'codex:local';
  }

  protected override defaultOpen(): boolean {
    return this.input.kind === 'saved' ? this.input.card.isActive : true;
  }

  protected override headerModel(): QuotaCardHeaderModel {
    if (this.input.kind === 'saved') {
      const { card } = this.input;
      const scope = `${PROVIDER_CATALOG.codex.name} ${card.accountLabel}`;
      return {
        title: card.accountLabel,
        isActive: card.isActive,
        isCached: card.source === 'cached-inactive' && card.windows.length > 0,
        ...(card.planTier && { planTier: card.planTier }),
        ...(!card.isActive && { switchAction: { provider: 'codex', accountId: card.accountId, accountLabel: card.accountLabel } }),
        refreshTarget: { provider: 'codex', accountId: card.accountId },
        refreshLabel: `Refresh ${scope} quota`,
      };
    }
    return {
      title: this.input.hasSavedCards ? 'Codex · Local' : PROVIDER_CATALOG.codex.name,
      isActive: this.input.profile?.status === 'available',
      refreshTarget: { provider: 'codex' },
      refreshLabel: `Refresh ${PROVIDER_CATALOG.codex.name} quotas`,
    };
  }

  protected override quotaGroups(now: number): QuotaGroupModel[] {
    if (this.input.kind === 'saved') {
      const { card, profile, mergeLocal } = this.input;
      const scope = `${PROVIDER_CATALOG.codex.name} ${card.accountLabel}`;
      const rows: QuotaRowModel[] = card.windows.map(window => this.#toRow(window, scope, card.pace?.[window.kind]));
      if (mergeLocal && profile?.status === 'available') {
        const extra = localQuotaWindows(profile.windows, card.status === 'available' ? card : undefined, now);
        for (const window of extra) {
          rows.push(this.#toRow(window, scope, profile.pace?.[window.kind], `local:${window.kind}`));
        }
      }
      return rows.length ? [{ key: 'limits', title: 'Usage limits', rows }] : [];
    }
    const { profile } = this.input;
    if (!profile || profile.status !== 'available' || !profile.windows.length) return [];
    const scope = PROVIDER_CATALOG.codex.name;
    return [{
      key: 'limits',
      title: 'Usage limits',
      rows: profile.windows.map(window => this.#toRow(window, scope, profile.pace?.[window.kind])),
    }];
  }

  protected override contextModel(): ContextCardModel | undefined {
    const profile = this.input.profile;
    if (profile?.status !== 'available' || !profile.context) return;
    if (this.input.kind === 'saved' && !this.input.mergeLocal) return;
    return {
      kind: 'conversations',
      provider: 'codex',
      label: PROVIDER_CATALOG.codex.name,
      snapshot: profile.context,
    };
  }

  protected override resetGrants(now: number): UsageResetGrant[] {
    const optIns = this.host.optIns();
    if (this.input.kind === 'saved') {
      const saved = visibleResetGrants('codex', this.input.card.resetGrants, optIns, now);
      if (saved.length || !this.input.mergeLocal || this.input.profile?.status !== 'available') return saved;
      return visibleResetGrants('codex', this.input.profile.resetGrants, optIns, now);
    }
    if (this.input.profile?.status !== 'available') return [];
    return visibleResetGrants('codex', this.input.profile.resetGrants, optIns, now);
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
    if (!profile) return { message: 'Reading local session logs…' };
    if (profile.status === 'available') {
      return profile.context ? { message: 'Subscription limit readings are unavailable.' } : undefined;
    }
    const message = {
      unreadable: 'Could not read Codex usage data.',
      unavailable: 'Codex quota usage is unavailable.',
      'auth-required': 'Sign in to Codex to refresh usage data.',
      'no-data': 'Run a Codex turn to populate local quota readings.',
    }[profile.status];
    const showDiagnostics = profile.status === 'unreadable' || profile.status === 'unavailable';
    return {
      message: readQuotaFeedback(profile, message),
      ...(showDiagnostics && {
        actions: [{
          key: 'diagnostics',
          label: 'Diagnostics',
          focusId: 'ui:showDiagnostics:codex',
          onClick: () => this.host.postMessage({ type: 'ui:showDiagnostics' }),
        }],
      }),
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
    if (this.input.profile?.status === 'available') {
      return { label: 'Last received', observedAt: this.input.profile.observedAt };
    }
  }

  #toRow(window: QuotaWindow, scope: string, pace: QuotaRowModel['pace'], key: string = window.kind): QuotaRowModel {
    const duration = describeShortDuration(window);
    return { key, window, scope, ...(pace && { pace }), expandedName: duration, collapsedName: duration };
  }
}

export function buildCodexCards(
  savedCards: readonly SavedQuotaCard[],
  profile: QuotaFor<'codex'> | undefined,
  host: QuotaCardHost,
  bars: QuotaBarRenderer,
  contextRenderer: ContextSectionRenderer,
  now: number,
): QuotaCard[] {
  const accounts = savedCards.filter(card => card.provider === 'codex');
  if (!accounts.length) {
    return [new CodexQuotaCard({ kind: 'local', profile, hasSavedCards: false }, host, bars, contextRenderer)];
  }
  const active = activeQuotaAccount(accounts, 'codex');
  const cards: QuotaCard[] = accounts.map(card => new CodexQuotaCard(
    { kind: 'saved', card, profile, mergeLocal: card.accountId === active?.accountId },
    host, bars, contextRenderer,
  ));
  if (!active && profile?.status === 'available') {
    const hasLocal = profile.windows.length > 0 || Boolean(profile.context) ||
      visibleResetGrants('codex', profile.resetGrants, host.optIns(), now).length > 0;
    if (hasLocal) {
      cards.unshift(new CodexQuotaCard({ kind: 'local', profile, hasSavedCards: true }, host, bars, contextRenderer));
    }
  }
  return cards;
}
