type Child = HTMLElement | Text | string;
type MovableParent = HTMLElement & { moveBefore?: (node: Node, anchor: Node | null) => void };
interface PendingOptions {
  template: HTMLSelectElement;
  updated: () => void;
  changed: boolean;
  stopListening: () => void;
}

const pendingOptions = new WeakMap<HTMLSelectElement, PendingOptions>();

export function keyed<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.patchKey = key;
  return node;
}

export function patch(parent: HTMLElement, children: Child[], fallbackFocus?: (id: string) => HTMLElement | null | undefined) {
  const active = document.activeElement;
  const focusId = active instanceof HTMLElement && parent.contains(active) ? active.dataset.focusId : undefined;
  const selection = document.getSelection();
  const anchor = selection?.anchorNode;
  const end = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const endOffset = selection?.focusOffset ?? 0;
  const keepSelection = anchor && end && parent.contains(anchor) && parent.contains(end);
  const scroller = document.scrollingElement;
  const scrollTop = scroller?.scrollTop;

  patchChildren(parent, children.map(child => typeof child === 'string' ? document.createTextNode(child) : child));

  if (focusId) {
    const control = active instanceof HTMLElement && parent.contains(active) ? active :
      [...parent.querySelectorAll<HTMLElement>('[data-focus-id]')].find(candidate => candidate.dataset.focusId === focusId);
    const visible = visibleFocusTarget(control);
    if (visible && document.activeElement !== visible) visible.focus({ preventScroll: true });
    if (document.activeElement !== visible) visibleFocusTarget(fallbackFocus?.(focusId))?.focus({ preventScroll: true });
  }
  if (keepSelection && selection && parent.contains(anchor) && parent.contains(end) &&
      (selection.anchorNode !== anchor || selection.focusNode !== end ||
        selection.anchorOffset !== anchorOffset || selection.focusOffset !== endOffset)) {
    selection.setBaseAndExtent(anchor, boundedOffset(anchor, anchorOffset), end, boundedOffset(end, endOffset));
  }
  if (scroller && scrollTop !== undefined && scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop;
}

function visibleFocusTarget(control: HTMLElement | null | undefined): HTMLElement | undefined {
  if (!control) return;
  let target = control;
  for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (!(ancestor instanceof HTMLDetailsElement) || ancestor.open) continue;
    const summary = ancestor.querySelector<HTMLElement>(':scope > summary');
    if (!summary) return;
    if (!summary.contains(target)) target = summary;
  }
  if (!target.closest('[hidden]')) return target;
}

function boundedOffset(node: Node, offset: number): number {
  return Math.min(offset, node instanceof Text ? node.length : node.childNodes.length);
}

function signature(node: Node): string {
  if (!(node instanceof HTMLElement)) return node.nodeName;
  const key = node.dataset.patchKey ?? node.dataset.focusId;
  return key !== undefined ? `${node.tagName}\0k:${key}` : `${node.tagName}\0c:${node.className}`;
}

interface NodeQueue {
  nodes: Node[];
  index: number;
}

function patchChildren(parent: MovableParent, desired: Node[]) {
  const available = new Map<string, NodeQueue>();
  for (const child of parent.childNodes) {
    const key = signature(child);
    const matching = available.get(key);
    if (matching) matching.nodes.push(child);
    else available.set(key, { nodes: [child], index: 0 });
  }

  const children = desired.map(template => {
    const queue = available.get(signature(template));
    const match = queue && queue.index < queue.nodes.length ? queue.nodes[queue.index++] : undefined;
    if (!match) return template;
    patchNode(match, template);
    return match;
  });
  for (const { nodes, index } of available.values()) {
    for (let i = index; i < nodes.length; i++) {
      const node = nodes[i];
      if (node) parent.removeChild(node);
    }
  }

  let anchor = parent.firstChild;
  for (const node of children) {
    if (node !== anchor) {
      // Newer Chromium can move a focused subtree without detaching it.
      if (node.parentNode === parent && parent.moveBefore) parent.moveBefore(node, anchor);
      else parent.insertBefore(node, anchor);
    }
    anchor = node.nextSibling;
  }
}

function patchNode(node: Node, template: Node) {
  if (node instanceof Text && template instanceof Text) {
    if (node.data !== template.data) node.data = template.data;
    return;
  }
  if (node instanceof Element && template instanceof Element && node.namespaceURI === 'http://www.w3.org/2000/svg') {
    if (!node.isEqualNode(template)) {
      for (const name of node.getAttributeNames()) if (!template.hasAttribute(name)) node.removeAttribute(name);
      for (const { name, value } of template.attributes) node.setAttribute(name, value);
      node.replaceChildren(...template.childNodes);
    }
    return;
  }
  if (!(node instanceof HTMLElement) || !(template instanceof HTMLElement)) return;
  for (const name of node.getAttributeNames()) {
    if (name === 'style' || (name === 'open' && node instanceof HTMLDetailsElement)) continue;
    if (!template.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const { name, value } of template.attributes) {
    if (name === 'style' || (name === 'open' && node instanceof HTMLDetailsElement)) continue;
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  // CSSOM changes are allowed by the webview CSP. Setting the style attribute is not.
  if (node.hasAttribute('style') || template.hasAttribute('style')) patchStyle(node.style, template.style);
  node.onclick = template.onclick;
  node.onchange = template.onchange;
  if (typeof HTMLInputElement !== 'undefined' && node instanceof HTMLInputElement && template instanceof HTMLInputElement) {
    node.oninput = template.oninput;
    if (node.type === 'checkbox' || node.type === 'radio') {
      if (node.checked !== template.checked) node.checked = template.checked;
    } else if (document.activeElement !== node && node.value !== template.value) {
      node.value = template.value;
    }
  } else if (typeof HTMLTextAreaElement !== 'undefined' &&
      node instanceof HTMLTextAreaElement && template instanceof HTMLTextAreaElement) {
    node.oninput = template.oninput;
    if (document.activeElement !== node && node.value !== template.value) {
      node.value = template.value;
    }
    return;
  }
  if (typeof HTMLSelectElement !== 'undefined' && node instanceof HTMLSelectElement && template instanceof HTMLSelectElement) {
    patchSelect(node, template);
    return;
  }
  patchChildren(node, [...template.childNodes]);
}

function patchStyle(style: CSSStyleDeclaration, template: CSSStyleDeclaration) {
  for (const name of Array.from(style)) {
    if (!template.getPropertyValue(name)) style.removeProperty(name);
  }
  for (const name of Array.from(template)) {
    const value = template.getPropertyValue(name);
    const priority = template.getPropertyPriority(name);
    if (style.getPropertyValue(name) !== value || style.getPropertyPriority(name) !== priority) {
      style.setProperty(name, value, priority);
    }
  }
}

export function patchSelect(select: HTMLSelectElement, template: HTMLSelectElement, updated = () => {}) {
  const pending = pendingOptions.get(select);
  if (document.activeElement === select) {
    if (pending) {
      pending.template = template;
      pending.updated = updated;
      return;
    }
    const listeners = new AbortController();
    const deferred: PendingOptions = { template, updated, changed: false, stopListening: () => listeners.abort() };
    pendingOptions.set(select, deferred);
    select.addEventListener('change', () => { deferred.changed = true; }, { signal: listeners.signal });
    select.addEventListener('blur', () => {
      deferred.stopListening();
      pendingOptions.delete(select);
      updateOptions(select, deferred.template, deferred.changed ? select.value : deferred.template.value);
      deferred.updated();
    }, { signal: listeners.signal });
    return;
  }
  pending?.stopListening();
  pendingOptions.delete(select);
  updateOptions(select, template, template.value);
  updated();
}

function updateOptions(select: HTMLSelectElement, template: HTMLSelectElement, value: string) {
  const fallback = template.value;
  patchChildren(select, [...template.childNodes]);
  const next = [...select.options].some(option => option.value === value) ? value : fallback;
  if (select.value !== next) select.value = next;
}
