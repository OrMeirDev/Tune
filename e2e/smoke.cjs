// Every page of Tune renders without a runtime error (service pipe refused, throwaway profile,
// second monitor). Prints each page's heading and any renderer error.
const net = require('net');
const { EventEmitter } = require('events');
const realConnect = net.connect;
net.connect = (...a) => {
  if (!String(a[0]).includes('pipe')) return realConnect(...a);
  const fake = new EventEmitter();
  Object.assign(fake, { setEncoding() {}, write() {}, destroy() {} });
  setImmediate(() => fake.emit('error', Object.assign(new Error('blocked in test'), { code: 'ECONNREFUSED' })));
  return fake;
};
const { app, BrowserWindow, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const APP_DIR = path.join(__dirname, '..');
const OUT_DIR = path.join(__dirname, 'output', path.basename(__filename, '.cjs'));
fs.mkdirSync(OUT_DIR, { recursive: true });
const tune = APP_DIR;
const profile = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tune-smoke-'));
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
// The guide is conditional on CPU family and startup entries vary by image. Explicit SYNTHETIC
// read-only fixtures keep these UI checks independent of the runner's hardware and registry.
const sys = require(path.join(tune, 'electron', 'system.cjs'));
let recommendationsFail = true;
const sampleRecommendations = async () => ({ ok: true, data: [
  { key: 'powerLimit', group: 'cpu', cpuKind: 'intelHybrid', intel1314: true, ok: null, guide: 'powerLimit' },
] });
sys.recommendations = async () => recommendationsFail ? { ok: false, error: 'SAMPLE first-read failure' } : sampleRecommendations();
// Delayed synthetic status only: the local snapshot is available immediately.
let historyFixture = null;
const originalHistory = sys.operationHistory, originalRecoveryView = sys.operationRecoveryView;
const originalHistoryView = sys.operationHistoryView;
sys.operationHistoryView = (...args) => {
  if (!historyFixture) return originalHistoryView(...args);
  return [{ id: 'sample', action: 'serviceOperation', at: new Date().toISOString(),
    detail: { op: 'clean', operationState: historyFixture.pending ? 'unknown' : 'completed' } }];
};
sys.operationHistory = async (...args) => {
  if (!historyFixture) return originalHistory(...args);
  const fixture = historyFixture;
  fixture.polls++;
  if (!fixture.pending) return [];
  fixture.queries++;
  await fixture.gate;
  fixture.pending = false;
  return [];
};
sys.operationRecoveryView = () => {
  if (!historyFixture) return originalRecoveryView();
  const fixture = historyFixture;
  fixture.localReads++;
  return { ok: true, unavailable: false, items: fixture.pending ? [{
    token: '11111111-1111-4111-8111-000000000001', op: 'clean', state: 'unknown', ageMs: 0, attempts: 1,
  }] : [], cap: { used: fixture.pending ? 1 : 0, limit: 500, full: false, known: true }, checkBatch: 16 };
};
const originalReconcile = sys.operationRecoveryReconcile, originalReconcileAll = sys.operationRecoveryReconcileAll;
sys.operationRecoveryReconcile = (...args) => {
  if (!historyFixture) return originalReconcile(...args);
  historyFixture.unexpectedChecks++;
  throw new Error('unexpected status check in delayed History fixture');
};
sys.operationRecoveryReconcileAll = (...args) => {
  if (!historyFixture) return originalReconcileAll(...args);
  historyFixture.unexpectedChecks++;
  throw new Error('unexpected batch check in delayed History fixture');
};
sys.startupList = async () => ({ ok: true, data: [
  { source: 'HKCU', key: 'TuneSmokeSample', name: 'SAMPLE startup item (not executed)', enabled: true, admin: false },
] });
for (const name of ['installDrivers', 'downloadGpuInstaller', 'downloadBios', 'enableDevice', 'junkClean', 'startupToggle', 'applyRecommendation', 'createRestorePoint', 'installService', 'uninstallService', 'adminStart'])
  sys[name] = async () => { throw new Error('machine changes are blocked in smoke: ' + name); };
const run = require('./harness.cjs').createRun({ exit: code => app.exit(code) });
const check = run.check;
run.onCleanup(() => require('child_process').spawn('node', ['-e', 'setTimeout(() => require("fs").rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }), 3000)', profile], { detached: true, stdio: 'ignore', windowsHide: true }).unref());

run.guard(async () => {
  run.timeout(240000);
  await app.whenReady();
  require(path.join(tune, 'electron', 'main.cjs'));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let win; while (!(win = BrowserWindow.getAllWindows()[0])) await wait(20);
  const errors = [];
  win.webContents.on('console-message', (e, level, message) => { if (level >= 3) errors.push(message); });
  win.webContents.on('render-process-gone', (e, d) => errors.push('renderer gone: ' + d.reason));
  const js = (c) => win.webContents.executeJavaScript(c).catch((e) => 'JS-ERR ' + e.message);
  win.webContents.setZoomFactor(1); win.setContentSize(1347, 852);
  const d = screen.getAllDisplays().find((x) => x.id !== screen.getPrimaryDisplay().id); if (d) win.setPosition(d.workArea.x + 40, d.workArea.y + 40);
  win.show(); win.focus();
  while (!(await js(`document.querySelectorAll('.nav-item').length`))) await wait(50);
  const { waitForOnboarding, dismissInitialOnboarding, until } = require('./onboarding-fixture.cjs');
  run.need('fresh profile opens the onboarding prompt', await waitForOnboarding(win));
  check('onboarding is a single modal with focus inside', await until(win, `document.querySelectorAll('.modal').length===1 && document.querySelector('.modal.onboarding')?.contains(document.activeElement)`, v=>v===true));
  await js(`document.querySelector('.modal.onboarding .segmented button:last-child').click()`);
  await until(win, "document.documentElement.dir==='rtl' && !document.querySelector('[data-onboarding-next]').disabled", v => v === true);
  await js(`document.querySelector('[data-onboarding-next]').click()`);
  await until(win, "document.querySelectorAll('.onboarding input[type=radio]').length", v=>v===2);
  check('Hebrew ownership starts with no inferred selection and cannot advance', await js(`!document.querySelector('.onboarding input:checked') && document.querySelector('[data-onboarding-next]').disabled`));
  await js(`document.querySelector('.onboarding input[value=mine]').focus()`);
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'}); win.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
  await until(win, "document.querySelector('.onboarding input[value=mine]').checked", v=>v===true);
  await js(`document.querySelector('[data-onboarding-next]').click()`);
  await until(win, "document.querySelectorAll('.onboarding [role=switch]').length", v=>v===4);
  check('explicit mine selection starts with all sharing off', await js(`[...document.querySelectorAll('.onboarding [role=switch]')].every(x=>!x.disabled && x.getAttribute('aria-checked')==='false')`));
  await js(`document.querySelector('.onboarding [role=switch]').click()`);
  await js(`document.querySelector('.ob-actions .btn-ghost:nth-child(2)').click()`);
  await until(win, "!!document.querySelector('.onboarding input[value=customer]')", v=>v===true);
  await js(`document.querySelector('.onboarding input[value=customer]').click()`);
  await js(`document.querySelector('[data-onboarding-next]').click()`);
  check('customer device forces all sharing switches off', await until(win, "Array.from(document.querySelectorAll('.onboarding [role=switch]')).map(x=>[x.disabled,x.getAttribute('aria-checked')])", v=>Array.isArray(v)&&v.length===4&&v.every(x=>x[0]&&x[1]==='false')).then(()=>true));
  await js(`document.querySelector('.ob-actions .btn-ghost:nth-child(2)').click()`);
  await until(win, "!!document.querySelector('.onboarding input[value=mine]')", v=>v===true);
  await js(`document.querySelector('.onboarding input[value=mine]').click()`);
  await js(`document.querySelector('[data-onboarding-next]').click()`);
  check('returning from customer to mine never revives earlier sharing', await until(win, "Array.from(document.querySelectorAll('.onboarding [role=switch]')).map(x=>[x.disabled,x.getAttribute('aria-checked')])", v=>Array.isArray(v)&&v.length===4&&v.every(x=>!x[0]&&x[1]==='false')).then(()=>true));
  // Restore the initial English setting without approving any sharing.
  await js(`document.querySelector('.ob-actions .btn-ghost:nth-child(2)').click()`);
  await until(win, "!!document.querySelector('.onboarding input[value=customer]')", v=>v===true);
  await js(`document.querySelector('.ob-actions .btn-ghost:nth-child(2)').click()`);
  await until(win, "!!document.querySelector('.onboarding .segmented button')", v=>v===true);
  await js(`document.querySelector('.onboarding .segmented button:first-child').click()`);
  await until(win, "document.documentElement.dir==='ltr' && !document.querySelector('[data-onboarding-skip]').disabled", v=>v===true);
  run.need('skip persists no explicit ownership or consent', await dismissInitialOnboarding(win));

  for (let i = 0; i < 180 && (await js(`!!document.querySelector('.dot-off')`)); i++) await wait(1000);
  const n = await js(`document.querySelectorAll('.nav-item').length`);
  for (let i = 0; i < n; i++) {
    await js(`document.querySelectorAll('.nav-item')[${i}].click()`); await wait(1800);
    const r = await js(`({ h1: document.querySelector('.main h1')?.textContent || '(no heading)', len: document.querySelector('.main')?.innerText.length || 0 })`);
    check(`page ${i} renders (${r.h1})`, r.h1 !== '(no heading)' && r.len > 50, r.len);
  }
  // Actual Electron renderer through the normal page entry point: History
  // recovery finishes after the local card first lists an unresolved row.
  await js("document.querySelector('[data-page-id=settings]').click()");
  await until(win, "document.querySelector('.main')?.dataset.page === 'settings'", v => v === true);
  let releaseHistory;
  const gate = new Promise(resolve => { releaseHistory = resolve; });
  historyFixture = { gate, pending: true, polls: 0, queries: 0, localReads: 0, unexpectedChecks: 0 };
  try {
    await js("document.querySelector('[data-page-id=history]').click()");
    await until(win, "document.querySelectorAll('.recovery-check').length===1 && document.querySelector('.main').innerText.includes('Tune only asks for the recorded status')", v => v === true);
    run.need('delayed History reply: unresolved card was listed while background read is pending',
      historyFixture.queries === 1 && historyFixture.pending && historyFixture.localReads >= 1);
    check('pending status shows the local activity, without loading or a false empty state', await js("!document.querySelector('.main').innerText.includes('Loading activity history') && !document.querySelector('.main').innerText.includes('No changes yet.')"));
    releaseHistory();
    await until(win, "document.querySelectorAll('.recovery-check').length===0 && document.querySelector('.recovery-body .center-msg')?.textContent.includes('No changes are waiting') && document.querySelector('.main').innerText.includes('This is the recorded outcome')", v => v === true, 15000);
    check('completed History refresh removes stale recovery card without a second service query',
      historyFixture.polls >= 2 && historyFixture.queries === 1 && historyFixture.localReads >= 2 && historyFixture.unexpectedChecks === 0);
  } finally { releaseHistory(); historyFixture = null; }
  // the dialogs: power-limit guide from the performance center
  await js(`[...document.querySelectorAll('.nav-item')].find((b) => /מרכז ביצועים|Performance center/.test(b.textContent))?.click()`); await wait(1500);
  const retry = await js(`({ failed: !!document.querySelector('.scan-failed'), enabled: document.querySelector('header .btn-ghost')?.disabled === false })`);
  check('a failed first recommendation read is explicit and retry stays available', retry?.failed && retry?.enabled, retry);
  recommendationsFail = false;
  await js(`document.querySelector('header .btn-ghost')?.click()`); await wait(1000);
  check('retry recovers the recommendation page without a restart', await js(`!document.querySelector('.scan-failed') && [...document.querySelectorAll('button')].some(b => /איך עושים|How to/.test(b.textContent))`));
  await js(`[...document.querySelectorAll('button')].find((b) => /איך עושים|How to/.test(b.textContent))?.click()`); await wait(600);
  check('the power-limit guide opens', (await js(`document.querySelector('.modal h2')?.textContent || ''`)).length > 0);
  const a11y = await js(`({ role: document.querySelector('.modal')?.getAttribute('role'), labelled: !!document.getElementById(document.querySelector('.modal')?.getAttribute('aria-labelledby') || 'x'), focusInside: !!document.querySelector('.modal')?.contains(document.activeElement) })`);
  check('the dialog is a labelled dialog with focus inside', a11y.role === 'dialog' && a11y.labelled && a11y.focusInside, a11y);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); await wait(400);
  check('Escape closes it', !(await js(`!!document.querySelector('.modal')`)));
  await js(`[...document.querySelectorAll('.nav-item')].find((b) => /Startup apps|הפעלה עם Windows/.test(b.textContent))?.click()`); await wait(1200);
  const sw = await js(`[[...document.querySelectorAll('.toggle')].length, [...document.querySelectorAll('[role=switch][aria-checked]')].length]`);
  check('every startup switch is a labelled switch', sw[0] > 0 && sw[0] === sw[1], sw);
  check('no renderer errors', errors.length === 0, errors);
});
