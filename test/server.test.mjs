// Full MCP protocol integration tests over stdio using the mock fcptool harness (no Final Cut Pro required).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const MOCK_BIN = path.join(here, 'fixtures/mock-fcptool.mjs');
const FIXTURE_XML = path.join(here, 'fixtures/agent-cut.fcpxml');
const FIXTURE_DTD = path.join(here, 'fixtures/FCPXMLv1_15.dtd');

let client;
let dir;

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, data: r.structuredContent };
};

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'fcptool-mcp-server-test-'));
  const mockApp = path.join(dir, 'Final Cut Pro.app');
  const dtdDir = path.join(mockApp, 'Contents', 'Frameworks', 'Interchange.framework', 'Versions', 'A', 'Resources');
  await mkdir(dtdDir, { recursive: true });
  await copyFile(FIXTURE_DTD, path.join(dtdDir, 'FCPXMLv1_15.dtd'));

  client = new Client({ name: 'mock-e2e', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(here, '../dist/index.js')],
      env: {
        ...process.env,
        FCPTOOL_PATH: MOCK_BIN,
        FCP_APP_PATH: mockApp,
        FCPTOOL_MCP_PREWARM: '0',
      },
      stderr: 'ignore',
    }),
  );
});

after(async () => {
  await client?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('MCP server registers all 14 tools and serves reference & DTD resources', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const expected = [
    'fcp_status',
    'fcp_library_find',
    'fcp_library_inspect',
    'fcp_library_create',
    'fcp_library_settings',
    'fcp_library_upgrade',
    'fcp_event_list',
    'fcp_event_create',
    'fcp_event_copy',
    'fcp_xml_validate',
    'fcp_xml_inspect',
    'fcp_xml_import',
    'fcp_xml_export',
    'fcp_batch',
  ].sort();
  assert.deepEqual(names, expected);

  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === 'fcptool://reference'));

  const dtd = await client.readResource({ uri: 'fcpxml://dtd/1.15' });
  assert.match(dtd.contents[0].text, /<!ELEMENT fcpxml/);

  const ref = await client.readResource({ uri: 'fcptool://reference' });
  assert.match(ref.contents[0].text, /fcptool/);
});

test('MCP tools full lifecycle: status, create, inspect/cache, settings, upgrade, events, find', async () => {
  const st = await call('fcp_status', { includeOpenLibraries: false });
  assert.ok(!st.isError, JSON.stringify(st.data));
  assert.equal(st.data.fcptool.appVersion, '13.0');
  assert.ok(st.data.fcpxml.exportVersions.includes('1.15'));
  assert.ok(st.data.fcpxml.validatableVersions.includes('1.15'));

  const libA = path.join(dir, 'StudioA.fcpbundle');
  const libB = path.join(dir, 'StudioB.fcpbundle');

  const cr = await call('fcp_library_create', { path: libA, events: ['Dailies'], settings: { backupPolicy: 'none' } });
  assert.ok(!cr.isError, JSON.stringify(cr.data));
  assert.deepEqual(cr.data.eventsCreated, ['Dailies']);

  const ins1 = await call('fcp_library_inspect', { path: libA });
  assert.ok(!ins1.isError, JSON.stringify(ins1.data));
  assert.equal(ins1.data.settings.backupPolicy.policy, 'noBackups');

  const ins2 = await call('fcp_library_inspect', { path: libA });
  assert.deepEqual([...ins2.data.cached].sort(), ['events', 'info', 'settings']);

  const set = await call('fcp_library_settings', { path: libA, colorProcessingMode: 'wide-gamut-hdr' });
  assert.equal(set.data.changes[0].to, 'wideGamutHDR');

  const upg = await call('fcp_library_upgrade', { path: libA });
  assert.ok(!upg.isError);
  assert.equal(upg.data.path, libA);

  const evCr = await call('fcp_event_create', { path: libA, names: ['Selects', 'Finals'] });
  assert.deepEqual(evCr.data.created, ['Selects', 'Finals']);

  await call('fcp_library_create', { path: libB });
  const cp = await call('fcp_event_copy', { from: libA, to: libB, names: ['Selects'], withoutMedia: true });
  assert.deepEqual(cp.data.copied, ['Selects']);

  const evList = await call('fcp_event_list', { path: libB });
  assert.ok(evList.data.events.some((e) => e.name === 'Selects'));

  const found = await call('fcp_library_find', { scopes: [dir], checkOpen: false });
  const foundNames = found.data.libraries.map((l) => l.name).sort();
  assert.deepEqual(foundNames, ['StudioA', 'StudioB']);
});

test('MCP XML tools: validate (xmllint + fcptool), inspect, import, export (.fcpxml & .fcpxmld)', async () => {
  const okVal = await call('fcp_xml_validate', { path: FIXTURE_XML });
  assert.equal(okVal.data.valid, true);

  const badXml = (await readFile(FIXTURE_XML, 'utf8')).replace('<resources>', '<resources><bogus/>');
  const badVal = await call('fcp_xml_validate', { xml: badXml });
  assert.equal(badVal.data.valid, false);
  assert.ok(badVal.data.errors.length > 0);
  if (badVal.data.engine === 'xmllint' && badVal.data.errors.some((e) => e.line !== undefined)) {
    assert.ok(badVal.data.errors.some((e) => e.line === 4));
  }

  const malformedXml = (await readFile(FIXTURE_XML, 'utf8')).replace('<resources>', '<resources><unclosed>');
  const malformedVal = await call('fcp_xml_validate', { xml: malformedXml });
  assert.equal(malformedVal.data.valid, false);
  if (malformedVal.data.engine === 'xmllint') {
    assert.ok(malformedVal.data.errors.some((e) => typeof e.line === 'number'));
  }

  const slowVal = await call('fcp_xml_validate', { xml: badXml, engine: 'fcptool' });
  assert.equal(slowVal.data.valid, false);
  assert.equal(slowVal.data.engine, 'fcptool');

  const inspected = await call('fcp_xml_inspect', { path: FIXTURE_XML, detail: 'timeline' });
  assert.equal(inspected.data.libraries[0].events[0].projects[0].name, 'Agent Cut');

  const xmlLib = path.join(dir, 'XmlFlow.fcpbundle');
  const imp = await call('fcp_xml_import', { path: FIXTURE_XML, newLibrary: xmlLib });
  assert.ok(!imp.isError, JSON.stringify(imp.data));

  // Re-importing same event with default conflictResolution: 'cancel' returns CONFLICT
  const conflict = await call('fcp_xml_import', { path: FIXTURE_XML, into: xmlLib });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.data.error.code, 'CONFLICT');

  const outBundle = path.join(dir, 'exported.fcpxmld');
  const exp = await call('fcp_xml_export', { library: xmlLib, output: outBundle, inspect: 'timeline' });
  assert.ok(!exp.isError, JSON.stringify(exp.data));
  assert.ok(existsSync(path.join(outBundle, 'Info.fcpxml')));
  assert.equal(exp.data.contents.libraries[0].events.find((e) => e.name === 'MCP Test').projects[0].name, 'Agent Cut');
});

test('MCP fcp_batch supports flat library_settings fields and validates per-op args', async () => {
  const lib = path.join(dir, 'BatchMcp.fcpbundle');
  const res = await call('fcp_batch', {
    operations: [
      { id: 'create', op: 'library_create', args: { path: lib } },
      { id: 'set-flat', op: 'library_settings', args: { path: lib, colorProcessingMode: 'wide-gamut-hdr' } },
      { id: 'inspect', op: 'library_inspect', args: { path: lib, include: ['settings'] } },
      { id: 'bad-args', op: 'event_create', args: { path: lib } },
    ],
  });
  assert.ok(!res.isError, JSON.stringify(res.data));
  assert.equal(res.data.ok, false);
  const byId = Object.fromEntries(res.data.results.map((r) => [r.id, r]));
  assert.equal(byId.create.ok, true);
  assert.equal(byId['set-flat'].ok, true);
  assert.equal(byId['set-flat'].result.changes[0].to, 'wideGamutHDR');
  assert.equal(byId.inspect.result.settings.colorProcessingMode, 'wideGamutHDR');
  assert.equal(byId['bad-args'].ok, false);
  assert.equal(byId['bad-args'].error.code, 'INVALID_ARGUMENT');
});
