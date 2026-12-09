import { createHash } from 'node:crypto';
import type { CodexRolloutFingerprint } from '../../shared/analytics';

export const fingerprintBlockBytes = 64 * 1024;

// Persist the chain at fixed block boundaries. An append can re-read the final
// partial block without storing any of its bytes in the index.
export class RolloutFingerprint {
  private readonly tail = Buffer.alloc(fingerprintBlockBytes);
  private length = 0;
  private offset: number;
  private chain: string | undefined;

  constructor(previous?: CodexRolloutFingerprint) {
    this.offset = previous?.offset ?? 0;
    this.chain = previous?.chain;
  }

  accept(chunk: Buffer, position: number): void {
    let start = Math.max(0, this.offset + this.length - position);
    while (start < chunk.length) {
      const count = Math.min(chunk.length - start, this.tail.length - this.length);
      chunk.copy(this.tail, this.length, start, start + count);
      this.length += count;
      start += count;
      if (this.length === this.tail.length) {
        this.chain = this.hash(this.tail, 'block');
        this.offset += this.length;
        this.length = 0;
      }
    }
  }

  checkpoint(size: number): CodexRolloutFingerprint {
    const digest = this.offset + this.length === size ? this.hash(this.tail.subarray(0, this.length), 'end') : undefined;
    return { offset: this.offset, ...(this.chain && { chain: this.chain }), ...(digest && { digest }) };
  }

  private hash(block: Buffer, kind: 'block' | 'end'): string {
    const hash = createHash('sha256').update(kind);
    if (this.chain) hash.update(this.chain, 'hex');
    return hash.update(block).digest('hex');
  }
}
