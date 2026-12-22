import type { AdviceFeedbackSummary, AdviceFeedbackVerdict } from '../../shared/analytics-insights.js';
import type { AdviceRecommendation, AnalyticsPreferences, AnalyticsPreferencesPatch } from '../../shared/analytics.js';
import type { Provider } from '../../shared/providers.js';
import { keyed } from '../patch.js';
import { analyticsCard, analyticsPicker, textNode } from './usage-components.js';
import { AnalyticsViewStore, type AdvicePreviewState, type AdviceResultState } from './view-store.js';

export type { AdvicePreviewState, AdviceResultState };

export type ByokAdviceAction =
  | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch }
  | { type: 'analytics:invalidateAdvice' }
  | { type: 'analytics:configureByokKey' }
  | { type: 'analytics:prepareAdvice'; provider: Provider; mode: 'advice' | 'optimizer'; includePromptSamples: boolean }
  | { type: 'analytics:sendAdvice'; sealId: string }
  | { type: 'analytics:feedbackAdvice'; adviceId: string; verdict: AdviceFeedbackVerdict; snoozeDays?: number };

const adviceProviders = [
  ['anthropic', 'Anthropic Messages'],
  ['openai-compatible', 'OpenAI-compatible'],
] as const;

const adviceModes = [
  ['advice', 'AI Advice'],
  ['optimizer', 'Usage Optimizer'],
] as const;

/**
 * Self-contained BYOK AI Advice & Usage Optimizer panel managing consent toggles,
 * sealed payload inspection, recommendations, and effectiveness feedback.
 */
export class ByokAdvicePanel {
  private mode: 'advice' | 'optimizer' = 'advice';
  private includePromptSamples = false;
  private syncedModel: string | undefined;
  private modelDraft = '';
  private syncedBaseUrl: string | undefined;
  private baseUrlDraft = '';
  private baseUrlError = '';

  constructor(
    private readonly send: (action: ByokAdviceAction) => void,
    private readonly store = new AnalyticsViewStore(),
  ) {}

  get snoozedIds(): readonly string[] {
    return this.store.adviceFeedback.snoozedIds;
  }

  reset(): void {
    this.includePromptSamples = false;
    this.store.advicePreview = undefined;
    this.store.adviceResult = undefined;
  }

  setState(hasApiKey: boolean, feedback: AdviceFeedbackSummary): void {
    this.store.setAdviceState(hasApiKey, feedback);
  }

  setPreview(preview: AdvicePreviewState): void {
    this.store.setAdvicePreview(preview);
  }

  setResult(result: AdviceResultState): void {
    this.store.setAdviceResult(result);
  }

  render(provider: Provider, preferences: AnalyticsPreferences, update: () => void): HTMLElement {
    const { advice } = preferences;
    if (this.syncedModel !== advice.model) {
      this.syncedModel = advice.model;
      this.modelDraft = advice.model;
    }
    const baseUrl = advice.baseUrl ?? '';
    if (this.syncedBaseUrl !== baseUrl) {
      this.syncedBaseUrl = baseUrl;
      this.baseUrlDraft = baseUrl;
      this.baseUrlError = '';
    }

    const card = keyed(analyticsCard('Opt-in BYOK AI Advice & Usage Optimizer'), 'insights-byok');
    const statusBanner = textNode('p', advice.enabled
      ? (this.includePromptSamples ? 'Preview includes up to three redacted prompts from recent local sessions.' : 'Aggregate metrics only')
      : 'Off by Default — Zero network requests until enabled and previewed.');
    statusBanner.className = 'advice-banner';
    card.append(statusBanner);

    const enabledToggle = this.toggle('Enable BYOK AI Advice', 'advice-enabled', advice.enabled, checked => {
      this.store.clearAdvicePreview();
      this.send({ type: 'analytics:patchPreferences', patch: { advice: { enabled: checked } } });
    });
    const samplesToggle = this.toggle('Include bounded redacted prompt samples', 'advice-samples', this.includePromptSamples, checked => {
      this.send({ type: 'analytics:invalidateAdvice' });
      this.includePromptSamples = checked;
      this.store.clearAdvicePreview();
      update();
    });
    card.append(enabledToggle, samplesToggle);

    const configGrid = document.createElement('div');
    configGrid.className = 'advice-config';
    configGrid.append(
      analyticsPicker('Mode', 'advice-mode', adviceModes, this.mode, value => {
        if (value === 'advice' || value === 'optimizer') {
          this.send({ type: 'analytics:invalidateAdvice' });
          this.mode = value;
          this.store.clearAdvicePreview();
          update();
        }
      }),
      analyticsPicker('BYOK Provider', 'advice-provider', adviceProviders, advice.provider, value => {
        if (value === 'anthropic' || value === 'openai-compatible') {
          this.store.clearAdvicePreview();
          this.send({ type: 'analytics:patchPreferences', patch: { advice: { provider: value } } });
        }
      }),
    );
    card.append(configGrid);

    card.append(this.renderModelRow(advice, update));
    if (advice.provider === 'openai-compatible') card.append(this.renderEndpointRow(update));
    card.append(this.renderKeyRow());

    const activePreview = this.store.advicePreview?.provider === provider ? this.store.advicePreview : undefined;
    if (activePreview) card.append(this.renderSealedPreview(activePreview));

    card.append(this.renderActionButtons(provider, advice, activePreview));
    this.appendResultAndFeedback(card);
    return card;
  }

  private invalidateDraft(update: () => void): void {
    this.send({ type: 'analytics:invalidateAdvice' });
    if (this.store.advicePreview) {
      this.store.clearAdvicePreview();
      update();
    }
  }

  private renderModelRow(advice: AnalyticsPreferences['advice'], update: () => void): HTMLElement {
    const modelRow = document.createElement('div');
    modelRow.className = 'settings-inline';
    const modelLabel = textNode('label', 'Model ID');
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.dataset.focusId = 'advice-model';
    modelInput.placeholder = advice.provider === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-4.1-mini';
    modelInput.value = this.modelDraft;
    // Patched handlers run on the retained control, not on this detached template.
    modelInput.oninput = event => {
      if (event.currentTarget instanceof HTMLInputElement) this.modelDraft = event.currentTarget.value;
      this.invalidateDraft(update);
    };
    modelLabel.append(modelInput);
    const saveModel = textNode('button', 'Save model');
    saveModel.type = 'button';
    saveModel.dataset.focusId = 'advice-save-model';
    saveModel.onclick = () => {
      this.store.clearAdvicePreview();
      this.send({ type: 'analytics:patchPreferences', patch: { advice: { model: this.modelDraft.trim() } } });
    };
    modelRow.append(modelLabel, saveModel);
    return modelRow;
  }

  private renderEndpointRow(update: () => void): HTMLElement {
    const container = document.createElement('div');
    const urlRow = document.createElement('div');
    urlRow.className = 'settings-inline';
    const urlLabel = textNode('label', 'HTTPS endpoint (optional)');
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.dataset.focusId = 'advice-baseurl';
    urlInput.placeholder = 'https://api.openai.com/v1/chat/completions';
    urlInput.value = this.baseUrlDraft;
    urlInput.oninput = event => {
      if (!(event.currentTarget instanceof HTMLInputElement)) return;
      this.baseUrlDraft = event.currentTarget.value;
      this.invalidateDraft(update);
      this.baseUrlError = '';
    };
    urlLabel.append(urlInput);
    const saveUrl = textNode('button', 'Save endpoint');
    saveUrl.type = 'button';
    saveUrl.dataset.focusId = 'advice-save-baseurl';
    saveUrl.onclick = () => {
      const trimmed = this.baseUrlDraft.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
            this.baseUrlError = 'Enter a valid HTTPS URL without credentials, query parameters, or fragments.';
            update();
            return;
          }
        } catch {
          this.baseUrlError = 'Enter a valid HTTPS URL without credentials, query parameters, or fragments.';
          update();
          return;
        }
      }
      this.baseUrlError = '';
      this.store.clearAdvicePreview();
      this.send({ type: 'analytics:patchPreferences', patch: { advice: { baseUrl: trimmed } } });
    };
    urlRow.append(urlLabel, saveUrl);
    container.append(urlRow);
    if (this.baseUrlError) {
      const error = textNode('p', this.baseUrlError);
      error.className = 'settings-error';
      error.setAttribute('role', 'alert');
      container.append(error);
    }
    return container;
  }

  private renderKeyRow(): HTMLElement {
    const keyRow = document.createElement('div');
    keyRow.className = 'advice-key-row';
    const hasApiKey = this.store.adviceHasApiKey;
    keyRow.append(textNode('span', hasApiKey ? 'API key: Stored in VS Code SecretStorage' : 'API key: Not configured'));
    const keyBtn = textNode('button', hasApiKey ? 'Update API Key…' : 'Configure API Key…');
    keyBtn.type = 'button';
    keyBtn.className = 'insights-btn';
    keyBtn.dataset.focusId = 'advice-configure-key';
    keyBtn.onclick = () => this.send({ type: 'analytics:configureByokKey' });
    keyRow.append(keyBtn);
    return keyRow;
  }

  private renderSealedPreview(activePreview: AdvicePreviewState): HTMLElement {
    const seal = document.createElement('div');
    seal.className = 'advice-seal';
    seal.append(
      textNode('p', `SHA-256: ${activePreview.sha256.slice(0, 12)}… · ${activePreview.metricCount} numeric metrics · ${activePreview.includesPromptSamples ? 'redacted samples' : '0 raw prompts'}`),
      textNode('p', `Endpoint: ${activePreview.endpoint}`),
    );
    const details = document.createElement('details');
    details.append(textNode('summary', 'Inspect exact sealed UTF-8 request body'), textNode('pre', activePreview.bodyJson));
    seal.append(details);
    return seal;
  }

  private renderActionButtons(
    provider: Provider,
    advice: AnalyticsPreferences['advice'],
    activePreview: AdvicePreviewState | undefined,
  ): HTMLElement {
    const actions = document.createElement('div');
    actions.className = 'advice-actions';
    const previewBtn = textNode('button', 'Preview Exact Request');
    previewBtn.type = 'button';
    previewBtn.className = 'insights-btn';
    previewBtn.dataset.focusId = 'advice-preview';
    previewBtn.disabled = !advice.enabled || !advice.model.trim();
    previewBtn.onclick = () => this.send({
      type: 'analytics:prepareAdvice',
      provider,
      mode: this.mode,
      includePromptSamples: this.includePromptSamples,
    });

    const sendBtn = textNode('button', 'Send Previewed Request');
    sendBtn.type = 'button';
    sendBtn.className = 'insights-btn insights-btn--primary';
    sendBtn.dataset.focusId = 'advice-send';
    sendBtn.disabled = !activePreview || !advice.enabled;
    sendBtn.onclick = () => {
      if (activePreview) this.send({ type: 'analytics:sendAdvice', sealId: activePreview.sealId });
    };
    actions.append(previewBtn, sendBtn);
    return actions;
  }

  private appendResultAndFeedback(card: HTMLElement): void {
    const { adviceResult: result, adviceFeedback: feedback } = this.store;
    if (result) {
      if (result.status !== 'ok') {
        const err = textNode('p', result.error ?? 'Advice request did not complete.');
        err.className = 'settings-error';
        err.setAttribute('role', 'alert');
        card.append(err);
      } else if (result.recommendations?.length) {
        const list = document.createElement('div');
        list.className = 'advice-recommendations';
        for (const rec of result.recommendations) {
          if (feedback.snoozedIds.includes(rec.id)) continue;
          list.append(this.recommendationCard(rec));
        }
        card.append(list);
      }
    }

    if (feedback.appliedCount > 0 || feedback.helpfulCount > 0 || feedback.comparableDelta) {
      const summary = document.createElement('p');
      summary.className = 'insights-note';
      const parts = [`Applied: ${feedback.appliedCount}`, `Helpful: ${feedback.helpfulCount}`];
      if (feedback.comparableDelta) {
        const d = feedback.comparableDelta;
        parts.push(`${d.metric}: ${d.before} → ${d.after} (${d.changePercent > 0 ? '+' : ''}${d.changePercent}%)`);
      }
      summary.textContent = `Effectiveness loop · ${parts.join(' · ')}`;
      card.append(summary);
    }
  }

  private recommendationCard(rec: AdviceRecommendation): HTMLElement {
    const box = keyed(document.createElement('article'), `rec-${rec.id}`);
    box.className = 'insight-rule';
    const header = document.createElement('div');
    header.className = 'insight-rule-head';
    header.append(textNode('h3', rec.title), badge(rec.category));
    box.append(header, textNode('p', rec.summary));
    if (rec.estimatedImpact) box.append(textNode('p', `Estimated impact: ${rec.estimatedImpact}`));

    const actions = document.createElement('div');
    actions.className = 'insight-rule-actions';
    const verbs: readonly [AdviceFeedbackVerdict, string, number?][] = [
      ['helpful', 'Helpful'],
      ['not-helpful', 'Not helpful'],
      ['applied', 'Applied'],
      ['snooze', 'Snooze 7d', 7],
    ];
    for (const [verdict, label, snoozeDays] of verbs) {
      const btn = textNode('button', label);
      btn.type = 'button';
      btn.className = 'insights-btn';
      btn.onclick = () => this.send({
        type: 'analytics:feedbackAdvice',
        adviceId: rec.id,
        verdict,
        ...(snoozeDays !== undefined && { snoozeDays }),
      });
      actions.append(btn);
    }
    box.append(actions);
    return box;
  }

  private toggle(label: string, focusId: string, checked: boolean, onChange: (checked: boolean) => void): HTMLLabelElement {
    const wrapper = document.createElement('label');
    wrapper.className = 'settings-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.dataset.focusId = focusId;
    input.onchange = event => {
      if (event.currentTarget instanceof HTMLInputElement) onChange(event.currentTarget.checked);
    };
    wrapper.append(input, document.createTextNode(label));
    return wrapper;
  }
}

function badge(text: string): HTMLElement {
  const el = textNode('span', text);
  el.className = 'session-badge';
  return el;
}
