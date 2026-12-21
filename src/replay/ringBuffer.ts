/**
 * Fixed-capacity circular ring buffer with O(1) push and optional eviction callback
 * (e.g., calling ImageBitmap.close() to prevent GPU memory leaks).
 */
export class RingBuffer<T> {
  readonly capacity: number;
  private readonly buffer: Array<T | undefined>;
  private head = 0; // index of next write
  private count = 0;
  private readonly onEvict?: (item: T) => void;

  constructor(capacity: number, onEvict?: (item: T) => void) {
    if (capacity <= 0 || !Number.isInteger(capacity)) {
      throw new Error('RingBuffer capacity must be a positive integer.');
    }
    this.capacity = capacity;
    this.buffer = new Array<T | undefined>(capacity);
    this.onEvict = onEvict;
  }

  get size(): number {
    return this.count;
  }

  push(item: T): void {
    if (this.count === this.capacity) {
      const evicted = this.buffer[this.head];
      if (evicted !== undefined && this.onEvict) {
        this.onEvict(evicted);
      }
    } else {
      this.count++;
    }
    this.buffer[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
  }

  latest(): T | undefined {
    if (this.count === 0) return undefined;
    const idx = (this.head - 1 + this.capacity) % this.capacity;
    return this.buffer[idx];
  }

  /**
   * Returns all stored elements in chronological order (oldest -> newest).
   */
  toArray(): T[] {
    const out: T[] = new Array(this.count);
    const start = (this.head - this.count + this.capacity) % this.capacity;
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buffer[(start + i) % this.capacity] as T;
    }
    return out;
  }

  clear(): void {
    if (this.onEvict) {
      const items = this.toArray();
      for (const item of items) {
        this.onEvict(item);
      }
    }
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

/**
 * Timestamp-aware circular buffer supporting fast rolling window slices (e.g., last 1.0s shot).
 */
export class TimedRingBuffer<T extends { t: number }> extends RingBuffer<T> {
  sliceSince(minT: number): T[] {
    const all = this.toArray();
    const out: T[] = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].t >= minT) out.push(all[i]);
    }
    return out;
  }

  sliceWindow(startT: number, endT: number): T[] {
    const all = this.toArray();
    const out: T[] = [];
    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      if (item.t >= startT && item.t <= endT) out.push(item);
    }
    return out;
  }
}
