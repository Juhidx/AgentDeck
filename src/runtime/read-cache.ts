import { resolve } from 'node:path';
import { fileStamp } from './files';

export class LruCache<Key, Value> {
  private readonly entries = new Map<Key, Value>();

  constructor(private readonly capacity: number) {}

  get(key: Key): Value | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) this.set(key, value);
    return value;
  }

  set(key: Key, value: Value): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }

  delete(key: Key): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export class FileReadCache<Value> {
  private readonly entries: LruCache<string, { stamp: string; value: Value }>;
  private readonly loading = new Map<string, symbol>();

  constructor(capacity: number) {
    this.entries = new LruCache(capacity);
  }

  async read(path: string, load: () => Promise<Value>, stamp?: string): Promise<Value | undefined> {
    const absolute = resolve(path);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    const current = stamp ?? await fileStamp(path);
    if (!current) {
      this.entries.delete(key);
      this.loading.delete(key);
      return;
    }
    const previous = this.entries.get(key);
    if (previous?.stamp === current) return previous.value;
    const request = Symbol();
    this.loading.set(key, request);
    try {
      const value = await load();
      if (this.loading.get(key) === request) this.entries.set(key, { stamp: current, value });
      return value;
    } finally {
      if (this.loading.get(key) === request) this.loading.delete(key);
    }
  }

  delete(path: string): void {
    const absolute = resolve(path);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    this.entries.delete(key);
    this.loading.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.loading.clear();
  }
}
