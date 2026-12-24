const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCustomerReportExporter } = require('../electron/customer-report-export.cjs');
const { customerReport } = require('../electron/customer-report.cjs');

const stamp = '2026-12-24T09:00:00.000Z';
const destination = path.resolve(os.tmpdir(), 'chosen-report.html');
function setup(overrides = {}) {
  const calls = [];
  const exporter = createCustomerReportExporter({
    getSettings: () => ({ lang: 'he', saveDir: path.dirname(destination) }),
    now: () => stamp,
    newId: () => '00000000',
    showConsent: async (options) => { calls.push(['consent', options]); return { response: 0 }; },
    choosePath: async (options) => { calls.push(['choose', options]); return { canceled: false, filePath: destination }; },
    renderReport: (options) => { calls.push(['render', options]); return customerReport({ generatedAt: options.generatedAt }, options.lang); },
    writeFile: (...args) => calls.push(['write', ...args]),
    reveal: (...args) => calls.push(['reveal', ...args]),
    ...overrides,
  });
  return { exporter, calls };
}

test('privacy consent is native, localized, cancel-default, before Save As or any report access', async () => {
  const seen = [];
  const { exporter, calls } = setup({ showConsent: async options => { seen.push(options); return { response: 1 }; } });
  assert.deepEqual(await exporter(), { ok: true, cancelled: true });
  assert.equal(seen[0].defaultId, 1);
  assert.equal(seen[0].cancelId, 1);
  assert.match(seen[0].detail, /מסונכרנת/);
  assert.deepEqual(calls, []);
});

test('canceling Save As is neutral: no read/render, write, reveal or result path', async () => {
  const { exporter, calls } = setup({ choosePath: async () => ({ canceled: true, filePath: destination }) });
  assert.deepEqual(await exporter(), { ok: true, cancelled: true });
  assert.deepEqual(calls.map(x => x[0]), ['consent']);
});

test('only affirmative native selection writes the localized static report once, exclusively', async () => {
  const { exporter, calls } = setup();
  assert.deepEqual(await exporter(), { ok: true, data: destination });
  assert.deepEqual(calls.map(x => x[0]), ['consent', 'choose', 'render', 'write', 'reveal']);
  assert.deepEqual(calls[1][1].filters, [{ name: 'HTML', extensions: ['html'] }]);
  assert.ok(calls[1][1].defaultPath.endsWith('Tune-report-2026-12-24T09-00-00-000Z-00000000.html'));
  assert.deepEqual(calls[2][1], { lang: 'he', generatedAt: stamp });
  assert.equal(calls[3][1], destination);
  assert.match(calls[3][2], /lang="he" dir="rtl"/);
  assert.match(calls[3][2], /Content-Security-Policy/);
  assert.ok(!/<script|https?:\/\//i.test(calls[3][2]));
  assert.deepEqual(calls[3][3], { encoding: 'utf8', flag: 'wx' });
  assert.equal(calls[4][1], destination);
});

test('missing or invalid destination never renders or writes', async () => {
  for (const selected of [undefined, 'relative.html', path.resolve(os.tmpdir(), 'wrong.js')]) {
    const { exporter, calls } = setup({ choosePath: async () => ({ canceled: false, filePath: selected }) });
    assert.deepEqual(await exporter(), { ok: false, error: 'report destination invalid' });
    assert.deepEqual(calls.map(x => x[0]), ['consent']);
  }
});

test('an existing file is never overwritten even if the dialog accepted that filename', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-report-consent-'));
  try {
    const file = path.join(dir, 'existing.html');
    fs.writeFileSync(file, 'customer original');
    const { exporter, calls } = setup({ choosePath: async () => ({ canceled: false, filePath: file }), writeFile: fs.writeFileSync });
    assert.deepEqual(await exporter(), { ok: false, error: 'report already exists' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'customer original');
    assert.ok(!calls.some(x => x[0] === 'reveal'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('write and dialog failure report a safe localized code; reveal failure does not undo a successful save', async () => {
  const failed = setup({ writeFile: () => { throw Object.assign(new Error('private path'), { code: 'ENOSPC' }); } });
  assert.deepEqual(await failed.exporter(), { ok: false, error: 'report save failed' });
  assert.ok(!failed.calls.some(x => x[0] === 'reveal'));
  const chooser = setup({ choosePath: async () => { throw new Error('private path'); } });
  assert.deepEqual(await chooser.exporter(), { ok: false, error: 'report save failed' });
  const reveal = setup({ reveal: () => { throw new Error('Explorer unavailable'); } });
  assert.deepEqual(await reveal.exporter(), { ok: true, data: destination });
});

test('a second IPC request cannot open another consent prompt while the first is pending', async () => {
  let resolve, consents = 0;
  const firstPrompt = new Promise(r => { resolve = r; });
  const { exporter } = setup({ showConsent: () => { consents++; return consents === 1 ? firstPrompt : { response: 1 }; } });
  const first = exporter();
  assert.deepEqual(await exporter(), { ok: false, error: 'report busy' });
  resolve({ response: 1 });
  assert.deepEqual(await first, { ok: true, cancelled: true });
  assert.equal(consents, 1);
  assert.deepEqual(await exporter(), { ok: true, cancelled: true });
  assert.equal(consents, 2);
});
