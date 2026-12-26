// Recovery review: unresolved records can be listed safely and re-asked
// about through the existing status query only. Synthetic records only; no
// Electron, Windows, service pipe or network. Negative cases first: unknown
// or malformed input, failed I/O and a full cap must all fail closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOperationStore } = require('../electron/infra/operation-store.cjs');
const { createRecoveryReview } = require('../electron/infra/recovery-review.cjs');
const { createChannels } = require('../electron/ipc/channels.cjs');
const { createOffers } = require('../electron/ipc/offers.cjs');
const { dispatch, isTrustedSender, INVALID, REFUSED } = require('../electron/ipc/guard.cjs');
const { createEntitlements, FEATURE_OF } = require('../electron/licensing/entitlements.cjs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const token = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2026-12-25T00:00:00.000Z');

function storeWith(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-recovery-review-'));
  const file = path.join(dir, 'operations.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  let tokens = 0;
  return {
    dir, file,
    store: createOperationStore({ file, now: () => new Date(NOW).toISOString(), uuid: () => id(9999) }),
    nextToken: () => token(++tokens),
  };
}
const row = (n, over = {}) => ({
  id: id(n), op: 'clean', state: 'unknown',
  startedAt: new Date(NOW - n * 3600000).toISOString(), ...over,
});
const reviewOf = (w, reconcile) => createRecoveryReview({
  store: w.store, reconcile, now: () => NOW, token: w.nextToken,
});

test('listing is safe: category/state/age/attempts only, no identifiers, errors or paths', () => {
  const w = storeWith([
    row(1, { state: 'running', recoveryAttempts: 2, result: { ok: false, error: 'SECRET-ERROR C:\\Users\\x\\file' } }),
    row(2, { op: 'drivers', state: 'interrupted' }),
    row(3, { state: 'completed', result: { ok: true } }),
    row(4, { state: 'failed', result: { ok: false, error: 'SECRET-ERROR' } }),
  ]);
  const view = reviewOf(w, async () => {}).view();
  assert.equal(view.ok, true);
  assert.equal(view.items.length, 2, 'only unresolved records are listed');
  assert.deepEqual(view.cap, { used: 2, limit: 500, full: false, known: true });
  assert.equal(view.checkBatch, 16);
  assert.deepEqual(Object.keys(view.items[0]).sort(), ['ageMs', 'attempts', 'op', 'state', 'token']);
  const text = JSON.stringify(view);
  for (const secret of [id(1), id(2), 'SECRET-ERROR', 'C:\\\\Users', 'result', 'error']) {
    assert.ok(!text.includes(secret), `listing must not contain ${secret}`);
  }
  assert.notEqual(view.items[0].token, id(2));
  // oldest first
  assert.equal(view.items[0].op, 'drivers');
  assert.equal(view.items[1].attempts, 2);
});

test('malformed local index fails closed: unavailable, never an empty claim', async () => {
  const w = storeWith([]);
  fs.writeFileSync(w.file, '[{"id":"not-an-id","op":"clean","state":"unknown","startedAt":"x"}]');
  let asked = 0;
  const review = reviewOf(w, async () => { asked += 1; });
  const view = review.view();
  assert.equal(view.unavailable, true);
  assert.equal(view.cap.known, false);
  assert.deepEqual(await review.reconcileAll(), {
    ok: false, outcome: 'unavailable', resolved: 0, view: review.view(),
  });
  assert.equal(asked, 0, 'nothing is queried when the index cannot be read');
});

test('per-item reconcile resolves only through an established status answer', async () => {
  const w = storeWith([row(1, { state: 'interrupted' }), row(2)]);
  const asked = [];
  const review = reviewOf(w, async (operationId) => {
    asked.push(operationId);
    await w.store.recoverOne(async (q) => ({
      ok: true, data: { id: q, op: 'clean', state: 'completed', result: { ok: true } },
    }), operationId);
  });
  const view = review.view();
  const target = view.items.find((i) => i.state === 'interrupted');
  const result = await review.reconcileOne(target.token);
  assert.deepEqual(asked, [id(1)], 'only the main-found record behind the token is asked about');
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.view.items.length, 1);
  assert.equal(w.store.read().find((r) => r.id === id(1)).state, 'completed');
  assert.equal(w.store.read().find((r) => r.id === id(2)).state, 'unknown');
});

test('an answer that cannot establish an outcome leaves the record unresolved', async () => {
  for (const answer of [
    null,
    { ok: false, code: 'noAnswer' },
    { ok: true, data: { id: id(77), op: 'clean', state: 'completed', result: { ok: true } } },
    { ok: true, data: { id: id(1), op: 'drivers', state: 'completed', result: { ok: true } } },
    { ok: true, data: { id: id(1), op: 'clean', state: 'completed' } },
    { ok: true, data: { id: id(1), op: 'clean', state: 'done', result: { ok: true } } },
  ]) {
    const w = storeWith([row(1)]);
    const review = reviewOf(w, (operationId) => w.store.recoverOne(async () => answer, operationId));
    const result = await review.reconcileOne(review.view().items[0].token);
    assert.equal(result.outcome, 'stillUnresolved', JSON.stringify(answer));
    assert.equal(w.store.read()[0].state, 'unknown');
    assert.equal(result.view.items.length, 1);
  }
});

test('unknown, stale or malformed tokens run nothing', async () => {
  const w = storeWith([row(1)]);
  let asked = 0;
  const review = reviewOf(w, async () => { asked += 1; });
  const first = review.view().items[0].token;
  review.view(); // a new listing retires earlier tokens
  for (const bad of [first, id(1), 'not-a-token', '', null, 42, { token: first }]) {
    const result = await review.reconcileOne(bad);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'unknownItem');
  }
  assert.equal(asked, 0);
  assert.equal(w.store.read()[0].state, 'unknown');
});

test('repeated and concurrent reconciles are serialized; identical repeats coalesce', async () => {
  const w = storeWith([row(1), row(2), row(3)]);
  let active = 0; let maxActive = 0; const order = [];
  const review = reviewOf(w, async (operationId) => {
    active += 1; maxActive = Math.max(maxActive, active); order.push(operationId || 'all');
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
  });
  const [a, b] = review.view().items;
  const results = await Promise.all([
    review.reconcileOne(a.token), review.reconcileOne(a.token),
    review.reconcileOne(b.token), review.reconcileAll(), review.reconcileAll(),
  ]);
  assert.equal(maxActive, 1, 'never two status checks at once');
  assert.equal(order.length, 1, 'identical repeats coalesce; distinct requests are not queued');
  assert.ok(results.slice(0,2).every(r=>r.outcome === 'stillUnresolved'));
  assert.ok(results.slice(2).every(r=>r.ok === false && r.outcome === 'unavailable'));
});

test('failed I/O fails closed: no query, no state change, honest outcome', async () => {
  // Attempts cannot be persisted (the temp path is blocked): the existing
  // store must not query at all.
  const w = storeWith([row(1)]);
  fs.mkdirSync(`${w.file}.tmp`);
  let queried = 0;
  await assert.rejects(w.store.recoverOne(async () => { queried += 1; }, id(1)));
  assert.equal(queried, 0);
  assert.equal(w.store.read()[0].state, 'unknown');

  // The injected status query itself failing is "unavailable", not resolved.
  const w2 = storeWith([row(1)]);
  const review = reviewOf(w2, async () => { throw new Error('synthetic I/O failure'); });
  const result = await review.reconcileOne(review.view().items[0].token);
  assert.deepEqual([result.ok, result.outcome], [false, 'unavailable']);
  assert.equal(w2.store.read()[0].state, 'unknown');
  assert.equal(result.view.items.length, 1);
});

test('reconcile-all is bounded to one existing window pass', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => row(i + 1));
  const w = storeWith(rows);
  let passes = 0; let queried = 0;
  const review = reviewOf(w, async (operationId) => {
    assert.equal(operationId, null);
    passes += 1;
    await w.store.recover(async () => { queried += 1; return null; });
  });
  const result = await review.reconcileAll();
  assert.equal(passes, 1);
  assert.equal(queried, 16, 'the existing rotating window, not all 40');
  assert.equal(result.outcome, 'stillUnresolved');
  assert.equal(result.view.cap.used, 40);
});

test('a full cap is shown and cannot be bypassed, deleted or evicted around', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => row(i + 1));
  const w = storeWith(rows);
  const review = reviewOf(w, async () => { throw new Error('synthetic failure'); });
  const view = review.view();
  assert.deepEqual(view.cap, { used: 500, limit: 500, full: true, known: true });
  assert.equal(view.items.length, 500);
  assert.throws(() => w.store.begin({ op: 'clean' }), /too many operations/);
  const result = await review.reconcileAll();
  assert.equal(result.outcome, 'unavailable');
  assert.equal(w.store.read().length, 500, 'nothing was evicted to make room');
  assert.throws(() => w.store.begin({ op: 'clean' }), /too many operations/);
});

test('renderer normalization drops malformed and sensitive fields safely', async () => {
  const { normalizeRecoveryView, ageBucket, announcementKey } = await import('../src/domain/recovery-review.mjs');
  for (const bad of [null, undefined, 42, 'x', [], {}, { items: 'no' }, { unavailable: true, items: [] }]) {
    const view = normalizeRecoveryView(bad);
    assert.equal(view.unavailable, true, JSON.stringify(bad));
    assert.equal(view.cap.known, false);
  }
  const view = normalizeRecoveryView({
    ok: true, cap: { used: 3 }, checkBatch: 9999,
    items: [
      { token: token(1), op: 'clean', state: 'unknown', ageMs: 7200000, attempts: 2, id: id(1), result: { error: 'SECRET' }, path: 'C:\\x' },
      { token: token(1), op: 'clean', state: 'unknown' },
      { token: 'bad', op: 'clean', state: 'unknown' },
      { token: token(2), op: 'evil-category', state: 'interrupted', ageMs: -5, attempts: 'many' },
      { token: token(3), op: 'clean', state: 'completed' },
      null, 'junk',
    ],
  });
  assert.equal(view.items.length, 2);
  assert.deepEqual(view.items[1], { token: token(2), op: 'unknown', state: 'interrupted', ageMs: null, attempts: 0 });
  assert.equal(view.checkBatch, 16);
  assert.equal(view.truncated, true);
  assert.ok(!JSON.stringify(view).includes('SECRET'));
  assert.ok(!JSON.stringify(view).includes(id(1)));
  assert.deepEqual(ageBucket(null), { key: 'rr.ageUnknown', n: 0 });
  assert.equal(ageBucket(30 * 60000).key, 'rr.ageMinutes');
  assert.equal(ageBucket(50 * 3600000).key, 'rr.ageDays');
  assert.equal(announcementKey({ ok: true, outcome: 'resolved' }), 'rr.annResolved');
  assert.equal(announcementKey({ outcome: 'whatever' }), 'rr.annUnavailable');
  assert.equal(announcementKey(null), 'rr.annUnavailable');
});

test('keyboard flow logic: arrows wrap, Home/End jump, Escape returns to heading', async () => {
  const { nextItemIndex, escapeTarget } = await import('../src/domain/recovery-review.mjs');
  assert.equal(nextItemIndex(0, 3, 'ArrowDown'), 1);
  assert.equal(nextItemIndex(2, 3, 'ArrowDown'), 0);
  assert.equal(nextItemIndex(0, 3, 'ArrowUp'), 2);
  assert.equal(nextItemIndex(1, 3, 'Home'), 0);
  assert.equal(nextItemIndex(1, 3, 'End'), 2);
  assert.equal(nextItemIndex(9, 3, 'ArrowDown'), 1);
  assert.equal(nextItemIndex(0, 0, 'ArrowDown'), -1);
  assert.equal(escapeTarget('Escape'), 'heading');
  assert.equal(escapeTarget('Enter'), null);
});

test('IPC: strict shapes, no-arg channels, and only main-issued tokens run', async () => {
  const calls = [];
  const sys = {
    operationRecoveryView: () => { calls.push(['list']); return { ok: true, items: [] }; },
    operationRecoveryReconcile: (t) => { calls.push(['one', t]); return { ok: true, outcome: 'stillUnresolved' }; },
    operationRecoveryReconcileAll: () => { calls.push(['all']); return { ok: true, outcome: 'none' }; },
  };
  const entitlements = createEntitlements({ policy: 'enforce', license: () => ({ state: 'none', features: [] }) });
  const channels = createChannels({
    sys, offers: createOffers(), warmOr: (_k, fn) => fn(), progressTo: () => () => {},
    history: { add: () => 'x', read: () => [] },
    measurements: { add: () => {}, addDiskPair: () => {}, view: () => ({}) },
    licensing: {}, entitlements: { check: entitlements.check, featureOf: (c) => FEATURE_OF[c] || null },
    settings: { get: () => ({}), save: () => {}, pickDir: () => {} },
    shell: { openPath: () => {}, showItemInFolder: () => {}, openExternal: () => {} },
    cache: { read: () => ({}), write: () => {} },
    updater: { check: () => false, download: () => null, install: () => {} },
    appVersion: () => '0', serviceDir: () => '',
    exportHardware: () => {}, exportMeasurements: () => {}, exportCustomerReport: () => {},
  });
  const mainFrame={url:'file:///tune/index.html'}, webContents={mainFrame};
  const event={sender:webContents,senderFrame:mainFrame};
  const trusted=e=>isTrustedSender(e,{webContents,pageUrl:mainFrame.url});
  const call = (name, ...args) => dispatch(channels[name], event, args, trusted);
  for (const other of [{sender:{mainFrame},senderFrame:mainFrame},{sender:webContents,senderFrame:{url:mainFrame.url}}])
    assert.deepEqual(await dispatch(channels['recovery:reconcile'],other,[token(1)],trusted),REFUSED);
  assert.equal(calls.length,0,'a token from another window or frame is refused');
  for (const [name, args] of [
    ['recovery:list', ['x']], ['recovery:reconcileAll', [token(1)]],
    ['recovery:reconcile', []], ['recovery:reconcile', ['not-a-token']],
    ['recovery:reconcile', [token(1), 'extra']], ['recovery:reconcile', [{ id: id(1) }]],
    ['recovery:reconcile', [42]],
  ]) assert.deepEqual(await call(name, ...args), INVALID, name);
  assert.equal(calls.length, 0, 'malformed requests run nothing');
  // Recovery is never entitlement-gated, even under an enforcing policy.
  assert.equal((await call('recovery:list')).ok, true);
  assert.equal((await call('recovery:reconcile', token(1))).outcome, 'stillUnresolved');
  assert.equal((await call('recovery:reconcileAll')).outcome, 'none');
  assert.deepEqual(calls, [['list'], ['one', token(1)], ['all']]);
});

test('wiring: preload, History integration, a11y, RTL glass, EN+HE strings', () => {
  const preload = read('electron/preload.cjs');
  for (const name of ['recoveryList', 'recoveryReconcile', 'recoveryReconcileAll']) assert.ok(preload.includes(name), name);
  for (const channel of ['recovery:list', 'recovery:reconcile', 'recovery:reconcileAll']) {
    assert.ok(preload.includes(channel) && read('electron/ipc/channels.cjs').includes(`'${channel}'`), channel);
  }
  assert.ok(read('src/features/history/HistoryPage.jsx').includes('<RecoveryReview'));
  const page = read('src/features/history/RecoveryReview.jsx');
  for (const needle of ['aria-live="polite"', 'role="status"', 'aria-busy', 'tabIndex={-1}', 'escapeTarget', 'nextItemIndex', 'aria-label', 'recoveryReconcile(item.token)', 'recoveryReconcileAll()']) {
    assert.ok(page.includes(needle), needle);
  }
  assert.ok(!page.includes('operationId'), 'the page never holds an operation ID');
  const css = read('src/styles.css');
  for (const needle of ['.recovery-panel', 'backdrop-filter', ':focus-visible', 'padding-inline', 'justify-self: end']) {
    assert.ok(css.includes(needle), needle);
  }
  const i18n = read('src/i18n.js');
  const keys = [...i18n.matchAll(/'(rr\.[A-Za-z]+)':/g)].map((m) => m[1]);
  const counts = {};
  for (const key of keys) counts[key] = (counts[key] || 0) + 1;
  assert.ok(Object.keys(counts).length >= 25);
  for (const [key, n] of Object.entries(counts)) assert.equal(n, 2, `${key} must exist in English and Hebrew`);
});

test('wiring: reconcile invokes only the existing status query; no override path exists', () => {
  const service = read('electron/privilege/service.cjs');
  assert.ok(service.includes("serviceCall({ op: 'operationStatus', operationId: id }"));
  assert.ok(service.includes('store.recoverOne(query, operationId)'));
  assert.ok(service.includes('store.recover(query)'));
  assert.ok(service.includes("['running', 'unknown'].includes(r.state)"), 'existing history read trigger remains unchanged');
  for (const rel of ['electron/infra/recovery-review.cjs', 'src/features/history/RecoveryReview.jsx', 'src/domain/recovery-review.mjs']) {
    const code = read(rel);
    for (const banned of ['.settle(', '.begin(', 'privileged(', 'adminCall', 'markSuccess', 'evict(']) {
      assert.ok(!code.includes(banned), `${rel} must not contain ${banned}`);
    }
  }
  assert.ok(read('electron/system.cjs').includes('operationRecoveryReconcileAll'));
});
test('old listing token cannot execute after a replacement list even before queued work starts', async () => {
  const w=storeWith([row(1)]);let asked=0;
  const review=reviewOf(w,async()=>{asked++;});
  const old=review.view().items[0].token;
  const pending=review.reconcileOne(old);
  review.view();
  const result=await pending;
  assert.equal(asked,0);assert.equal(result.outcome,'unknownItem');
});
test('distinct request while checking is bounded and not queued for eventual execution', async () => {
  const w=storeWith([row(1),row(2)]);let release;
  const gate=new Promise(r=>{release=r;});let asked=0;
  const review=reviewOf(w,async()=>{asked++;await gate;});
  const [a,b]=review.view().items;
  const first=review.reconcileOne(a.token);
  await new Promise(r=>setImmediate(r));
  const others=[review.reconcileOne(b.token),review.reconcileAll()];
  release();
  const results=await Promise.all([first,...others]);
  assert.equal(asked,1);assert.ok(results.slice(1).every(r=>r.ok===false));
});
test('missing record is never confirmed by per-record or batch recovery',async()=>{
  for(const batch of [false,true]){
    const w=storeWith([row(1)]);
    const review=reviewOf(w,async()=>{fs.writeFileSync(w.file,'[]');});
    const result=await (batch?review.reconcileAll():review.reconcileOne(review.view().items[0].token));
    assert.equal(result.ok,false);assert.equal(result.outcome,'unavailable');
    assert.equal(result.resolved??0,0);
    assert.equal(result.view.unavailable,true,'do not simultaneously claim an empty confirmed list');
  }
});
test('status reply requires literal boolean outer success and consistent terminal state',async()=>{
  for(const [ok,state,resultOk] of [['true','completed',true],[true,'completed',false],[true,'failed',true]]){
    const w=storeWith([row(1)]);
    await w.store.recoverOne(async(q)=>({ok,data:{id:q,op:'clean',state,result:{ok:resultOk}}}),id(1));
    assert.equal(w.store.read()[0].state,'unknown');
  }
});
test('renderer never claims no waiting items or resolved from malformed IPC data',async()=>{
  const {normalizeRecoveryView,announcementKey}=await import('../src/domain/recovery-review.mjs');
  for(const bad of [{ok:false,items:[]},{items:[]},{ok:true,items:[],cap:{used:2}},{ok:true,items:[]}])
    assert.equal(normalizeRecoveryView(bad).unavailable,true);
  for(const bad of [{ok:false,outcome:'resolved'},{outcome:'resolved'},{ok:'true',outcome:'resolvedSome'},{ok:true,outcome:'resolvedSome',resolved:0}])
    assert.equal(announcementKey(bad),'rr.annUnavailable');
});
test('actual renderer handlers refuse duplicate checks and refresh while status check is active', async () => {
  const esbuild=require('esbuild'), Module=require('node:module');
  let checkCalls=0,loadCalls=0,release;
  const resultView={ok:true,items:[{token:token(1),op:'clean',state:'unknown',ageMs:0,attempts:0}],cap:{used:1},checkBatch:16};
  const gate=new Promise(r=>{release=r;});
  globalThis.__recoveryFakeApi={recoveryList:async()=>{loadCalls++;return resultView;},recoveryReconcile:async()=>{checkCalls++;await gate;return {ok:true,outcome:'stillUnresolved',view:resultView};},recoveryReconcileAll:async()=>{checkCalls++;return {ok:true,outcome:'stillUnresolved',view:resultView};}};
  const react="const slots=[];let i=0, effects=[];exports.reset=()=>{i=0;effects=[];};exports.effects=()=>effects;exports.useState=v=>{const k=i++;if(!(k in slots))slots[k]=v;return [slots[k],x=>{slots[k]=typeof x==='function'?x(slots[k]):x;}];};exports.useRef=v=>{const k=i++;if(!(k in slots))slots[k]={current:v};return slots[k];};exports.useCallback=f=>f;exports.useEffect=(f,deps)=>{f.deps=deps;effects.push(f);};";
  const stubs=[[/^react$/,react],[/^react\/jsx-runtime$/,"exports.jsx=exports.jsxs=(type,props)=>({type,props});exports.Fragment='fragment';"],[/^lucide-react$/,"exports.HelpCircle=exports.RefreshCw=()=>null;"],[/i18n\.js$/,"exports.useT=()=>k=>k;"],[/api\.js$/,"exports.api=globalThis.__recoveryFakeApi;"]];
  try {
    const out=await esbuild.build({stdin:{contents:"export {RecoveryReview} from './src/features/history/RecoveryReview.jsx'; export {reset,effects} from 'react';",resolveDir:ROOT,loader:'js'},bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic',logLevel:'silent',plugins:[{name:'fixture',setup(b){b.onResolve({filter:/.*/},a=>{const x=stubs.find(([r])=>r.test(a.path));return x?{path:a.path,namespace:'fixture',pluginData:x[1]}:undefined;});b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:a.pluginData,loader:'js'}));}}]});
    const m=new Module('recovery-review-fixture');m.paths=Module._nodeModulePaths(ROOT);m._compile(out.outputFiles[0].text,path.join(ROOT,'tests/recovery-review.test.cjs'));
    const render=(busy=false)=>{m.exports.reset();const tree=m.exports.RecoveryReview({busy,historyRevision:1}), nodes=[];function visit(n){if(Array.isArray(n))return n.forEach(visit);if(!n||!n.props)return;if(typeof n.type==='function')return visit(n.type(n.props));nodes.push(n);visit(n.props.children);}visit(tree);return nodes;};
    render();m.exports.effects()[0]();await new Promise(r=>setImmediate(r));
    const buttons=render().filter(n=>n.type==='button').map(n=>n.props);
    const check=buttons.find(b=>b.className.includes('recovery-check'));
    const refresh=buttons.find(b=>Array.isArray(b.children)&&b.children.includes('rr.refresh'));
    assert.ok(check&&refresh);const first=check.onClick();
    // Same stale render still has enabled buttons: the synchronous lock must stop both.
    check.onClick();refresh.onClick();
    assert.equal(checkCalls,1);assert.equal(loadCalls,1);
    // Simulate two completed History refreshes while the check is active:
    // no duplicate status call or early local list, and coalesce one list.
    m.exports.effects()[0]();m.exports.effects()[0]();
    assert.equal(loadCalls,1);
    release();await first;await new Promise(r=>setImmediate(r));
    assert.equal(loadCalls,2);assert.equal(checkCalls,1);
    const latest=render().find(n=>n.type==='button'&&n.props.className.includes('recovery-check'));
    assert.equal(latest.props.disabled,false);
    // Busy changes must still trigger local refresh before a background
    // History status query eventually finishes.
    render('operation');
    const effect=m.exports.effects()[0];assert.ok(effect.deps.includes('operation'));
    effect();await new Promise(r=>setImmediate(r));assert.equal(loadCalls,3);assert.equal(checkCalls,1);
  } finally {delete globalThis.__recoveryFakeApi;}
});
test('a generated token must never collide with a raw record ID or the preceding listing',()=>{
  const w=storeWith([row(1)]);
  const values=[id(1),token(1),token(1),token(2)];
  const review=createRecoveryReview({store:w.store,reconcile:async()=>{},now:()=>NOW,token:()=>values.shift()});
  const first=review.view().items[0].token;
  assert.equal(first,token(1));
  assert.equal(review.view().items[0].token,token(2));
});
test('History signals only after completed refresh; recovery receives the refreshed revision', async()=>{
  const esbuild=require('esbuild'), Module=require('node:module');
  let release;
  let pending=new Promise(r=>{release=r;});
  globalThis.__historyFakeApi={getHistory:()=>pending,measureList:async()=>({ok:false})};
  const fakeReact="const slots=[];let i=0,effects=[];exports.reset=()=>{i=0;effects=[];};exports.effects=()=>effects;exports.useState=v=>{const k=i++;if(!(k in slots))slots[k]=v;return [slots[k],x=>{slots[k]=typeof x==='function'?x(slots[k]):x;}];};exports.useEffect=f=>effects.push(f);";
  const stubs=[[/^react$/,fakeReact],[/^react\/jsx-runtime$/,"exports.jsx=exports.jsxs=(type,props)=>({type,props});exports.Fragment='fragment';"],[/^lucide-react$/,"exports.Download=exports.RotateCcw=exports.ShieldCheck=exports.Undo2=()=>null;"],[/i18n\.js$/,"exports.useT=()=>k=>k;"],[/api\.js$/,"exports.api=globalThis.__historyFakeApi;"],[/RecoveryReview\.jsx$/,"exports.RecoveryReview='recovery-fixture';"],[/BeforeAfter\.jsx$/,"exports.ChangeEffect='effect-fixture';"],[/format\.jsx$/,"exports.fmtDate=x=>x;"],[/describeChange\.js$/,"exports.describeChange=()=>'';"]];
  let cleanup;
  try {
    const out=await esbuild.build({stdin:{contents:"export {HistoryPage} from './src/features/history/HistoryPage.jsx'; export {reset,effects} from 'react';",resolveDir:ROOT,loader:'js'},bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic',logLevel:'silent',plugins:[{name:'fixture',setup(b){b.onResolve({filter:/.*/},a=>{const x=stubs.find(([r])=>r.test(a.path));return x?{path:a.path,namespace:'fixture',pluginData:x[1]}:undefined;});b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:a.pluginData,loader:'js'}));}}]});
    const m=new Module('history-refresh-fixture');m.paths=Module._nodeModulePaths(ROOT);m._compile(out.outputFiles[0].text,path.join(ROOT,'tests/recovery-review.test.cjs'));
    const render=()=>{m.exports.reset();const tree=m.exports.HistoryPage({busy:false,measured:0}),nodes=[],texts=[];function visit(n){if(Array.isArray(n))return n.forEach(visit);if(typeof n==='string'){texts.push(n);return;}if(!n||!n.props)return;nodes.push(n);visit(n.props.children);}visit(tree);return {revision:nodes.find(n=>n.type==='recovery-fixture').props.historyRevision,texts};};
    const initial=render();assert.equal(initial.revision,0);assert.ok(initial.texts.includes('hs.loading'));assert.ok(!initial.texts.includes('hs.empty'));
    cleanup=m.exports.effects()[0]();
    const waiting=render();assert.equal(waiting.revision,0,'pending service reply does not wake recovery');assert.ok(waiting.texts.includes('hs.loading'));assert.ok(!waiting.texts.includes('hs.empty'));
    release([{action:'serviceOperation',detail:{operationState:'completed'},at:'2026-12-25T00:00:00Z'}]);
    await new Promise(r=>setImmediate(r));
    const loaded=render();assert.equal(loaded.revision,1,'completed history refresh signals recovery view');assert.ok(loaded.texts.includes('h.recordedHint'));assert.ok(!loaded.texts.includes('hs.loading'));assert.ok(!loaded.texts.includes('hs.empty'));
    cleanup();pending=Promise.reject(new Error('synthetic IPC rejection'));cleanup=m.exports.effects()[0]();await new Promise(r=>setImmediate(r));
    const failed=render();assert.equal(failed.revision,1);assert.ok(failed.texts.includes('hs.loadFailed'));assert.ok(failed.texts.includes('h.recordedHint'));assert.ok(!failed.texts.includes('hs.empty'));
    cleanup();pending=Promise.resolve([]);cleanup=m.exports.effects()[0]();await new Promise(r=>setImmediate(r));
    const empty=render();assert.equal(empty.revision,2);assert.ok(empty.texts.includes('hs.empty'));assert.ok(!empty.texts.includes('hs.loadFailed'));
    cleanup();pending=Promise.resolve([null,{action:'malformed',detail:'x'}]);cleanup=m.exports.effects()[0]();await new Promise(r=>setImmediate(r));
    const malformed=render();assert.equal(malformed.revision,2);assert.ok(malformed.texts.includes('hs.loadFailed'));assert.ok(!malformed.texts.includes('hs.empty'));
    cleanup();pending=Promise.resolve([{action:'serviceOperation',detail:{operationState:'completed'},at:'2026-12-25T00:00:00Z'},null]);cleanup=m.exports.effects()[0]();await new Promise(r=>setImmediate(r));
    const partial=render();assert.equal(partial.revision,2);assert.ok(partial.texts.includes('hs.loadFailed'));assert.ok(partial.texts.includes('h.recordedHint'));assert.ok(!partial.texts.includes('hs.empty'));
  } finally {cleanup?.();delete globalThis.__historyFakeApi;}
});
