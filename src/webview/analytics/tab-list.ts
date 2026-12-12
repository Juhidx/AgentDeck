export class AnalyticsTabList<Key extends string> {
  private readonly buttons = new Map<Key, HTMLButtonElement>();

  constructor(private readonly list: HTMLElement, private readonly panel: HTMLElement,
    private readonly keys: readonly Key[], label: (key: Key) => string, select: (key: Key) => void) {
    for (const key of keys) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = `${list.id}-${key}`;
      tab.textContent = label(key);
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panel.id);
      tab.setAttribute('aria-selected', 'false');
      tab.tabIndex = -1;
      tab.disabled = true;
      tab.onclick = () => select(key);
      tab.onkeydown = event => this.moveFocus(event, key);
      this.buttons.set(key, tab);
      list.append(tab);
    }
  }

  activate(key: Key): void {
    for (const [id, tab] of this.buttons) {
      tab.disabled = false;
      tab.setAttribute('aria-selected', String(id === key));
      tab.tabIndex = id === key ? 0 : -1;
    }
    const active = this.buttons.get(key);
    if (active) this.panel.setAttribute('aria-labelledby', active.id);
  }

  setVisible(show: boolean, fallback?: () => void): void {
    if (!show && this.list.contains(document.activeElement)) fallback?.();
    this.list.hidden = !show;
  }

  button(key: Key): HTMLButtonElement | undefined {
    return this.buttons.get(key);
  }

  private moveFocus(event: KeyboardEvent, key: Key): void {
    const index = this.keys.indexOf(key);
    const count = this.keys.length;
    const navigation: Record<string, number> = {
      ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1,
    };
    const next = Object.hasOwn(navigation, event.key) ? this.keys[navigation[event.key] ?? index] : undefined;
    if (!next) return;
    event.preventDefault();
    const tab = this.buttons.get(next);
    tab?.focus();
    tab?.click();
  }
}
