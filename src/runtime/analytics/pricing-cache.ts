import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { object, isoTimestamp } from '../../shared/validation';
import { errorCode, json, quarantineCorruptFile, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { modelId, tokenPrice, type TokenPrice } from './pricing-rates';

const sourceUrl = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const maxCatalogMiB = 16;
const maxBytes = maxCatalogMiB * 1024 * 1024;
const maxEntries = 16_384;
const upstreamRates = {
  input: 'input_cost_per_token',
  output: 'output_cost_per_token',
  cacheRead: 'cache_read_input_token_cost',
  cacheWrite5m: 'cache_creation_input_token_cost',
  cacheWrite1h: 'cache_creation_input_token_cost_above_1hr',
} as const;

export interface PricingCache {
  fetchedAt: string;
  rates: ReadonlyMap<string, TokenPrice>;
}

function decode(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function readRates(value: Record<string, unknown> | undefined, parse: (value: unknown) => TokenPrice | undefined) {
  const rates = new Map<string, TokenPrice>();
  const entries = Object.entries(value ?? {});
  if (entries.length > maxEntries) return rates;
  for (const [model, item] of entries) {
    if (!modelId(model)) continue;
    const rate = parse(item);
    if (rate) rates.set(model, rate);
  }
  return rates;
}

function readUpstreamPrice(value: unknown): TokenPrice | undefined {
  const row = object(value);
  if (!row || (row.mode !== 'chat' && row.mode !== 'responses' && row.mode !== 'completion')) return;
  const fields: Record<string, number> = {};
  for (const [key, upstream] of Object.entries(upstreamRates)) {
    const price = row[upstream];
    if (price == null) continue;
    if (typeof price !== 'number') return;
    fields[key] = price * 1_000_000;
  }
  return tokenPrice(fields);
}

export class LiteLlmPricingCache {
  constructor(private readonly directory: string, private readonly request = globalThis.fetch,
    private readonly deadlineMs = 15_000, private readonly clock = Date.now) {}

  async load(): Promise<PricingCache | undefined> {
    const path = join(this.directory, 'pricing-cache.json');
    try {
      await lstat(path);
      return await this.lock(async () => {
        const { bytes } = await readBoundedFile(path, { maxBytes, whole: true });
        const data = decode(bytes);
        if (typeof data?.schemaVersion === 'number' && data.schemaVersion > 1) {
          throw new RuntimeError('The analytics pricing cache requires a newer AgentDeck version.');
        }
        const fetchedAt = isoTimestamp(data?.fetchedAt);
        const rates = readRates(object(data?.rates), tokenPrice);
        if (data?.schemaVersion === 1 && fetchedAt && rates.size === data.entryCount && rates.size > 0) {
          return { fetchedAt, rates };
        }
        await quarantineCorruptFile(path, bytes);
      });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }

  async download(): Promise<PricingCache> {
    const signal = AbortSignal.timeout(this.deadlineMs);
    const rates = readRates(decode(await this.downloadBody(signal)), readUpstreamPrice);
    signal.throwIfAborted();
    if (!rates.size) throw new RuntimeError('LiteLLM returned no usable token prices.');
    return this.lock(async () => {
      const fetchedAt = new Date(this.clock()).toISOString();
      const content = json({ schemaVersion: 1, fetchedAt, entryCount: rates.size, rates: Object.fromEntries(rates) });
      if (Buffer.byteLength(content) > maxBytes) throw new RuntimeError(`The analytics pricing cache exceeds ${maxCatalogMiB} MiB.`);
      await writeAtomically(join(this.directory, 'pricing-cache.json'), content);
      return { fetchedAt, rates };
    });
  }

  private async downloadBody(signal: AbortSignal): Promise<Buffer> {
    const response = await this.request(sourceUrl, { signal, redirect: 'error' });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new RuntimeError('Could not download the LiteLLM pricing catalog.');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (Number(response.headers.get('content-length')) > maxBytes) {
        throw new RuntimeError(`The LiteLLM pricing catalog exceeds ${maxCatalogMiB} MiB.`);
      }
      while (true) {
        signal.throwIfAborted();
        const chunk: { done: boolean; value?: unknown } = await reader.read();
        const { done, value } = chunk;
        if (done) return Buffer.concat(chunks, length);
        if (!(value instanceof Uint8Array)) throw new RuntimeError('LiteLLM returned an invalid response body.');
        length += value.byteLength;
        if (length > maxBytes) throw new RuntimeError(`The LiteLLM pricing catalog exceeds ${maxCatalogMiB} MiB.`);
        chunks.push(value);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  private async lock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      if (!(await lstat(this.directory)).isDirectory()) throw new RuntimeError('Expected a local analytics directory.');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    return withFileLock(join(this.directory, '.state.lock'), operation, { waitMs: 2000 });
  }
}
