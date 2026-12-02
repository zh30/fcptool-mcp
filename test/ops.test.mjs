// Comprehensive regression tests for ops.ts + fcptool.ts using the deterministic mock fcptool harness.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ops from '../dist/ops.js';
import { ToolError } from '../dist/errors.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const MOCK_BIN = path.join(here, 'fixtures/mock-fcptool.mjs');
const FIXTURE_XML = path.join(here, 'fixtures/agent-cut.fcpxml');
const FIXTURE_DTD = path.join(here, 'fixtures/FCPXMLv1_15.dtd');

let dir;
let mockApp;
let logFile;
let scenarioFile;
let savedEnv;

async function readLog() {
  if (!existsSync(logFile)) return [];
  const raw = await readFile(logFile, 'utf8');
  return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function resetLog() {
  await writeFile(logFile, '');
}

async function setScenario(obj) {
  await writeFile(scenarioFile, JSON.stringify(obj, null, 2));
  // Remove any leftover per-rule count files
  for (let i = 0; i < 10; i++) {
    await rm(`${scenarioFile}.rule-${i}.count`, { force: true });
  }
}

async function markLibraryNeedsUpgrade(lib) {
  const sf = path.join(lib, '.mock-state.json');
  const st = JSON.parse(await readFile(sf, 'utf8'));
  st.catalogVersion = 1100;
  st.openability = 'needsUpgrade';
  await writeFile(sf, JSON.stringify(st, null, 2));
}

before(async () => {
  savedEnv = {
    FCPTOOL_PATH: process.env.FCPTOOL_PATH,
    FCP_APP_PATH: process.env.FCP_APP_PATH,
    MOCK_FCPTOOL_LOG: process.env.MOCK_FCPTOOL_LOG,
    MOCK_FCPTOOL_SCENARIO: process.env.MOCK_FCPTOOL_SCENARIO,
    FCPTOOL_MCP_LOCK_RETRY_MS: process.env.FCPTOOL_MCP_LOCK_RETRY_MS,
  };
  dir = await mkdtemp(path.join(tmpdir(), 'fcptool-ops-test-'));
  mockApp = path.join(dir, 'MockFinalCutPro.app');
  const dtdDir = path.join(mockApp, 'Contents', 'Frameworks', 'Interchange.framework', 'Versions', 'A', 'Resources');
  await mkdir(dtdDir, { recursive: true });
  await copyFile(FIXTURE_DTD, path.join(dtdDir, 'FCPXMLv1_15.dtd'));

  logFile = path.join(dir, 'calls.jsonl');
  scenarioFile = path.join(dir, 'scenario.json');

  process.env.FCPTOOL_PATH = MOCK_BIN;
  process.env.FCP_APP_PATH = mockApp;
  process.env.MOCK_FCPTOOL_LOG = logFile;
  process.env.MOCK_FCPTOOL_SCENARIO = scenarioFile;
  process.env.FCPTOOL_MCP_LOCK_RETRY_MS = '15';
});

beforeEach(async () => {
  ops.clearLibraryCache();
  await resetLog();
  await setScenario({});
});

after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('libraryInspect: event list mtime touch does not self-invalidate settings/info cache', async () => {
  const lib = path.join(dir, 'CacheSelfInv.fcpbundle');
  await ops.libraryCreate(lib, { events: ['Dailies'] });
  await resetLog();

  const first = await ops.libraryInspect(lib);
  assert.equal(first.info.openability, 'compatible');
  assert.equal(first.settings.colorProcessingMode, 'standardGamutSDR');
  assert.ok(first.events.some((e) => e.name === 'Dailies'));
  const calls1 = await readLog();
  assert.equal(calls1.length, 3, 'first inspect should run info + settings + event list');

  await resetLog();
  const second = await ops.libraryInspect(lib);
  assert.deepEqual([...second.cached].sort(), ['events', 'info', 'settings']);
  const calls2 = await readLog();
  assert.equal(calls2.length, 0, 'second inspect must hit cache for all 3 parts despite event list touching mtimes');
});

test('autoUpgrade: true on read tools (libraryInspect, librarySettings, xmlExport) is non-killable and invalidates cache', async () => {
  // 1) libraryInspect with autoUpgrade: true
  const lib1 = path.join(dir, 'UpgradeInspect.fcpbundle');
  await ops.libraryCreate(lib1);
  await markLibraryNeedsUpgrade(lib1);

  // Prime info cache with old catalogVersion=1100
  const oldInfo = await ops.libraryInspect(lib1, ['info']);
  assert.equal(oldInfo.info.catalog.catalogVersion, 1100);
  assert.equal(oldInfo.info.openability, 'needsUpgrade');

  // Without autoUpgrade, settings fails with NEEDS_UPGRADE
  await assert.rejects(
    () => ops.libraryInspect(lib1, ['settings']),
    (e) => e instanceof ToolError && e.code === 'NEEDS_UPGRADE',
  );

  // With autoUpgrade: true and a client abort mid-call, it must NOT kill the upgrade and MUST invalidate cached info
  await setScenario({ delayMs: 120 });
  const ac1 = new AbortController();
  setTimeout(() => ac1.abort(), 30);
  const upgraded1 = await ops.libraryInspect(lib1, ['settings'], { autoUpgrade: true }, { signal: ac1.signal });
  assert.equal(upgraded1.settings.colorProcessingMode, 'standardGamutSDR');

  await setScenario({});
  const freshInfo1 = await ops.libraryInspect(lib1, ['info']);
  assert.equal(freshInfo1.cached, undefined, 'info cache must have been invalidated by autoUpgrade');
  assert.equal(freshInfo1.info.catalog.catalogVersion, 1220);
  assert.equal(freshInfo1.info.openability, 'compatible');

  // 2) librarySettings (read-only args + autoUpgrade: true)
  const lib2 = path.join(dir, 'UpgradeSettings.fcpbundle');
  await ops.libraryCreate(lib2);
  await markLibraryNeedsUpgrade(lib2);
  const oldInfo2 = await ops.libraryInspect(lib2, ['info']);
  assert.equal(oldInfo2.info.catalog.catalogVersion, 1100);

  await setScenario({ delayMs: 120 });
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 30);
  const readUpgraded = await ops.librarySettings(lib2, {}, { autoUpgrade: true }, { signal: ac2.signal });
  assert.equal(readUpgraded.colorProcessingMode, 'standardGamutSDR');

  await setScenario({});
  const freshInfo2 = await ops.libraryInspect(lib2, ['info']);
  assert.equal(freshInfo2.cached, undefined, 'librarySettings autoUpgrade must invalidate cache');
  assert.equal(freshInfo2.info.catalog.catalogVersion, 1220);

  // 3) xmlExport with autoUpgrade: true
  const lib3 = path.join(dir, 'UpgradeExport.fcpbundle');
  await ops.libraryCreate(lib3);
  await markLibraryNeedsUpgrade(lib3);
  const oldInfo3 = await ops.libraryInspect(lib3, ['info']);
  assert.equal(oldInfo3.info.catalog.catalogVersion, 1100);

  await setScenario({ delayMs: 120 });
  const ac3 = new AbortController();
  setTimeout(() => ac3.abort(), 30);
  const exp = await ops.xmlExport({ library: lib3, autoUpgrade: true, inspect: 'none' }, { signal: ac3.signal });
  assert.ok(existsSync(exp.output));

  await setScenario({});
  const freshInfo3 = await ops.libraryInspect(lib3, ['info']);
  assert.equal(freshInfo3.cached, undefined, 'xmlExport autoUpgrade must invalidate cache');
  assert.equal(freshInfo3.info.catalog.catalogVersion, 1220);
});

test('multi-step writes: transient lock retries only the failed step; partial failure invalidates cache and reports progress', async () => {
  // 1) libraryCreate: transient LIBRARY_LOCKED on second event retries ONLY second event, NOT library new or first event
  const libA = path.join(dir, 'MultiCreateRetry.fcpbundle');
  await setScenario({
    rules: [
      { match: ['event', 'new', '--name', 'E2'], times: 1, exitCode: 1, stderr: `Error: Library permissions error: ${libA}\n` },
    ],
  });
  await resetLog();
  const created = await ops.libraryCreate(libA, { events: ['E1', 'E2'], settings: { backupPolicy: 'none' } });
  assert.deepEqual(created.eventsCreated, ['E1', 'E2']);
  const logA = await readLog();
  assert.equal(logA.filter((c) => c.argv.includes('library') && c.argv.includes('new')).length, 1, 'library new must not be retried');
  assert.equal(logA.filter((c) => c.argv.includes('E1')).length, 1, 'E1 must not be retried');
  assert.equal(logA.filter((c) => c.argv.includes('E2')).length, 2, 'only E2 should be retried once');

  // 2) libraryCreate: permanent failure on E2 surfaces partialProgress
  const libB = path.join(dir, 'MultiCreateFail.fcpbundle');
  await setScenario({
    rules: [
      { match: ['event', 'new', '--name', 'E2'], exitCode: 1, stderr: 'Error: simulated failure on E2\n' },
    ],
  });
  await assert.rejects(
    () => ops.libraryCreate(libB, { events: ['E1', 'E2'], settings: { backupPolicy: 'none' } }),
    (e) => {
      assert.ok(e instanceof ToolError);
      assert.equal(e.details?.partialProgress?.libraryCreated, true);
      assert.deepEqual(e.details?.partialProgress?.eventsCreated, ['E1']);
      assert.equal(e.details?.partialProgress?.failedStep, 'event_create:E2');
      assert.deepEqual(e.details?.partialProgress?.remainingEvents, ['E2']);
      return true;
    },
  );

  // 3) eventCreate: partial failure invalidates cache in finally and surfaces partialProgress
  await setScenario({});
  const libC = path.join(dir, 'EventCreatePartial.fcpbundle');
  await ops.libraryCreate(libC);
  const beforeEv = await ops.eventList(libC);
  assert.equal(beforeEv.events.some((e) => e.name === 'Good1'), false);

  await setScenario({
    rules: [{ match: ['event', 'new', '--name', 'Bad2'], exitCode: 1, stderr: 'Error: boom on Bad2\n' }],
  });
  await assert.rejects(
    () => ops.eventCreate(libC, ['Good1', 'Bad2', 'After3']),
    (e) => {
      assert.ok(e instanceof ToolError);
      assert.deepEqual(e.details?.partialProgress?.created, ['Good1']);
      assert.equal(e.details?.partialProgress?.failedEvent, 'Bad2');
      assert.deepEqual(e.details?.partialProgress?.remaining, ['Bad2', 'After3']);
      return true;
    },
  );
  await setScenario({});
  const afterEv = await ops.eventList(libC);
  assert.equal(afterEv.cached, undefined, 'cache must be invalidated on partial failure');
  assert.ok(afterEv.events.some((e) => e.name === 'Good1'), 'Good1 must be visible immediately after partial failure');

  // 4) eventCopy: partial failure invalidates destination cache and surfaces partialProgress
  const dst = path.join(dir, 'EventCopyDst.fcpbundle');
  await ops.libraryCreate(dst);
  await ops.eventList(dst); // prime destination cache
  await assert.rejects(
    () => ops.eventCopy(libC, dst, ['Good1', 'MissingEvent']),
    (e) => {
      assert.ok(e instanceof ToolError);
      assert.equal(e.code, 'NOT_FOUND');
      assert.deepEqual(e.details?.partialProgress?.copied, ['Good1']);
      assert.equal(e.details?.partialProgress?.failedEvent, 'MissingEvent');
      assert.deepEqual(e.details?.partialProgress?.remaining, ['MissingEvent']);
      return true;
    },
  );
  const afterDst = await ops.eventList(dst);
  assert.equal(afterDst.cached, undefined, 'destination cache must be invalidated on partial failure');
  assert.ok(afterDst.events.some((e) => e.name === 'Good1'));
});

test('concurrent default xmlExport calls never collide on output filename', async () => {
  const lib = path.join(dir, 'ConcurrentExport.fcpbundle');
  await ops.libraryCreate(lib);
  const exports = await Promise.all(
    Array.from({ length: 5 }, () => ops.xmlExport({ library: lib, inspect: 'none' })),
  );
  const outputs = exports.map((e) => e.output);
  assert.equal(new Set(outputs).size, 5, 'all 5 export filenames must be unique');
  for (const f of outputs) {
    assert.ok(existsSync(f));
    await rm(f, { force: true });
  }
});

test('AbortSignal: pre-aborted short-circuits without spawning; killable read cancels mid-flight', async () => {
  const lib = path.join(dir, 'AbortTest.fcpbundle');
  await ops.libraryCreate(lib);
  await resetLog();

  // Pre-aborted signal must NOT spawn fcptool at all
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    () => ops.eventList(lib, { fresh: true }, { signal: pre.signal }),
    (e) => e instanceof ToolError && e.code === 'CANCELLED',
  );
  assert.equal((await readLog()).length, 0, 'pre-aborted request must not spawn fcptool');

  // Mid-flight cancel on killable read terminates mock process
  await setScenario({ delayMs: 400 });
  const mid = new AbortController();
  setTimeout(() => mid.abort(), 50);
  await assert.rejects(
    () => ops.eventList(lib, { fresh: true }, { signal: mid.signal }),
    (e) => e instanceof ToolError && e.code === 'CANCELLED',
  );
  const log = await readLog();
  assert.ok(log.some((entry) => entry.killedBy === 'SIGTERM'), 'killable read should be SIGTERMed on abort');
});

test('stdout framework noise with braces is handled cleanly by runFcptool', async () => {
  const lib = path.join(dir, 'NoisyStdout.fcpbundle');
  await ops.libraryCreate(lib);
  await setScenario({
    stdoutPrefix: '2026-12-02 fcptool[42] {Flexo} loading metadata {}\n',
    stdoutSuffix: '\n2026-12-02 fcptool[42] done',
  });
  const res = await ops.libraryInspect(lib, ['info'], { fresh: true });
  assert.equal(res.info.openability, 'compatible');
});

test('xmlImport forwards ctx to xmlValidate, enforces .fcpbundle on newLibrary, and classifies conflictResolution cancel', async () => {
  // Missing .fcpbundle suffix on newLibrary -> fast INVALID_ARGUMENT
  await resetLog();
  await assert.rejects(
    () => ops.xmlImport({ path: FIXTURE_XML, newLibrary: path.join(dir, 'NotABundle') }),
    (e) => e instanceof ToolError && e.code === 'INVALID_ARGUMENT',
  );
  assert.equal((await readLog()).length, 0);

  // Pre-aborted ctx is forwarded to xmlValidate before import
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    () => ops.xmlImport({ path: FIXTURE_XML, newLibrary: path.join(dir, 'AbortedImport.fcpbundle') }, { signal: pre.signal }),
    (e) => e instanceof ToolError && e.code === 'CANCELLED',
  );
  assert.equal((await readLog()).length, 0);

  // Conflict resolution: cancel -> CONFLICT, keep-both -> adds copy, replace -> succeeds
  const lib = path.join(dir, 'ImportConflict.fcpbundle');
  const imp1 = await ops.xmlImport({ path: FIXTURE_XML, newLibrary: lib });
  assert.equal(imp1.created, true);

  await assert.rejects(
    () => ops.xmlImport({ path: FIXTURE_XML, into: lib, conflictResolution: 'cancel' }),
    (e) => e instanceof ToolError && e.code === 'CONFLICT' && /replace/.test(e.hint ?? ''),
  );

  const keepBoth = await ops.xmlImport({ path: FIXTURE_XML, into: lib, conflictResolution: 'keep-both' });
  assert.equal(keepBoth.conflictResolution, 'keep-both');
  const evAfterKeep = await ops.eventList(lib);
  assert.ok(evAfterKeep.events.some((e) => e.name === 'MCP Test 1'));

  const replaced = await ops.xmlImport({ path: FIXTURE_XML, into: lib, conflictResolution: 'replace' });
  assert.equal(replaced.conflictResolution, 'replace');
});

test('missing library paths fast-fail with NOT_FOUND without spawning fcptool', async () => {
  const nope = path.join(dir, 'DoesNotExist.fcpbundle');
  const real = path.join(dir, 'ExistsForCopy.fcpbundle');
  await ops.libraryCreate(real);
  await resetLog();

  await assert.rejects(() => ops.librarySettings(nope), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');
  await assert.rejects(() => ops.libraryUpgrade(nope), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');
  await assert.rejects(() => ops.eventCreate(nope, ['E1']), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');
  await assert.rejects(() => ops.eventCopy(nope, real, ['E1']), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');
  await assert.rejects(() => ops.eventCopy(real, nope, ['E1']), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');
  await assert.rejects(() => ops.xmlExport({ library: nope }), (e) => e instanceof ToolError && e.code === 'NOT_FOUND');

  assert.equal((await readLog()).length, 0, 'all missing-path calls must fast-fail before spawning fcptool');
});

test('batch: flat library_settings fields, backwards-compatible set, and strict per-op schema validation', async () => {
  const lib = path.join(dir, 'BatchSettings.fcpbundle');
  await ops.libraryCreate(lib);

  const res = await ops.batch([
    // Flat setting fields (matches fcp_library_settings)
    { id: 'flat', op: 'library_settings', args: { path: lib, colorProcessingMode: 'wide-gamut-hdr' } },
    // Legacy nested `set` field (backwards compatible)
    { id: 'nested', op: 'library_settings', args: { path: lib, set: { backupPolicy: 'none' } } },
    // Read after both writes
    { id: 'read', op: 'library_inspect', args: { path: lib, include: ['settings'] } },
    // Typo field must be rejected as INVALID_ARGUMENT instead of silently doing a read-only no-op
    { id: 'typo', op: 'library_settings', args: { path: lib, colorMode: 'standard-gamut-sdr' } },
    // Missing required `names` on event_create must return INVALID_ARGUMENT (not TypeError/FCPTOOL_ERROR)
    { id: 'missing-names', op: 'event_create', args: { path: lib } },
    // Invalid enum value must return INVALID_ARGUMENT
    { id: 'bad-enum', op: 'library_settings', args: { path: lib, colorProcessingMode: 'invalid-mode' } },
  ]);

  assert.equal(res.ok, false);
  const byId = Object.fromEntries(res.results.map((r) => [r.id, r]));

  assert.equal(byId.flat.ok, true, JSON.stringify(byId.flat));
  assert.equal(byId.flat.result.changes[0].to, 'wideGamutHDR');

  assert.equal(byId.nested.ok, true, JSON.stringify(byId.nested));
  assert.equal(byId.nested.result.changes[0].to, 'noBackups');

  assert.equal(byId.read.ok, true);
  assert.equal(byId.read.result.settings.colorProcessingMode, 'wideGamutHDR');
  assert.equal(byId.read.result.settings.backupPolicy.policy, 'noBackups');

  assert.equal(byId.typo.ok, false);
  assert.equal(byId.typo.error.code, 'INVALID_ARGUMENT');

  assert.equal(byId['missing-names'].ok, false);
  assert.equal(byId['missing-names'].error.code, 'INVALID_ARGUMENT');
  assert.ok(Array.isArray(byId['missing-names'].error.details?.issues));

  assert.equal(byId['bad-enum'].ok, false);
  assert.equal(byId['bad-enum'].error.code, 'INVALID_ARGUMENT');
});

test('batch: stopOnError skips dependent ops after a failure', async () => {
  const lib = path.join(dir, 'BatchStop.fcpbundle');
  const res = await ops.batch(
    [
      { id: 'bad', op: 'event_create', args: { path: lib } },
      { id: 'after', op: 'library_create', args: { path: lib } },
    ],
    { stopOnError: true },
  );
  assert.equal(res.ok, false);
  assert.equal(res.results[0].error.code, 'INVALID_ARGUMENT');
  assert.equal(res.results[1].skipped, true);
  assert.equal(existsSync(lib), false);
});

test('concurrent libraryInspect(info) and librarySettings write do not race on cache', async () => {
  const lib = path.join(dir, 'InfoWriteRace.fcpbundle');
  await ops.libraryCreate(lib);
  await setScenario({ delayMs: 40 });

  // Run info inspect and settings write concurrently; per-library lock serializes them cleanly
  const [inspectRes, writeRes] = await Promise.all([
    ops.libraryInspect(lib, ['info'], { fresh: true }),
    ops.librarySettings(lib, { colorProcessingMode: 'wide-gamut-hdr' }),
  ]);
  assert.equal(inspectRes.info.openability, 'compatible');
  assert.equal(writeRes.changes[0].to, 'wideGamutHDR');

  // After write finishes, cache for this library must be invalidated (not stale info cached under post-write fp)
  await setScenario({});
  const post = await ops.libraryInspect(lib, ['info']);
  assert.equal(post.cached, undefined, 'cache must not serve pre-write info after write completed');
});
