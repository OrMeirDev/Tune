// Exercise the scan adapters and their consumers without connecting to the
// service, invoking Windows commands, opening installers or contacting vendors.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOffers } = require('../electron/ipc/offers.cjs');
const { createChannels } = require('../electron/ipc/channels.cjs');
const { mergeGpuReadings } = require('../electron/domain/sensor-policy.cjs');
const { bootRecords, latestByMetric, comparable } = require('../electron/domain/measurement-policy.cjs');
const { restMeasure } = require('../electron/features/measurements.cjs');
const { gpuVendorCheck } = require('../electron/features/gpu-drivers.cjs');
const { biosCheck } = require('../electron/features/bios.cjs');
const ok = data => ({ ok: true, data });
const channels = (offers, sys, extra) => createChannels({ offers, sys,
  warmOr: (_key, read) => read(), entitlements: { featureOf: () => null }, ...extra });

test('main publishes the newest scan even if an older scan finishes last', async () => {
  const offers = createOffers(), replies = [];
  const list = channels(offers, { startupList: () => new Promise(resolve => replies.push(resolve)) })['startup:list'];
  const first = list.run(), second = list.run();
  const entries = key => ok([{ source: 'HKCU', key }]);
  replies[1](entries('new'));
  await second;
  replies[0](entries('old'));
  assert.equal((await first).ok, false);
  assert.equal(offers.startupEntry('HKCU', 'new').ok, true);
  assert.equal(offers.startupEntry('HKCU', 'old').ok, false);
});

test('changing hardware invalidates cached and in-flight offers, failed scans block export', () => {
  const offers = createOffers();
  const hw = { boardModel: 'A', gpus: [{ name: 'A' }, { name: 'B' }] };
  offers.remember('hw', ok(hw));
  const bios = ok({ supported: true, newer: true, latest: { url: 'a' } });
  offers.remember('bios', bios);
  offers.remember('gpu', ok([{ gpu: 'A', url: 'a', newer: true }]));
  offers.remember('hw', ok({ ...hw, gpus: [...hw.gpus].reverse() }));
  assert.ok(offers.gpuDriver('A').ok && offers.bios().ok);
  const old = offers.begin('bios');
  const changed = offers.remember('hw', ok({ ...hw, boardModel: 'B' }));
  assert.deepEqual(changed.invalidated.sort(), ['bios', 'gpu']);
  assert.equal(offers.remember('bios', bios, old).ok, false);
  assert.equal(offers.bios().ok, false);
  assert.equal(offers.gpuDriver('A').ok, false);
  offers.remember('hw', { ok: false });
  assert.equal(offers.hardware().ok, false);
  assert.ok(offers.remember('hw', ok({ ...hw, boardModel: 'B' })).invalidated);
});

test('a slow sensor fits inside the rest interval and coverage travels with each metric', async () => {
  let ms = 0, reads = 0;
  const r = await restMeasure({ clock: () => ms, wait: async delay => { ms += delay; },
    readSensors: async (_req, opt) => {
      ms += opt.timeoutMs;
      return ++reads % 2 ? ok({ sampledAt: new Date().toISOString(), cpuTempC: 43 }) : null;
    } });
  assert.equal(ms, 20000);
  assert.equal(reads, 10);
  const c = r.data.find(x => x.metric === 'restCpuTempC').conditions;
  assert.equal(c.seconds, 20);
  assert.equal(c.samples, 5);
  assert.equal(c.validFraction, 0.5);
  const rec = change => ({ metric: 'restCpuTempC', method: 'restSampling', value: 43,
    conditions: { ...c, loadBand: 'rest', ...change } });
  assert.equal(comparable(rec(), rec()).ok, true);
  for (const change of [{ seconds: 35 }, { samples: 10 }, { everyMs: 1000 }]) {
    assert.equal(comparable(rec(), rec(change)).ok, false);
  }
});

test('diagnosis and gauges agree on the hottest current GPU, including Windows-only cards', async () => {
  const { diagnose } = await import('../src/domain/diagnosis.mjs');
  const { performanceReadings } = await import('../src/domain/performance-readings.mjs');
  const now = Date.now(), gpuTemps = mergeGpuReadings([{ name: 'A', tempC: 45 }],
    [{ name: 'A', tempC: 47 }, { name: 'B', tempC: 97 }]);
  assert.deepEqual(gpuTemps.map(g => g.tempC), [45, 97]);
  const sample = { receivedAt: now, freshness: 'fresh', sampledAt: new Date(now).toISOString(),
    gpuTemps: [{ name: 'A', tempC: 94 }] };
  for (const [age, expected] of [[0, 97], [7200000, 94]]) {
    const perf = { refreshedAt: new Date(now - age).toISOString(), gpuTemps };
    assert.equal(performanceReadings(sample, perf).gpu.tempC, expected);
    const d = diagnose('overheating', { perf, samples: [sample], recs: [] });
    assert.equal(d.findings.find(f => f.key === 'gpuTemp').vars.t, expected);
    assert.equal(performanceReadings(sample, perf, now + 20000).gpu, null);
  }
});

test('latest boot never borrows a missing phase from an earlier startup', async () => {
  const timing = (date, postBootMs) => ({ at: date, startedAt: date, mainPathMs: 12000, postBootMs });
  const records = bootRecords({ timings: [timing('2026-01-02T00:00:00Z', null), timing('2026-01-01T00:00:00Z', 94000)] });
  for (const order of [records, [...records].reverse()]) {
    const latest = latestByMetric(order);
    assert.equal(latest.bootToDesktopMs.value, 12000);
    assert.equal(latest.bootAfterLogonMs?.value == null, true);
  }
  const { diagnose } = await import('../src/domain/diagnosis.mjs');
  const current = {
    bootToDesktopMs: { value: 12000, at: '2026-01-02T00:00:00Z' },
    bootAfterLogonMs: { value: 94000, at: '2026-01-01T00:00:00Z' },
  };
  const { findings } = diagnose('slowBoot', { boot: { facts: { timings: 'ok' }, current } });
  assert.equal(findings.find(f => f.key === 'bootAfterLogon').certainty, 'unknown');
  assert.equal(findings.find(f => f.key === 'bootToDesktop').vars.s, 12);
});

test('driver counts are per device, missing or ambiguous identifiers cannot select the first device', async () => {
  const { driverDevices } = await import('../src/domain/driver-device.mjs');
  const devices = [{ hwid: 'NIC01' }], update = { hwid: 'nic01' };
  assert.equal(driverDevices(devices, [update, update]).upToDate, 0);
  for (const hwid of ['', 'NIC', 'NIC012', null, undefined]) {
    const result = driverDevices(devices, [{ hwid }]);
    assert.equal(result.findDevice({ hwid }), null);
    assert.equal(result.upToDate, null);
  }
  assert.equal(driverDevices([...devices, ...devices], [update]).findDevice(update), null);
});

test('partial, cancelled or warning-bearing Windows Update results cannot yield a clean scan', async t => {
  let reply;
  t.mock.method(require('../electron/infra/powershell.cjs'), 'runPS', async () => ok(reply));
  const { driverUpdates } = require('../electron/features/drivers.cjs');
  const { sourcesFrom } = await import('../src/domain/scan-verdict.mjs');
  for (const [resultCode, warningCount] of [[3, 1], [2, 1], [5, 0], [4, 0]]) {
    reply = { resultCode, warningCount, items: [] };
    const wu = await driverUpdates();
    assert.equal(wu.ok, false);
    assert.equal(sourcesFrom({ wu }).wu, 'error');
  }
  reply = { resultCode: 2, warningCount: 0, items: [] };
  assert.deepEqual(await driverUpdates(), ok([]));
});

test('power change requires a successful command and active GUID before recording success', async t => {
  let script;
  t.mock.method(require('../electron/infra/powershell.cjs'), 'runPS', async body => {
    script = body;
    return { ok: false, error: 'power plan change not confirmed' };
  });
  const { applyRecommendation } = require('../electron/features/recommendations.cjs');
  const offers = createOffers(), history = [];
  offers.remember('recs', ok([{ key: 'power' }]));
  const ch = channels(offers, { applyRecommendation }, { history: { add: item => history.push(item) } });
  assert.equal((await ch['rec:apply'].run('power')).ok, false);
  assert.match(script, /setactive[\s\S]*LASTEXITCODE[\s\S]*getactivescheme[\s\S]*LASTEXITCODE[\s\S]*Matches\[0\] -ne \$target/);
  assert.deepEqual(history, []);
});

test('Lenovo shares one deadline and reads unique descriptors with bounded concurrency', async t => {
  const signals = new Set();
  let calls = 0, active = 0, peak = 0;
  t.mock.method(global, 'fetch', async (url, { signal }) => {
    signals.add(signal);
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (url.includes('/catalog/')) return new Response(Array.from({ length: 12 }, (_, i) =>
      '<package><category>BIOS</category><location>https://download.lenovo.com/' + (i % 8) + '.xml</location></package>').join(''));
    return new Response('<Package version="1.62"><Installer><Name>n32uj30w.exe</Name><CRC>' + 'a'.repeat(64) + '</CRC></Installer></Package>');
  });
  const r = await biosCheck({ maker: 'Lenovo', systemMaker: 'Lenovo', systemModel: '20XW', version: 'N32ET86W (1.60 )' });
  assert.equal(r.data.supported, true);
  assert.equal(calls, 9);
  assert.equal(signals.size, 1);
  assert.equal(peak, 4);
});

test('AMD shares a fallback lookup for duplicate cards while the comparison stays incomplete', { skip: process.arch !== 'x64' }, async t => {
  const fetch = t.mock.method(global, 'fetch', async () => new Response('https://drivers.amd.com/drivers/installer/26.20/test-minimalsetup-tool.exe'));
  const card = { name: 'AMD Radeon Graphics' };
  const gpu = await gpuVendorCheck([card, card]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(gpu.data.length, 2);
  assert.equal(gpu.data[0].installerKind, 'autodetect');
  const { sourcesFrom } = await import('../src/domain/scan-verdict.mjs');
  assert.equal(sourcesFrom({ hw: ok({}), gpu }).gpu, 'error');
});

test('rendered updates distinguish fresh AMD tools from comparisons and missing IDs, diagnostics skip sparse data', async () => {
  const { buildSync } = require('esbuild');
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { actionGuardDisabled } = await import('../src/domain/scan-races.mjs');
  const { outputFiles } = buildSync({
    stdin: { resolveDir: __dirname, contents: [
      'export { UpdatesPage } from "../src/features/updates/UpdatesPage.jsx";',
      'export { centerItems } from "../src/features/diagnostics/findingSelectors.js";',
    ].join('\n') },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', packages: 'external',
    define: { 'window.tune': '{}' },
  });
  const Module = require('node:module');
  const renderer = new Module('scan-renderer', module);
  renderer.paths = module.paths;
  renderer._compile(outputFiles[0].text, __filename);
  const { UpdatesPage, centerItems } = renderer.exports;
  const sources = { hw: 'ok', wu: 'ok', gpu: 'error', bios: 'unsupported' };
  const props = {
    hw: { board: 'A', cpu: 'CPU', gpus: [], devices: [{ name: 'Wired LAN', hwid: 'NIC01' }] },
    gpu: [{ gpu: 'Radeon', vendor: 'AMD', installerKind: 'autodetect', status: 'ok', url: 'https://drivers.amd.com/test' }],
    wu: [{ id: 'a', model: 'Sound card', title: 'Audio update', hwid: '' }, { id: 'b', title: 'Other', hwid: null }],
    sources, prog: {}, scan: { running: false }, guard: keys => actionGuardDisabled(sources, () => false, keys),
  };
  const render = options => renderToStaticMarkup(createElement(UpdatesPage, { ...props, ...options }));
  const button = html => {
    const start = html.lastIndexOf('<button', html.indexOf('Open AMD installer'));
    assert.ok(start >= 0);
    return html.slice(start, html.indexOf('>', start));
  };
  const current = render({ autoDetectReady: true });
  assert.doesNotMatch(button(current), /disabled/);
  assert.match(button(render({})), /disabled/);
  assert.match(button(render({ autoDetectReady: true, guard: () => true })), /disabled/);
  assert.doesNotMatch(current, /Wired LAN|>-1</);
  assert.match(current, /Sound card/);
  const check = history => centerItems({ recs: [{ key: 'powerLimit' }], history })[0];
  const sample = { cpuTempC: 98, receivedAt: Date.now() };
  assert.equal(check([sample, {}, {}, {}, {}]).unchecked, true);
  assert.equal(check(Array(5).fill({ ...sample, receivedAt: Date.now() - 60000 })).unchecked, true);
  assert.equal(check(Array(5).fill(sample)).ok, false);
});

test('unknown NVIDIA installation is never offered as an upgrade', { skip: process.arch !== 'x64' }, async t => {
  t.mock.method(global, 'fetch', async url => new Response(url.includes('lookupValueSearch')
    ? '<LookupValue ParentID="2"><Name>GeForce RTX 4090</Name><Value>42</Value></LookupValue>'
    : JSON.stringify({ IDS: [{ downloadInfo: { Version: '566.36', Name: 'Driver',
      DownloadURL: 'https://us.download.nvidia.com/Windows/566.36/566.36-desktop-win10-win11-64bit.exe' } }] })));
  const { data } = await gpuVendorCheck([null, 'unknown', '32.0.15.6635'].map(driverVersion =>
    ({ name: 'NVIDIA GeForce RTX 4090', driverVersion })));
  assert.deepEqual(data.map(g => g.newer), [false, false, true]);
  assert.deepEqual(data.map(g => g.status), ['error', 'error', 'ok']);
});

test('ASUS release flags support explicit stable/beta encodings and reject unknown markers', async t => {
  let IsRelease;
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify({ Status: 'SUCCESS', Result: { Obj: [
    { Name: 'BIOS', Files: [{ Version: '1200', IsRelease, sha256: 'a'.repeat(64), DownloadUrl: { Global: '/BOARD-ASUS-1200.zip' } }] },
  ] } })));
  for (IsRelease of [false, '0', 0, true, '1', 1, 'unknown', undefined]) {
    const r = await biosCheck({ maker: 'ASUS', model: 'BOARD', version: '1001' });
    if ([true, '1', 1].includes(IsRelease)) assert.equal(r.data.newer, true);
    else if ([false, '0', 0].includes(IsRelease)) {
      assert.equal(r.data.newer, false);
      assert.equal(r.data.beta.version, '1200');
    } else assert.equal(r.ok, false);
  }
});
