import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Cheap change-detector for a library bundle: stats of the catalog files and every
 * event's CurrentVersion.fcpevent (a few hundred µs). fcptool itself touches these
 * files when it opens a library, so the fingerprint is taken *after* our own call;
 * an unchanged fingerprint on the next call means nobody else wrote in between.
 */
export async function libraryFingerprint(lib: string): Promise<string | undefined> {
  try {
    const entries = await readdir(lib, { withFileTypes: true });
    const files = ['CurrentVersion.flexolibrary', 'Settings.plist', 'CurrentVersion.plist'];
    const eventDirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('__'))
      .map((e) => e.name)
      .sort();
    for (const dir of eventDirs) files.push(path.join(dir, 'CurrentVersion.fcpevent'));
    const parts = await Promise.all(
      files.map(async (f) => {
        const s = await stat(path.join(lib, f)).catch(() => undefined);
        return s ? `${f}:${s.mtimeMs}:${s.size}` : `${f}:-`;
      }),
    );
    return parts.join('|');
  } catch {
    return undefined;
  }
}

interface Entry {
  fp: string;
  value: unknown;
  at: number;
}

export class LibraryCache {
  private map = new Map<string, Entry>();
  private readonly maxEntries: number;
  hits = 0;
  misses = 0;

  constructor(maxEntries = 256) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`LibraryCache maxEntries must be a positive integer, got ${maxEntries}`);
    }
    this.maxEntries = maxEntries;
  }

  peek<T>(key: string, fp: string | undefined): { hit: true; value: T } | { hit: false } {
    const e = this.map.get(key);
    if (e && fp && e.fp === fp) {
      this.map.delete(key);
      this.map.set(key, e);
      this.hits++;
      return { hit: true, value: e.value as T };
    }
    return { hit: false };
  }

  set(key: string, fp: string, value: unknown) {
    this.map.delete(key);
    this.map.set(key, { fp, value, at: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  /** Updates stored fingerprint for entries belonging to a library after our own read-only fcptool call touched mtimes. */
  refreshFingerprint(libKey: string, prevFp: string | undefined, nextFp: string) {
    if (!prevFp || prevFp === nextFp) return;
    for (const [k, e] of this.map.entries()) {
      if (k.endsWith(`|${libKey}`) && e.fp === prevFp) {
        e.fp = nextFp;
        e.at = Date.now();
      }
    }
  }

  async get<T>(key: string, lib: string, compute: () => Promise<T>, fresh = false): Promise<{ value: T; cached: boolean }> {
    if (!fresh && this.map.has(key)) {
      const fp = await libraryFingerprint(lib);
      const p = this.peek<T>(key, fp);
      if (p.hit) return { value: p.value, cached: true };
    }
    this.misses++;
    const value = await compute();
    const fp = await libraryFingerprint(lib);
    if (fp) this.set(key, fp, value);
    return { value, cached: false };
  }

  /** Drop everything known about a library after we (or a batch op) changed it. */
  invalidate(libKey: string) {
    for (const k of this.map.keys()) if (k.endsWith(`|${libKey}`)) this.map.delete(k);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

/** Memoize a promise for the lifetime of a stamp (e.g. the fcptool binary identity). */
export function memoByStamp<T>(fn: () => Promise<T>) {
  let stamp: string | undefined;
  let p: Promise<T> | undefined;
  return (currentStamp: string): Promise<T> => {
    if (!p || stamp !== currentStamp) {
      stamp = currentStamp;
      p = fn().catch((e) => {
        p = undefined;
        throw e;
      });
    }
    return p;
  };
}
