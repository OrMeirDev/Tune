// Integration tests at the main-process IPC boundary. No Electron window, OS
// operation, downloaded file, system service or updater is started here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { dispatch } = require('../electron/ipc/guard.cjs');
const { historyFileStore } = require('../electron/infra/history-file.cjs');
const { createOperationStore, recoveryAttemptsOf } = require('../electron/infra/operation-store.cjs');
const { buildCustomerReport, customerReport } = require('../electron/customer-report.cjs');
const { renderInWorker } = require('../electron/customer-report-worker.cjs');
const M = require('../electron/domain/measurement-policy.cjs');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-history-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Use the real registration and validation paths with injected boundaries.
function fixture(t) {
  const dir = temporary(t);
  const file = require.resolve('../electron/main.cjs');
  const load = createRequire(file);
  const app = Object.assign(new EventEmitter(), {
    getPath: () => dir, requestSingleInstanceLock: () => false, exit() {}, isPackaged: true,
  });
  const updater = new EventEmitter();
  const shell = { showItemInFolder() {} };
  const sys = { setOperationStore() {}, operationHistoryView: () => [], diskFree: async () => null };
  const mocks = {
    electron: { app, shell, net: {}, ipcMain: { handle() {} } },
    './updates/installed.cjs': { createInstalledUpdater: ({ canApply }) => {
      updater.canApply = canApply;
      return { check: async () => { if (!app.isPackaged) return false;
        try { await updater.checkForUpdates(); return true; } catch { return { ok: false, code: 'updateCheckFailed' }; } },
      download: async () => true, install: async () => updater.ready && canApply() ? updater.quitAndInstall() : false };
    } },
    './system.cjs': sys,
    './licensing/index.cjs': { createLicensing: () => ({ entitlements: { featureOf: () => null } }) },
  };
  const run = compileFunction(fs.readFileSync(file, 'utf8') +
    '\nreturn {channels,offers,exportHardware,exportMeasurements};', ['require', '__dirname', 'process']);
  const main = run(id => mocks[id] || load(id), path.dirname(file), { argv: [], env: {} });
  const call = (name, ...args) => dispatch(main.channels[name], {}, args, () => true);
  return { ...main, call, app, updater, shell, sys };
}

test('restart is gated by downloaded state and active changes, including quit and double click', async t => {
  const { call, app, sys, offers, updater } = fixture(t);
  let finish, installs = 0;
  updater.quitAndInstall = () => { installs++; return true; };
  assert.equal((await call('update:install')).code, 'notReady');
  offers.remember('junk', { ok: true, data: [{ key: 'userTemp' }] });
  sys.junkClean = () => new Promise(resolve => { finish = resolve; });
  const running = call('junk:clean', ['userTemp']);
  await new Promise(resolve => setImmediate(resolve));
  updater.ready = true;
  assert.equal((await call('update:install')).code, 'busy');
  app.emit('before-quit');
  assert.equal(updater.canApply(), false);
  assert.equal(installs, 0);
  finish({ ok: false, error: 'cancelled' });
  await running;
  // A canceled native quit (false) releases the same channel barrier; a malformed
  // response also fails closed. Only literal true holds it through exit.
  updater.quitAndInstall = () => false;
  assert.equal((await call('update:install')).ok, false);
  updater.quitAndInstall = () => ({ok:true});
  assert.equal((await call('update:install')).ok, false);
  updater.quitAndInstall = () => { installs++; return true; };
  await Promise.all([call('update:install'), call('update:install')]);
  assert.equal(installs, 1);
  assert.equal((await call('junk:clean', ['userTemp'])).code, 'busy');
});

test('an offline packaged check cannot mean development mode', async t => {
  const { call, app, updater } = fixture(t);
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  assert.equal((await call('update:check')).code, 'updateCheckFailed');
  updater.checkForUpdates = async () => ({});
  assert.equal(await call('update:check'), true);
  app.isPackaged = false;
  assert.equal(await call('update:check'), false);
});

test('GPU shell failures preserve the download and cannot report launch success', async t => {
  const { call, sys, shell, offers } = fixture(t);
  offers.remember('gpu', { ok: true, data: [{ gpu: 'mock', newer: true, url: 'https://example.invalid' }] });
  sys.downloadGpuInstaller = async () => ({ ok: true, data: 'sample.exe' });
  const revealed = [];
  shell.showItemInFolder = file => revealed.push(file);
  for (const open of [async () => 'denied', async () => { throw new Error('denied'); }]) {
    shell.openPath = open;
    const r = await call('drv:gpuInstaller', 'mock');
    assert.deepEqual([r.ok, r.code, r.data], [false, 'gpuOpenFailed', 'sample.exe']);
  }
  assert.deepEqual(revealed, ['sample.exe', 'sample.exe']);
});

test('repeated exports preserve both prior files and local edits', t => {
  const main = fixture(t);
  for (const save of [() => main.exportHardware({ bios: {} }, 'csv'), main.exportMeasurements]) {
    const first = save().data;
    fs.appendFileSync(first, 'local edit');
    assert.notEqual(save().data, first);
    assert.match(fs.readFileSync(first, 'utf8'), /local edit$/);
  }
});

test('History returns locally before recovery, even when a status check stalls', async t => {
  const { call, sys } = fixture(t);
  let release;
  sys.operationHistory = () => new Promise(resolve => { release = resolve; });
  for (const n of [0, 1, 16, 17, 500]) {
    sys.operationHistoryView = () => Array.from({ length: n }, () => ({ at: new Date().toISOString() }));
    const result = await Promise.race([call('history:get'), new Promise(resolve => setImmediate(resolve))]);
    release();
    assert.equal(result?.length, n);
  }
});

test('bad nested entries are isolated and damaged history is preserved before an atomic append', async t => {
  const { validHistoryEntry } = await import('../src/domain/history-entry.mjs');
  const dir = temporary(t), file = path.join(dir, 'history.json');
  const entry = { action: 'drivers', at: new Date().toISOString() };
  for (const detail of [{ items: 'bad' }, { results: [null] }, { result: { data: { results: [{}, 'bad'] } } }])
    assert.equal(validHistoryEntry({ ...entry, detail }), false);
  assert.equal(validHistoryEntry({ ...entry, detail: { items: ['driver'] } }), true);
  const bytes = Buffer.from('[{"invalid":');
  fs.writeFileSync(file, bytes);
  const store = historyFileStore(file);
  assert.equal(store.read()[0].action, 'historyDamaged');
  store.add('restore', { restore: 'recent' });
  assert.deepEqual(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.bak')))), bytes);
  const before = fs.readFileSync(file);
  const broken = historyFileStore(file, { ...fs, renameSync() { throw new Error('disk'); } });
  assert.throws(() => broken.add('clean', {}), /disk/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('history preserves partial cleanup, and a partial result is never credited', async t => {
  const { call, offers, sys } = fixture(t);
  offers.remember('junk', { ok: true, data: [{ key: 'userTemp' }, { key: 'winTemp', admin: true }] });
  sys.junkClean = async () => ({ ok: true, operationId: 'abc', data: {
    skipped: 2, busy: [], adminError: 'private failure message', completed: ['userTemp'], freed: 500,
  } });
  const result = await call('junk:clean', ['userTemp', 'winTemp']);
  assert.equal(result.data.onDisk, null);
  const actions = await call('history:get');
  const d = actions[0].detail;
  assert.equal(d.operationId, 'abc');
  assert.deepEqual(d.completed, ['userTemp']);
  assert.equal(d.skipped, 2);
  const a = buildCustomerReport({ actions }).actions[0];
  assert.deepEqual([a.adminFailed, a.skipped, a.results[0].state], [true, true, 'notConfirmed']);
  assert.doesNotMatch(customerReport({ actions }, 'en'), /private failure/);
});

test('combined cleanup preserves service correlation, category counts and honest phase progress', async t => {
  const { call, offers, sys } = fixture(t);
  const file = require.resolve('../electron/features/cleanup.cjs');
  const run = compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module']);
  const service = require('../electron/privilege/service.cjs');
  const store = createOperationStore({ file: path.join(temporary(t), 'ops.json') });
  service.setOperationStore(store);
  t.after(() => service.setOperationStore(null));
  const mocks = {
    '../infra/powershell.cjs': { runPS: async () => ({ ok: true, data: { freed: 50e6, skipped: 2 } }) },
    '../privilege/operations.cjs': { JUNK: '', CLEAN_OP: '' },
    '../privilege/service.cjs': { privileged: async request => {
      const operationId = store.begin(request);
      const response = { ok: true, data: { freed: 10e6, skipped: 3, busy: ['wuCache'] }, operationId };
      store.settle(operationId, response);
      return response;
    } },
  };
  const mod = {};
  run(id => mocks[id], mod);
  const progress = [];
  sys.junkClean = (keys, notify) => mod.exports.junkClean(keys, event => { progress.push(event); notify(event); });
  sys.operationHistoryView = service.operationHistoryView;
  const keys = ['userTemp', 'winTemp', 'wuCache'];
  offers.remember('junk', { ok: true, data: keys.map(key => ({ key, admin: key !== 'userTemp' })) });
  const r = await call('junk:clean', keys);
  assert.deepEqual(progress, [
    { phase: 'clean-user', processed: 0, total: 3 },
    { phase: 'clean-admin', processed: 1, total: 3 },
  ]);
  assert.deepEqual(r.data.busy, ['wuCache']);
  assert.deepEqual(r.data.completed, ['userTemp', 'winTemp']);
  const actions = await call('history:get');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].detail.operationId, store.read()[0].id);
  assert.equal(actions[0].detail.freed, 60e6);
  assert.equal(actions[0].detail.skipped, 5);
  assert.equal(buildCustomerReport({ actions }).actions[0].busy, true);
});

test('manual restore outcomes agree across IPC, History and both HTML languages', async t => {
  const { call, sys } = fixture(t);
  const { restoreOutcome } = await import('../src/domain/restore-outcome.mjs');
  for (const data of ['created', 'recent', 'unavailable']) {
    sys.createRestorePoint = async () => ({ ok: true, data });
    await call('restore:create');
    const h = (await call('history:get'))[0];
    assert.equal(restoreOutcome(h), data);
    assert.equal(buildCustomerReport({ actions: [h] }).actions[0].restore, data);
  }
  const input = { generatedAt: new Date().toISOString(), actions: await call('history:get') };
  for (const lang of ['en', 'he']) assert.equal(await renderInWorker({ ...input, lang }), customerReport(input, lang));
});

test('a lost response is unknown even if the transport reports ok=false', () => {
  for (const reason of [{ code: 'noAnswer' }, { stopped: false }]) {
    const detail = { op: 'restore', operationState: 'unknown', result: { ok: false, ...reason } };
    const actions = [{ action: 'serviceOperation', at: new Date().toISOString(), detail }];
    assert.equal(buildCustomerReport({ actions }).actions[0].operationState, 'unknown');
  }
});

test('rotation normalization never resets the displayed check count, including on restart', async t => {
  const file = path.join(temporary(t), 'ops.json');
  createOperationStore({ file }).begin({ op: 'clean' });
  let checks = 0;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const [entry] = await createOperationStore({ file }).recover(async () => { checks++; });
    assert.equal(recoveryAttemptsOf(entry), attempt);
    assert.equal(checks, attempt);
  }
});

test('every pre-change rest sample must be within seven days, including median members', () => {
  const t = Date.UTC(2026, 11, 1), day = 86400000, metric = 'restCpuTempC';
  const rest = (offset, value) => M.record({ metric, at: new Date(t + offset).toISOString(), value,
    method: 'restSampling', conditions: { loadBand: 'rest', seconds: 20, samples: 10 } });
  const after = rest(day, 40);
  const rows = [rest(-30 * day, 70), rest(-29 * day, 70), rest(-day, 40), after];
  assert.equal(M.aroundChange(metric, t, rows).state, 'same');
  assert.equal(M.aroundChange(metric, t, [rest(-7 * day, 70), after]).state, 'better');
  assert.equal(M.aroundChange(metric, t, [rest(-7 * day - 1, 70), after]).reason, 'beforeTooOld');
});
