import { isQuotaProvider } from '../../shared/providers.js';
import { patch } from '../patch.js';
import { buildAntigravityCards } from './antigravity.js';
import { QuotaBarRenderer } from './bars.js';
import type { QuotaCard } from './base.js';
import { buildClaudeCards } from './claude.js';
import { buildCodexCards } from './codex.js';
import { ContextSectionRenderer } from './context.js';
import { buildCopilotCards } from './copilot.js';
import type { QuotaCardHost, QuotaFor, QuotaProviderId, SavedQuotaCard } from './types.js';

type AnyCardBuilder = (
  savedCards: readonly SavedQuotaCard[],
  profile: QuotaFor<QuotaProviderId> | undefined,
  host: QuotaCardHost,
  bars: QuotaBarRenderer,
  contextRenderer: ContextSectionRenderer,
  now: number,
) => QuotaCard[];

export class QuotaCardRegistry {
  readonly bars = new QuotaBarRenderer();
  readonly contextRenderer = new ContextSectionRenderer();
  readonly #builders: ReadonlyMap<QuotaProviderId, AnyCardBuilder>;

  constructor(private readonly host: QuotaCardHost) {
    this.#builders = new Map<QuotaProviderId, AnyCardBuilder>([
      ['codex', (saved, profile, h, b, c, now) =>
        buildCodexCards(saved, profile?.provider === 'codex' ? profile : undefined, h, b, c, now)],
      ['claude', (saved, profile, h, b, c, now) =>
        buildClaudeCards(saved, profile?.provider === 'claude' ? profile : undefined, h, b, c, now)],
      ['antigravity', (saved, profile, h, b, c) =>
        buildAntigravityCards(saved, profile?.provider === 'antigravity' ? profile : undefined, h, b, c)],
      ['copilot', (_saved, profile, h, b, c) =>
        buildCopilotCards(profile?.provider === 'copilot' ? profile : undefined, h, b, c)],
    ]);
  }

  renderProvider<P extends QuotaProviderId>(
    provider: P,
    container: HTMLElement,
    savedCards: readonly SavedQuotaCard[],
    profile: QuotaFor<P> | undefined,
    fallbackFocus: (id: string) => HTMLElement | null | undefined,
    now = Date.now(),
  ): void {
    if (!isQuotaProvider(provider)) return;
    const build = this.#builders.get(provider);
    if (typeof build !== 'function') return;
    const cards = build(savedCards, profile, this.host, this.bars, this.contextRenderer, now);
    patch(container, cards.map(card => card.render(now)), fallbackFocus);
  }

  renderAccountPreview(card: SavedQuotaCard, label: string, now = Date.now()): HTMLElement | undefined {
    return this.bars.renderAccountPreview(card, label, this.host.percentMode(), this.host.optIns(), now);
  }
}
