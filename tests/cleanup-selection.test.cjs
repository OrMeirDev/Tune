const test = require('node:test'); const assert = require('node:assert/strict');
let m; test.before(async () => { m = await import('../src/domain/cleanup-selection.mjs'); });
const junk = ['userTemp','winTemp','wuCache','browser','thumbs','dumps','appDumps'].map((key) => ({ key, bytes: 100, files: 3, admin: key === 'winTemp' }));
test('only safe temp/cache categories default checked', () => {
  const sel = m.defaultSelection(junk);
  assert.deepEqual(Object.keys(sel).filter((k) => sel[k]).sort(), ['thumbs','userTemp','winTemp']);
  for (const k of ['wuCache','browser','dumps','appDumps']) assert.equal(sel[k], false, k);
});
test('empty categories never default checked; garbage safe', () => {
  assert.deepEqual(m.defaultSelection([{ key: 'userTemp', bytes: 0 }]), { userTemp: false });
  assert.deepEqual(m.defaultSelection(null), {});
});
test('confirm summary names categories, counts, size, admin', () => {
  const s = m.confirmSummary(junk.filter((c) => ['dumps','browser','winTemp'].includes(c.key)));
  assert.deepEqual(s.keys, ['winTemp','browser','dumps']); assert.equal(s.files, 9);
  assert.equal(s.bytes, 300); assert.equal(s.needsAdmin, true); assert.equal(s.categories, 3);
  assert.equal(m.confirmSummary([]).bytes, 0);
});
const fs = require('fs'); const path = require('path');
test('unknown/malformed categories never preselected; duplicates deduped in confirm', () => {
  const sel = m.defaultSelection([{key:'mystery',bytes:999},{key:'userTemp',bytes:'100'},{key:'winTemp',bytes:NaN},{key:'thumbs',bytes:-5},null,{}]);
  assert.deepEqual(sel, { mystery:false, userTemp:false, winTemp:false, thumbs:false });
  const s = m.confirmSummary([{key:'mystery',bytes:10,files:2},{key:'mystery',bytes:10,files:2},{key:'x',bytes:Infinity}]);
  assert.deepEqual(s.keys, ['mystery']); assert.equal(s.bytes, 10); assert.equal(s.files, 2);
});
test('empty selection never asks; cancel never deletes; confirm returns exact chosen', () => {
  let asked = 0;
  assert.equal(m.requestCleanup([], () => { asked++; return true; }), null); assert.equal(asked, 0);
  assert.equal(m.requestCleanup(junk.slice(0,1), () => false), null);
  assert.deepEqual(m.requestCleanup(junk.slice(0,1), () => true).map(c=>c.key), ['userTemp']);
});
test('rescan preserves explicit toggles, empties uncheck', () => {
  const prev = { userTemp:false, dumps:true, winTemp:true };
  const next = m.mergeSelection(prev, junk.map(c => c.key==='winTemp' ? {...c,bytes:0} : c));
  assert.equal(next.userTemp, false); assert.equal(next.dumps, true); assert.equal(next.winTemp, false);
});
test('component wiring: merge on rescan, gated confirm, disabled when empty', () => {
  const src = fs.readFileSync(path.join(__dirname,'../src/features/cleanup/CleanupPage.jsx'),'utf8');
  assert.match(src, /mergeSelection\(prev, junk\)/);
  assert.match(src, /requestCleanup\(chosen,/);
  assert.match(src, /disabled=\{!total \|\| actionDisabled\(busy, failed\)\}/);
  assert.doesNotMatch(src, /defaultSelection\(junk\)/);
});
test('cleanup executes exactly the unique valid categories confirmed; conflicting duplicates fail closed', () => {
  const a = {key:'userTemp', bytes:100, files:3, admin:false};
  const b = {key:'thumbs', bytes:20, files:1, admin:false};
  let seen;
  const returned = m.requestCleanup([a, {...a}, null, {key:'thumbs',bytes:NaN}, b], sum => { seen=sum; return true; });
  assert.deepEqual(returned, [a,b]); assert.deepEqual(seen.keys, ['userTemp','thumbs']); assert.equal(seen.bytes,120);
  let called = false;
  assert.equal(m.requestCleanup([a,{...a,admin:true}], () => {called=true;return true;}), null);
  assert.equal(called,false);
  assert.equal(m.requestCleanup([a], () => 'yes'),null);
});
