// No Electron, machine changes, real timers or network calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const path = require('node:path');
const { hardware } = require('../e2e/ui-samples.cjs');

const ok = data => ({ ok: true, data });
const pending = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function loader(tune) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '../src/app/useScanResults.js')], bundle: true,
    write: false, platform: 'node', external: ['react'], format: 'cjs',
  });
  const state = [], exports = {};
  const react = {
    useCallback: f => f,
    useRef: current => ({ current }),
    useState: initial => {
      const i = state.push(initial) - 1;
      return [initial, next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
  };
  const mod = { exports };
  new Function('window','module','exports','require',build.outputFiles[0].text)(
    { tune }, mod, exports, name => { assert.equal(name, 'react'); return react; });
  const results = mod.exports.useScanResults({ setMsg() {} });
  return { results, state };
}

test('reject an incomplete hardware cache independently of valid cached sections', async () => {
  const { usableSection } = await import('../src/domain/scan-cache.mjs');
  assert.equal(usableSection('hw', hardware), true);
  for (const bad of [{ cpu: null }, { devices: [null] }, { gpus: {} }, { bios: null }, { devices: [{ name: 'x', hwid: 4 }] }]) {
    assert.equal(usableSection('hw', { ...hardware, ...bad }), false);
  }
  assert.equal(usableSection('wu', [{ id: 'id', title: null }]), false);
  assert.equal(usableSection('bios', { supported: true, newer: true }), false);
  assert.equal(usableSection('bios', { supported: true, onBeta: true }), false);
  assert.equal(usableSection('gpu', [{ gpu: 'RX', newer: true, url: 'https://example.invalid/' }]), false);
  assert.equal(usableSection('hw', { ...hardware, devices: [{ name: 'card', date: 123 }] }), false);
  const { results, state } = loader({ cacheGet: async () => ({ hw: { gpus: [], devices: [] }, wu: [] }) });
  await results.showCached();
  assert.equal(state[0], null);
  assert.deepEqual(state[1], []);
  const future = loader({ cacheGet: async () => ({ schema: 7, hw: hardware }) });
  await future.results.showCached();
  assert.equal(future.state[0], null);
});

test('a burst requests one snapshot and a new request recovers after failure', async () => {
  const wait = pending();
  let calls = 0;
  const { results, state } = loader({ performance: () => ++calls === 1 ? wait.promise : ok({ cpuLoad: 17 }) });
  const burst = Array.from({ length: 10 }, () => results.loadPerf());
  assert.equal(calls, 1);
  wait.resolve({ ok: false });
  await Promise.all(burst);
  assert.equal(state[4].perf, 'error');
  assert.equal((await results.loadPerf()).data.cpuLoad, 17);
  assert.equal(state[4].perf, 'ok');
  assert.equal(calls, 2);
});

test('a pending board lookup does not hide drivers and cannot emit the final verdict early', async () => {
  const bios = pending(), published = pending();
  const { results, state } = loader({
    scanHardware: () => ok(hardware), driverUpdates: () => ok([]),
    gpuCheck: () => ok([]), biosCheck: () => bios.promise, junkScan: () => ok([]),
    performance: () => ok({}), recommendations: () => ok([]), startupList: () => ok([]),
    cacheSet(k) { if (k === 'gpu') published.resolve(); },
  });
  const scan = results.fullScan();
  await published.promise;
  assert.equal(state[4].wu, 'ok');
  assert.equal(state[4].gpu, 'ok');
  assert.equal(state[4].bios, undefined);
  assert.equal(state[5].running, true);
  bios.resolve(ok({ supported: false }));
  await scan;
  assert.equal(state[4].bios, 'unsupported');
  assert.equal(state[5].running, false);
});

test('known success is visible immediately, and a failed recheck remains distinct', async () => {
  const { runActionWithReload } = await import('../src/domain/scan-races.mjs');
  const reload = pending(), notice = pending();
  let done = false;
  const task = runActionWithReload(() => ok(1), () => ({ text: 'saved', reload: reload.promise }), notice.resolve)
    .then(result => { done = true; return result; });
  assert.equal(await notice.promise, 'saved');
  assert.equal(done, false);
  reload.resolve({ ok: false, error: 'recheck failed' });
  const out = await task;
  assert.equal(out.r.ok, true);
  assert.match(out.reloadError.message, /recheck failed/);
});

test('rapid cleanup scans share a single in-flight request, including retries', async () => {
  let calls = 0;
  const { results } = loader({ junkScan: async () => { calls++; return ok([]); } });
  await Promise.all(Array.from({ length: 10 }, () => results.loadJunk()));
  assert.equal(calls, 1);
  await results.loadJunk();
  assert.equal(calls, 2);
});

test('a check begun before a change cannot verify it or overwrite its result', async () => {
  const first = pending(), second = pending();
  let calls = 0;
  const { results, state } = loader({ recommendations: () => (++calls === 1 ? first : second).promise });
  const old = results.loadRecs();
  const latest = results.loadRecs('afterChange');
  assert.equal(calls, 2);
  first.resolve(ok([{ key: 'power', ok: false }]));
  await old;
  const other = results.loadRecs();
  assert.equal(calls, 2);
  second.resolve(ok([{ key: 'power', ok: true }]));
  await Promise.all([latest, other]);
  assert.deepEqual(state[9], [{ key: 'power', ok: true }]);
});
