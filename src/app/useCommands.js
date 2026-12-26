// What each button that changes something does: the operation to run (through useOperations'
// `act`), the message for its result, and what to reload afterwards. Actions send only an ID; the
// main process acts on what it found itself (electron/ipc/offers.cjs).
import { summarizeDrivers } from '../domain/driver-outcome.mjs';
import { api } from '../api.js';
import { recTitle } from '../features/diagnostics/recommendationText.js';
import { errText, fmtGB } from '../presentation/format.jsx';

// What a cleanup did to the drive's free space, measured right before and after (plan PF02).
function onDiskText(m, t) {
  const drive = m?.after?.conditions?.drive || m?.before?.conditions?.drive || 'C:';
  if (m?.state === 'better') return t('msg.onDisk', { size: fmtGB(m.delta), drive });
  if (m?.state === 'same') return t('msg.onDiskSame', { drive });
  if (m?.state === 'worse') return t('msg.onDiskWorse', { size: fmtGB(-m.delta), drive });
  return '';
}

export function useCommands({ t, act, results, loadService, setServiceAttempt, setGuide, setAdminUntil, setSettings, onMeasured }) {
  const { bios, scanDrivers, loadJunk, loadStartup, loadRecs, loadPerf } = results;

  const installDrivers = (items) => {
    const key = items.length === 1 ? items[0].id : 'all';
    return act(key, () => api.installDrivers(items.map((i) => i.id), key), (d) => {
      const counts = summarizeDrivers(d.results, items.length);
      const details = ['partial', 'failed', 'aborted', 'unknown'].filter(k => counts[k]).map(k => t(`msg.driver.${k}`, { n: counts[k] })).join(' ');
      const reload = scanDrivers();
      const rp = d.restore === 'created' ? t('msg.rpCreated') : d.restore === 'recent' ? t('msg.rpRecent') : d.restore === 'unavailable' ? t('msg.rpUnavailable') : t('msg.rpNot', { e: d.restore });
      return { text: t('msg.installed', { ok: counts.installed, n: items.length }) + (details ? ` ${details}` : '') + rp + (d.reboot ? t('msg.rebootNeeded') : ''), reload };
    }, { admin: true });
  };
  const gpuInstall = (g) => act(g.gpu, () => api.gpuInstaller(g.gpu), () => t('msg.gpuDone', { vendor: g.vendor }));
  const biosDownload = () => act('bios', () => api.biosDownload('bios'), () => { setGuide(true); return t('msg.biosDone', { v: bios.latest.version, maker: bios.maker }); });
  const enable = (p) => act(p.id, () => api.enableDevice(p.id), () => ({ text: t('msg.enabled', { name: p.name }), reload: scanDrivers() }), { admin: true });
  const clean = (cats) => act('clean', () => api.junkClean(cats.map((c) => c.key)), (d) => {
    const reload = loadJunk('afterChange');
    onMeasured();
    return { text: t('msg.cleaned', { size: fmtGB(d.freed) }) + onDiskText(d.onDisk, t) + (d.skipped ? t('msg.skipped', { n: d.skipped }) : '') + (d.adminUnknown ? ' ' + t('err.noAnswer') : d.adminError ? t('msg.adminPartFailed', { e: errText(d.adminError, t) }) : '') + (d.busy?.length ? t('msg.wuBusy') : ''), reload };
  }, { admin: cats.some((c) => c.admin) });
  const toggle = (s, en) => act(s.source + s.key, () => api.startupToggle(s.source, s.key, en), () => ({ text: t(en ? 'msg.startupOn' : 'msg.startupOff', { name: s.name }), reload: loadStartup('afterChange') }), { admin: s.admin });
  const apply = (r) => act(r.key, () => api.applyRecommendation(r.key), (d) => ({ text: t(d === 'reboot' ? 'msg.recReboot' : 'msg.recDone', { title: recTitle(r, t) }), reload: loadRecs('afterChange') }), { admin: r.key === 'hags' });
  const restorePoint = () => act('restore', () => api.createRestorePoint(), (d) => t({ created: 'msg.rpCreatedFull', recent: 'msg.rpRecentFull' }[d] || 'msg.rpUnavailableFull'), { admin: true });
  const exportHw = (format) => results.locked('hw') || !results.fresh.hw
    ? Promise.resolve({ ok: false, error: 'hardware not ready' })
    : act('export', () => api.exportHardware(format), (file) => t('msg.saved', { file }));
  const adminStart = () => act('admin', () => api.adminStart(), () => ({ text: t('msg.adminOn'), reload: loadService() }), { admin: true });
  const adminStop = async () => { await api.adminStop(); setAdminUntil(0); };
  // Only ever from a click (Settings, the sidebar chip, the update notice): Windows asks for approval
  // then. Whatever happens, the status is read again from the main process, which says whether the
  // new service is running and is this version; a cancelled or failed attempt is kept for Settings.
  const installService = async () => {
    const r = await act('service', () => api.installService(), () => {
      return { text: t('msg.svcInstalled') + t('msg.pawnNotRequested'), reload: [loadService(), loadPerf()] };
    }, { admin: true });
    setServiceAttempt(r?.ok ? null : { error: r?.error || 'failed' });
    if (!r?.ok) await loadService().catch(() => {}); // success path already reloaded service inside the lock
    return r;
  };
  const removeService = () => window.confirm(t('msg.svcRemoveConfirm'))
    && act('service', () => api.uninstallService(), () => ({ text: t('msg.svcRemoved'), reload: loadService() }), { admin: true });
  const setLang = async (lang) => setSettings(await api.setLanguage(lang));
  // 20 seconds of readings at rest; a busy PC is measured but never compared with rest measurements
  const measureRest = () => act('measure', () => api.measureTake('rest'), (recs) => {
    onMeasured();
    const load = [].concat(recs || []).find((r) => r.metric === 'restCpuLoad');
    return t(load?.conditions?.loadBand === 'busy' ? 'msg.measuredBusy' : 'msg.measured');
  });
  const exportMeasurements = () => act('exportMeasurements', () => api.measureExport(), (file) => t('msg.saved', { file }));
  const exportCustomerReport = () => act('exportCustomerReport', () => api.customerReportExport(), (file) => t('msg.saved', { file }));

  return { installDrivers, gpuInstall, biosDownload, enable, clean, toggle, apply, restorePoint, exportHw, adminStart, adminStop, installService, removeService, setLang, measureRest, exportMeasurements, exportCustomerReport };
}
