// Running an action that changes the system: one at a time, progress on its row (from the main
// process' progress events), the result in the shell's banner. Actions that need admin rights show
// "waiting for approval" until Windows' prompt is answered, unless the background service or a
// recent admin session covers them.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { errText } from '../presentation/format.jsx';
import { runActionWithReload } from '../domain/scan-races.mjs';

export function useOperations({ t, service, adminUntil, setAdminUntil, setMsg }) {
  const [busy, setBusy] = useState(null);
  // Reload error from the last action, distinct from the action's own result:
  // the action may have succeeded while its rescan failed.
  const [reloadError, setReloadError] = useState(null);
  const [prog, setProg] = useState({});
  const inFlight = useRef(false);
  const [reloading, setReloading] = useState(false);
  const [startedAt, setStartedAt] = useState(0);
  const [exporting, setExporting] = useState(false);
  const exportFlight = useRef(false);

  useEffect(() => api?.onProgress((p) => setProg((m) => ({ ...m, [p.key]: p }))), []);

  // While a page still shows the last launch's data its action buttons wait: 'stale' counts as busy
  // (it matches no row, so no row shows progress).
  const lockWhile = (cond) => busy || (cond ? 'stale' : null);

  const act = async (key, fn, done, { admin = false } = {}) => {
    // A revalidated hardware export can finish while another source is
    // refreshing. It never owns or releases the system-change lock.
    if (exportFlight.current) return { ok: false, error: 'busy' };
    if (inFlight.current && reloading && key === 'export') {
      exportFlight.current = true;
      setExporting(true);
      try {
        const out = await runActionWithReload(fn, done);
        if (!out.r.ok) setMsg({ kind: 'err', text: errText(out.r.error, t) });
        else if (out.text) setMsg({ kind: 'info', text: out.text });
        return out.r;
      } finally { exportFlight.current = false; setExporting(false); }
    }
    if (inFlight.current) return { ok: false, error: 'busy' };
    inFlight.current = true;
    setBusy(key);
    setStartedAt(Date.now());
    setMsg(null);
    const prompt = admin && !(service?.running && service.current) && adminUntil - Date.now() < 4000;
    setProg((m) => ({ ...m, [key]: prompt ? { phase: 'auth' } : null }));
    // The lock is held through the post-action reload (done may return
    // { text, reload }): buttons stay disabled until the rescan settles, so a
    // second click cannot re-run the action against pre-rescan data. A reload
    // failure does not turn the action into a failure; the scan sources record
    // the failed check instead.
    let r; let text = null; let reloadErr = null; let announced = false;
    setReloadError(null);
    try {
      ({ r, text, reloadError: reloadErr } = await runActionWithReload(fn, done, (result) => {
        setReloading(true);
        if (result != null) {
          announced = true;
          setMsg({ kind: 'info', text: result });
        }
      }));
      if (reloadErr) setReloadError(reloadErr?.message || String(reloadErr));
    } finally {
      inFlight.current = false;
      setBusy(null);
      setReloading(false);
      setProg((m) => ({ ...m, [key]: null }));
    }
    if (admin || r?.adminUntil) Promise.resolve().then(() => api.adminStatus()).then(setAdminUntil).catch(() => {});
    if (!r?.ok) setMsg({ kind: 'err', text: r?.code === 'noAnswer' ? t('err.noAnswer')
      : r?.code === 'gpuOpenFailed' ? t('err.gpuOpenFailed', { file: r.data })
        : r?.error === 'power plan change not confirmed' ? t('err.powerPlan') : errText(r?.error, t) });
    else if (reloadErr) setMsg({ kind: 'err', text: `${text ?? ''} ${t('msg.refreshFailed')}`.trim() });
    else if (!announced && text != null) setMsg({ kind: 'info', text });
    return r;
  };

  const phase = exporting ? 'export' : reloading ? 'refreshing' : busy;
  return { busy: phase, prog, act, lockWhile: (cond) => phase || lockWhile(cond), reloadError, reloading, startedAt };
}
