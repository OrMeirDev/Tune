// Every scan result the pages show, and how they are fetched. Records whether
// each check answered (domain/scan-verdict.mjs) so a failed check is never
// shown as "nothing to update". Race rules (domain/scan-races.mjs): a whole
// scan allocates all generations before any await; only the latest generation
// publishes; refresh-pending disables destructive actions immediately;
// rejected IPC promises fail closed as failed checks; cached data never
// overrides a newer fresh result.
import { useCallback, useRef, useState } from 'react';
import { api } from '../api.js';
import { sourcesFrom } from '../domain/scan-verdict.mjs';
import { combineCheckResults, createScanController, safeCall } from '../domain/scan-races.mjs';

import { usableSection, validHardware } from '../domain/scan-cache.mjs';

function saveCache(key, data) {
  try { Promise.resolve(api.cacheSet?.(key, data)).catch(() => {}); } catch { /* optional cache */ }
}
const ALL_KEYS = ['hw', 'wu', 'gpu', 'bios', 'junk', 'startup', 'recs', 'perf'];

export function useScanResults({ setMsg }) {
  const [hw, setHw] = useState(null);
  const [wu, setWu] = useState(null);
  const [gpu, setGpu] = useState(null);
  const [bios, setBios] = useState(null);
  const [sources, setSources] = useState({});
  const [scan, setScan] = useState({ running: true, step: 0, total: 3, label: '', at: null });
  const [junk, setJunk] = useState(null);
  const [startup, setStartup] = useState(null);
  const [perf, setPerf] = useState(null);
  const [recs, setRecs] = useState(null);
  const [fromCache, setFromCache] = useState({});
  const [fresh, setFresh] = useState({});
  const [pending, setPending] = useState({});
  const [reloadErrors, setReloadErrors] = useState({});

  const [hwAt, setHwAt] = useState(null);
  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createScanController({
      onPendingChange: (set) => setPending(Object.fromEntries([...set].map((k) => [k, true]))),
    });
  }
  const controller = controllerRef.current;
  const guard = controller.guard;

  const markFresh = useCallback((key, value) => {
    setFresh((f) => ({ ...f, [key]: true }));
    saveCache(key, value);
  }, []);
  const stale = (key) => !!fromCache[key] && !fresh[key];
  const isPending = (key) => !!pending[key];
  const locked = (key) => stale(key) || isPending(key) || sources[key] === 'error';

  const checked = useCallback((key, ok, error, status) => {
    setSources((s) => ({ ...s, [key]: status || (ok ? 'ok' : 'error') }));
    setReloadErrors((e) => ({ ...e, [key]: ok ? null : (error || 'check failed') }));
    if (!ok) setFromCache((c) => { if (!c[key]) return c; const next = { ...c }; delete next[key]; return next; });
  }, []);

  const scans = useRef({});
  const loadOne = useCallback(async (key, fetchFn, apply, pre) => {
    const g = Number.isInteger(pre) ? controller.adopt(key, pre) : controller.begin(key);
    // A read started before a mutation can never verify its outcome.
    if (!scans.current[key] || pre === 'afterChange') {
      const next = safeCall(fetchFn).finally(() => {
        if (scans.current[key] === next) delete scans.current[key];
      });
      scans.current[key] = next;
    }
    const r = await scans.current[key];
    const current = controller.settle(key, g, { fresh: !!r.ok });
    if (!current) return r;
    if (r.ok) { const v = apply(r.data); markFresh(key, v); }
    checked(key, r.ok, r.error);
    return r;
  }, [controller, markFresh, checked]);

  const loadJunk = useCallback((pre) => loadOne('junk', () => api.junkScan(), (d) => { const v = [].concat(d || []); setJunk(v); return v; }, pre), [loadOne]);
  const loadStartup = useCallback((pre) => loadOne('startup', () => api.startupList(), (d) => { const v = [].concat(d || []); setStartup(v); return v; }, pre), [loadOne]);
  const loadRecs = useCallback((pre) => loadOne('recs', () => api.recommendations(), (d) => { const v = [].concat(d || []); setRecs(v); return v; }, pre), [loadOne]);
  // Coalesce clicks before React has committed the disabled button. A full scan
  // may adopt a pending read, but only the newest generation can publish it.
  const perfRead = useRef(null);
  const loadPerf = useCallback((pre) => {
    const g = Number.isInteger(pre) ? controller.adopt('perf', pre) : controller.begin('perf');
    if (!perfRead.current) {
      perfRead.current = safeCall(() => api.performance()).finally(() => { perfRead.current = null; });
    }
    return perfRead.current.then((response) => {
      const r = response.ok && (!response.data || typeof response.data !== 'object' || Array.isArray(response.data))
        ? { ok: false, error: 'missing snapshot' } : response;
      if (controller.settle('perf', g, { fresh: r.ok === true })) {
        if (r.ok) setPerf(r.data);
        checked('perf', r.ok, r.error);
      }
      return r;
    });
  }, [controller, checked]);

  const readHardware = useCallback(async (generation) => {
    let h = await safeCall(() => api.scanHardware());
    if (h.ok && !validHardware(h.data)) h = { ok: false, error: 'invalid hardware' };
    if (!controller.settle('hw', generation, { fresh: !!h.ok })) return null;
    if (h.ok) {
      setHw(h.data); markFresh('hw', h.data); setHwAt(Date.now());
    }
    checked('hw', h.ok, h.error);
    return h;
  }, [controller, checked, markFresh]);

  // Publish each source when ready. Only the final verdict waits for all checks.
  const getDrivers = useCallback(async (key, gen, h, showError) => {
    const req = { wu: () => api.driverUpdates(), gpu: () => api.gpuCheck(), bios: () => api.biosCheck() };
    const r = key === 'wu' || h.ok ? await safeCall(req[key]) : { ok: false };
    if (!controller.settle(key, gen, { fresh: !!r.ok })) return r;
    const status = sourcesFrom({ hw: h, [key]: r })[key];
    if (r.ok) {
      const value = key === 'bios' ? r.data : [].concat(r.data || []);
      const publish = { wu: setWu, gpu: setGpu, bios: setBios };
      publish[key](value);
      markFresh(key, value);
    } else if (key === 'gpu') {
      setGpu(null);
      setFresh(f => ({ ...f, gpu: false }));
    } else if (key === 'bios') setBios(null);
    else setWu(null);
    checked(key, status !== 'error', r.error, status);
    if (key === 'wu' && showError) {
      if (r.ok) setMsg(m => (['msg.wuFailed','msg.wuPartial'].includes(m?.key) ? null : m));
      else if (r.resultCode != null) setMsg({ kind: 'err', key: 'msg.wuPartial', vars: { code: r.resultCode, n: r.warningCount || 0 } });
      else setMsg({ kind: 'err', key: 'msg.wuFailed', vars: { e: r.error } });
    }
    return status === 'error' && r.ok ? { ok: false, error: 'incomplete check' } : r;
  }, [controller, checked, markFresh, setMsg]);

  const scanDrivers = useCallback(async () => {
    const gens = controller.beginAll(['hw', 'wu']);
    const h = await readHardware(gens.hw);
    if (!h) return { ok: false, error: 'superseded' };
    const invalid = ['bios', 'gpu'].filter(k => !h.ok || h.invalidated?.includes(k));
    if (invalid.includes('bios')) setBios(null);
    if (invalid.includes('gpu')) setGpu(null);
    const extras = invalid.map(k => {
      saveCache(k, null);
      return getDrivers(k, controller.begin(k), h, false);
    });
    const [w, ...vendors] = await Promise.all([getDrivers('wu', gens.wu, h, false), ...extras]);
    if (vendors.some(x => !x.ok)) return combineCheckResults(h, w, ...vendors);
    return combineCheckResults(h, w);
  }, [controller, readHardware, getDrivers]);

  const fullScan = useCallback(async () => {
    const epoch = controller.beginScan();
    const gens = controller.beginAll(ALL_KEYS);
    const step = (n, label) => { if (controller.isCurrentScan(epoch)) setScan((s) => ({ ...s, running: true, step: n, label })); };
    const optimize = Promise.all([loadJunk(gens.junk), loadStartup(gens.startup), loadRecs(gens.recs), loadPerf(gens.perf)]);
    step(1, 'scan.s1');
    const h = await readHardware(gens.hw);
    if (!controller.isCurrentScan(epoch)) return;
    step(2, 'scan.s2');
    if (h) {
      await Promise.all(['wu', 'gpu', 'bios'].map(k => getDrivers(k, gens[k], h, true)));
    } else {
      for (const k of ['wu','gpu','bios']) if (controller.settle(k, gens[k])) checked(k, false, 'superseded');
    }
    step(3, 'scan.s3');
    await optimize;
    if (!controller.isCurrentScan(epoch)) return;
    const at = Date.now();
    setScan((s) => ({ ...s, running: false, at }));
    saveCache('scanAt', at);
  }, [controller, loadJunk, loadStartup, loadRecs, loadPerf, readHardware, getDrivers, checked]);

  const showCached = useCallback(async () => {
    const atRequest = guard.snapshot(ALL_KEYS);
    let c;
    try { c = await api.cacheGet?.(); } catch { return; }
    if (!c || typeof c !== 'object' || (c.schema != null && c.schema !== 1)) return;
    const keys = {};
    const use = (key, set) => {
      if (usableSection(key, c[key]) && guard.canApplyCached(key, atRequest)) {
        set(c[key]); keys[key] = true;
        const at = c.hwAt ?? c.scanAt;
        if (key === 'hw' && Number.isFinite(at) && at > 0 && at <= Date.now()) setHwAt(at);
      }
    };
    use('hw', setHw); use('wu', setWu); use('gpu', setGpu); use('bios', setBios);
    use('junk', setJunk); use('startup', setStartup); use('recs', setRecs);
    setFromCache((prev) => ({ ...prev, ...keys }));
    if (Number.isFinite(c.scanAt) && !guard.hasFresh('wu')) setScan((s) => ({ ...s, at: c.scanAt }));
  }, [guard]);

  return {
    hw, wu, gpu, bios, sources, scan, junk, startup, perf, recs, fresh, stale,
    pending, isPending, locked, reloadErrors, hwAt,
    setJunk, setPerf, setRecs,
    loadJunk, loadStartup, loadPerf, loadRecs, scanDrivers, fullScan, showCached,
  };
}
