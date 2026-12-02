import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalizePath } from './paths.ts';

const execFileP = promisify(execFile);

export interface LockHolder {
  pid: number;
  command: string;
}

/**
 * Decodes lsof -F field escapes (\xHH byte escapes, \\, \n, \r, \t) while preserving
 * multi-byte UTF-8 sequences.
 */
export function unescapeLsof(value: string): string {
  if (!value.includes('\\')) return value;
  const bytes: number[] = [];
  for (let i = 0; i < value.length; ) {
    if (value[i] === '\\' && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === 'x' && i + 3 < value.length && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 2, i + 4))) {
        bytes.push(Number.parseInt(value.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      }
      if (next === '\\') {
        bytes.push(0x5c);
        i += 2;
        continue;
      }
      if (next === 'n') {
        bytes.push(0x0a);
        i += 2;
        continue;
      }
      if (next === 'r') {
        bytes.push(0x0d);
        i += 2;
        continue;
      }
      if (next === 't') {
        bytes.push(0x09);
        i += 2;
        continue;
      }
    }
    const cp = value.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    i += ch.length;
  }
  return Buffer.from(bytes).toString('utf8');
}

function normalizeLockKey(p: string, canonicalize: (s: string) => string, caseInsensitive: boolean): string {
  const c = canonicalize(p).replace(/\/+$/, '') || '/';
  return caseInsensitive ? c.toLowerCase() : c;
}

export function parseLockHoldersOutput(
  stdout: string,
  libraryPaths: string[],
  opts: { canonicalize?: (p: string) => string; caseInsensitive?: boolean } = {},
): Map<string, LockHolder[]> {
  const canonicalize = opts.canonicalize ?? canonicalizePath;
  const caseInsensitive = opts.caseInsensitive ?? process.platform === 'darwin';
  const result = new Map<string, LockHolder[]>();
  const byLock = new Map<string, string[]>();
  const addKey = (key: string, lib: string) => {
    const list = byLock.get(key);
    if (!list) byLock.set(key, [lib]);
    else if (!list.includes(lib)) list.push(lib);
  };
  for (const p of libraryPaths) {
    result.set(p, []);
    const lockPath = path.join(p, '.lock');
    addKey(normalizeLockKey(lockPath, canonicalize, caseInsensitive), p);
    const rawNorm = path.normalize(lockPath).replace(/\/+$/, '') || '/';
    addKey(caseInsensitive ? rawNorm.toLowerCase() : rawNorm, p);
  }
  let cur: Partial<LockHolder> = {};
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') cur = { pid: Number(val) };
    else if (tag === 'c') cur.command = unescapeLsof(val);
    else if (tag === 'n') {
      const decoded = unescapeLsof(val);
      const rawNorm = path.normalize(decoded).replace(/\/+$/, '') || '/';
      const libs =
        byLock.get(normalizeLockKey(decoded, canonicalize, caseInsensitive)) ??
        byLock.get(caseInsensitive ? rawNorm.toLowerCase() : rawNorm);
      if (libs && cur.pid) {
        for (const lib of libs) {
          const list = result.get(lib)!;
          if (!list.some((h) => h.pid === cur.pid)) list.push({ pid: cur.pid, command: cur.command ?? '?' });
        }
      }
    }
  }
  return result;
}

/**
 * Who holds each library's .lock, via one lsof call (~100 ms) instead of a 2 s fcptool
 * round-trip. Final Cut Pro keeps .lock open for every library it has open.
 */
export async function lockHolders(libraryPaths: string[]): Promise<Map<string, LockHolder[]>> {
  const result = new Map<string, LockHolder[]>();
  for (const p of libraryPaths) result.set(p, []);
  const lockPaths = [...new Set(libraryPaths.map((p) => path.join(p, '.lock')).filter((l) => existsSync(l)).map((l) => canonicalizePath(l)))];
  if (!lockPaths.length) return result;
  let stdout = '';
  try {
    ({ stdout } = await execFileP('lsof', ['+c', '0', '-F', 'pcn', ...lockPaths], { timeout: 10_000 }));
  } catch (e: any) {
    stdout = typeof e?.stdout === 'string' ? e.stdout : ''; // lsof exits 1 when some files are not open
  }
  return parseLockHoldersOutput(stdout, libraryPaths);
}

export async function finalCutProcess(): Promise<{ running: boolean; pid?: number }> {
  try {
    const { stdout } = await execFileP('pgrep', ['-x', 'Final Cut Pro'], { timeout: 5000 });
    const pid = Number(stdout.trim().split('\n')[0]);
    return pid ? { running: true, pid } : { running: false };
  } catch {
    return { running: false };
  }
}

export function parseOpenLibrariesOutput(stdout: string): string[] {
  const libs = new Set<string>();
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('n')) continue;
    const decoded = unescapeLsof(line.slice(1));
    const m = /^(.+\.fcpbundle)\/\.lock$/.exec(decoded);
    if (m) libs.add(m[1]);
  }
  return [...libs];
}

/** Libraries Final Cut Pro currently has open (from the .lock files it holds). */
export async function openLibraries(pid: number): Promise<string[]> {
  let stdout = '';
  try {
    ({ stdout } = await execFileP('lsof', ['+c', '0', '-p', String(pid), '-F', 'n'], { timeout: 10_000, maxBuffer: 64 << 20 }));
  } catch (e: any) {
    stdout = typeof e?.stdout === 'string' ? e.stdout : '';
  }
  return parseOpenLibrariesOutput(stdout);
}

export interface FoundLibrary {
  path: string;
  name: string;
  modified?: string;
  isBackup: boolean;
}

const isBackupPath = (p: string) => /\/Final Cut Backups(\.localized)?\//.test(p);

/** Spotlight first (instant); bounded directory walk for unindexed places such as /tmp or external drives. */
export async function findLibraries(scopes: string[], includeBackups: boolean, maxDepth = 5): Promise<FoundLibrary[]> {
  const found = new Set<string>();
  await Promise.all(
    scopes.map(async (scope) => {
      let hits: string[] = [];
      try {
        const { stdout } = await execFileP('mdfind', ['-onlyin', scope, "kMDItemFSName == '*.fcpbundle'"], { timeout: 10_000, maxBuffer: 16 << 20 });
        hits = stdout.split('\n').filter((l) => l.endsWith('.fcpbundle'));
      } catch {
        /* ignore */
      }
      if (!hits.length) hits = await walk(scope, maxDepth);
      for (const h of hits) found.add(h);
    }),
  );
  const libs = [...found]
    .filter((p) => !/\.fcpbundle\/.+\.fcpbundle$/.test(p)) // nested inside another bundle
    .filter((p) => includeBackups || !isBackupPath(p));
  const out = await Promise.all(
    libs.map(async (p) => {
      const s = await stat(p).catch(() => undefined);
      if (!s) return undefined;
      return { path: p, name: path.basename(p, '.fcpbundle'), modified: s.mtime.toISOString(), isBackup: isBackupPath(p) } as FoundLibrary;
    }),
  );
  return out.filter((x): x is FoundLibrary => !!x).sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? ''));
}

async function walk(dir: string, depth: number): Promise<string[]> {
  if (depth < 0) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const hits: string[] = [];
  await Promise.all(
    entries.map(async (e) => {
      if (!e.isDirectory() || e.name.startsWith('.')) return;
      const full = path.join(dir, e.name);
      if (e.name.endsWith('.fcpbundle')) hits.push(full);
      else if (!e.name.endsWith('.app') && e.name !== 'node_modules' && e.name !== 'Library') hits.push(...(await walk(full, depth - 1)));
    }),
  );
  return hits;
}
