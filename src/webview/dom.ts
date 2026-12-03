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
