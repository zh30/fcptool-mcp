// Fast unit tests that need no Final Cut Pro.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyFcptoolError, ToolError } from '../dist/errors.js';
import { KeyedLock, Semaphore } from '../dist/concurrency.js';
import { LibraryCache, libraryFingerprint } from '../dist/cache.js';
import { fcpTime, formatTimecode, inspectFcpxml, fastValidate } from '../dist/fcpxml.js';
import { resolveUserPath, canonicalizePath } from '../dist/paths.js';
import { unescapeLsof, parseLockHoldersOutput, parseOpenLibrariesOutput, lockHolders, openLibraries } from '../dist/fcpstate.js';
import { tryParseJson, resolveMaxProcs, locateFcptool } from '../dist/fcptool.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const FIXTURE = path.join(here, 'fixtures/agent-cut.fcpxml');
const MOCK_BIN = path.join(here, 'fixtures/mock-fcptool.mjs');

test('classifies real fcptool error texts accurately', () => {
  const cases = {
    'Error: Library permissions error: /x/A.fcpbundle': 'LIBRARY_LOCKED',
    'Error: Unsupported library location open: /x/A.fcpbundle': 'ALREADY_EXISTS',
    'Error: The document is not a FCP library: /x/nope.fcpbundle\nFailed ... Code=260 "The file couldn’t be opened because there is no such file."': 'NOT_FOUND',
    'Error: Library event with name Nope was not found': 'NOT_FOUND',
    "Error: Invalid setting value 'foo'. Valid values: standard-gamut-sdr, wide-gamut-hdr, legacy-wide-gamut": 'INVALID_ARGUMENT',
    'Error: something new': 'FCPTOOL_ERROR',
    // Regression: Cocoa permission/format "couldn't be opened" must NOT be misclassified as NOT_FOUND
    'Error: The file couldn’t be opened because you don’t have permission to view it.': 'FCPTOOL_ERROR',
    'Error: The document is not a FCP library: /x/readme.txt\nFailed ... Code=259 "The file couldn’t be opened because it isn’t in the correct format."': 'INVALID_ARGUMENT',
    // Regression: xml import --conflict-resolution cancel maps to CONFLICT with hint
    'Error: Import cancelled due to conflict with existing event "MCP Test"': 'CONFLICT',
    "Error: Invalid value 'bogus' for '--conflict-resolution'. Valid values: cancel, keep-both, replace": 'INVALID_ARGUMENT',
    'Error: Library catalog version 1100 requires an update before opening': 'NEEDS_UPGRADE',
  };
  for (const [text, code] of Object.entries(cases)) {
    assert.equal(classifyFcptoolError(text).code, code, text);
  }
  const conflict = classifyFcptoolError('Error: Import cancelled due to conflict with existing event "MCP Test"');
  assert.match(conflict.hint ?? '', /replace/);
  assert.match(conflict.hint ?? '', /keep-both/);
});

test('KeyedLock: FIFO per key, parallel across keys, multi-key without deadlock', async () => {
  const lock = new KeyedLock();
  const log = [];
  const job = async (keys, name, ms) => {
    const release = await lock.acquire(keys);
    log.push(`+${name}`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`-${name}`);
    release();
  };
  await Promise.all([job(['a'], 'a1', 30), job(['b'], 'b1', 30), job(['a', 'b'], 'ab', 10), job(['b', 'a'], 'ba', 10), job(['a'], 'a2', 1)]);
  assert.deepEqual(log.slice(0, 2).sort(), ['+a1', '+b1']);
  assert.ok(log.indexOf('+ab') > log.indexOf('-a1') && log.indexOf('+ab') > log.indexOf('-b1'));
  assert.ok(log.indexOf('+ba') > log.indexOf('-ab'));
  assert.ok(log.indexOf('+a2') > log.indexOf('-ba'));
  assert.equal(lock.activeKeys, 0);
});

test('Semaphore caps concurrency and prevents release/acquire overcommit race', async () => {
  const s = new Semaphore(2);
  let cur = 0, peak = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    const r = await s.acquire();
    peak = Math.max(peak, ++cur);
    await new Promise((x) => setTimeout(x, 5));
    cur--;
    r();
  }));
  assert.equal(peak, 2);

  // Direct regression test for the synchronous acquire-right-after-release race on max=1:
  const s1 = new Semaphore(1);
  let active = 0;
  let maxSeen = 0;
  const r1 = await s1.acquire();
  active++;
  maxSeen = Math.max(maxSeen, active);

  // Queue waiter 2 while slot is held
  const p2 = s1.acquire().then((r2) => {
    active++;
    maxSeen = Math.max(maxSeen, active);
    assert.equal(s1.stats.running, 1);
    return () => {
      active--;
      r2();
    };
  });

  // Release slot 1 (transfers slot to p2) and IMMEDIATELY call acquire() synchronously before p2's microtask runs
  active--;
  r1();
  const p3 = s1.acquire().then((r3) => {
    active++;
    maxSeen = Math.max(maxSeen, active);
    assert.equal(s1.stats.running, 1);
    return () => {
      active--;
      r3();
    };
  });

  // p3 must be queued, NOT running concurrently with p2!
  assert.equal(s1.stats.running, 1);
  assert.equal(s1.stats.queued, 1);

  const done2 = await p2;
  assert.equal(maxSeen, 1);
  done2();
  const done3 = await p3;
  assert.equal(maxSeen, 1);
  done3();
  assert.deepEqual(s1.stats, { max: 1, running: 0, queued: 0 });
});

test('Semaphore rejects invalid max and supports AbortSignal without leaking slots', async () => {
  for (const bad of [0, -1, -100, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new Semaphore(bad), RangeError);
  }
  const s = new Semaphore(1);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => s.acquire(preAborted.signal));
  assert.deepEqual(s.stats, { max: 1, running: 0, queued: 0 });

  const r1 = await s.acquire();
  const ac = new AbortController();
  const queued = s.acquire(ac.signal);
  assert.equal(s.stats.queued, 1);
  ac.abort();
  await assert.rejects(() => queued);
  assert.equal(s.stats.queued, 0);
  r1();
  assert.deepEqual(s.stats, { max: 1, running: 0, queued: 0 });
});

test('resolveMaxProcs guards invalid FCPTOOL_MCP_MAX_PROCS values', () => {
  assert.equal(resolveMaxProcs('1'), 1);
  assert.equal(resolveMaxProcs('4'), 4);
  for (const bad of ['0', '-1', '-5', 'abc', '1.5', 'NaN']) {
    const v = resolveMaxProcs(bad);
    assert.ok(Number.isInteger(v) && v >= 2 && v <= 6, `bad=${bad} got ${v}`);
  }
});

test('paths must be absolute, ~ expands, and malformed file:// URLs throw INVALID_ARGUMENT', () => {
  assert.throws(() => resolveUserPath('rel/x'), (e) => e instanceof ToolError && e.code === 'INVALID_ARGUMENT');
  assert.match(resolveUserPath('~/Movies/A.fcpbundle'), /^\/.+\/Movies\/A\.fcpbundle$/);
  assert.equal(resolveUserPath('file:///tmp/My%20Lib.fcpbundle/'), '/tmp/My Lib.fcpbundle');

  for (const bad of ['file://%ZZ', 'file://[invalid', 'file:///tmp/%E0%A4%A', 'file://remote.example/tmp/A.fcpbundle']) {
    assert.throws(
      () => resolveUserPath(bad, 'library'),
      (e) => e instanceof ToolError && e.code === 'INVALID_ARGUMENT',
      `expected INVALID_ARGUMENT for ${bad}`,
    );
  }
});

test('cache: deterministic libraryFingerprint and bounded LRU eviction', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-cache-test-'));
  try {
    const lib = path.join(dir, 'Lib.fcpbundle');
    await mkdir(path.join(lib, 'Zebra'), { recursive: true });
    await mkdir(path.join(lib, 'Alpha'), { recursive: true });
    await writeFile(path.join(lib, 'CurrentVersion.flexolibrary'), 'v1');
    await writeFile(path.join(lib, 'Zebra', 'CurrentVersion.fcpevent'), 'z');
    await writeFile(path.join(lib, 'Alpha', 'CurrentVersion.fcpevent'), 'a');

    const fp = await libraryFingerprint(lib);
    assert.ok(fp);
    assert.ok(fp.indexOf('Alpha/CurrentVersion.fcpevent') < fp.indexOf('Zebra/CurrentVersion.fcpevent'), 'event dirs must be sorted');

    const cache = new LibraryCache(2);
    cache.set('k1|/a', 'fp1', 'v1');
    cache.set('k2|/b', 'fp2', 'v2');
    // Touch k1 so k2 becomes least-recently-used
    assert.deepEqual(cache.peek('k1|/a', 'fp1'), { hit: true, value: 'v1' });
    cache.set('k3|/c', 'fp3', 'v3');
    assert.equal(cache.size, 2);
    assert.equal(cache.peek('k2|/b', 'fp2').hit, false, 'LRU entry k2 should be evicted');
    assert.equal(cache.peek('k1|/a', 'fp1').hit, true, 'MRU entry k1 should remain');
    assert.equal(cache.peek('k3|/c', 'fp3').hit, true);

    cache.refreshFingerprint('/a', 'fp1', 'fp1-new');
    assert.equal(cache.peek('k1|/a', 'fp1-new').hit, true);
    assert.throws(() => new LibraryCache(0), RangeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fcpstate: lsof unescaping, symlink canonicalization, and open-library parsing', async () => {
  assert.equal(unescapeLsof('Final\\x20Cut\\x20Pro'), 'Final Cut Pro');
  assert.equal(unescapeLsof('My\\x20Lib\\x20\\xe4\\xb8\\xad.fcpbundle'), 'My Lib 中.fcpbundle');
  assert.equal(unescapeLsof('plain'), 'plain');

  // Simulate macOS /tmp -> /private/tmp symlink + APFS case folding + \x20 command escape
  const mapMac = (p) => (p.startsWith('/tmp/') ? `/private${p}` : p);
  const stdout = [
    'p1234',
    'cFinal\\x20Cut\\x20Pro',
    'n/private/tmp/My\\x20Edit.fcpbundle/.lock',
    'p5678',
    'cfcptool',
    'n/private/tmp/Other.fcpbundle/.lock',
  ].join('\n');

  const holders = parseLockHoldersOutput(stdout, ['/tmp/my edit.fcpbundle', '/tmp/Other.fcpbundle', '/tmp/Idle.fcpbundle'], {
    canonicalize: mapMac,
    caseInsensitive: true,
  });
  assert.deepEqual(holders.get('/tmp/my edit.fcpbundle'), [{ pid: 1234, command: 'Final Cut Pro' }]);
  assert.deepEqual(holders.get('/tmp/Other.fcpbundle'), [{ pid: 5678, command: 'fcptool' }]);
  assert.deepEqual(holders.get('/tmp/Idle.fcpbundle'), []);

  // Real filesystem symlink canonicalization test
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-fcpstate-'));
  try {
    const realDir = path.join(dir, 'real');
    const linkDir = path.join(dir, 'link');
    const realLib = path.join(realDir, 'Project.fcpbundle');
    await mkdir(realLib, { recursive: true });
    await writeFile(path.join(realLib, '.lock'), '');
    await symlink(realDir, linkDir);

    const linkLib = path.join(linkDir, 'Project.fcpbundle');
    const realLock = canonicalizePath(path.join(realLib, '.lock'));
    const h = parseLockHoldersOutput(`p99\ncFinal\\x20Cut\\x20Pro\nn${realLock}\n`, [linkLib]);
    assert.deepEqual(h.get(linkLib), [{ pid: 99, command: 'Final Cut Pro' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // openLibraries parser handles escaped spaces and ignores non-lock entries
  const openOut = [
    'p1234',
    'n/Users/me/Movies/Client\\x20Cut.fcpbundle/.lock',
    'n/Users/me/Movies/Client\\x20Cut.fcpbundle/CurrentVersion.flexolibrary',
    'n/Users/me/Movies/Second.fcpbundle/.lock',
    'n/Users/me/Movies/Client\\x20Cut.fcpbundle/.lock',
  ].join('\n');
  assert.deepEqual(parseOpenLibrariesOutput(openOut), [
    '/Users/me/Movies/Client Cut.fcpbundle',
    '/Users/me/Movies/Second.fcpbundle',
  ]);
});

test('tryParseJson tolerates prefix/suffix framework logs containing braces', () => {
  assert.deepEqual(tryParseJson('{"ok":true}'), { ok: true });
  assert.deepEqual(tryParseJson('  [\n  1, 2\n]  '), [1, 2]);
  assert.deepEqual(
    tryParseJson('2026-12-02 fcptool[10] {CoreMedia} Initializing pipeline...\n{"events":[{"name":"E1"}]}\n'),
    { events: [{ name: 'E1' }] },
  );
  assert.deepEqual(
    tryParseJson('2026-12-02 fcptool[10] debug {}\n{"events":[{"name":"Real"}]}\nDone flushing.\n'),
    { events: [{ name: 'Real' }] },
  );
  assert.deepEqual(
    tryParseJson('{"text":"brace } inside string {"}\ntrailing log line'),
    { text: 'brace } inside string {' },
  );
  assert.equal(tryParseJson('plain text output'), undefined);
  assert.equal(tryParseJson('{"broken": '), undefined);
});

test('locateFcptool honors FCP_APP_PATH for wrapper scripts and resolves symlinks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-locate-'));
  const prevTool = process.env.FCPTOOL_PATH;
  const prevApp = process.env.FCP_APP_PATH;
  try {
    const mockApp = path.join(dir, 'Mock FCP.app');
    const appBinDir = path.join(mockApp, 'Contents', 'MacOS');
    await mkdir(appBinDir, { recursive: true });
    const appBin = path.join(appBinDir, 'fcptool');
    await writeFile(appBin, '#!/bin/sh\n');
    const symBin = path.join(dir, 'fcptool-link');
    await symlink(appBin, symBin);

    // Case 1: wrapper script + explicit FCP_APP_PATH
    process.env.FCPTOOL_PATH = MOCK_BIN;
    process.env.FCP_APP_PATH = mockApp;
    const loc1 = await locateFcptool();
    assert.equal(loc1.bin, MOCK_BIN);
    assert.equal(loc1.app, mockApp);

    // Case 2: symlink to .app/Contents/MacOS/fcptool WITHOUT FCP_APP_PATH
    delete process.env.FCP_APP_PATH;
    process.env.FCPTOOL_PATH = symBin;
    const loc2 = await locateFcptool();
    assert.equal(loc2.bin, symBin);
    assert.equal(loc2.app, canonicalizePath(mockApp));
  } finally {
    if (prevTool === undefined) delete process.env.FCPTOOL_PATH;
    else process.env.FCPTOOL_PATH = prevTool;
    if (prevApp === undefined) delete process.env.FCP_APP_PATH;
    else process.env.FCP_APP_PATH = prevApp;
    await rm(dir, { recursive: true, force: true });
  }
});

test('FCPXML time values and local inspection', async () => {
  assert.equal(fcpTime('300/30s'), 10);
  assert.equal(fcpTime('1001/30000s'), 1001 / 30000);
  assert.equal(fcpTime('0s'), 0);
  assert.equal(fcpTime('bad'), undefined);
  assert.equal(formatTimecode(61.5, 30), '00:01:01:15');

  const inspected = await inspectFcpxml(FIXTURE, 'timeline');
  assert.equal(inspected.version, '1.15');
  const proj = inspected.libraries[0].events[0].projects[0];
  assert.equal(proj.name, 'Agent Cut');
  assert.equal(proj.duration, 10);
  assert.equal(proj.spine.length, 2);
  assert.equal(proj.spine[0].connected[0].text, 'Hello from MCP');
});

test('fcpstate: lockHolders passes +c 0 and openLibraries salvages stdout on non-zero lsof exit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-lsof-shim-'));
  const prevPath = process.env.PATH;
  try {
    const binDir = path.join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const lib = path.join(dir, 'My Cut.fcpbundle');
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, '.lock'), '');
    const realLock = canonicalizePath(path.join(lib, '.lock'));
    const argsLog = path.join(dir, 'lsof-args.txt');

    const fakeLsof = path.join(binDir, 'lsof');
    await writeFile(
      fakeLsof,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('p4242\\ncFinal\\\\x20Cut\\\\x20Pro\\nn' + ${JSON.stringify(realLock.replace(/ /g, '\\x20'))} + '\\n');
process.exit(1);
`,
    );
    await chmod(fakeLsof, 0o755);

    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    const holders = await lockHolders([lib]);
    assert.deepEqual(holders.get(lib), [{ pid: 4242, command: 'Final Cut Pro' }]);

    const open = await openLibraries(4242);
    assert.deepEqual(open, [canonicalizePath(lib)]);

    const { readFile } = await import('node:fs/promises');
    const invocations = (await readFile(argsLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(invocations[0][0], '+c');
    assert.equal(invocations[0][1], '0');
    assert.equal(invocations[1][0], '+c');
    assert.equal(invocations[1][1], '0');
  } finally {
    process.env.PATH = prevPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test('fastValidate parses xmllint line/element errors across libxml2 output formats', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fcptool-xmllint-shim-'));
  const prevPath = process.env.PATH;
  try {
    const binDir = path.join(dir, 'bin');
    const mockApp = path.join(dir, 'Mock.app');
    const dtdDir = path.join(mockApp, 'Contents', 'Frameworks', 'Interchange.framework', 'Versions', 'A', 'Resources');
    await mkdir(binDir, { recursive: true });
    await mkdir(dtdDir, { recursive: true });
    await writeFile(path.join(dtdDir, 'FCPXMLv1_15.dtd'), '<!ELEMENT fcpxml EMPTY>\n');
    const doc = path.join(dir, 'bad.fcpxml');
    await writeFile(doc, '<?xml version="1.0"?>\n<fcpxml version="1.15"><bogus/></fcpxml>\n');

    const fakeXmllint = path.join(binDir, 'xmllint');
    await writeFile(
      fakeXmllint,
      `#!/usr/bin/env node
process.stderr.write('/tmp/bad.fcpxml:4: element bogus: validity error : No declaration for element bogus\\n');
process.stderr.write('/tmp/bad.fcpxml:7:12: parser error: Premature end of data\\n');
process.stderr.write('Document /tmp/bad.fcpxml does not validate against file:///dtd\\n');
process.exit(3);
`,
    );
    await chmod(fakeXmllint, 0o755);

    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    const res = await fastValidate(mockApp, doc);
    assert.ok(res);
    assert.equal(res.valid, false);
    assert.equal(res.engine, 'xmllint');
    assert.deepEqual(res.errors, [
      { line: 4, element: 'bogus', message: 'No declaration for element bogus' },
      { line: 7, message: 'Premature end of data' },
    ]);
  } finally {
    process.env.PATH = prevPath;
    await rm(dir, { recursive: true, force: true });
  }
});
