import { spawn, execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { availableParallelism } from 'node:os';
import { ToolError, classifyFcptoolError } from './errors.ts';
import { Semaphore } from './concurrency.ts';

const execFileP = promisify(execFile);

const DEFAULT_APP = '/Applications/Final Cut Pro.app';
const REL_BIN = 'Contents/MacOS/fcptool';

let located: { envKey: string; bin: string; app: string } | undefined;

function appFromBinaryPath(p: string): string | undefined {
  const m = /^(.+)\/Contents\/MacOS\/[^/]+$/.exec(p);
  return m?.[1];
}

function resolveAppForBin(bin: string): string {
  if (process.env.FCP_APP_PATH?.trim()) {
    return path.normalize(process.env.FCP_APP_PATH.trim()).replace(/\/+$/, '') || '/';
  }
  const direct = appFromBinaryPath(bin);
  if (direct) return direct;
  try {
    const real = realpathSync(bin);
    const fromReal = appFromBinaryPath(real);
    if (fromReal) return fromReal;
  } catch {
    /* ignore broken symlink or unreadable realpath */
  }
  if (existsSync(DEFAULT_APP)) return DEFAULT_APP;
  return path.dirname(bin);
}

/** FCPTOOL_PATH > FCP_APP_PATH > /Applications > Spotlight lookup by bundle id. */
export async function locateFcptool(): Promise<{ bin: string; app: string }> {
  const envKey = `${process.env.FCPTOOL_PATH ?? ''}|${process.env.FCP_APP_PATH ?? ''}`;
  if (located && located.envKey === envKey && existsSync(located.bin)) {
    return { bin: located.bin, app: located.app };
  }
  const candidates: string[] = [];
  if (process.env.FCPTOOL_PATH?.trim()) candidates.push(process.env.FCPTOOL_PATH.trim());
  if (process.env.FCP_APP_PATH?.trim()) {
    const appPath = process.env.FCP_APP_PATH.trim().replace(/\/+$/, '');
    candidates.push(`${appPath}/${REL_BIN}`);
  }
  candidates.push(`${DEFAULT_APP}/${REL_BIN}`);
  for (const c of candidates) {
    if (existsSync(c)) {
      located = { envKey, bin: c, app: resolveAppForBin(c) };
      return { bin: located.bin, app: located.app };
    }
  }
  try {
    const { stdout } = await execFileP('mdfind', ['kMDItemCFBundleIdentifier == "com.apple.FinalCut"'], { timeout: 5000 });
    for (const app of stdout.split('\n').filter(Boolean)) {
      const bin = `${app}/${REL_BIN}`;
      if (existsSync(bin)) {
        located = { envKey, bin, app: process.env.FCP_APP_PATH?.trim() ? resolveAppForBin(bin) : app };
        return { bin: located.bin, app: located.app };
      }
    }
  } catch {
    /* Spotlight unavailable */
  }
  throw new ToolError('FCPTOOL_NOT_FOUND', 'fcptool was not found. It ships inside Final Cut Pro 13+ at "Final Cut Pro.app/Contents/MacOS/fcptool".', 'Install or update Final Cut Pro 13, or set FCPTOOL_PATH to the fcptool binary.');
}

/** Identity of the installed binary, used to key caches of static data. */
export function binaryStamp(bin: string): string {
  const s = statSync(bin);
  return `${s.size}:${s.mtimeMs}`;
}

export function resolveMaxProcs(envValue = process.env.FCPTOOL_MCP_MAX_PROCS): number {
  const fallback = Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));
  if (envValue === undefined || envValue.trim() === '') return fallback;
  const n = Number(envValue);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

export const procSlots = new Semaphore(resolveMaxProcs());

export interface RunOptions {
  /** Abort signal from the MCP request; only honoured when killable is true. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Read-only commands can be killed on cancel; writes run to completion so a library is never left half-written. */
  killable?: boolean;
  /** Receives each stderr line (status / progress when --verbose is passed). */
  onStderrLine?: (line: string) => void;
  verbose?: boolean;
}

export interface RunResult {
  data: any;
  stderr: string;
  ms: number;
  argv: string[];
}

export const stats = { calls: 0, totalMs: 0, failures: 0 };

/** Runs fcptool with --json and returns parsed stdout. Throws ToolError on failure. */
export async function runFcptool(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const killable = opts.killable !== false;
  const argv = [...args, '--json', ...(opts.verbose ? ['--verbose'] : [])];
  if (killable && opts.signal?.aborted) {
    throw new ToolError('CANCELLED', 'cancelled by client', undefined, { argv });
  }
  const { bin } = await locateFcptool();
  let release: () => void;
  try {
    release = await procSlots.acquire(killable ? opts.signal : undefined);
  } catch {
    throw new ToolError('CANCELLED', 'cancelled by client', undefined, { argv });
  }
  const started = Date.now();
  try {
    if (killable && opts.signal?.aborted) {
      throw new ToolError('CANCELLED', 'cancelled by client', undefined, { argv });
    }
    return await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NSUnbufferedIO: 'YES' } });
      const out: Buffer[] = [];
      let err = '';
      let pending = '';
      let killedFor: 'TIMEOUT' | 'CANCELLED' | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      child.stdout.on('data', (b: Buffer) => out.push(b));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (s: string) => {
        err += s;
        if (opts.onStderrLine) {
          pending += s;
          const parts = pending.split('\n');
          pending = parts.pop() ?? '';
          for (const l of parts) if (l.trim()) opts.onStderrLine(l.trim());
        }
      });
      const kill = (why: 'TIMEOUT' | 'CANCELLED') => {
        if (killedFor) return;
        killedFor = why;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
        killTimer.unref();
      };
      const parsedTimeout = Number(process.env.FCPTOOL_MCP_TIMEOUT_MS);
      const timeoutMs = opts.timeoutMs ?? (Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 600_000);
      const timer = setTimeout(() => kill('TIMEOUT'), timeoutMs);
      const onAbort = () => killable && kill('CANCELLED');
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanupTimers = () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      child.on('error', (e) => {
        cleanupTimers();
        reject(new ToolError('FCPTOOL_ERROR', `failed to start fcptool: ${e.message}`));
      });
      child.on('close', (code) => {
        cleanupTimers();
        if (opts.onStderrLine && pending.trim()) opts.onStderrLine(pending.trim());
        const ms = Date.now() - started;
        stats.calls++;
        stats.totalMs += ms;
        const stdout = Buffer.concat(out).toString('utf8');
        if (killedFor) {
          stats.failures++;
          return reject(new ToolError(killedFor, killedFor === 'TIMEOUT' ? `fcptool timed out after ${timeoutMs} ms` : 'cancelled by client', undefined, { argv }));
        }
        if (code !== 0) {
          stats.failures++;
          // validate --json reports {valid:false, errors} with exit 1: hand that back as data.
          const parsed = tryParseJson(stdout);
          if (parsed && typeof parsed === 'object' && 'valid' in parsed) return resolve({ data: parsed, stderr: err, ms, argv });
          const c = classifyFcptoolError(`${err}\n${stdout}`);
          return reject(new ToolError(c.code, c.message, c.hint, { exitCode: code, argv: [bin.split('/').pop(), ...argv].join(' ') }));
        }
        const data = stdout.trim() ? tryParseJson(stdout) : {};
        if (data === undefined) return resolve({ data: { output: stdout.trim() }, stderr: err, ms, argv });
        resolve({ data, stderr: err, ms, argv });
      });
    });
  } finally {
    release();
  }
}

/**
 * Extracts a JSON object/array from fcptool stdout, tolerating framework log noise
 * (even log lines containing braces like `{CoreMedia}`) before or after the payload.
 */
export function tryParseJson(s: string): any {
  const trimmed = s.trim();
  if (!trimmed) return undefined;
  try {
    const direct = JSON.parse(trimmed);
    if (direct !== null && typeof direct === 'object') return direct;
  } catch {
    /* fall through to balanced extraction */
  }
  let lastLineStart: any;
  let lastAny: any;
  for (let i = 0; i < s.length; i++) {
    const open = s[i];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(s.slice(i, end + 1));
      if (parsed !== null && typeof parsed === 'object') {
        lastAny = parsed;
        const linePrefix = s.slice(s.lastIndexOf('\n', i - 1) + 1, i);
        if (/^\s*$/.test(linePrefix)) lastLineStart = parsed;
        i = end;
      }
    } catch {
      /* e.g. `{CoreMedia}` in a log prefix; keep scanning */
    }
  }
  return lastLineStart !== undefined ? lastLineStart : lastAny;
}
