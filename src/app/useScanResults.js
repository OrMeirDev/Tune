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
    api.cacheSet?.(key, value);
  }, []);
  const stale = (key) => !!fromCache[key] && !fresh[key];
  const isPending = (key) => !!pending[key];
  const locked = (key) => stale(key) || isPending(key) || sources[key] === 'error';

  const checked = useCallback((key, ok, error) => {
    setSources((s) => ({ ...s, [key]: ok ? 'ok' : 'error' }));
    setReloadErrors((e) => ({ ...e, [key]: ok ? null : (error || 'check failed') }));
    if (!ok) setFromCache((c) => { if (!c[key]) return c; const next = { ...c }; delete next[key]; return next; });
  }, []);

  const loadOne = useCallback(async (key, fetchFn, apply, pre) => {
    const g = Number.isInteger(pre) ? controller.adopt(key, pre) : controller.begin(key);
    const r = await safeCall(fetchFn);
    const current = controller.settle(key, g, { fresh: !!r.ok });
    if (!current) return r;
    if (r.ok) { const v = apply(r.data); markFresh(key, v); }
    checked(key, r.ok, r.error);
    return r;
  }, [controller, markFresh, checked]);

  const loadJunk = useCallback((pre) => loadOne('junk', () => api.junkScan(), (d) => { const v = [].concat(d || []); setJunk(v); return v; }, pre), [loadOne]);
  const loadStartup = useCallback((pre) => loadOne('startup', () => api.startupList(), (d) => { const v = [].concat(d || []); setStartup(v); return v; }, pre), [loadOne]);
  const loadRecs = useCallback((pre) => loadOne('recs', () => api.recommendations(), (d) => { const v = [].concat(d || []); setRecs(v); return v; }, pre), [loadOne]);
  const loadPerf = useCallback(async (pre) => {
    const g = Number.isInteger(pre) ? controller.adopt('perf', pre) : controller.begin('perf');
    const r = await safeCall(() => api.performance());
    if (controller.settle('perf', g, { fresh: r.ok === true })) {
      if (r.ok) setPerf(r.data);
      checked('perf', r.ok, r.error);
    }
    return r;
  }, [controller, checked]);

  const scanDrivers = useCallback(async () => {
    const gens = controller.beginAll(['hw', 'wu']);
    const h = await safeCall(() => api.scanHardware());
    if (controller.settle('hw', gens.hw, { fresh: !!h.ok })) {
      if (h.ok) { setHw(h.data); markFresh('hw', h.data); }
      checked('hw', h.ok, h.error);
    }
    const w = await safeCall(() => api.driverUpdates());
    if (!controller.settle('wu', gens.wu, { fresh: !!w.ok })) return combineCheckResults(h, w);
    if (w.ok) { setWu([].concat(w.data || [])); markFresh('wu', [].concat(w.data || [])); }
    checked('wu', w.ok, w.error);
    return combineCheckResults(h, w);
  }, [controller, markFresh, checked]);

  const fullScan = useCallback(async () => {
    const epoch = controller.beginScan();
    const gens = controller.beginAll(ALL_KEYS); // before any await
    const step = (n, label) => { if (controller.isCurrentScan(epoch)) setScan((s) => ({ ...s, running: true, step: n, label })); };
    const optimize = Promise.all([loadJunk(gens.junk), loadStartup(gens.startup), loadRecs(gens.recs), loadPerf(gens.perf)]);
    step(1, 'scan.s1');
    const h = await safeCall(() => api.scanHardware());
    if (controller.settle('hw', gens.hw, { fresh: !!h.ok }) && h.ok) { setHw(h.data); markFresh('hw', h.data); }
    step(2, 'scan.s2');
    const [w, g, b] = await Promise.all([
      safeCall(() => api.driverUpdates()),
      h.ok ? safeCall(() => api.gpuCheck()) : Promise.resolve({ ok: false }),
      h.ok ? safeCall(() => api.biosCheck()) : Promise.resolve({ ok: false }),
    ]);
    if (controller.settle('wu', gens.wu, { fresh: !!w.ok })) {
      if (w.ok) {
        setWu([].concat(w.data || [])); markFresh('wu', [].concat(w.data || []));
        setMsg((m) => (m?.key === 'msg.wuFailed' ? null : m));
      } else if (controller.isCurrentScan(epoch)) setMsg({ kind: 'err', key: 'msg.wuFailed', vars: { e: w.error } });
    }
    if (controller.settle('gpu', gens.gpu, { fresh: !!g.ok }) && g.ok) { setGpu([].concat(g.data || [])); markFresh('gpu', [].concat(g.data || [])); }
    if (controller.settle('bios', gens.bios, { fresh: !!b.ok }) && b.ok) { setBios(b.data); markFresh('bios', b.data); }
    const outcomes = sourcesFrom({ hw: h, wu: w, gpu: g, bios: b });
    setSources((s) => {
      const next = { ...s };
      for (const key of ['hw', 'wu', 'gpu', 'bios']) if (guard.isCurrent(key, gens[key])) next[key] = outcomes[key];
      return next;
    });
    setReloadErrors((e) => {
      const next = { ...e };
      const errs = { hw: h.error, wu: w.error, gpu: g.error, bios: b.error };
      for (const key of ['hw', 'wu', 'gpu', 'bios']) if (guard.isCurrent(key, gens[key])) next[key] = outcomes[key] === 'error' ? (errs[key] || 'check failed') : null;
      return next;
    });
    setFromCache((c) => {
      const next = { ...c };
      for (const key of ['hw', 'wu', 'gpu', 'bios']) {
        if (guard.isCurrent(key, gens[key]) && outcomes[key] === 'error') delete next[key];
      }
      return next;
    });
    step(3, 'scan.s3');
    await optimize;
    if (!controller.isCurrentScan(epoch)) return; // newer scan owns progress/end/cache
    const at = Date.now();
    setScan((s) => ({ ...s, running: false, at }));
    api.cacheSet?.('scanAt', at);
  }, [controller, guard, loadJunk, loadStartup, loadRecs, loadPerf, markFresh, setMsg]);

  const showCached = useCallback(async () => {
    const atRequest = guard.snapshot(ALL_KEYS);
    const c = (await api.cacheGet?.().catch(() => null)) || {};
    const keys = {};
    const use = (key, set) => {
      if (c[key] != null && guard.canApplyCached(key, atRequest)) { set(c[key]); keys[key] = true; }
    };
    use('hw', setHw); use('wu', setWu); use('gpu', setGpu); use('bios', setBios);
    use('junk', setJunk); use('startup', setStartup); use('recs', setRecs);
    setFromCache((prev) => ({ ...prev, ...keys }));
    if (c.scanAt && !guard.hasFresh('wu')) setScan((s) => ({ ...s, at: c.scanAt }));
  }, [guard]);

  return {
    hw, wu, gpu, bios, sources, scan, junk, startup, perf, recs, fresh, stale,
    pending, isPending, locked, reloadErrors,
    setJunk, setPerf, setRecs,
    loadJunk, loadStartup, loadPerf, loadRecs, scanDrivers, fullScan, showCached,
  };
}
