const test = require('node:test'); const assert = require('node:assert/strict');
let m; test.before(async () => { m = await import('../src/domain/diagnostics-score.mjs'); });
test('partial check is never perfect and unchecked surfaced', () => {
  const s = m.diagnosticsScore([{ok:true},{ok:true},...Array(8).fill({ok:null,unchecked:true})]);
  assert.deepEqual(s, { good:2, bad:0, judged:2, total:10, unchecked:8, tips:0, perfect:false });
});
test('perfect only when everything checked and good', () => {
  assert.equal(m.diagnosticsScore([{ok:true},{ok:true}]).perfect, true);
  assert.equal(m.diagnosticsScore([{ok:true},{ok:false}]).perfect, false);
  assert.equal(m.diagnosticsScore([]).perfect, false);
  assert.equal(m.diagnosticsScore(null).total, 0);
});
const fs = require('fs'); const path = require('path');
test('all unchecked / malformed ok / tips never perfect, denominator is total', () => {
  assert.deepEqual(m.diagnosticsScore([{ok:null},{ok:null}]),
    { good:0, bad:0, judged:0, total:2, unchecked:2, tips:0, perfect:false });
  const s = m.diagnosticsScore([{ok:1},{ok:'yes'},{ok:true},{}]);
  assert.equal(s.good, 1); assert.equal(s.unchecked, 2); assert.equal(s.tips, 1); assert.equal(s.perfect, false);
  assert.equal(m.diagnosticsScore([{ok:true},{}]).perfect, true); // tip alone doesn't block
});
test('component wiring: good/total display, perfect class only from score', () => {
  const src = fs.readFileSync(path.join(__dirname,'../src/features/diagnostics/DiagnosticsPage.jsx'),'utf8');
  assert.match(src, /score\.good\}\/\$\{score\.total\}/);
  assert.doesNotMatch(src, /score\.judged/);
  assert.match(src, /score\.perfect \? 'all'/);
  assert.match(src, /cc\.notChecked/);
  const i18n = fs.readFileSync(path.join(__dirname,'../src/i18n.js'),'utf8');
  assert.equal(i18n.split("'cc.notChecked'").length - 1, 2);
});
