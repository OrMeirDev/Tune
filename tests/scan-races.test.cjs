// Scan/action race guards (domain/scan-races.mjs): an earlier-started scan
// finishing last must be discarded, and the action lock must be held through
// the post-action reload.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'src', 'domain', 'scan-races.mjs')).href);
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('older scan finishing last is discarded: not published, not fresh, not cached', async () => {
  const { createGenerationGuard } = await load();
  const guard = createGenerationGuard();
  const published = [];
  const fresh = [];
  const cached = [];
  // Mirrors the loader shape in useScanResults: publish only if still current.
  const loadSource = async (key, fetchResult) => {
    const g = guard.begin(key);
    const r = await fetchResult;
    if (!guard.isCurrent(key, g)) return 'discarded';
    published.push(r); fresh.push(key); cached.push(r);
    return 'published';
  };
  const a = deferred(); const b = deferred();
  const scanA = loadSource('wu', a.promise); // started first
  const scanB = loadSource('wu', b.promise); // started second (newer)
  b.resolve('newer-results');
  assert.equal(await scanB, 'published');
  a.resolve('older-results'); // older finishes last
  assert.equal(await scanA, 'discarded');
  assert.deepEqual(published, ['newer-results']);
  assert.deepEqual(cached, ['newer-results']);
  assert.deepEqual(fresh, ['wu']);
});

test('generations are per-source: a junk rescan does not discard a startup scan', async () => {
  const { createGenerationGuard } = await load();
  const guard = createGenerationGuard();
  const gStartup = guard.begin('startup');
  guard.begin('junk');
  guard.begin('junk');
  assert.equal(guard.isCurrent('startup', gStartup), true);
});

test('lock held until reload resolves: action does not settle during rescan', async () => {
  const { runActionWithReload } = await load();
  const reload = deferred();
  let settled = false;
  const run = runActionWithReload(
    async () => ({ ok: true, data: {} }),
    () => ({ text: 'installed', reload: reload.promise }),
  ).then((out) => { settled = true; return out; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'must stay locked while the rescan is pending');
  reload.resolve();
  const out = await run;
  assert.equal(settled, true);
  assert.equal(out.r.ok, true);
  assert.equal(out.text, 'installed');
  assert.equal(out.reloadError, null);
});

test('reload failure does not turn a successful action into a failure', async () => {
  const { runActionWithReload } = await load();
  const out = await runActionWithReload(
    async () => ({ ok: true, data: {} }),
    () => ({ text: 'cleaned', reload: Promise.reject(new Error('scan failed')) }),
  );
  assert.equal(out.r.ok, true);
  assert.equal(out.text, 'cleaned');
  assert.match(String(out.reloadError), /scan failed/);
});

test('failed or cancelled action runs no reload and no success text', async () => {
  const { runActionWithReload } = await load();
  let doneCalls = 0;
  const done = () => { doneCalls += 1; return { text: 'x', reload: Promise.resolve() }; };
  const failed = await runActionWithReload(async () => ({ ok: false, error: 'nope' }), done);
  assert.equal(failed.r.ok, false);
  assert.equal(failed.text, null);
  const cancelled = await runActionWithReload(async () => ({ ok: true, cancelled: true }), done);
  assert.equal(cancelled.text, null);
  assert.equal(doneCalls, 0);
});

test('plain string done (no reload) still works', async () => {
  const { runActionWithReload } = await load();
  const out = await runActionWithReload(async () => ({ ok: true, data: 1 }), () => 'saved');
  assert.equal(out.text, 'saved');
  assert.equal(out.reloadError, null);
});

test('failed cached refresh: rescan enabled, destructive action locked, stale ends', async () => {
  const { refreshDisabled, actionDisabled } = await load();
  // While cached data is merely stale (refresh in flight): actions wait,
  // but Rescan/Recheck must never be locked by 'stale' alone.
  assert.equal(refreshDisabled('stale'), false);
  assert.equal(actionDisabled('stale', false), true);
  // After the refresh fails, fromCache clears (stale ends, busy back to null)
  // and sources[key]='error' keeps the destructive action locked while
  // Rescan stays available for retry.
  assert.equal(refreshDisabled(null), false);
  assert.equal(actionDisabled(null, true), true);
  // Real in-flight work still locks refresh (no double scan from the button).
  assert.equal(refreshDisabled('clean'), true);
  assert.equal(actionDisabled('clean', false), true);
  // Healthy fresh state: both available.
  assert.equal(refreshDisabled(null), false);
  assert.equal(actionDisabled(null, false), false);
});

// --- Review corrections: controller-level (hooks use this controller) ---
test('refresh-pending immediately disables destructive, before any stale marking', async () => {
  const { createScanController, actionDisabled } = await load();
  const seen = [];
  const c = createScanController({ onPendingChange: (s) => seen.push([...s]) });
  const g = c.begin('junk'); // synchronous
  assert.equal(c.isPending('junk'), true);
  assert.equal(actionDisabled(null, false, c.isPending('junk')), true);
  assert.deepEqual(seen.at(-1), ['junk']);
  c.settle('junk', g, { fresh: true });
  assert.equal(c.isPending('junk'), false);
  assert.equal(actionDisabled(null, false, c.isPending('junk')), false);
});

test('whole-scan generations allocated before awaits: late sub-scan cannot overtake', async () => {
  const { createScanController } = await load();
  const c = createScanController();
  const gens1 = c.beginAll(['hw', 'wu', 'junk']); // scan 1 start
  const gens2 = c.beginAll(['hw', 'wu', 'junk']); // scan 2 starts before scan1 awaits finish
  for (const k of ['hw', 'wu', 'junk']) {
    assert.equal(c.settle(k, gens1[k], { fresh: true }), false, `${k} stale discarded`);
    assert.equal(c.guard.hasFresh(k), false);
    assert.equal(c.settle(k, gens2[k], { fresh: true }), true);
  }
});

test('cached-after-fresh discarded; cached before scan applies', async () => {
  const { createScanController } = await load();
  const c = createScanController();
  const at0 = c.guard.snapshot(['wu']);
  assert.equal(c.guard.canApplyCached('wu', at0), true);
  const g = c.begin('wu');
  assert.equal(c.guard.canApplyCached('wu', at0), false, 'scan started since request');
  c.settle('wu', g, { fresh: true });
  assert.equal(c.guard.canApplyCached('wu', c.guard.snapshot(['wu'])), false, 'fresh exists');
});

test('rejected promises fail closed via safeCall; reload reject distinct from action', async () => {
  const { safeCall, runActionWithReload } = await load();
  assert.deepEqual(await safeCall(() => Promise.reject(new Error('ipc died'))), { ok: false, error: 'ipc died' });
  assert.equal((await safeCall(() => null)).ok, false);
  const out = await runActionWithReload(async () => ({ ok: true, data: {} }),
    () => ({ text: 'done', reload: Promise.reject(new Error('rescan died')) }));
  assert.equal(out.r.ok, true); assert.match(String(out.reloadError), /rescan died/);
  const out2 = await runActionWithReload(async () => ({ ok: true, data: {} }),
    () => ({ text: 'done', reload: Promise.resolve({ ok: false, error: 'wu failed' }) }));
  assert.equal(out2.r.ok, true); assert.match(String(out2.reloadError), /wu failed/);
});

test('double submit: second action blocked while first + reload in flight', async () => {
  const { runActionWithReload } = await load();
  // Mirrors useOperations inFlight gate around runActionWithReload.
  let inFlight = false; let runs = 0;
  const act = async (fn, done) => {
    if (inFlight) return { ok: false, error: 'busy' };
    inFlight = true;
    try { return (await runActionWithReload(fn, done)).r; } finally { inFlight = false; }
  };
  const reload = deferred();
  const first = act(async () => { runs += 1; return { ok: true, data: {} }; },
    () => ({ text: 'x', reload: reload.promise }));
  await new Promise((r) => setImmediate(r));
  const second = await act(async () => { runs += 1; return { ok: true }; }, () => 'y');
  assert.equal(second.error, 'busy'); assert.equal(runs, 1);
  reload.resolve(); assert.equal((await first).ok, true);
});

test('static wiring: hooks use controller, locked(), reloadError, service reload in lock', () => {
  const fs = require('node:fs');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const scan = read('src/app/useScanResults.js');
  assert.match(scan, /createScanController/);
  assert.match(scan, /beginAll\(ALL_KEYS\)/);
  assert.match(scan, /canApplyCached/);
  assert.match(scan, /safeCall/);
  assert.match(scan, /reloadErrors/);
  const ops = read('src/app/useOperations.js');
  assert.match(ops, /reloadError/);
  const cmds = read('src/app/useCommands.js');
  assert.match(cmds, /reload: \[loadService\(\), loadPerf\(\)\]/);
  const app = read('src/App.jsx');
  assert.match(app, /lockWhile\(locked\('junk'\)\)/);
  assert.match(app, /lockWhile\(locked\('startup'\)\)/);
});

test('whole-scan epoch: older overlapping full scan cannot overwrite progress/end/cache', async () => {
  const { createScanController } = await load();
  const c = createScanController();
  // Mirrors fullScan: step/end/cache writes gated on epoch currency.
  const ui = { step: 0, running: false, at: null, cachedAt: null };
  const run = async (gate) => {
    const epoch = c.beginScan();
    const step = (n) => { if (c.isCurrentScan(epoch)) ui.step = n; };
    step(1); await gate.promise; step(3);
    if (!c.isCurrentScan(epoch)) return 'superseded';
    ui.running = false; ui.at = epoch; ui.cachedAt = epoch;
    return 'ended';
  };
  const a = deferred(); const b = deferred();
  ui.running = true;
  const scanA = run(a); const scanB = run(b);
  b.resolve(); assert.equal(await scanB, 'ended');
  assert.deepEqual([ui.step, ui.at, ui.cachedAt], [3, 2, 2]);
  a.resolve(); assert.equal(await scanA, 'superseded');
  assert.deepEqual([ui.step, ui.running, ui.at, ui.cachedAt], [3, false, 2, 2], 'older scan changed nothing');
});

test('action guard matrix: pending/stale/error/unchecked dependency disables, ok enables', async () => {
  const { actionGuardDisabled } = await load();
  const ok = { hw: 'ok', wu: 'ok', gpu: 'ok', bios: 'ok', recs: 'ok' };
  const none = () => false;
  assert.equal(actionGuardDisabled(ok, none, ['wu', 'hw']), false);
  assert.equal(actionGuardDisabled(ok, (k) => k === 'wu', ['wu', 'hw']), true, 'pending/stale wu');
  assert.equal(actionGuardDisabled({ ...ok, gpu: 'error' }, none, ['gpu', 'hw']), true, 'failed gpu');
  assert.equal(actionGuardDisabled({ ...ok, bios: undefined }, none, ['bios', 'hw']), true, 'unchecked bios');
  assert.equal(actionGuardDisabled({ ...ok, hw: 'error' }, none, ['wu', 'hw']), true, 'failed hw dependency');
  assert.equal(actionGuardDisabled({ ...ok, bios: 'error' }, none, ['wu', 'hw']), false, 'unrelated bios does not block wu');
  assert.equal(actionGuardDisabled(null, none, ['hw']), true);
});

test('static wiring: epoch gates step/end/cache; updates/rec guards per dependency', () => {
  const fs = require('node:fs');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const scan = read('src/app/useScanResults.js');
  assert.match(scan, /beginScan\(\)/);
  assert.match(scan, /isCurrentScan\(epoch\)\) setScan/);
  assert.match(scan, /if \(!controller\.isCurrentScan\(epoch\)\) return;/);
  assert.match(scan, /sources\[key\] === 'error'/);
  const upd = read('src/features/updates/UpdatesPage.jsx');
  for (const dep of ["guard(['bios', 'hw'])", "guard(['wu', 'hw'])", "guard(['gpu', 'hw'])", "guard(['hw'])"]) {
    assert.ok(upd.includes(dep), dep);
  }
  const app = read('src/App.jsx');
  assert.match(app, /actionGuardDisabled\(sources, locked, keys\)/);
  assert.equal(app.split("applyDisabled={actionGuardDisabled(sources, locked, ['recs'])}").length - 1, 2);
  assert.ok(app.includes("biosDisabled={actionGuardDisabled(sources, locked, ['hw', 'bios'])}"));
  const finding = read('src/features/diagnostics/FindingRow.jsx');
  assert.ok(finding.includes('disabled={!!busy || biosDisabled} onClick={onBiosDownload}'));
  assert.ok(finding.includes('disabled={!!busy || applyDisabled} onClick={() => onApply(r)}'));
  assert.ok(read('src/features/diagnose/DiagnosePage.jsx').includes('disabled={!!busy || applyDisabled} onClick={() => onAction(a, rec)}'));
});
test('bad IPC success flags never authorize a fresh result or success callback', async () => {
  const {safeCall,runActionWithReload}=await load();
  for(const malformed of [{ok:'false'},{ok:1},{},[],{ok:null}]) {
    assert.equal((await safeCall(()=>malformed)).ok,false);
    let calls=0;
    const out=await runActionWithReload(()=>malformed,()=>{calls++;return 'done';});
    assert.equal(out.r.ok,false);assert.equal(calls,0);
  }
});
test('nested reload failures and rejected sibling promises preserve the action outcome and wait for all', async () => {
  const {runActionWithReload}=await load();
  const later=deferred();
  let complete=false;
  const result=runActionWithReload(()=>({ok:true}),()=>({text:'done',reload:[Promise.reject(new Error('service failed')),later.promise]})).then(x=>{complete=true;return x;});
  await new Promise(r=>setImmediate(r));assert.equal(complete,false);
  later.resolve({ok:true}); assert.match(String((await result).reloadError),/service failed/);
  const out=await runActionWithReload(()=>({ok:true}),()=>({text:'done',reload:Promise.resolve([{ok:true},[{ok:false,error:'perf failed'}]])}));
  assert.equal(out.r.ok,true);assert.match(String(out.reloadError),/perf failed/);
});
test('driver refresh reports either check failure even if the other succeeded', async () => {
  const {combineCheckResults}=await load();
  assert.equal(combineCheckResults({ok:false,error:'hw failed'},{ok:true}).error,'hw failed');
  assert.equal(combineCheckResults({ok:true},{ok:false,error:'wu failed'}).error,'wu failed');
  assert.equal(combineCheckResults({ok:true},{ok:true}).ok,true);
});
test('cleanup rescan click does not pass a DOM event as a preallocated generation, updates guard defaults locked', () => {
  const fs=require('node:fs'), read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  assert.match(read('src/App.jsx'),/onRescan=\{\(\) => loadJunk\(\)\}/);
  assert.match(read('src/features/updates/UpdatesPage.jsx'),/guard = \(\) => true/);
  assert.match(read('src/app/useScanResults.js'),/return combineCheckResults\(h, w\)/);
});
