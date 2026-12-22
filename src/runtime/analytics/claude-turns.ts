import type { ClaudeIndexedUsage, ClaudeTurnSummary } from '../../shared/analytics';
import type { PricingResolution } from './pricing';

interface Turn {
  summary: ClaudeTurnSummary;
  models: Set<string>;
  costs: Record<string, number>;
}

export class ClaudeTurns {
  private readonly turns = new Map<string, Turn>();

  add(usage: ClaudeIndexedUsage, resolution: PricingResolution, price: { pricedTokens: number; costUsd: number }): void {
    if (!usage.turn || usage.session !== usage.turn.session) return;
    const { turn: turnKey, session: sessionKey, observedAt } = usage.turn;
    const key = sessionKey + ':' + turnKey;
    const turn: Turn = this.turns.get(key) ?? {
      summary: { sessionKey, turnKey, observedAt, model: '', tokens: 0, pricedTokens: 0, costUsd: 0, driver: '—' },
      models: new Set<string>(),
      costs: {},
    };
    turn.summary.tokens += usage.tokens.reduce((sum, count) => sum + count, 0);
    turn.summary.pricedTokens += price.pricedTokens;
    turn.summary.costUsd += price.costUsd;
    turn.models.add(usage.model ?? 'Unknown');
    if ('price' in resolution) {
      const rates = resolution.price;
      const [input, read, output, short, long] = usage.tokens;
      const costs = {
        'Fresh input': input * rates.input,
        'Cache reads': read * (rates.cacheRead ?? 0),
        'Cache writes': short * (rates.cacheWrite5m ?? 0) + long * (rates.cacheWrite1h ?? 0),
        Output: output * rates.output,
      };
      for (const [label, amount] of Object.entries(costs)) turn.costs[label] = (turn.costs[label] ?? 0) + amount;
    }
    this.turns.set(key, turn);
  }

  rows(): ClaudeTurnSummary[] {
    return [...this.turns.values()].map(({ summary, costs, models }) => ({
      ...summary, model: [...models].sort().join(', '),
      driver: summary.costUsd > 0 ? Object.keys(costs).sort((a, b) => costs[b]! - costs[a]!)[0] ?? '—' : '—',
    }));
  }
}
