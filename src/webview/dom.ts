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

export function durationLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
