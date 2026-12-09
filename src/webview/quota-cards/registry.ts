import { patch } from '../patch.js';
import { buildAntigravityCards } from './antigravity.js';
import { QuotaBarRenderer } from './bars.js';
import type { QuotaCard } from './base.js';
import { buildClaudeCards } from './claude.js';
import { buildCodexCards } from './codex.js';
import { ContextSectionRenderer } from './context.js';
import { buildCopilotCards } from './copilot.js';
import type { QuotaCardHost, QuotaFor, QuotaProviderId, SavedQuotaCard } from './types.js';

type CardBuilder<P extends QuotaProviderId> = (
  savedCards: readonly SavedQuotaCard[],
  profile: QuotaFor<P> | undefined,
  host: QuotaCardHost,
  bars: QuotaBarRenderer,
  contextRenderer: ContextSectionRenderer,
  now: number,
) => QuotaCard[];

export class QuotaCardRegistry {
  readonly bars = new QuotaBarRenderer();
  readonly contextRenderer = new ContextSectionRenderer();
  readonly #builders: { [P in QuotaProviderId]: CardBuilder<P> };

  constructor(private readonly host: QuotaCardHost) {
    this.#builders = {
      codex: buildCodexCards,
      claude: buildClaudeCards,
      antigravity: buildAntigravityCards,
      copilot: (_saved, profile, h, b, c) => buildCopilotCards(profile, h, b, c),
    };
  }

  renderProvider<P extends QuotaProviderId>(
    provider: P,
    container: HTMLElement,
    savedCards: readonly SavedQuotaCard[],
    profile: QuotaFor<P> | undefined,
    fallbackFocus: (id: string) => HTMLElement | null | undefined,
    now = Date.now(),
  ): void {
    const cards = this.#builders[provider](savedCards, profile, this.host, this.bars, this.contextRenderer, now);
    patch(container, cards.map(card => card.render(now)), fallbackFocus);
  }

  renderAccountPreview(card: SavedQuotaCard, label: string, now = Date.now()): HTMLElement | undefined {
    return this.bars.renderAccountPreview(card, label, this.host.percentMode(), this.host.optIns(), now);
  }
}
