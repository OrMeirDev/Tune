const { app, BrowserWindow, ipcMain, shell, screen, dialog, safeStorage, net, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { autoUpdater } = require('electron-updater');
const sys = require('./system.cjs');
const { pathToFileURL } = require('url');
const { hardwareReport } = require('./report.cjs');
const { createCustomerReportExporter } = require('./customer-report-export.cjs');
const { createMeasureStore } = require('./measure-store.cjs');
const { createOperationStore } = require('./infra/operation-store.cjs');
const { createLicensing } = require('./licensing/index.cjs');
const { createChannels, CACHE_KEYS } = require('./ipc/channels.cjs');
const { createOffers } = require('./ipc/offers.cjs');
const { isTrustedSender, dispatch, pageOf } = require('./ipc/guard.cjs');
const { normalizeOnboarding, applyOnboardingDecision } = require('./domain/onboarding.cjs');
const { writeSettingsFile } = require('./infra/settings-file.cjs');
const { historyFileStore } = require('./infra/history-file.cjs');
const { renderInWorker } = require('./customer-report-worker.cjs');

sys.setOperationStore(createOperationStore({ file: path.join(app.getPath('userData'), 'operations.json') }));

// ---------- history of everything Tune changed ----------

const { read: readHistory, add: addHistory } = historyFileStore(path.join(app.getPath('userData'), 'history.json'));

// ---------- measurements (before and after a change; kept on this PC only) ----------

let measureStore = null;
const measurements = () => (measureStore ||= createMeasureStore({ file: path.join(app.getPath('userData'), 'measurements.json') }));

// ---------- settings (the save folder is chosen only here) ----------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { /* first run, or unreadable */ }
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
}
function getSettings() {
  const s = readSettings();
  // English unless the user picked Hebrew in Settings.
  // serviceLater: the pair of service versions "Later" was chosen for (the outdated-service notice)
  const serviceLater = typeof s.serviceLater === 'string' && /^(\d{1,6}|unknown)>\d{1,6}$/.test(s.serviceLater) ? s.serviceLater : null;
  // Onboarding/privacy consent (domain/onboarding.cjs): sharing defaults to off.
  // Fresh installs and existing users upgrading (settings file without onboarding
  // state) are both asked once, non-blocking, with Skip/Continue locally; the
  // versioned status/policyVersion in the stored state decides re-prompts, and
  // every other existing setting is preserved untouched.
  const onboarding = normalizeOnboarding(s.onboarding);
  return { saveDir: typeof s.saveDir === 'string' && fs.existsSync(s.saveDir) ? s.saveDir : app.getPath('downloads'), lang: s.lang === 'he' ? 'he' : 'en', sound: s.sound !== false, serviceLater, onboarding };
}
// One explicit onboarding/privacy decision from the window (enum + booleans only, checked in
// ipc/channels.cjs). Stored locally in settings.json; nothing is uploaded anywhere.
function setOnboarding(action, ownership, consent) {
  const current = getSettings();
  const onboarding = applyOnboardingDecision(current.onboarding, { action, ownership, consent });
  saveSettings({ ...current, onboarding });
  return getSettings();
}
function saveSettings(s) {
  // Preserve unknown local settings without exposing them to the renderer, and
  // never truncate the old file if saving these preferences fails.
  writeSettingsFile(settingsFile(), { ...readSettings(), ...s });
}

// ---------- app updates (same flow as Grab and Morph: GitHub releases, silent install + relaunch) ----------

let mainWindow = null;
const sendUpdate = (status) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:status', status);
};
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
let busyForUpdate = () => false, resetRestart = () => {};
let updateReady = false;
app.on('before-quit', () => {
  // A normal exit during a change must not silently launch the installer.
  if (busyForUpdate()) autoUpdater.autoInstallOnAppQuit = false;
});
autoUpdater.on('update-available', (info) => sendUpdate({ state: 'available', version: info.version }));
autoUpdater.on('update-not-available', () => sendUpdate({ state: 'none' }));
autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
autoUpdater.on('update-downloaded', (info) => {
  updateReady = true;
  sendUpdate({ state: 'ready', version: info.version });
});
autoUpdater.on('error', (e) => {
  resetRestart();
  sendUpdate({ state: 'error', message: String(e?.message || e).slice(0, 200) });
});


// ---------- system ----------

// Long jobs report { key, phase, percent } so the row that started them can show it.
const progressTo = (key) => (p) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('task:progress', { key, ...p });
};

// The slow scans start the moment Tune launches, before the window has even loaded; the page's
// first request for each one picks up the scan already under way (later requests scan anew).
const warm = new Map();
function prewarm() {
  for (const [key, read] of [['hw', sys.scanHardware], ['wu', sys.driverUpdates], ['junk', sys.junkScan],
    ['startup', sys.startupList], ['recs', sys.recommendations]]) {
    // Defer synchronous PowerShell startup until the window has begun to load.
    // Register each promise immediately so IPC can never dispatch the same read twice.
    warm.set(key, Promise.resolve().then(() => read()).catch(() => ({ ok: false, error: 'scan failed' })));
  }
}
const warmOr = (key, fn) => { const p = warm.get(key); warm.delete(key); return p || fn(); };

// The last results, so the next launch can show them at once while fresh ones load.
const cacheFile = () => path.join(app.getPath('userData'), 'cache.json');
let cache = null;
const readCache = () => {
  if (!cache) { try { cache = JSON.parse(fs.readFileSync(cacheFile(), 'utf8')); } catch { cache = {}; } }
  if (!cache || typeof cache !== 'object' || Array.isArray(cache) || (cache.schema != null && cache.schema !== 1)) cache = {};
  return cache;
};
function writeCache(key, value) {
  if (!CACHE_KEYS.includes(key)) return;
  const c = readCache();
  c.schema = 1;
  c[key] = value;
  if (key === 'hw') c.hwAt = Date.now();
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(`${cacheFile()}.tmp`, JSON.stringify(c));
    fs.renameSync(`${cacheFile()}.tmp`, cacheFile());
  } catch { /* the cache is only a convenience */ }
}

function exportText(kind, ext, content) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(getSettings().saveDir, `Tune-${kind}-${stamp}-${crypto.randomUUID()}.${ext}`);
  try {
    fs.writeFileSync(file, '\ufeff' + content, { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  try { shell.showItemInFolder(file); } catch { /* saved even when Explorer is unavailable */ }
  return { ok: true, data: file };
}
function exportHardware(hw, format) {
  return exportText('hardware', format === 'csv' ? 'csv' : 'txt', hardwareReport(hw, format));
}
function exportMeasurements() {
  return exportText('measurements', 'csv', measurements().csv());
}

// A native privacy disclosure and Save As selection precede reading the local report history.
// No scan, network, renderer path/bytes or automatic write into a shared default folder.
const exportCustomerReport = createCustomerReportExporter({
  getSettings,
  now: () => new Date().toISOString(),
  newId: () => crypto.randomUUID().slice(0, 8),
  showConsent: (options) => dialog.showMessageBox(mainWindow, options),
  choosePath: (options) => dialog.showSaveDialog(mainWindow, options),
  renderReport: async (options) => {
    const before = readHistory();
    // Bounded recovery first (operationHistory only queries operationStatus for pending rows;
    // it never executes operations). Then reread history and take the non-executing view, so
    // the report is one coherent snapshot even if history changed during recovery. On failure
    // the unrecovered view keeps unknown states unknown rather than presenting them as settled.
    try { await sys.operationHistory(before); } catch { /* view below stays honest */ }
    const h = readHistory();
    let recovered = [];
    try { recovered = sys.operationHistoryView(h) || []; } catch { recovered = []; }
    return renderInWorker({ actions: [...h, ...recovered], records: measurements().list(), ...options });
  },
  writeFile: fs.writeFileSync,
  reveal: (file) => shell.showItemInFolder(file),
});

// ---------- licensing (licensing/: shipped defaults change nothing; see licensing/config.cjs) ----------

// Created on first use, after the app is ready (safeStorage and net need it).
let licensingParts = null;
const licensing = () => (licensingParts ||= createLicensing({
  packaged: app.isPackaged,
  userData: app.getPath('userData'),
  safeStorage,
  fetch: typeof net.fetch === 'function' ? (url, init) => net.fetch(url, init) : globalThis.fetch,
  // a renewal or release seen in the background: the window reads the new status
  onChange: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('license:changed'); },
}));

// The background service ships in resources/service (service/bin while developing).
const serviceDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'service') : path.join(__dirname, '..', 'service', 'bin'));

// ---------- requests from the window (see ipc/: who may ask, and what) ----------

// The page Tune shows; requests and navigation are accepted only from it.
const pageUrl = process.env.VITE_DEV ? 'http://localhost:5175/' : pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href;
// What the main process found itself; actions point at these by ID.
const offers = createOffers();
const channels = createChannels({
  sys, offers, shell, progressTo, warmOr, serviceDir, exportHardware, exportMeasurements, exportCustomerReport,
  appVersion: () => app.getVersion(),
  updater: {
    watchBusy: (busy, reset) => { busyForUpdate = busy; resetRestart = reset; },
    check: async () => {
      if (!app.isPackaged) return false;
      try { await autoUpdater.checkForUpdates(); return true; }
      catch { return { ok: false, code: 'updateCheckFailed' }; }
    },
    download: () => autoUpdater.downloadUpdate().catch(() => null),
    install: () => {
      if (!updateReady) return { ok: false, code: 'notReady' };
      autoUpdater.quitAndInstall(true, true);
      return { ok: true };
    },
  },
  cache: { read: readCache, write: writeCache },
  history: { add: addHistory, read: readHistory, view: () => { const h = readHistory(); return [...h, ...sys.operationHistoryView(h)]; } },
  licensing: {
    status: () => licensing().client.status(),
    startOwner: (email) => licensing().client.startOwner(email),
    confirmOwner: (code) => licensing().client.confirmOwner(code),
    activate: (serial) => licensing().client.activate(serial),
    recover: (licenseId) => licensing().client.recover(licenseId),
    retry: () => licensing().client.retry(),
    refresh: () => licensing().client.refresh(),
    reset: () => licensing().client.reset(),
  },
  entitlements: {
    featureOf: (channel) => licensing().entitlements.featureOf(channel),
    check: (feature) => licensing().entitlements.check(feature),
  },
  measurements: {
    add: (records) => measurements().add(records),
    addDiskPair: (before, after, id) => measurements().addDiskPair(before, after, id),
    view: (actions) => measurements().view(actions),
  },
  settings: {
    get: getSettings,
    save: saveSettings,
    setOnboarding,
    pickDir: async () => {
      const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: getSettings().saveDir });
      if (!r.canceled && r.filePaths[0]) saveSettings({ ...getSettings(), saveDir: r.filePaths[0] });
      return getSettings();
    },
  },
});
const trusted = (event) => isTrustedSender(event, { webContents: mainWindow?.webContents, pageUrl });
for (const [name, channel] of Object.entries(channels)) ipcMain.handle(name, (event, ...args) => dispatch(channel, event, args, trusted));

// ---------- window ----------

function createWindow() {
  // Fits the screen and never needs page scrolling down to the minimum size.
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(1280, area.width - 40),
    height: Math.min(860, area.height - 40),
    minWidth: Math.min(980, area.width),
    minHeight: Math.min(640, area.height),
    center: true,
    title: 'Tune',
    backgroundColor: '#f4f8fe',
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') },
  });
  mainWindow = win;
  // The window only ever shows Tune's own page: links open in the browser through link:open, never here.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => { if (pageOf(url) !== pageOf(pageUrl)) e.preventDefault(); });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  // Shown once the page has drawn, so it opens complete instead of blank.
  win.once('ready-to-show', () => win.show());
  win.webContents.once('did-finish-load', () => {
    if (!app.isPackaged) return;
    setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 3000);
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 4 * 60 * 60 * 1000);
  });
  win.loadURL(pageUrl);
}

// One Tune at a time: opening it again brings the open window to the front instead.
const focusMain = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
};

// The installer runs "Tune.exe --install-service" (and the uninstaller "--uninstall-service"):
// do just that, with Windows' one approval prompt, and exit without opening a window.
const serviceArg = process.argv.find((a) => a === '--install-service' || a === '--uninstall-service');
if (serviceArg) {
  app.whenReady().then(async () => {
    const install = serviceArg === '--install-service';
    const r = install ? await sys.installService(serviceDir()) : await sys.uninstallService();
    if (r.ok) addHistory('service', install ? { installed: true, pawnio: r.data.pawnio, at: 'setup' } : { installed: false });
    // the result, for whoever ran it (seen when its output is redirected, as in CI)
    try { process.stdout.write(`${JSON.stringify(r)}\n`); } catch { /* no console */ }
    app.exit(r.ok ? 0 : 1);
  });
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', focusMain);
  // licensing reads what is stored and renews in the background when due; it never delays the window
  app.whenReady().then(() => {
    createWindow();
    prewarm();
    licensing().client.init();
    // after sleep or a locked session the licence is looked at again at once (timers may have missed it)
    for (const e of ['resume', 'unlock-screen']) powerMonitor.on(e, () => licensing().client.wake());
  });
}
app.on('window-all-closed', () => app.quit());
// Closing Tune also ends an open admin session instead of leaving it for the rest of its 10 minutes.
app.on('will-quit', () => { sys.adminStop(); if (licensingParts) licensingParts.client.dispose(); });
