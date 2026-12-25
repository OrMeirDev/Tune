const test = require('node:test'); const assert = require('node:assert/strict');
let m; test.before(async () => { m = await import('../src/domain/restore-outcome.mjs'); });
test('known outcomes pass through distinctly', () => {
  for (const v of ['created','recent','unavailable'])
    assert.equal(m.restoreOutcome({ action:'drivers', detail:{ restore:v } }), v);
  assert.equal(m.restoreOutcome({ action:'drivers', detail:{ result:{ data:{ restore:'recent' } } } }), 'recent');
});
test('missing/garbage outcome on restore-relevant entry is unknown, never created', () => {
  assert.equal(m.restoreOutcome({ action:'drivers', detail:{} }), 'unknown');
  assert.equal(m.restoreOutcome({ action:'restore', detail:{ restore:'yes' } }), 'unknown');
});
test('unrelated entries show nothing; garbage safe', () => {
  assert.equal(m.restoreOutcome({ action:'clean', detail:{} }), null);
  assert.equal(m.restoreOutcome(null), null); assert.equal(m.restoreOutcome({}), null);
});
const fs = require('fs'); const path = require('path');
test('actual producer shapes: manual string data, serviceOperation op', () => {
  assert.equal(m.restoreOutcome({action:'restore',detail:{result:{data:'created'}}}), 'created');
  assert.equal(m.restoreOutcome({action:'serviceOperation',detail:{op:'restore',result:{data:'recent'}}}), 'recent');
  assert.equal(m.restoreOutcome({action:'serviceOperation',detail:{op:'drivers',result:{data:{restore:'created'}}}}), 'created');
  assert.equal(m.restoreOutcome({action:'serviceOperation',detail:{op:'drivers',result:{data:{}}}}), 'unknown');
  assert.equal(m.restoreOutcome({action:'serviceOperation',detail:{op:'clean',result:{data:{}}}}), null);
});
test('conflicting/garbage/skipped values fail closed to unknown', () => {
  assert.equal(m.restoreOutcome({action:'drivers',detail:{restore:'created',result:{data:{restore:'recent'}}}}), 'unknown');
  assert.equal(m.restoreOutcome({action:'drivers',detail:{restore:'skipped'}}), 'unknown');
  assert.equal(m.restoreOutcome({action:'drivers',detail:{restore:'C:\\secret\\path failed'}}), 'unknown');
  assert.equal(m.restoreOutcome({action:'drivers',detail:{restore:42}}), 'unknown');
  assert.equal(m.restoreOutcome({action:'clean',detail:{restore:'created'}}), 'created');
});
test('component wiring + EN/HE keys for every outcome', () => {
  const src = fs.readFileSync(path.join(__dirname,'../src/features/history/HistoryPage.jsx'),'utf8');
  assert.match(src, /restoreOutcome\(h\)/);
  const i18n = fs.readFileSync(path.join(__dirname,'../src/i18n.js'),'utf8');
  for (const v of ['created','recent','unavailable','unknown'])
    assert.equal(i18n.split(`'h.restoreOutcome.${v}'`).length - 1, 2, v);
});
