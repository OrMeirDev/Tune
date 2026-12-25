// Recovery rotation: unanswerable pending operations must not block later ones.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createOperationStore } = require('../electron/infra/operation-store.cjs');
const id = n => n.toString(16).padStart(8, '0') + '-2222-4333-8444-555555555555';
function fixture(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'operations.json');
  if (rows) fs.writeFileSync(file, JSON.stringify(rows));
  return { file, open: () => createOperationStore({ file }) };
}
const row = (n, state = 'unknown') => ({ id: id(n), op: 'clean', state, startedAt: new Date().toISOString() });

test('17th pending row is reached within two recover() calls despite 16 unanswerable newest', async t => {
  const f = fixture(t, Array.from({ length: 17 }, (_, n) => row(n + 1)));
  const s = f.open(), queried = [];
  const query = async qid => {
    queried.push(qid);
    return qid === id(17)
      ? { ok: true, data: { id: qid, op: 'clean', state: 'completed', result: { ok: true } } }
      : { ok: false, code: 'notFound' };
  };
  await s.recover(query);
  assert.equal(queried.length, 16);
  assert.ok(!queried.includes(id(17)), 'bounded window per call');
  const rows = await s.recover(query);
  assert.ok(queried.includes(id(17)), 'rotation reaches the 17th row');
  assert.equal(rows.find(r => r.id === id(17)).state, 'completed');
  assert.equal(rows.filter(r => r.state === 'unknown').length, 16, 'unanswerable stay pending, never success/failure');
});

test('every pending row is queried within bounded calls (40 rows, 3 calls)', async t => {
  const f = fixture(t, Array.from({ length: 40 }, (_, n) => row(n + 1)));
  const s = f.open(), queried = new Set();
  for (let i = 0; i < 3; i++) await s.recover(async qid => { queried.add(qid); return { ok: false, code: 'notFound' }; });
  assert.equal(queried.size, 40);
});

test('rotation cursor survives restart (attempts persisted before querying)', async t => {
  const f = fixture(t, Array.from({ length: 17 }, (_, n) => row(n + 1)));
  await f.open().recover(async () => { throw new Error('service unreachable'); });
  const queried = [];
  await f.open().recover(async qid => { queried.push(qid); return { ok: false, code: 'notFound' }; });
  assert.equal(queried[0], id(17), 'never-attempted row first after restart');
});

test('answered rows resolve and leave the rotation; empty queue is a no-op', async t => {
  const f = fixture(t, [row(1), row(2, 'completed')]);
  const rows = await f.open().recover(async qid => ({ ok: true, data: { id: qid, op: 'clean', state: 'failed', result: { ok: false } } }));
  assert.equal(rows.find(r => r.id === id(1)).state, 'failed');
  const empty = fixture(t, []);
  assert.deepEqual(await empty.open().recover(async () => { throw new Error('must not query'); }), []);
});

test('cap: resolved evict first, unresolved never evicted, full-of-unknown fails closed', t => {
  const rows = [...Array.from({ length: 499 }, (_, n) => row(n + 1)), row(900, 'completed')];
  const f = fixture(t, rows), s = f.open();
  const idNew = s.begin({ op: 'clean' });
  let after = s.read();
  assert.equal(after.length, 500);
  assert.equal(after.filter(r => r.state === 'unknown').length, 499, 'no unresolved evicted');
  assert.ok(!after.some(r => r.id === id(900)), 'resolved row evicted to make room');
  assert.ok(after.some(r => r.id === idNew));
  // Now 500 unresolved: begin must fail closed, evicting nothing.
  assert.throws(() => s.begin({ op: 'clean' }), /too many operations/);
  assert.equal(s.read().filter(r => r.state === 'unknown').length, 499);
  // No operator-resolution flow exists: unknown rows keep their slot and
  // begin keeps failing closed (existing #8 behavior, not closure).
  assert.equal(s.resolveUnknown, undefined, 'unused resolution API split out');
  assert.throws(() => s.begin({ op: 'clean' }), /too many operations/);
});

test('malformed recoveryAttempts and duplicate ids', async t => {
  const bad = [row(1), row(2), row(3)];
  bad[0].recoveryAttempts = 'many'; bad[1].recoveryAttempts = -5; bad[2].recoveryAttempts = 2.5;
  const f = fixture(t, bad), queried = [];
  await f.open().recover(async qid => { queried.push(qid); return { ok: false, code: 'notFound' }; });
  assert.deepEqual(queried, [id(1), id(2), id(3)], 'malformed attempts count as never attempted, records kept');
  assert.ok(f.open().read().every(r => r.recoveryAttempts === 1), 'attempts rewritten as clean integers');
  const dup = fixture(t, [row(1), row(1)]);
  assert.throws(() => dup.open().read(), /duplicate operation id/);
  assert.throws(() => dup.open().begin({ op: 'clean' }), /duplicate operation id/, 'fail closed, no silent dedupe');
});

test('parallel recover() calls serialize: no double-query of same window', async t => {
  const f = fixture(t, Array.from({ length: 17 }, (_, n) => row(n + 1)));
  const s = f.open(), queried = [];
  const query = async qid => { queried.push(qid); await new Promise(r => setTimeout(r, 5)); return { ok: false, code: 'notFound' }; };
  await Promise.all([s.recover(query), s.recover(query)]);
  assert.equal(queried.length, 32);
  assert.ok(queried.includes(id(17)), 'second serialized call rotates to the 17th row');
  assert.equal(new Set(queried.slice(0, 16)).size, 16);
  assert.ok(!queried.slice(0, 16).includes(id(17)), 'first window bounded');
});

test('interrupted rows rotate and can resolve via status query', async t => {
  const rows = [...Array.from({ length: 16 }, (_, n) => row(n + 1)), row(17, 'interrupted')];
  const f = fixture(t, rows), queried = [];
  const query = async qid => {
    queried.push(qid);
    return qid === id(17)
      ? { ok: true, data: { id: qid, op: 'clean', state: 'completed', result: { ok: true } } }
      : { ok: false, code: 'notFound' };
  };
  await f.open().recover(query);
  assert.ok(!queried.includes(id(17)), 'bounded window');
  const after = await f.open().recover(query);
  assert.ok(queried.includes(id(17)), 'interrupted row reached by rotation');
  assert.equal(after.find(r => r.id === id(17)).state, 'completed');
});

test('counter saturation does not starve later rows', async t => {
  const rows = Array.from({ length: 17 }, (_, n) => ({ ...row(n + 1), recoveryAttempts: 1000000 }));
  const f = fixture(t, rows), queried = [];
  const query = async qid => { queried.push(qid); return { ok: false, code: 'notFound' }; };
  await f.open().recover(query);
  await f.open().recover(query);
  assert.ok(queried.includes(id(17)), 'saturated counters normalized, 17th row reached');
  assert.ok(f.open().read().every(r => r.recoveryAttempts <= 2), 'counters renormalized near zero');
});
