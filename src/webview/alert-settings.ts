import type { AlertSettings } from '../shared/alerts.js';
import type { AlertSettingsResult } from '../shared/rpc.js';
import { element, feedbackText, type PostMessage } from './dom.js';

type FieldValue = boolean | number;

export class AlertSettingsForm {
  private readonly form = element('alert-settings', HTMLFormElement);
  private readonly feedback = element('alert-feedback', HTMLElement);
  private readonly fields = new Map([...this.form.querySelectorAll('input')].map(field => [field.name, field]));
  private readonly confirmed = new Map<string, FieldValue>();
  private readonly pending = new Map<string, { requestId: string; value: FieldValue }>();
  private readonly errors = new Map<string, string>();
  private invalidField: string | undefined;

  constructor(private readonly post: PostMessage) {
    for (const field of this.fields.values()) field.disabled = true;
    this.form.addEventListener('change', ({ target }) => {
      if (target instanceof HTMLInputElement) this.save(target);
    });
    this.form.addEventListener('submit', event => {
      event.preventDefault();
      const field = document.activeElement;
      if (field instanceof HTMLInputElement && this.form.contains(field)) this.save(field);
    });
  }

  update(settings: AlertSettings): void {
    for (const [name, field] of this.fields) {
      const value = settings[name as keyof AlertSettings];
      if (typeof value !== 'boolean' && typeof value !== 'number') continue;
      this.confirmed.set(name, value);
      field.disabled = false;
      const editingNumber = field.type === 'number' && document.activeElement === field;
      if (!this.pending.has(name) && !editingNumber) this.setValue(field, value);
    }
  }

  handle(result: AlertSettingsResult): void {
    const operation = [...this.pending].find(([, pending]) => pending.requestId === result.requestId);
    if (!operation) return;
    const [name, { value }] = operation;
    this.pending.delete(name);
    const field = this.fields.get(name);
    if (!field) return;
    field.removeAttribute('aria-busy');
    if (result.outcome === 'saved') {
      this.confirmed.set(name, value);
      this.invalidField = undefined;
    } else {
      this.errors.set(name, feedbackText(result.feedback));
    }
    this.showFeedback(result.outcome === 'saved');
    this.setValue(field, this.confirmed.get(name) ?? value);
  }

  private save(field: HTMLInputElement): void {
    const { name } = field;
    const confirmed = this.confirmed.get(name);
    if (this.fields.get(name) !== field || confirmed === undefined || field.disabled) return;
    const pending = this.pending.get(name);
    if (pending) {
      this.setValue(field, pending.value);
      return;
    }
    const value = field.type === 'checkbox' ? field.checked : field.valueAsNumber;
    if (!field.validity.valid) {
      this.setValue(field, confirmed);
      this.invalidField = name;
      this.showFeedback();
      return;
    }
    if (this.invalidField === name) this.invalidField = undefined;
    this.errors.delete(name);
    this.showFeedback();
    if (value === confirmed) return;

    const requestId = crypto.randomUUID();
    this.pending.set(name, { requestId, value });
    field.setAttribute('aria-busy', 'true');
    this.post({ type: 'alerts:patchSettings', requestId, patch: { [name]: value } });
  }

  private showFeedback(saved = false): void {
    const validation = this.invalidField ? 'Enter a whole number from 0 to 3600 seconds.' : '';
    this.feedback.textContent = [validation, ...this.errors.values()].filter(Boolean).join(' ') || (saved ? 'Alert setting saved.' : '');
  }

  private setValue(field: HTMLInputElement, value: FieldValue): void {
    if (typeof value === 'boolean') field.checked = value;
    else field.value = String(value);
  }
}
