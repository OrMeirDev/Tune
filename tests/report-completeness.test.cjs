// Customer report completeness: known failures, restore outcome and unknown states must be
// shown honestly; identifiers never carried. Fixtures only, no Electron/Windows/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { customerReport, buildCustomerReport } = require('../electron/customer-report.cjs');
const { createCustomerReportExporter } = require('../electron/customer-report-export.cjs');

const at = '2026-12-24T10:00:00.000Z';
const generatedAt = '2026-12-24T12:00:00.000Z';
const drivers = (detail) => ({ actions: [{ action: 'drivers', at, id: 'op-1', detail }], records: [], generatedAt });

test('all-failed driver op is reported as failed with counts and no restore point', () => {
  const input = drivers({ results: [{ id: 'guid-1', title: 'Secret Driver', code: 4 }, { id: 'guid-2', title: 'Other', code: 5 }], restore: 'unavailable', reboot: false });
  const model = buildCustomerReport(input);
  assert.equal(model.actions[0].operationState, 'failed');
  assert.deepEqual(model.actions[0].driverCounts, { installed: 0, partial: 0, failed: 1, aborted: 1, unknown: 0 });
  assert.equal(model.actions[0].restore, 'unavailable');
  const html = customerReport(input, 'en');
  assert.match(html, /Recorded as failed/);
  assert.match(html, /No restore point was available/);
  assert.doesNotMatch(html, /Secret Driver|guid-1/);
});

test('partial/unknown driver outcomes are not presented as confirmed success', () => {
  const model = buildCustomerReport(drivers({ results: [{ code: 2 }, { code: 3 }, { code: 99 }], restore: 'recent' }));
  assert.ok(model.actions[0].results.every((r) => r.state === 'notConfirmed'));
  assert.deepEqual(model.actions[0].driverCounts, { installed: 1, partial: 1, failed: 0, aborted: 0, unknown: 1 });
  assert.match(customerReport(drivers({ results: [{ code: 2 }, { code: 3 }], restore: 'recent' }), 'en'), /verified recent restore point/);
});

test('created restore point and reboot are rendered; Hebrew labels present', () => {
  const input = drivers({ results: [{ code: 2 }], restore: 'created', reboot: true });
  assert.match(customerReport(input, 'en'), /new restore point was created/);
  assert.match(customerReport(input, 'en'), /restart was recorded as required/);
  assert.match(customerReport(input, 'he'), /נקודת שחזור חדשה/);
  assert.match(customerReport(drivers({ results: [{ code: 4 }], restore: 'unavailable' }), 'he'), /לא הייתה נקודת שחזור/);
});

test('unknown restore value stays unknown; absent restore invents nothing', () => {
  assert.equal(buildCustomerReport(drivers({ results: [{ code: 2 }], restore: 'maybe' })).actions[0].restore, 'unknown');
  assert.equal(buildCustomerReport(drivers({ results: [{ code: 2 }] })).actions[0].restore, null);
  assert.doesNotMatch(customerReport(drivers({ results: [{ code: 2 }] }), 'en'), /restore point was/);
});

test('cleanup skipped/admin failure surfaced without raw error text', () => {
  const input = { actions: [{ action: 'clean', at, detail: { skipped: 3, adminError: 'C:\\Users\\secret failed' } }], records: [], generatedAt };
  const html = customerReport(input, 'en');
  assert.match(html, /Some items were skipped/);
  assert.match(html, /administrator step failed/);
  assert.doesNotMatch(html, /secret/);
  assert.ok(buildCustomerReport(input).actions[0].results.every((r) => r.state === 'notConfirmed'));
});

test('exporter awaits async recovering renderReport', async () => {
  let written = null;
  const exporter = createCustomerReportExporter({
    getSettings: () => ({ lang: 'en', saveDir: '/tmp' }),
    now: () => generatedAt, newId: () => 'abcd1234',
    showConsent: async () => ({ response: 0 }),
    choosePath: async () => ({ canceled: false, filePath: '/tmp/Tune-report.html' }),
    renderReport: async () => { await new Promise((r) => setTimeout(r, 5)); return '<html>recovered completed</html>'; },
    writeFile: (file, html) => { written = html; },
    reveal: () => {},
  });
  const r = await exporter();
  assert.equal(r.ok, true);
  assert.equal(written, '<html>recovered completed</html>');
});

// --- Real producer shapes at #8 (channels.cjs recorded detail; service.cjs recovered journal) ---
const recovered = (op, operationState, result) => ({ actions: [{ id: '11111111-1111-4111-8111-111111111111', action: 'serviceOperation', at,
  detail: { operationId: '11111111-1111-4111-8111-111111111111', op, operationState, result } }], records: [], generatedAt });

test('recovered drivers detail.result.data shape: partial/unknown not confirmed, restore/reboot carried', () => {
  const input = recovered('drivers', 'completed', { ok: true, data: { results: [{ id: 'g1', code: 2 }, { id: 'g2', code: 3 }, { id: 'g3', code: null }], restore: 'recent', reboot: true } });
  const m = buildCustomerReport(input);
  assert.equal(m.actions[0].name, 'drivers');
  assert.deepEqual(m.actions[0].driverCounts, { installed: 1, partial: 1, failed: 0, aborted: 0, unknown: 1 });
  assert.equal(m.actions[0].restore, 'recent');
  assert.equal(m.actions[0].reboot, true);
  assert.ok(m.actions[0].results.every((r) => r.state === 'notConfirmed'));
  assert.doesNotMatch(customerReport(input, 'en'), /g1|11111111/);
});

test('recovered all-failed drivers and failed result are failed, never confirmed', () => {
  const m = buildCustomerReport(recovered('drivers', 'completed', { ok: true, data: { results: [{ code: 4 }, { code: 5 }], restore: 'unavailable', reboot: false } }));
  assert.equal(m.actions[0].operationState, 'failed');
  assert.equal(m.actions[0].restore, 'unavailable');
  const f = buildCustomerReport(recovered('clean', 'failed', { ok: false, error: 'C:\\secret' }));
  assert.equal(f.actions[0].operationState, 'failed');
  assert.doesNotMatch(customerReport(recovered('clean', 'failed', { ok: false, error: 'C:\\secret' }), 'en'), /secret/);
});

test('manual restore producer shapes: recorded {} and recovered data=created', () => {
  const rec = buildCustomerReport({ actions: [{ action: 'restore', at, detail: {} }], records: [], generatedAt });
  assert.equal(rec.actions[0].restore, 'created');
  const recov = buildCustomerReport(recovered('restore', 'completed', { ok: true, data: 'created' }));
  assert.equal(recov.actions[0].restore, 'created');
  assert.match(customerReport(recovered('restore', 'completed', { ok: true, data: 'created' }), 'en'), /new restore point was created/);
  const weird = buildCustomerReport(recovered('restore', 'completed', { ok: true, data: 'maybe' }));
  assert.equal(weird.actions[0].restore, 'unknown');
});

test('recovered clean data skipped/adminError surfaced categorically', () => {
  const input = recovered('clean', 'completed', { ok: true, data: { freed: 10, skipped: 2, busy: [], adminError: 'raw secret path' } });
  const html = customerReport(input, 'en');
  assert.match(html, /Some items were skipped/);
  assert.match(html, /administrator step failed/);
  assert.doesNotMatch(html, /secret/);
});

test('malformed/empty/over-limit/prototype-key data fails closed, never throws or leaks', () => {
  for (const detail of [
    { operationId: 'x', op: 'drivers', operationState: 'completed', result: { ok: true, data: { results: [] } } },
    { operationId: 'x', op: 'drivers', operationState: 'completed', result: { ok: true, data: { results: 'nope' } } },
    { operationId: 'x', op: 'drivers', operationState: 'completed', result: { ok: 'yes', data: {} } },
    { operationId: 'x', op: 'drivers', operationState: 'completed', result: 'garbage-secret' },
    { results: [{ code: 'constructor' }, { code: '__proto__' }, { code: '2' }, { code: 2.5 }] },
    { results: Array.from({ length: 600 }, () => ({ code: 2 })) },
  ]) {
    const input = { actions: [{ action: detail.op ? 'serviceOperation' : 'drivers', at, detail }], records: [], generatedAt };
    const m = buildCustomerReport(input);
    assert.ok(m.actions[0].driverCounts.unknown > 0, JSON.stringify(detail).slice(0, 80));
    assert.ok(m.actions[0].results.every((r) => r.state === 'notConfirmed'));
    assert.doesNotMatch(customerReport(input, 'en'), /garbage-secret/);
  }
  assert.equal({}.polluted, undefined);
});

test('unknown operation state and op stay unknown/notConfirmed', () => {
  const m = buildCustomerReport(recovered('drivers', 'unknown', null));
  assert.equal(m.actions[0].operationState, 'unknown');
  assert.ok(m.actions[0].results.every((r) => r.state === 'notConfirmed'));
  const bad = buildCustomerReport({ actions: [{ action: 'serviceOperation', at, detail: { op: 'constructor', operationState: 'completed', result: { ok: true, data: {} } } }], records: [], generatedAt });
  assert.equal(bad.actions[0].name, 'serviceOperation');
});
