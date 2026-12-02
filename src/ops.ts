import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { runFcptool, locateFcptool, binaryStamp, procSlots, stats as procStats } from './fcptool.ts';
import { KeyedLock } from './concurrency.ts';
import { LibraryCache, libraryFingerprint, memoByStamp } from './cache.ts';
import { resolveUserPath, libraryKey } from './paths.ts';
import { ToolError } from './errors.ts';
import { fastValidate, inspectFcpxml, availableDtds, type InspectDetail, type ValidationResult } from './fcpxml.ts';
import { lockHolders, finalCutProcess, openLibraries, findLibraries } from './fcpstate.ts';
import { batchSchemas, formatZodIssues, type BatchOpName } from './schemas.ts';

export interface Ctx {
  signal?: AbortSignal;
  progress?: (message: string) => void;
}

const locks = new KeyedLock();
const cache = new LibraryCache();

/** Clears cached library entries (mainly useful for test isolation). */
export function clearLibraryCache() {
  cache.clear();
}

/** Runs fn while holding the locks of the given libraries; always invalidates cache on writes. */
async function withLibraries<T>(libs: string[], fn: () => Promise<T>, opts: { write: boolean }): Promise<T> {
  const keys = libs.map(libraryKey);
  const release = await locks.acquire(keys);
  try {
    return await fn();
  } finally {
    if (opts.write) for (const k of keys) cache.invalidate(k);
    release();
  }
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise((r) => setTimeout(r, ms));
    return;
  }
  if (signal.aborted) throw new ToolError('CANCELLED', 'cancelled by client');
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ToolError('CANCELLED', 'cancelled by client'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retries a single fcptool invocation on transient external lock contention.
 * Immediately fails when Final Cut Pro itself holds the library lock.
 */
async function runWithLockRetry<T>(
  libs: string[],
  fn: () => Promise<T>,
  opts: { signal?: AbortSignal; killable?: boolean } = {},
): Promise<T> {
  const parsedRetryMs = Number(process.env.FCPTOOL_MCP_LOCK_RETRY_MS);
  const baseMs = Number.isFinite(parsedRetryMs) && parsedRetryMs > 0 ? parsedRetryMs : 400;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ToolError) || e.code !== 'LIBRARY_LOCKED') throw e;
      const holders = await lockHolders(libs.filter((l) => existsSync(l)));
      const byFcp = [...holders.entries()].filter(([, hs]) => hs.some((h) => h.command.startsWith('Final Cut')));
      if (byFcp.length || attempt >= 2) {
        e.details = { ...e.details, heldBy: Object.fromEntries([...holders.entries()].filter(([, h]) => h.length)) };
        if (byFcp.length) {
          e.hint = `Open in Final Cut Pro: ${byFcp.map(([l]) => path.basename(l)).join(', ')}. Close it there (File > Close Library) and retry; this server will not close it for you.`;
        }
        throw e;
      }
      await sleepAbortable(baseMs * 2 ** attempt, opts.killable !== false ? opts.signal : undefined);
    }
  }
}

function withPartialProgress(e: unknown, partialProgress: Record<string, unknown>, note: string): ToolError {
  if (e instanceof ToolError) {
    e.details = { ...e.details, partialProgress };
    e.hint = e.hint ? `${e.hint} ${note}` : note;
    return e;
  }
  return new ToolError('FCPTOOL_ERROR', String((e as Error)?.message ?? e), note, { partialProgress });
}

const cacheKey = (kind: string, lib: string) => `${kind}|${libraryKey(lib)}`;
const upgradeFlag = (autoUpgrade?: boolean) => (autoUpgrade ? ['--update'] : []);

// ---------------------------------------------------------------- static data

const staticInfo = memoByStamp(async () => {
  const [version, xmlVersions, views] = await Promise.all([
    runFcptool(['--version']),
    runFcptool(['xml', 'versions']),
    runFcptool(['metadata-view', 'list']),
  ]);
  return { version: version.data, fcpxml: xmlVersions.data, metadataViews: views.data.viewSets ?? views.data };
});

export async function getStatic() {
  const { bin } = await locateFcptool();
  return staticInfo(binaryStamp(bin));
}

/** Warm the static cache in the background so the first status call is instant. */
export function prewarm() {
  getStatic().catch(() => undefined);
}

export async function status(opts: { includeOpenLibraries?: boolean } = {}) {
  const { bin, app } = await locateFcptool();
  const [st, fcp, dtds] = await Promise.all([getStatic(), finalCutProcess(), availableDtds(app)]);
  const open = fcp.running && opts.includeOpenLibraries !== false && fcp.pid ? await openLibraries(fcp.pid) : [];
  return {
    fcptool: { path: bin, ...st.version },
    fcpxml: { exportVersions: st.fcpxml.versions, defaultExportVersion: st.fcpxml.default, validatableVersions: dtds },
    metadataViews: st.metadataViews,
    finalCutPro: { running: fcp.running, pid: fcp.pid, openLibraries: open },
    server: { processes: procSlots.stats, fcptoolCalls: procStats.calls, avgCallMs: procStats.calls ? Math.round(procStats.totalMs / procStats.calls) : undefined, cache: { entries: cache.size, hits: cache.hits, misses: cache.misses } },
  };
}

// ---------------------------------------------------------------- libraries

export type LibraryPart = 'info' | 'settings' | 'events';

export async function libraryInspect(p: string, include: LibraryPart[] = ['info', 'settings', 'events'], opts: { fresh?: boolean; autoUpgrade?: boolean } = {}, ctx: Ctx = {}) {
  const lib = resolveUserPath(p, 'library');
  if (!existsSync(lib)) throw new ToolError('NOT_FOUND', `no library at ${lib}`);
  const parts = [...new Set(include)];
  const wantInfo = parts.includes('info');
  const locked = parts.filter((x) => x !== 'info');
  const willUpgrade = Boolean(opts.autoUpgrade && locked.length > 0);
  const libKey = libraryKey(lib);

  return withLibraries([lib], async () => {
    const out: Record<string, unknown> = { path: lib };
    const cachedParts: string[] = [];
    const computed: Partial<Record<LibraryPart, unknown>> = {};
    const useCache = !opts.fresh && !willUpgrade;
    const initialFp = useCache ? await libraryFingerprint(lib) : undefined;

    if (useCache) {
      for (const part of parts) {
        const hit = cache.peek(cacheKey(part, lib), initialFp);
        if (hit.hit) {
          out[part] = hit.value;
          cachedParts.push(part);
        }
      }
    }

    const needInfo = wantInfo && !('info' in out);
    const needSettings = locked.includes('settings') && !('settings' in out);
    const needEvents = locked.includes('events') && !('events' in out);

    if (!needInfo && !needSettings && !needEvents) {
      if (cachedParts.length) out.cached = cachedParts;
      return out;
    }

    const runInfo = async () => {
      cache.misses++;
      const r = await runFcptool(['library', 'info', lib], { signal: ctx.signal, killable: true });
      out.info = r.data;
      computed.info = r.data;
    };
    const runCatalog = async () => {
      const killable = !willUpgrade;
      if (needSettings) {
        cache.misses++;
        const r = await runWithLockRetry(
          [lib],
          () => runFcptool(['library', 'settings', lib, ...upgradeFlag(opts.autoUpgrade)], { signal: ctx.signal, killable }),
          { signal: ctx.signal, killable },
        );
        out.settings = r.data;
        computed.settings = r.data;
      }
      if (needEvents) {
        cache.misses++;
        const r = await runWithLockRetry(
          [lib],
          () => runFcptool(['event', 'list', lib, ...upgradeFlag(opts.autoUpgrade)], { signal: ctx.signal, killable }),
          { signal: ctx.signal, killable },
        );
        const value = r.data.events ?? r.data;
        out.events = value;
        computed.events = value;
      }
    };

    const results = willUpgrade
      ? [
          ...(needSettings || needEvents ? await Promise.allSettled([runCatalog()]) : []),
          ...(needInfo ? await Promise.allSettled([runInfo()]) : []),
        ]
      : await Promise.allSettled([
          ...(needInfo ? [runInfo()] : []),
          ...(needSettings || needEvents ? [runCatalog()] : []),
        ]);

    // Fingerprint once *after* all calls finish so event list's mtime touch does not invalidate settings/info.
    if (!willUpgrade) {
      const finalFp = await libraryFingerprint(lib);
      if (finalFp) {
        cache.refreshFingerprint(libKey, initialFp, finalFp);
        for (const [part, val] of Object.entries(computed)) {
          cache.set(cacheKey(part, lib), finalFp, val);
        }
      }
    }

    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed && Object.keys(out).length === 1) throw failed.reason;
    if (failed) out.partialError = failed.reason instanceof ToolError ? failed.reason.toJSON() : String(failed.reason);
    if (cachedParts.length) out.cached = cachedParts;
    return out;
  }, { write: willUpgrade });
}

export interface SettingsChange {
  colorProcessingMode?: 'standard-gamut-sdr' | 'wide-gamut-hdr' | 'legacy-wide-gamut';
  mediaLocation?: string;
  cacheLocation?: string;
  motionContentLocation?: 'project' | 'templates';
  backupPolicy?: string;
}

function settingsArgs(s: SettingsChange): string[] {
  const args: string[] = [];
  const loc = (v: string, keywords: string[], what: string) => (keywords.includes(v) ? v : resolveUserPath(v, what));
  if (s.colorProcessingMode) args.push('--color-processing-mode', s.colorProcessingMode);
  if (s.mediaLocation) args.push('--media-location', loc(s.mediaLocation, ['project'], 'mediaLocation'));
  if (s.cacheLocation) args.push('--cache-location', loc(s.cacheLocation, ['project'], 'cacheLocation'));
  if (s.motionContentLocation) args.push('--motion-content-location', s.motionContentLocation);
  if (s.backupPolicy) args.push('--backup-policy', loc(s.backupPolicy, ['none', 'default'], 'backupPolicy'));
  return args;
}

export async function librarySettings(p: string, change: SettingsChange = {}, opts: { autoUpgrade?: boolean } = {}, ctx: Ctx = {}) {
  const lib = resolveUserPath(p, 'library');
  if (!existsSync(lib)) throw new ToolError('NOT_FOUND', `no library at ${lib}`);
  const args = settingsArgs(change);
  const isWrite = args.length > 0 || Boolean(opts.autoUpgrade);
  const libKey = libraryKey(lib);
  return withLibraries([lib], async () => {
    if (!isWrite) {
      const initialFp = await libraryFingerprint(lib);
      const hit = cache.peek(cacheKey('settings', lib), initialFp);
      if (hit.hit) return hit.value;
      cache.misses++;
      const r = await runWithLockRetry(
        [lib],
        () => runFcptool(['library', 'settings', lib], { signal: ctx.signal, killable: true }),
        { signal: ctx.signal, killable: true },
      );
      const finalFp = await libraryFingerprint(lib);
      if (finalFp) {
        cache.refreshFingerprint(libKey, initialFp, finalFp);
        cache.set(cacheKey('settings', lib), finalFp, r.data);
      }
      return r.data;
    }
    const r = await runWithLockRetry(
      [lib],
      () => runFcptool(['library', 'settings', lib, ...args, ...upgradeFlag(opts.autoUpgrade)], { signal: ctx.signal, killable: false }),
      { killable: false },
    );
    return args.length > 0 ? { path: lib, ...r.data } : r.data;
  }, { write: isWrite });
}

export async function libraryCreate(p: string, opts: { events?: string[]; settings?: SettingsChange } = {}, ctx: Ctx = {}) {
  const lib = resolveUserPath(p, 'library');
  if (!lib.endsWith('.fcpbundle')) throw new ToolError('INVALID_ARGUMENT', `library path must end with .fcpbundle: ${lib}`);
  if (existsSync(lib)) throw new ToolError('ALREADY_EXISTS', `${lib} already exists`);
  const settingArgs = opts.settings ? settingsArgs(opts.settings) : [];
  const events = opts.events ?? [];
  return withLibraries([lib], async () => {
    let libraryCreated = false;
    const eventsCreated: string[] = [];
    await runWithLockRetry([lib], () => runFcptool(['library', 'new', lib], { signal: ctx.signal, killable: false }), { killable: false });
    libraryCreated = true;
    ctx.progress?.('library created');
    for (let i = 0; i < events.length; i++) {
      const name = events[i];
      try {
        const r = await runWithLockRetry([lib], () => runFcptool(['event', 'new', lib, '--name', name], { killable: false }), { killable: false });
        eventsCreated.push(r.data?.name ?? name);
        ctx.progress?.(`event "${name}" created`);
      } catch (e) {
        throw withPartialProgress(
          e,
          { path: lib, libraryCreated, eventsCreated, failedStep: `event_create:${name}`, remainingEvents: events.slice(i), settingsApplied: false },
          `Library was already created at ${lib}${eventsCreated.length ? ` with events [${eventsCreated.join(', ')}]` : ''}, before failing while creating event "${name}".`,
        );
      }
    }
    let settings: unknown;
    if (settingArgs.length) {
      try {
        settings = (await runWithLockRetry([lib], () => runFcptool(['library', 'settings', lib, ...settingArgs], { killable: false }), { killable: false })).data;
      } catch (e) {
        throw withPartialProgress(
          e,
          { path: lib, libraryCreated, eventsCreated, failedStep: 'library_settings', remainingEvents: [], settingsApplied: false },
          `Library was already created at ${lib}${eventsCreated.length ? ` with events [${eventsCreated.join(', ')}]` : ''}, before failing while applying settings.`,
        );
      }
    }
    return { path: lib, eventsCreated, ...(settings ? { settings } : {}), note: 'Final Cut Pro also adds a default event named after today\'s date.' };
  }, { write: true });
}

export async function libraryUpgrade(p: string, ctx: Ctx = {}) {
  const lib = resolveUserPath(p, 'library');
  if (!existsSync(lib)) throw new ToolError('NOT_FOUND', `no library at ${lib}`);
  return withLibraries([lib], async () => ({
    path: lib,
    ...(await runWithLockRetry([lib], () => runFcptool(['library', 'update', lib], { signal: ctx.signal, killable: false }), { killable: false })).data,
  }), { write: true });
}

// ---------------------------------------------------------------- events

export async function eventList(p: string, opts: { fresh?: boolean; autoUpgrade?: boolean } = {}, ctx: Ctx = {}) {
  const r = await libraryInspect(p, ['events'], opts, ctx);
  return { path: r.path, events: r.events, ...(r.cached ? { cached: true } : {}) };
}

export async function eventCreate(p: string, names: string[], opts: { autoUpgrade?: boolean } = {}, ctx: Ctx = {}) {
  const lib = resolveUserPath(p, 'library');
  if (!Array.isArray(names) || !names.length || names.some((n) => typeof n !== 'string' || !n.trim())) {
    throw new ToolError('INVALID_ARGUMENT', 'names must contain at least one non-empty event name');
  }
  if (!existsSync(lib)) throw new ToolError('NOT_FOUND', `no library at ${lib}`);
  return withLibraries([lib], async () => {
    const created: string[] = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      try {
        const r = await runWithLockRetry(
          [lib],
          () => runFcptool(['event', 'new', lib, '--name', name, ...upgradeFlag(opts.autoUpgrade)], { killable: false }),
          { killable: false },
        );
        created.push(r.data?.name ?? name);
        ctx.progress?.(`event "${name}" created`);
      } catch (e) {
        if (created.length > 0) {
          throw withPartialProgress(
            e,
            { path: lib, created, failedEvent: name, remaining: names.slice(i) },
            `Already created ${created.length} event(s) [${created.join(', ')}] in ${path.basename(lib)} before failing on "${name}".`,
          );
        }
        throw e;
      }
    }
    return { path: lib, created };
  }, { write: true });
}

export interface CopyMedia {
  withoutMedia?: boolean;
  includeOriginalMedia?: boolean;
  includeOptimizedMedia?: boolean;
  includeProxyMedia?: boolean;
  copyExternalMedia?: boolean;
}

export async function eventCopy(from: string, to: string, names: string[], media: CopyMedia = {}, opts: { autoUpgrade?: boolean } = {}, ctx: Ctx = {}) {
  const src = resolveUserPath(from, 'from');
  const dst = resolveUserPath(to, 'to');
  if (!Array.isArray(names) || !names.length || names.some((n) => typeof n !== 'string' || !n.trim())) {
    throw new ToolError('INVALID_ARGUMENT', 'names must contain at least one non-empty event name');
  }
  if (!existsSync(src)) throw new ToolError('NOT_FOUND', `no library at ${src}`);
  if (!existsSync(dst)) throw new ToolError('NOT_FOUND', `no library at ${dst}`);
  const flags: string[] = [];
  const b = (flag: string, v?: boolean) => v !== undefined && flags.push(flag, String(v));
  b('--without-media', media.withoutMedia);
  b('--include-original-media', media.includeOriginalMedia);
  b('--include-optimized-media', media.includeOptimizedMedia);
  b('--include-proxy-media', media.includeProxyMedia);
  b('--copy-external-media', media.copyExternalMedia);
  return withLibraries([src, dst], async () => {
    const copied: string[] = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      try {
        await runWithLockRetry(
          [src, dst],
          () => runFcptool(['event', 'copy', '--name', name, '--from', src, '--to', dst, ...flags, ...upgradeFlag(opts.autoUpgrade)], { killable: false, verbose: !!ctx.progress, onStderrLine: ctx.progress }),
          { killable: false },
        );
        copied.push(name);
      } catch (e) {
        if (copied.length > 0) {
          throw withPartialProgress(
            e,
            { from: src, to: dst, copied, failedEvent: name, remaining: names.slice(i) },
            `Already copied ${copied.length} event(s) [${copied.join(', ')}] before failing on "${name}".`,
          );
        }
        throw e;
      }
    }
    return { from: src, to: dst, copied };
  }, { write: true });
}

// ---------------------------------------------------------------- FCPXML

/** Accept either a path or inline XML (written to a private temp file). */
async function materialize(input: { path?: string; xml?: string }): Promise<{ file: string; cleanup: () => Promise<void> }> {
  if (input.path && input.xml) throw new ToolError('INVALID_ARGUMENT', 'pass either path or xml, not both');
  if (input.path) return { file: resolveUserPath(input.path, 'path'), cleanup: async () => {} };
  if (!input.xml) throw new ToolError('INVALID_ARGUMENT', 'path or xml is required');
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-mcp-'));
  const file = path.join(dir, 'inline.fcpxml');
  await writeFile(file, input.xml, 'utf8');
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function xmlValidate(input: { path?: string; xml?: string; engine?: 'auto' | 'fast' | 'fcptool' }, ctx: Ctx = {}): Promise<ValidationResult & { file?: string }> {
  const { file, cleanup } = await materialize(input);
  try {
    const engine = input.engine ?? 'auto';
    if (engine !== 'fcptool') {
      if (ctx.signal?.aborted) throw new ToolError('CANCELLED', 'cancelled by client');
      const { app } = await locateFcptool();
      const fast = await fastValidate(app, file);
      if (fast) return { ...fast, ...(input.path ? { file } : {}) };
      if (engine === 'fast') throw new ToolError('FCPTOOL_ERROR', 'fast validation unavailable (xmllint or bundled DTD missing); use engine "fcptool"');
    }
    const started = Date.now();
    const r = await runFcptool(['xml', 'validate', file], { signal: ctx.signal, killable: true });
    return { valid: !!r.data.valid, version: r.data.version, errors: (r.data.errors ?? []).map((m: string) => ({ message: m.trim() })), engine: 'fcptool', ms: Date.now() - started, ...(input.path ? { file } : {}) };
  } finally {
    await cleanup();
  }
}

export async function xmlInspect(input: { path?: string; xml?: string; detail?: InspectDetail; maxItems?: number }) {
  const { file, cleanup } = await materialize(input);
  try {
    const r = await inspectFcpxml(file, input.detail, input.maxItems);
    if (!input.path) delete r.file;
    return r;
  } finally {
    await cleanup();
  }
}

export async function xmlImport(
  input: { path?: string; xml?: string; into?: string; newLibrary?: string; conflictResolution?: 'cancel' | 'keep-both' | 'replace'; validateFirst?: boolean; autoUpgrade?: boolean },
  ctx: Ctx = {},
) {
  if (!!input.into === !!input.newLibrary) throw new ToolError('INVALID_ARGUMENT', 'pass exactly one of into (existing library) or newLibrary (path for a new .fcpbundle)');
  const target = resolveUserPath((input.into ?? input.newLibrary)!, input.into ? 'into' : 'newLibrary');
  if (input.newLibrary && !target.endsWith('.fcpbundle')) throw new ToolError('INVALID_ARGUMENT', `newLibrary path must end with .fcpbundle: ${target}`);
  if (input.newLibrary && existsSync(target)) throw new ToolError('ALREADY_EXISTS', `${target} already exists; use into to import into it`);
  if (input.into && !existsSync(target)) throw new ToolError('NOT_FOUND', `no library at ${target}; use newLibrary to create one`);
  const { file, cleanup } = await materialize(input);
  try {
    if (input.validateFirst !== false) {
      const v = await xmlValidate({ path: file, engine: 'auto' }, ctx);
      if (!v.valid) throw new ToolError('VALIDATION_FAILED', `FCPXML does not validate against DTD ${v.version ?? '?'}; nothing was imported`, 'Fix the listed errors (line numbers refer to the document) or pass validateFirst: false to let Final Cut Pro try anyway.', { errors: v.errors.slice(0, 50) });
    }
    const args = ['xml', 'import', file, input.into ? '--into' : '--new', target, '--conflict-resolution', input.conflictResolution ?? 'cancel', ...upgradeFlag(input.autoUpgrade)];
    return await withLibraries([target], async () => {
      const r = await runWithLockRetry(
        [target],
        () => runFcptool(args, { killable: false, verbose: !!ctx.progress, onStderrLine: ctx.progress }),
        { killable: false },
      );
      return { library: target, created: !!input.newLibrary, conflictResolution: input.conflictResolution ?? 'cancel', ...r.data };
    }, { write: true });
  } finally {
    await cleanup();
  }
}

export async function xmlExport(
  input: { library: string; output?: string; dtdVersion?: string; metadataView?: string; autoUpgrade?: boolean; inspect?: InspectDetail | 'none'; maxItems?: number },
  ctx: Ctx = {},
) {
  const lib = resolveUserPath(input.library, 'library');
  if (!existsSync(lib)) throw new ToolError('NOT_FOUND', `no library at ${lib}`);
  let output: string;
  if (input.output) {
    output = resolveUserPath(input.output, 'output');
    if (!/\.fcpxmld?$/.test(output)) throw new ToolError('INVALID_ARGUMENT', 'output must end with .fcpxml or .fcpxmld');
  } else {
    const dir = path.join(tmpdir(), 'fcptool-mcp-exports');
    const suffix = randomBytes(6).toString('hex');
    output = path.join(dir, `${path.basename(lib, '.fcpbundle')}-${Date.now()}-${suffix}.fcpxml`);
    await mkdir(dir, { recursive: true });
  }
  if (existsSync(output)) throw new ToolError('ALREADY_EXISTS', `${output} already exists`, 'Pick a new output path; this server never overwrites exports.');
  const args = ['xml', 'export', lib, '--output', output];
  if (input.dtdVersion) args.push('--dtd-version', input.dtdVersion);
  if (input.metadataView) args.push('--metadata-view', input.metadataView);
  args.push(...upgradeFlag(input.autoUpgrade));
  const isWrite = Boolean(input.autoUpgrade);
  const libKey = libraryKey(lib);
  await withLibraries([lib], async () => {
    const initialFp = !isWrite ? await libraryFingerprint(lib) : undefined;
    await runWithLockRetry(
      [lib],
      () => runFcptool(args, { signal: ctx.signal, killable: !isWrite }),
      { signal: ctx.signal, killable: !isWrite },
    );
    if (!isWrite) {
      const finalFp = await libraryFingerprint(lib);
      if (finalFp) cache.refreshFingerprint(libKey, initialFp, finalFp);
    }
  }, { write: isWrite });
  const out: any = { library: lib, output };
  const detail = input.inspect ?? 'summary';
  if (detail !== 'none') out.contents = await inspectFcpxml(output, detail, input.maxItems ?? 200);
  return out;
}

// ---------------------------------------------------------------- discovery

export async function libraryFind(input: { scopes?: string[]; includeBackups?: boolean; checkOpen?: boolean }) {
  const scopes = (input.scopes?.length ? input.scopes : [path.join(homedir(), 'Movies'), homedir()]).map((s) => resolveUserPath(s, 'scope'));
  const libs = await findLibraries([...new Set(scopes)], !!input.includeBackups);
  if (input.checkOpen !== false && libs.length) {
    const holders = await lockHolders(libs.map((l) => l.path));
    for (const l of libs as any[]) {
      const h = holders.get(l.path) ?? [];
      l.openIn = h.map((x) => x.command);
    }
  }
  return { count: libs.length, libraries: libs };
}

// ---------------------------------------------------------------- batch

function extractSettingsChange(a: Record<string, any>): SettingsChange {
  return {
    ...(a.set ?? {}),
    ...(a.colorProcessingMode !== undefined ? { colorProcessingMode: a.colorProcessingMode } : {}),
    ...(a.mediaLocation !== undefined ? { mediaLocation: a.mediaLocation } : {}),
    ...(a.cacheLocation !== undefined ? { cacheLocation: a.cacheLocation } : {}),
    ...(a.motionContentLocation !== undefined ? { motionContentLocation: a.motionContentLocation } : {}),
    ...(a.backupPolicy !== undefined ? { backupPolicy: a.backupPolicy } : {}),
  };
}

export const batchable = {
  library_inspect: (a: any, c: Ctx) => libraryInspect(a.path, a.include, a, c),
  library_create: (a: any, c: Ctx) => libraryCreate(a.path, a, c),
  library_settings: (a: any, c: Ctx) => librarySettings(a.path, extractSettingsChange(a), { autoUpgrade: a.autoUpgrade }, c),
  library_upgrade: (a: any, c: Ctx) => libraryUpgrade(a.path, c),
  event_list: (a: any, c: Ctx) => eventList(a.path, a, c),
  event_create: (a: any, c: Ctx) => eventCreate(a.path, a.names, a, c),
  event_copy: (a: any, c: Ctx) => eventCopy(a.from, a.to, a.names, a, a, c),
  xml_validate: (a: any, c: Ctx) => xmlValidate(a, c),
  xml_inspect: (a: any) => xmlInspect(a),
  xml_import: (a: any, c: Ctx) => xmlImport(a, c),
  xml_export: (a: any, c: Ctx) => xmlExport(a, c),
} as const;

export type BatchOp = { op: BatchOpName; args: Record<string, unknown>; id?: string };

const PATH_ARGS = ['path', 'library', 'from', 'to', 'into', 'newLibrary', 'output'];

function opKeys(o: BatchOp): string[] {
  const keys: string[] = [];
  if (!o.args || typeof o.args !== 'object' || Array.isArray(o.args)) return keys;
  for (const k of PATH_ARGS) {
    const v = o.args[k];
    if (typeof v === 'string') {
      try {
        keys.push(libraryKey(resolveUserPath(v)));
      } catch {
        /* invalid path: the op itself will report it */
      }
    }
  }
  return keys;
}

/**
 * Runs a list of operations as a dependency graph: an op waits for every earlier op that
 * touches one of the same paths (so "create library, then import into it" is safe), and
 * ops on unrelated libraries run in parallel. With stopOnError, ops that have not started
 * when something fails are skipped.
 */
export async function batch(ops: BatchOp[], opts: { stopOnError?: boolean } = {}, ctx: Ctx = {}) {
  if (!Array.isArray(ops) || !ops.length) {
    throw new ToolError('INVALID_ARGUMENT', 'operations must be a non-empty array');
  }
  const started = Date.now();
  let failed = false;
  const done: Promise<unknown>[] = [];
  const keysOf = ops.map(opKeys);
  const results = await Promise.all(
    ops.map((o, i) => {
      const deps = done.filter((_, j) => keysOf[j].some((k) => keysOf[i].includes(k)));
      const p = (async () => {
        const id = o.id ?? String(i);
        await Promise.all(deps);
        if (failed && opts.stopOnError) return { id, op: o.op, ok: false, skipped: true };
        const fn = batchable[o.op];
        const schema = batchSchemas[o.op];
        if (!fn || !schema) {
          failed = true;
          return { id, op: o.op, ok: false, error: { code: 'INVALID_ARGUMENT', message: `unknown op ${o.op}; valid: ${Object.keys(batchable).join(', ')}` } };
        }
        const t = Date.now();
        const parsed = schema.safeParse(o.args ?? {});
        if (!parsed.success) {
          failed = true;
          return {
            id,
            op: o.op,
            ok: false,
            ms: Date.now() - t,
            error: {
              code: 'INVALID_ARGUMENT',
              message: formatZodIssues(o.op, parsed.error),
              details: { issues: parsed.error.issues },
            },
          };
        }
        try {
          const result = await fn(parsed.data, ctx);
          return { id, op: o.op, ok: true, ms: Date.now() - t, result };
        } catch (e) {
          failed = true;
          return { id, op: o.op, ok: false, ms: Date.now() - t, error: e instanceof ToolError ? e.toJSON() : { code: 'FCPTOOL_ERROR', message: String((e as Error)?.message ?? e) } };
        }
      })();
      done.push(p);
      return p;
    }),
  );
  return { ms: Date.now() - started, ok: results.every((r) => r.ok), results };
}
