#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import path from 'node:path';

const rawArgv = process.argv.slice(2);
const startedAt = Date.now();
const logPath = process.env.MOCK_FCPTOOL_LOG;
const scenarioPath = process.env.MOCK_FCPTOOL_SCENARIO;

function readScenario() {
  if (!scenarioPath || !existsSync(scenarioPath)) return {};
  try {
    return JSON.parse(readFileSync(scenarioPath, 'utf8'));
  } catch {
    return {};
  }
}

const scenario = readScenario();

function logCall(extra = {}) {
  if (!logPath) return;
  try {
    appendFileSync(
      logPath,
      JSON.stringify({ argv: rawArgv, pid: process.pid, startedAt, finishedAt: Date.now(), ...extra }) + '\n',
    );
  } catch {
    /* ignore log write failure */
  }
}

let killedBy;
process.on('SIGTERM', () => {
  killedBy = 'SIGTERM';
  logCall({ killedBy });
  process.exit(143);
});

function matchRule() {
  const rules = Array.isArray(scenario.rules) ? scenario.rules : [];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const patterns = Array.isArray(r.match) ? r.match : [];
    const ok = patterns.every((p) => rawArgv.includes(p));
    if (!ok) continue;
    if (typeof r.times === 'number') {
      const counterFile = `${scenarioPath}.rule-${i}.count`;
      let used = 0;
      if (existsSync(counterFile)) {
        used = readFileSync(counterFile, 'utf8').split('\n').filter(Boolean).length;
      }
      if (used >= r.times) continue;
      appendFileSync(counterFile, '1\n');
    }
    return r;
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitJson(obj) {
  const prefix = scenario.stdoutPrefix ?? '';
  const suffix = scenario.stdoutSuffix ?? '';
  process.stdout.write(`${prefix}${JSON.stringify(obj)}${suffix}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`Error: ${message}\n`);
  logCall({ exitCode: code, error: message });
  process.exit(code);
}

const flags = new Set();
const kv = {};
const pos = [];
const VALUE_FLAGS = new Set([
  '--name',
  '--from',
  '--to',
  '--into',
  '--new',
  '--output',
  '--dtd-version',
  '--metadata-view',
  '--conflict-resolution',
  '--color-processing-mode',
  '--media-location',
  '--cache-location',
  '--motion-content-location',
  '--backup-policy',
  '--without-media',
  '--include-original-media',
  '--include-optimized-media',
  '--include-proxy-media',
  '--copy-external-media',
]);

for (let i = 0; i < rawArgv.length; i++) {
  const a = rawArgv[i];
  if (VALUE_FLAGS.has(a)) {
    kv[a] = rawArgv[++i];
  } else if (a.startsWith('-')) {
    flags.add(a);
  } else {
    pos.push(a);
  }
}

const isVerbose = flags.has('--verbose') || flags.has('-v');
const autoUpgrade = flags.has('--update') || flags.has('-u');

function stateFile(lib) {
  return path.join(lib, '.mock-state.json');
}

function defaultState(lib) {
  return {
    catalogVersion: 1220,
    catalogVersionBase: 730,
    openability: 'compatible',
    created: new Date().toISOString(),
    modified: new Date().toISOString(),
    settings: {
      colorProcessingMode: 'standardGamutSDR',
      mediaLocation: { policy: 'inLibrary' },
      cacheLocation: { policy: 'inLibrary' },
      motionContentLocation: { policy: 'inLibrary' },
      backupPolicy: { policy: 'finalCutBackupsFolder' },
    },
    events: [
      {
        name: '12-02-26',
        modified: new Date().toISOString(),
        clipCount: 0,
        timelineCount: 0,
        stillsCount: 0,
        audioCount: 0,
      },
    ],
    xml: undefined,
  };
}

function touchFile(filePath, bumpMs = 20) {
  if (!existsSync(filePath)) writeFileSync(filePath, '');
  const s = statSync(filePath);
  const nextSec = Math.max(Date.now(), s.mtimeMs + bumpMs) / 1000;
  utimesSync(filePath, nextSec, nextSec);
}

function createLibraryFiles(lib, state) {
  mkdirSync(lib, { recursive: true });
  writeFileSync(path.join(lib, 'CurrentVersion.flexolibrary'), `catalog=${state.catalogVersion}\n`);
  writeFileSync(path.join(lib, 'Settings.plist'), JSON.stringify(state.settings));
  writeFileSync(path.join(lib, 'CurrentVersion.plist'), 'plist\n');
  writeFileSync(path.join(lib, '.lock'), '');
  for (const ev of state.events) {
    const evDir = path.join(lib, ev.name);
    mkdirSync(evDir, { recursive: true });
    writeFileSync(path.join(evDir, 'CurrentVersion.fcpevent'), `event=${ev.name}\n`);
  }
  writeFileSync(stateFile(lib), JSON.stringify(state, null, 2));
}

function loadLibrary(lib, { requiresCatalog = true } = {}) {
  if (!existsSync(lib)) {
    fail(
      `The document is not a FCP library: ${lib}\nFailed with NSCocoaErrorDomain Code=260 "The file couldn’t be opened because there is no such file."`,
    );
  }
  if (!existsSync(stateFile(lib))) {
    fail(`The document is not a FCP library: ${lib}`);
  }
  const state = JSON.parse(readFileSync(stateFile(lib), 'utf8'));
  if (requiresCatalog && state.openability === 'needsUpgrade') {
    if (!autoUpgrade) {
      fail(`Library catalog version ${state.catalogVersion} requires an update before opening: ${lib}`);
    }
    state.catalogVersion = 1220;
    state.openability = 'compatible';
    state.modified = new Date().toISOString();
    writeFileSync(path.join(lib, 'CurrentVersion.flexolibrary'), `catalog=1220\n`);
    touchFile(path.join(lib, 'CurrentVersion.flexolibrary'), 25);
    writeFileSync(stateFile(lib), JSON.stringify(state, null, 2));
  }
  return state;
}

function saveLibrary(lib, state) {
  state.modified = new Date().toISOString();
  writeFileSync(stateFile(lib), JSON.stringify(state, null, 2));
}

function withBusyLock(libs, fn) {
  if (!scenario.concurrentLockError) return fn();
  const acquired = [];
  try {
    for (const lib of libs) {
      if (!existsSync(lib)) continue;
      const busyDir = path.join(lib, '.mock-busy');
      try {
        mkdirSync(busyDir);
        acquired.push(busyDir);
      } catch {
        fail(`Library permissions error: ${lib}`);
      }
    }
    return fn();
  } finally {
    for (const d of acquired) rmSync(d, { recursive: true, force: true });
  }
}

const COLOR_MAP = {
  'standard-gamut-sdr': 'standardGamutSDR',
  'wide-gamut-hdr': 'wideGamutHDR',
  'legacy-wide-gamut': 'legacyWideGamut',
};

function mapLocation(v) {
  if (v === 'project') return { policy: 'inLibrary' };
  if (v === 'templates') return { policy: 'motionTemplatesFolder' };
  if (v === 'none') return { policy: 'noBackups' };
  if (v === 'default') return { policy: 'finalCutBackupsFolder' };
  return { policy: 'external', path: v };
}

function extractEventsFromXml(xml) {
  const events = [];
  const re = /<event\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/event>/g;
  let m;
  while ((m = re.exec(xml))) {
    const body = m[2];
    const projects = (body.match(/<project\b/g) ?? []).length;
    events.push({
      name: m[1],
      modified: new Date().toISOString(),
      clipCount: (body.match(/<asset-clip\b/g) ?? []).length,
      timelineCount: projects,
      stillsCount: 0,
      audioCount: 0,
    });
  }
  return events;
}

function buildDefaultXml(state, version = '1.15') {
  if (state.xml) {
    return state.xml.replace(/(<fcpxml\b[^>]*\bversion=")[^"]+(")/, `$1${version}$2`);
  }
  const eventXml = state.events
    .map((e) => `    <event name="${e.name.replace(/"/g, '&quot;')}"/>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="${version}">
  <resources>
    <format id="r1" name="FFVideoFormat1080p30" frameDuration="100/3000s" width="1920" height="1080" colorSpace="1-1-1 (Rec. 709)"/>
  </resources>
  <library>
${eventXml}
  </library>
</fcpxml>
`;
}

async function main() {
  const rule = matchRule();
  const delayMs = rule?.delayMs ?? Number(process.env.MOCK_FCPTOOL_DELAY_MS ?? scenario.delayMs ?? 0);
  if (delayMs > 0) await sleep(delayMs);

  if (rule && (rule.fail || (rule.exitCode !== undefined && rule.exitCode !== 0))) {
    if (rule.stdout) process.stdout.write(rule.stdout);
    if (rule.stderr) process.stderr.write(rule.stderr);
    const exitCode = rule.exitCode ?? 1;
    logCall({ exitCode, ruleMatched: true });
    process.exit(exitCode);
  }

  if (flags.has('--version')) {
    emitJson({
      appVersion: '13.0',
      buildVersion: '460023',
      catalogVersion: 1220,
      oldestSupportedCatalogVersion: 730,
    });
    logCall({ exitCode: 0 });
    return;
  }

  const [group, sub, arg1] = pos;

  if (group === 'xml' && sub === 'versions') {
    emitJson({ default: '1.15', versions: ['1.15', '1.14', '1.13'] });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'metadata-view' && sub === 'list') {
    emitJson({
      viewSets: [
        { name: 'Basic', builtIn: true, properties: ['name'] },
        { name: 'General', builtIn: true, properties: ['name', 'notes'] },
      ],
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'library' && sub === 'info') {
    const state = loadLibrary(arg1, { requiresCatalog: false });
    emitJson({
      catalog: { catalogVersion: state.catalogVersion, catalogVersionBase: state.catalogVersionBase },
      library: {
        name: path.basename(arg1, '.fcpbundle'),
        libraryType: 'standard',
        location: arg1,
        creationDate: state.created,
        modificationDate: state.modified,
      },
      openability: state.openability,
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'library' && sub === 'new') {
    if (existsSync(arg1)) fail(`Unsupported library location open: ${arg1}`);
    const state = defaultState(arg1);
    createLibraryFiles(arg1, state);
    emitJson({ path: arg1 });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'library' && sub === 'update') {
    await withBusyLock([arg1], async () => {
      const state = loadLibrary(arg1, { requiresCatalog: false });
      state.catalogVersion = 1220;
      state.openability = 'compatible';
      writeFileSync(path.join(arg1, 'CurrentVersion.flexolibrary'), 'catalog=1220\n');
      touchFile(path.join(arg1, 'CurrentVersion.flexolibrary'), 25);
      saveLibrary(arg1, state);
      emitJson({ path: arg1 });
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'library' && sub === 'settings') {
    await withBusyLock([arg1], async () => {
      const state = loadLibrary(arg1, { requiresCatalog: true });
      const changes = [];
      if (kv['--color-processing-mode']) {
        const mapped = COLOR_MAP[kv['--color-processing-mode']];
        if (!mapped) fail(`Invalid setting value '${kv['--color-processing-mode']}'. Valid values: standard-gamut-sdr, wide-gamut-hdr, legacy-wide-gamut`);
        const from = state.settings.colorProcessingMode;
        state.settings.colorProcessingMode = mapped;
        changes.push({ setting: 'colorProcessingMode', from, to: mapped });
      }
      if (kv['--media-location']) {
        const from = state.settings.mediaLocation.policy;
        state.settings.mediaLocation = mapLocation(kv['--media-location']);
        changes.push({ setting: 'mediaLocation', from, to: state.settings.mediaLocation.policy });
      }
      if (kv['--cache-location']) {
        const from = state.settings.cacheLocation.policy;
        state.settings.cacheLocation = mapLocation(kv['--cache-location']);
        changes.push({ setting: 'cacheLocation', from, to: state.settings.cacheLocation.policy });
      }
      if (kv['--motion-content-location']) {
        const from = state.settings.motionContentLocation.policy;
        state.settings.motionContentLocation = mapLocation(kv['--motion-content-location']);
        changes.push({ setting: 'motionContentLocation', from, to: state.settings.motionContentLocation.policy });
      }
      if (kv['--backup-policy']) {
        const from = state.settings.backupPolicy.policy;
        state.settings.backupPolicy = mapLocation(kv['--backup-policy']);
        changes.push({ setting: 'backupPolicy', from, to: state.settings.backupPolicy.policy });
      }
      if (changes.length) {
        writeFileSync(path.join(arg1, 'Settings.plist'), JSON.stringify(state.settings));
        touchFile(path.join(arg1, 'Settings.plist'), 25);
        saveLibrary(arg1, state);
        emitJson({ changes });
      } else {
        emitJson(state.settings);
      }
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'event' && sub === 'list') {
    await withBusyLock([arg1], async () => {
      const state = loadLibrary(arg1, { requiresCatalog: true });
      // Reproduce real fcptool behavior: event list updates each event's CurrentVersion.fcpevent mtime.
      for (const ev of state.events) {
        const evFile = path.join(arg1, ev.name, 'CurrentVersion.fcpevent');
        if (existsSync(evFile)) touchFile(evFile, 30);
      }
      emitJson({ events: state.events });
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'event' && sub === 'new') {
    const name = kv['--name'];
    if (!name) fail('Missing expected argument --name');
    await withBusyLock([arg1], async () => {
      const state = loadLibrary(arg1, { requiresCatalog: true });
      state.events.push({
        name,
        modified: new Date().toISOString(),
        clipCount: 0,
        timelineCount: 0,
        stillsCount: 0,
        audioCount: 0,
      });
      const evDir = path.join(arg1, name);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(path.join(evDir, 'CurrentVersion.fcpevent'), `event=${name}\n`);
      touchFile(path.join(evDir, 'CurrentVersion.fcpevent'), 25);
      saveLibrary(arg1, state);
      emitJson({ name });
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'event' && sub === 'copy') {
    const name = kv['--name'];
    const from = kv['--from'];
    const to = kv['--to'];
    if (!name || !from || !to) fail('Missing expected argument for event copy');
    await withBusyLock([from, to], async () => {
      const srcState = loadLibrary(from, { requiresCatalog: true });
      const dstState = loadLibrary(to, { requiresCatalog: true });
      const ev = srcState.events.find((e) => e.name === name);
      if (!ev) fail(`Library event with name ${name} was not found`);
      if (isVerbose) process.stderr.write(`Copying event "${name}"...\n`);
      dstState.events.push({ ...ev, modified: new Date().toISOString() });
      const evDir = path.join(to, name);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(path.join(evDir, 'CurrentVersion.fcpevent'), `event=${name}\n`);
      touchFile(path.join(evDir, 'CurrentVersion.fcpevent'), 25);
      saveLibrary(to, dstState);
      if (isVerbose) process.stderr.write(`Finished copying "${name}"\n`);
      emitJson({ name });
    });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'xml' && sub === 'validate') {
    let file = arg1;
    if (!existsSync(file)) fail(`no such file: ${file}`);
    if (statSync(file).isDirectory()) file = path.join(file, 'Info.fcpxml');
    const xml = readFileSync(file, 'utf8');
    const vm = /<fcpxml\b[^>]*\bversion="([0-9.]+)"/.exec(xml);
    const version = vm?.[1];
    const errors = [];
    if (!version) errors.push('Missing <fcpxml version="..."> root element');
    if (/<bogus\b|<nope\b|<invalid\b/.test(xml)) errors.push('No declaration for element');
    if (errors.length) {
      emitJson({ valid: false, version: version ?? 'unknown', errors });
      logCall({ exitCode: 1 });
      process.exit(1);
    }
    emitJson({ valid: true, version, errors: [] });
    logCall({ exitCode: 0 });
    return;
  }

  if (group === 'xml' && sub === 'import') {
    let file = arg1;
    if (!existsSync(file)) fail(`no such file: ${file}`);
    if (statSync(file).isDirectory()) file = path.join(file, 'Info.fcpxml');
    const xml = readFileSync(file, 'utf8');
    const incomingEvents = extractEventsFromXml(xml);
    const conflict = kv['--conflict-resolution'] ?? 'cancel';
    if (kv['--new']) {
      const target = kv['--new'];
      if (existsSync(target)) fail(`Unsupported library location open: ${target}`);
      if (isVerbose) process.stderr.write('Creating library from XML...\n');
      const state = defaultState(target);
      state.events = [...state.events, ...incomingEvents];
      state.xml = xml;
      createLibraryFiles(target, state);
      emitJson({ warnings: [] });
      logCall({ exitCode: 0 });
      return;
    }
    if (kv['--into']) {
      const target = kv['--into'];
      await withBusyLock([target], async () => {
        const state = loadLibrary(target, { requiresCatalog: true });
        if (isVerbose) process.stderr.write('Importing XML into library...\n');
        for (const inc of incomingEvents) {
          const existingIdx = state.events.findIndex((e) => e.name === inc.name);
          if (existingIdx >= 0) {
            if (conflict === 'cancel') {
              fail(`Import cancelled due to conflict with existing event "${inc.name}"`);
            } else if (conflict === 'replace') {
              state.events[existingIdx] = inc;
            } else if (conflict === 'keep-both') {
              const copyName = `${inc.name} 1`;
              state.events.push({ ...inc, name: copyName });
              const evDir = path.join(target, copyName);
              mkdirSync(evDir, { recursive: true });
              writeFileSync(path.join(evDir, 'CurrentVersion.fcpevent'), `event=${copyName}\n`);
            }
          } else {
            state.events.push(inc);
            const evDir = path.join(target, inc.name);
            mkdirSync(evDir, { recursive: true });
            writeFileSync(path.join(evDir, 'CurrentVersion.fcpevent'), `event=${inc.name}\n`);
          }
        }
        state.xml = xml;
        touchFile(path.join(target, 'CurrentVersion.flexolibrary'), 25);
        saveLibrary(target, state);
        emitJson({ warnings: [] });
      });
      logCall({ exitCode: 0 });
      return;
    }
    fail('Missing --into or --new');
  }

  if (group === 'xml' && sub === 'export') {
    const outPath = kv['--output'];
    if (!outPath) fail('Missing expected argument --output');
    const dtdVersion = kv['--dtd-version'] ?? '1.15';
    await withBusyLock([arg1], async () => {
      const state = loadLibrary(arg1, { requiresCatalog: true });
      const xml = buildDefaultXml(state, dtdVersion);
      if (outPath.endsWith('.fcpxmld')) {
        mkdirSync(outPath, { recursive: true });
        writeFileSync(path.join(outPath, 'Info.fcpxml'), xml, 'utf8');
      } else {
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, xml, 'utf8');
      }
      emitJson({ path: outPath });
    });
    logCall({ exitCode: 0 });
    return;
  }

  fail(`Unknown command: ${rawArgv.join(' ')}`);
}

main().catch((err) => {
  fail(err?.message ?? String(err));
});
