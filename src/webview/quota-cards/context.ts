import {
  contextTokenDetails,
  type AntigravityConversationContext,
  type ClaudeContextReading,
  type ContextModelDetails,
} from '../../shared/quotas.js';
import { keyed, patch } from '../patch.js';
import type { ContextCardModel, QuotaCardHost } from './types.js';

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0';
  if (tokens >= 1_000_000) {
    const scaled = tokens / 1_000_000;
    return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const scaled = tokens / 1_000;
    return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}K`;
  }
  return String(Math.round(tokens));
}

export function compactModelLabel({ model, reasoningEffort }: ContextModelDetails): string {
  if (!model) return reasoningEffort ? `(${capitalize(reasoningEffort)})` : '';
  return reasoningEffort ? `${model} (${capitalize(reasoningEffort)})` : model;
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : '';
}

function safeTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeCapacity(value: number | null): number | undefined {
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export class ContextSectionRenderer {
  selectedReading(model: ContextCardModel, host: QuotaCardHost): AntigravityConversationContext | ClaudeContextReading {
    if (model.kind === 'single') return model.reading;
    const preferred = host.state.selectedConversation(model.provider);
    return model.snapshot.conversations.find(row => row.sessionId === preferred) ?? model.snapshot.active;
  }

  renderExpanded(
    model: ContextCardModel,
    host: QuotaCardHost,
    onConversationChanged?: (reading: AntigravityConversationContext, card: HTMLElement | null) => void,
  ): HTMLElement {
    const wrapper = keyed(document.createElement('div'), 'context-expanded');
    wrapper.className = 'quota-context-expanded';

    const selected = this.selectedReading(model, host);
    const readout = keyed(document.createElement('div'), 'context-readout');
    readout.append(this.#renderReadout(selected, model.label));
    wrapper.append(readout);

    const controls = document.createElement('div');
    controls.className = 'quota-context-controls';
    const leftLabel = this.#createLeftLabel(selected);

    if (model.kind === 'conversations') {
      const selection = document.createElement('select');
      selection.dataset.focusId = `context:${model.provider}`;
      selection.setAttribute('aria-label', `${model.label} context conversation`);
      const titles = host.contextTitles(model.provider) ?? {};
      for (const [index, conversation] of model.snapshot.conversations.entries()) {
        const option = keyed(document.createElement('option'), conversation.sessionId);
        option.value = conversation.sessionId;
        const title = Object.hasOwn(titles, conversation.sessionId) ? titles[conversation.sessionId] : undefined;
        option.textContent = `${index === 0 ? 'Latest: ' : ''}${title ?? new Date(conversation.observedAt).toLocaleString()}`;
        selection.append(option);
      }
      selection.value = (selected as AntigravityConversationContext).sessionId;
      selection.onchange = event => {
        const select = event.currentTarget;
        if (!(select instanceof HTMLSelectElement)) return;
        const conversation = model.snapshot.conversations.find(row => row.sessionId === select.value);
        if (!conversation) return;
        host.state.selectConversation(model.provider, conversation.sessionId);
        const container = select.closest('.quota-context-expanded');
        const currentReadout = container?.querySelector<HTMLElement>('[data-patch-key="context-readout"]');
        if (currentReadout) patch(currentReadout, [this.#renderReadout(conversation, model.label)]);
        const currentLeft = container?.querySelector<HTMLElement>('.quota-context-left');
        if (currentLeft) currentLeft.textContent = this.#leftTokensText(conversation);
        onConversationChanged?.(conversation, select.closest<HTMLElement>('.quota-card'));
      };
      controls.append(selection);
    }

    if (leftLabel) controls.append(leftLabel);
    if (controls.childElementCount > 0) wrapper.append(controls);
    return wrapper;
  }

  renderCollapsed(model: ContextCardModel, host: QuotaCardHost): HTMLElement {
    return this.renderCollapsedReading(this.selectedReading(model, host), model.label);
  }

  renderCollapsedReading(
    reading: AntigravityConversationContext | ClaudeContextReading,
    providerLabel: string,
  ): HTMLElement {
    const group = keyed(document.createElement('div'), 'context-collapsed');
    group.className = 'quota-context-collapsed';
    const usedTokens = safeTokens(reading.usedTokens);
    const capacity = safeCapacity(reading.capacityTokens);
    const { usedPercent } = reading;
    const hasPercent = usedPercent !== null && Number.isFinite(usedPercent);

    const detail = contextTokenDetails(reading.capacityTokens, usedTokens);
    const modelLabel = compactModelLabel(reading);
    group.title = [
      modelLabel ? `Context · ${modelLabel}` : 'Context',
      hasPercent ? `${Math.round(usedPercent)}% used` : (usedTokens !== undefined ? `${usedTokens.toLocaleString()} tokens` : 'Usage unavailable'),
      detail,
    ].filter(Boolean).join(' · ');

    const label = document.createElement('span');
    label.className = 'quota-mini-name';
    label.textContent = 'Context';
    group.append(label);

    if (hasPercent) {
      const track = document.createElement('div');
      track.className = 'quota-track';
      const progress = document.createElement('progress');
      progress.className = 'quota-bar';
      if (usedPercent >= 90) progress.dataset.level = 'critical';
      else if (usedPercent >= 65) progress.dataset.level = 'warning';
      progress.value = usedPercent;
      progress.max = 100;
      progress.setAttribute('aria-label', `${providerLabel} context usage`);
      if (capacity && usedTokens !== undefined) {
        progress.setAttribute('aria-description', `${formatCompactTokens(usedTokens)} / ${formatCompactTokens(capacity)}`);
      }
      track.append(progress);
      group.append(track);
    }

    const metrics = document.createElement('span');
    metrics.className = 'quota-context-metrics';
    if (hasPercent) {
      const pct = document.createElement('strong');
      pct.textContent = `${Math.round(usedPercent)}%`;
      metrics.append(pct);
      if (usedTokens !== undefined && capacity !== undefined) {
        const frac = document.createElement('span');
        frac.className = 'muted';
        frac.textContent = ` · ${formatCompactTokens(usedTokens)} / ${formatCompactTokens(capacity)}`;
        metrics.append(frac);
      } else if (capacity !== undefined) {
        const cap = document.createElement('span');
        cap.className = 'muted';
        cap.textContent = ` · ${formatCompactTokens(capacity)} window`;
        metrics.append(cap);
      }
    } else if (usedTokens !== undefined) {
      const count = document.createElement('strong');
      count.textContent = `${formatCompactTokens(usedTokens)} tokens`;
      metrics.append(count);
    } else {
      const unavailable = document.createElement('strong');
      unavailable.textContent = 'Unavailable';
      metrics.append(unavailable);
    }
    group.append(metrics);

    return group;
  }

  #renderReadout(reading: AntigravityConversationContext | ClaudeContextReading, providerLabel: string): HTMLElement {
    const group = document.createElement('div');
    group.className = 'quota-context-readout';
    const usedTokens = safeTokens(reading.usedTokens);
    const capacity = safeCapacity(reading.capacityTokens);
    const { usedPercent } = reading;
    const hasPercent = usedPercent !== null && Number.isFinite(usedPercent);
    const modelText = compactModelLabel(reading);
    const fullDetail = contextTokenDetails(reading.capacityTokens, usedTokens);
    if (fullDetail) group.title = fullDetail;

    const top = document.createElement('div');
    top.className = 'quota-context-header';

    const titleWrap = document.createElement('span');
    titleWrap.className = 'quota-context-title';
    const title = document.createElement('strong');
    title.textContent = 'Context';
    titleWrap.append(title);
    if (modelText) {
      const model = document.createElement('span');
      model.className = 'muted';
      model.textContent = modelText;
      titleWrap.append(' ', model);
    }

    const metrics = document.createElement('span');
    metrics.className = 'quota-context-metrics';
    if (hasPercent) {
      const pct = document.createElement('strong');
      pct.textContent = `${Math.round(usedPercent)}%`;
      metrics.append(pct);
      if (usedTokens !== undefined && capacity !== undefined) {
        const frac = document.createElement('span');
        frac.className = 'muted';
        frac.textContent = ` · ${formatCompactTokens(usedTokens)} / ${formatCompactTokens(capacity)}`;
        metrics.append(frac);
      } else if (capacity !== undefined) {
        const cap = document.createElement('span');
        cap.className = 'muted';
        cap.textContent = ` · ${formatCompactTokens(capacity)} window`;
        metrics.append(cap);
      }
    } else if (usedTokens !== undefined) {
      const count = document.createElement('strong');
      count.textContent = `${usedTokens.toLocaleString()} input tokens`;
      metrics.append(count);
    } else {
      const unavailable = document.createElement('strong');
      unavailable.textContent = 'Usage unavailable';
      metrics.append(unavailable);
    }

    top.append(titleWrap, metrics);
    group.append(top);

    if (hasPercent) {
      const track = document.createElement('div');
      track.className = 'quota-track';
      const progress = document.createElement('progress');
      progress.className = 'quota-bar';
      if (usedPercent >= 90) progress.dataset.level = 'critical';
      else if (usedPercent >= 65) progress.dataset.level = 'warning';
      progress.value = usedPercent;
      progress.max = 100;
      progress.setAttribute('aria-label', `${providerLabel} context usage`);
      if (fullDetail) progress.setAttribute('aria-description', fullDetail);
      track.append(progress);
      group.append(track);
    }

    return group;
  }

  #createLeftLabel(reading: AntigravityConversationContext | ClaudeContextReading): HTMLSpanElement | undefined {
    const text = this.#leftTokensText(reading);
    if (!text) return;
    const span = document.createElement('span');
    span.className = 'quota-context-left muted';
    span.textContent = text;
    return span;
  }

  #leftTokensText(reading: AntigravityConversationContext | ClaudeContextReading): string {
    const usedTokens = safeTokens(reading.usedTokens);
    const capacity = safeCapacity(reading.capacityTokens);
    if (usedTokens === undefined || capacity === undefined) return '';
    return `${formatCompactTokens(Math.max(0, capacity - usedTokens))} left`;
  }
}
