import { PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import type { WebviewToExtension } from '../shared/rpc.js';

export type PostMessage = (message: WebviewToExtension) => void;

export function element<T extends HTMLElement>(id: string, type: { new(): T }): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`Missing or invalid dashboard element: ${id}`);
  return node;
}

export function feedbackText(message: { message: string; code?: string }): string {
  return message.code ? `${message.message} (${message.code})` : message.message;
}

export function createProviderBadge(provider: LiveProvider, label: string = PROVIDER_CATALOG[provider].name): HTMLSpanElement {
  const badge = document.createElement('span');
  badge.className = 'provider-badge';
  badge.dataset.provider = provider;
  badge.textContent = PROVIDER_CATALOG[provider].monogram;
  badge.title = label;
  badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', label);
  return badge;
}

export function durationLabel(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return 'Duration unavailable';
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(tokens));
}
