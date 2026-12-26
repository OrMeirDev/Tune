// Every request the window can make: the exact arguments it may carry (rules from validate.cjs) and
// what it runs. Requests that act on something carry only an ID; the details (URLs, hashes, devices,
// registry entries) come from what the main process found itself (offers.cjs). Everything the
// handlers need from Electron or the disk comes in `d`, so the whole table can be tested without
// Electron (tests/ipc.test.cjs). Registered in main.cjs behind guard.cjs.
const path = require('path');
const { str, match, oneOf, bool, optional, arrayOf, json } = require('./validate.cjs');
const { APPLYABLE } = require('./offers.cjs');

const CACHE_KEYS = ['hw', 'wu', 'gpu', 'bios', 'junk', 'startup', 'recs', 'scanAt'];
const GUID = /^[0-9a-fA-F-]{36}$/; // a Windows Update ID
const PROGRESS_KEY = str(200); // which row shows a job's progress
// licensing: what a person types (an email, the 6-digit code, a Serial as typed) and a licence id
// the server listed for this owner (the main process checks it is one of those)
const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const OWNER_CODE = /^\d{6}$/;
const SERIAL = /^[0-9A-Za-z \-]{1,64}$/;
const LICENSE_ID = /^[a-z]{3,4}_[0-9a-f]{24}$/;
// Recovery review: the window may carry only an ephemeral token the main
// process issued for one unresolved record it found itself (never an
// operation ID, path or descriptor). The main process checks the token is
// one it issued; listing and reconcile-all carry no arguments at all.
const RECOVERY_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECOVERY_UNAVAILABLE = { ok: false, unavailable: true, items: [], truncated: false, cap: { used: null, limit: 500, full: false, known: false }, checkBatch: 16 };

// Runs `fn` with what an offer lookup found, or returns the lookup's refusal.
const withOffer = (found, fn) => (found.ok ? fn(found.data) : found);

function createChannels(d) {
  const { sys, offers, licensing } = d;
  // Main owns this barrier even during a renderer reload or a second click.
  // Keep the updater from exiting in the middle of work, and vice versa.
  let active = 0, restarting = false;
  const guarded = new Set(['drv:install', 'drv:gpuInstaller', 'bios:download', 'dev:enable', 'junk:clean',
    'startup:toggle', 'rec:apply', 'restore:create', 'service:install', 'service:uninstall',
    'measure:take', 'measure:report', 'admin:start', 'admin:stop']);
  const busy = () => ({ ok: false, code: 'busy', error: 'busy' });
  const protect = (name, channel) => guarded.has(name) ? { ...channel, run: async (...args) => {
    if (restarting) return busy();
    active++;
    try { return await channel.run(...args); }
    finally { active--; }
  } } : channel;
  d.updater?.watchBusy?.(() => active > 0);
  const record = (action, detail, result) => d.history.add(action, result?.operationId ? { ...detail, operationId: result.operationId } : detail);
  // Folders shown on the cleanup page open in Explorer; only folders the last scan reported.
  let junkDirs = new Set();
  let measuring = false;
  // Allocate before dispatching a read, not when its promise happens to finish.
  const remember = async (kind, read) => {
    const generation = offers.begin(kind);
    let result;
    try { result = await read(); }
    catch (e) { result = { ok: false, error: String(e?.message || 'scan failed') }; }
    return offers.remember(kind, result, generation);
  };

  // Every action that uses a feature asks the entitlement check first (licensing/entitlements.cjs);
  // a refusal runs nothing. The check is made before the action starts, never during it. The shipped
  // policy allows everything.
  const gate = (name, channel) => {
    const feature = d.entitlements.featureOf(name);
    if (!feature) return channel;
    return {
      ...channel,
      run: (...args) => {
        const e = d.entitlements.check(feature);
        return e.ok ? channel.run(...args) : { ok: false, error: 'not entitled', feature, reason: e.reason };
      },
    };
  };

  // The service as the window shows it (WIN-R03): its status, the version this app needs, whether it
  // needs an update (installed but not this version: Settings keeps saying so until the main process
  // has seen this version answer), and whether to show the notice about it (an older or unverifiable
  // service that is running, unless "Later" was chosen for this same pair of versions). What runs
  // a change is decided in privilege/service.cjs, not here and not in the window.
  const serviceView = async () => {
    const s = { ...(await sys.serviceStatus()).data, bundled: sys.SERVICE_VERSION };
    s.needsUpdate = !!(s.installed && !s.current);
    const pair = `${s.version || 'unknown'}>${sys.SERVICE_VERSION}`;
    s.notice = s.needsUpdate && !!s.running && d.settings.get().serviceLater !== pair;
    return { s, pair };
  };

  const table = {
    'update:check': { args: [], run: () => d.updater.check() },
    'update:download': { args: [], run: async () => (await d.updater.download()) === true ? true : { ok: false, code: 'updateCheckFailed' } },
    'update:install': { args: [], run: async () => {
      if (active || restarting) return busy();
      restarting = true;
      try {
        const result = await d.updater.install();
        if (result !== true) { restarting = false; return { ok: false, code: 'notReady' }; }
        return true;
      } catch { restarting = false; return { ok: false, error: 'update failed' }; }
    } },
    'app:version': { args: [], run: () => d.appVersion() },

    'cache:get': { args: [], run: () => d.cache.read() },
    'cache:set': { args: [oneOf(CACHE_KEYS), json(5_000_000)], run: (key, value) => d.cache.write(key, value) },

    'hw:scan': { args: [], run: () => remember('hw', () => d.warmOr('hw', sys.scanHardware)) },
    'drv:updates': { args: [], run: () => remember('wu', () => d.warmOr('wu', sys.driverUpdates)) },
    // the GPUs and the board come from the main process' own hardware scan
    'drv:gpu': { args: [], run: () => withOffer(offers.gpus(), ({ gpus, amdSoftware }) => remember('gpu', () => sys.gpuVendorCheck(gpus, amdSoftware))) },
    'bios:check': { args: [], run: () => withOffer(offers.board(), (board) => remember('bios', () => sys.biosCheck(board))) },

    'drv:install': {
      args: [arrayOf(match(GUID, 36), 100), PROGRESS_KEY],
      run: (ids, key) => withOffer(offers.drivers(ids), async (items) => {
        const r = await sys.installDrivers(items.map((i) => i.id), d.progressTo(key));
        if (r.ok) record('drivers', { items: items.map((i) => i.title), reboot: r.data.reboot, restore: r.data.restore,
          ...(Array.isArray(r.data.results) ? { results: items.map(i => ({ id: i.id, title: i.title, code: r.data.results.find(x => x.id === i.id)?.code ?? null })) } : {}),
        }, r);
        return r;
      }),
    },
    'drv:gpuInstaller': {
      args: [str(300)],
      run: (gpu) => withOffer(offers.gpuDriver(gpu), async (g) => {
        const r = await sys.downloadGpuInstaller(g.url, d.settings.get().saveDir, d.progressTo(gpu));
        if (r.ok) {
          let err;
          try { err = await d.shell.openPath(r.data); } catch { err = 'launch failed'; }
          const opened = err === '';
          d.history.add('gpu', { file: path.basename(r.data), opened });
          if (!opened) {
            // Expose the saved file for explicit retry without downloading it again.
            try { d.shell.showItemInFolder(r.data); } catch { /* path remains available */ }
            return { ok: false, code: 'gpuOpenFailed', error: 'gpu open failed', data: r.data };
          }
        }
        return r;
      }),
    },
    'bios:download': {
      args: [optional(PROGRESS_KEY)],
      run: (key = 'bios') => withOffer(offers.bios(), async (b) => {
        const r = await sys.downloadBios(b.latest, d.settings.get().saveDir, d.progressTo(key));
        if (r.ok) { d.shell.showItemInFolder(r.data); d.history.add('bios', { file: path.basename(r.data), version: b.latest.version }); }
        return r;
      }),
    },
    'dev:enable': {
      args: [str(1024)],
      run: (id) => withOffer(offers.problemDevice(id), async (p) => {
        const r = await sys.enableDevice(p.id);
        if (r.ok) record('enable', { name: p.name }, r);
        return r;
      }),
    },
    'hw:export': { args: [oneOf(['csv', 'txt'])], run: (format) => withOffer(offers.hardware(), (hw) => d.exportHardware(hw, format)) },

    'junk:scan': {
      args: [],
      run: async () => {
        const r = await remember('junk', () => d.warmOr('junk', sys.junkScan));
        if (r.ok) junkDirs = new Set([].concat(r.data || []).flatMap((c) => [].concat(c.dirs || [])));
        return r;
      },
    },
    'folder:open': { args: [str(1024)], run: (dir) => (junkDirs.has(dir) ? d.shell.openPath(dir) : null) },
    'junk:clean': {
      args: [arrayOf(str(40), 30)],
      run: (keys) => withOffer(offers.junkCategories(keys), async (cats) => {
        // Free space on the system drive right before and after, so the result shows what the drive
        // actually gained, next to the size of the files deleted (plan PF02).
        const progress = d.progressTo('clean');
        const keys = cats.map(c => c.key);
        progress({ phase: 'clean-prepare', processed: 0, total: keys.length });
        const before = await sys.diskFree();
        const r = await sys.junkClean(keys, progress);
        if (r.ok) {
          const { freed, skipped = 0, busy = [], adminError, completed = keys } = r.data;
          progress({ phase: 'clean-measure', processed: completed.length, total: keys.length });
          const after = await sys.diskFree();
          const id = record('clean', { cats: keys, completed, freed, skipped, busy,
            ...(adminError ? { adminError: 'admin step failed' } : {}),
            ...(r.data.adminUnknown ? { operationState: 'unknown' } : {}) }, r);
          const pair = d.measurements.addDiskPair(before, after, id);
          return { ...r, data: { ...r.data, onDisk: adminError || skipped || busy.length ? null : pair } };
        }
        return r;
      }),
    },
    'startup:list': { args: [], run: () => remember('startup', () => d.warmOr('startup', sys.startupList)) },
    'startup:toggle': {
      args: [str(100), str(1024), bool()],
      run: (source, key, enable) => withOffer(offers.startupEntry(source, key), async (e) => {
        const r = await sys.startupToggle(e.source, e.key, enable);
        if (r.ok) record('startup', { name: e.name, enabled: enable }, r);
        return r;
      }),
    },

    // Measurements (read only): the PC at rest, or Windows' start-up records. One at a time, so two
    // rest measurements never see each other's load. The window says which kind; the values are
    // taken here, never sent in.
    'measure:take': {
      args: [oneOf(['rest', 'boot'])],
      run: async (what) => {
        if (measuring) return { ok: false, error: 'busy' };
        measuring = true;
        try {
          if (what === 'rest') {
            const r = await sys.restMeasure({ onProgress: d.progressTo('measure') });
            if (r.ok) d.measurements.add(r.data);
            return r;
          }
          const r = await sys.bootInfo();
          if (!r.ok) return r;
          const { records, ...facts } = r.data;
          d.measurements.add(records);
          return { ok: true, data: facts };
        } finally {
          measuring = false;
        }
      },
    },
    'measure:list': { args: [], run: () => ({ ok: true, data: d.measurements.view(d.history.view ? d.history.view() : d.history.read()) }) },
    'measure:export': { args: [], run: () => d.exportMeasurements() },
    'measure:report': { args: [], run: () => d.exportCustomerReport() },

    'perf:get': { args: [], run: () => sys.performance() },
    'perf:sensors': { args: [], run: () => sys.sensors() },
    'rec:list': { args: [], run: () => remember('recs', () => d.warmOr('recs', sys.recommendations)) },
    'rec:apply': {
      args: [oneOf(APPLYABLE)],
      run: (key) => withOffer(offers.recommendation(key), async (rec) => {
        const r = await sys.applyRecommendation(rec.key);
        if (r.ok) record('setting', { key: rec.key }, r);
        return r;
      }),
    },
    'restore:create': {
      args: [],
      run: async () => {
        const r = await sys.createRestorePoint('Tune - manual restore point');
        if (r.ok && ['created', 'recent', 'unavailable'].includes(r.data)) record('restore', { restore: r.data }, r);
        return r;
      },
    },
    'restore:open': { args: [], run: () => sys.openSystemRestore() },
    'history:get': { args: [], run: async () => {
      const history = d.history.read();
      // Recover only via the read-only status path. The next poll will pick
      // up any confirmed answers. Do not delay local activity on pipe timeouts.
      Promise.resolve().then(() => sys.operationHistory?.(history)).catch(() => {});
      let recovered = [];
      try { recovered = sys.operationHistoryView?.(history) || []; } catch { recovered = [null]; }
      return [...history, ...recovered].sort((a, b) => Date.parse(b?.at) - Date.parse(a?.at));
    } },
    // Recovery review is never entitlement-gated (like history): it only
    // re-asks for a recorded status through the existing query.
    'recovery:list': { args: [], run: () => (sys.operationRecoveryView ? sys.operationRecoveryView() : RECOVERY_UNAVAILABLE) },
    'recovery:reconcile': {
      args: [match(RECOVERY_TOKEN, 36)],
      run: (token) => (sys.operationRecoveryReconcile
        ? sys.operationRecoveryReconcile(token)
        : { ok: false, outcome: 'unavailable', view: RECOVERY_UNAVAILABLE }),
    },
    'recovery:reconcileAll': {
      args: [],
      run: () => (sys.operationRecoveryReconcileAll
        ? sys.operationRecoveryReconcileAll()
        : { ok: false, outcome: 'unavailable', resolved: 0, view: RECOVERY_UNAVAILABLE }),
    },
    // only https pages, without credentials in the address
    'link:open': { args: [match(/^https:\/\/[^\s@/]+(\/[^\s]*)?$/, 2048)], run: (url) => d.shell.openExternal(url) },

    // Optional hardware driver: a separate user action opens publisher information only.
    // No path, executable, download, consent flag or privileged operation is accepted.
    'service:pawnio-info': { args: [], run: () => d.shell.openExternal('https://github.com/namazso/PawnIO.Setup/releases') },
    'service:status': { args: [], run: async () => (await serviceView()).s },
    // "Later" on the notice: not shown again for this pair of versions; the Settings reminder stays
    'service:later': {
      args: [],
      run: async () => {
        const { s, pair } = await serviceView();
        if (s.needsUpdate) d.settings.save({ ...d.settings.get(), serviceLater: pair });
        return (await serviceView()).s;
      },
    },
    'service:install': {
      args: [],
      run: async () => {
        const r = await sys.installService(d.serviceDir(), d.progressTo('service'));
        if (r.ok) d.history.add('service', { installed: true, pawnio: r.data.pawnio });
        return r;
      },
    },
    'service:uninstall': {
      args: [],
      run: async () => {
        const r = await sys.uninstallService();
        if (r.ok) d.history.add('service', { installed: false });
        return r;
      },
    },
    'admin:status': { args: [], run: () => sys.adminStatus() },
    'admin:start': { args: [], run: () => sys.adminStart() },
    'admin:stop': { args: [], run: () => sys.adminStop() },

    'settings:get': { args: [], run: () => d.settings.get() },
    'settings:setLang': { args: [oneOf(['he', 'en'])], run: (lang) => { d.settings.save({ ...d.settings.get(), lang }); return d.settings.get(); } },
    'settings:setSound': { args: [bool()], run: (on) => { d.settings.save({ ...d.settings.get(), sound: on }); return d.settings.get(); } },
    'settings:pickDir': { args: [], run: () => d.settings.pickDir() },
    // Onboarding/privacy consent: an action enum, an ownership enum and four booleans,
    // in CONSENT_KEYS order (domain/onboarding.cjs). Nothing else may cross.
    'settings:setOnboarding': {
      args: [oneOf(['confirm', 'skip', 'update', 'reset']), oneOf(['mine', 'customer', 'none']), bool(), bool(), bool(), bool()],
      run: (action, ownership, scanSummaries, deviceName, hardwareList, analytics) => {
        if ((action === 'confirm' || action === 'update') && ownership === 'none') return { ok: false, error: 'invalid request' };
        return d.settings.setOnboarding(action, ownership === 'none' ? null : ownership, { scanSummaries, deviceName, hardwareList, analytics });
      },
    },

    // Licensing (licensing/client.cjs): the window sends what the person typed or chose, and gets a
    // summary back; tokens, keys and certificates stay in the main process.
    'license:status': { args: [], run: () => licensing.status() },
    'license:ownerStart': { args: [match(EMAIL, 254)], run: (email) => licensing.startOwner(email) },
    'license:ownerConfirm': { args: [match(OWNER_CODE, 6)], run: (code) => licensing.confirmOwner(code) },
    'license:activate': { args: [match(SERIAL, 64)], run: (serial) => licensing.activate(serial) },
    'license:recover': {
      args: [optional(match(LICENSE_ID, 40)), optional((page) => Number.isSafeInteger(page) && page >= 0)],
      run: (licenseId, page) => licensing.recover(licenseId, page),
    },
    'license:retry': { args: [], run: () => licensing.retry() },
    'license:refresh': { args: [], run: () => licensing.refresh() },
    'license:reset': { args: [], run: () => licensing.reset() },
  };

  return Object.fromEntries(Object.entries(table).map(([name, channel]) => [name, gate(name, protect(name, channel))]));
}

module.exports = { createChannels, CACHE_KEYS };
