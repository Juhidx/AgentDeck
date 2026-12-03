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
}

export class FileReadCache<Value> {
  private readonly entries: LruCache<string, { stamp: string; value: Value }>;

  constructor(capacity: number) {
    this.entries = new LruCache(capacity);
  }

  async read(path: string, load: () => Promise<Value>, stamp?: string): Promise<Value | undefined> {
    const current = stamp ?? await fileStamp(path);
    if (!current) {
      this.entries.delete(path);
      return;
    }
    const previous = this.entries.get(path);
    if (previous?.stamp === current) return previous.value;
    const value = await load();
    this.entries.set(path, { stamp: current, value });
    return value;
  }
}
