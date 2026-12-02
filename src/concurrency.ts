/**
 * Per-key FIFO locks. fcptool cannot open the same library from two processes at
 * once (the second fails with "Library permissions error"), so every operation that
 * opens a library is serialized on that library's key, while operations on different
 * libraries run in parallel.
 *
 * acquire() enqueues on all keys synchronously, so operations submitted in order run
 * in order per key and multi-key operations (event copy) can never deadlock.
 */
export class KeyedLock {
  private tails = new Map<string, Promise<void>>();

  async acquire(keys: string[]): Promise<() => void> {
    const unique = [...new Set(keys)];
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const waits: Promise<void>[] = [];
    for (const k of unique) {
      const prev = this.tails.get(k);
      if (prev) waits.push(prev);
      const tail = done.then(() => {
        if (this.tails.get(k) === tail) this.tails.delete(k);
      });
      this.tails.set(k, tail);
    }
    await Promise.all(waits);
    return release;
  }

  get activeKeys(): number {
    return this.tails.size;
  }
}

/** Caps concurrent fcptool processes (each costs ~1.4s CPU to boot Flexo). */
export class Semaphore {
  private queue: (() => void)[] = [];
  private inUse = 0;
  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`Semaphore max must be a positive integer, got ${max}`);
    }
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
    if (this.inUse < this.max) {
      this.inUse++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.queue.indexOf(wake);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            reject(signal!.reason ?? new Error('Aborted'));
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(wake);
      });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.inUse--;
    };
    if (signal?.aborted) {
      release();
      throw signal.reason ?? new Error('Aborted');
    }
    return release;
  }

  get stats() {
    return { max: this.max, running: this.inUse, queued: this.queue.length };
  }
}
