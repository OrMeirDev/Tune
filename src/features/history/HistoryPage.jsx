// What Tune did, with what each change measurably did (plan PF02.3), and restore points.
import { useEffect, useState } from 'react';
import { Download, RotateCcw, ShieldCheck, Undo2 } from 'lucide-react';
import { driverOutcome } from '../../domain/driver-outcome.mjs';
import { restoreOutcome } from '../../domain/restore-outcome.mjs';
import { validHistoryEntry } from '../../domain/history-entry.mjs';
import { api } from '../../api.js';
import { useT } from '../../i18n.js';
import { fmtDate } from '../../presentation/format.jsx';
import { ChangeEffect } from '../diagnose/BeforeAfter.jsx';
import { describeChange } from './describeChange.js';
import { RecoveryReview } from './RecoveryReview.jsx';

function CleanupWarnings({ entry, t }) {
  const d = entry.detail;
  const cleanup = entry.action === 'clean' ? d : entry.action === 'serviceOperation' && d.op === 'clean' ? d.result?.data : null;
  if (!cleanup) return null;
  return <>
    {cleanup.adminError && <div className="dmeta">{t('h.cleanupPartial')}</div>}
    {cleanup.busy?.length > 0 && <div className="dmeta">{t('h.cleanupBusy')}</div>}
    {cleanup.skipped > 0 && <div className="dmeta">{t('h.cleanupSkipped', { n: cleanup.skipped })}</div>}
  </>;
}

export function HistoryPage({ busy, onRestorePoint, onExportReport, measured }) {
  const t = useT();
  const [items, setItems] = useState([]);
  const [historyStatus, setHistoryStatus] = useState('loading');
  const [historyRevision, setHistoryRevision] = useState(0);
  const [effects, setEffects] = useState(new Map());
  // Skip anything that isn't a Tune entry, so one malformed line can't take the whole page down.
  useEffect(() => {
    let stopped = false, timer;
    const load = async () => {
      try {
        const list = await api.getHistory();
        if (!stopped) {
          if (!Array.isArray(list)) throw new Error('invalid history response');
          const valid = list.filter(validHistoryEntry);
          if (valid.length !== list.length) {
            // Preserve readable entries from a partial response; the banner
            // makes the incomplete result explicit and no recovery revision
            // is emitted for this malformed response.
            setItems(valid);
            setHistoryStatus(list.some(h => h?.action === 'historyDamaged') ? 'damaged' : 'error');
          } else {
            setItems(valid);
            setHistoryStatus('ready');
            // The current local snapshot is available, including answers
            // received since the preceding poll.
            setHistoryRevision(n => n + 1);
          }
        }
      } catch { if (!stopped) setHistoryStatus('error'); }
      if (!stopped) timer = setTimeout(load, 5000);
    };
    load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [busy]);
  // what each change did, matched to its entry by ID (or, for older entries, by kind and time)
  useEffect(() => {
    api.measureList?.().then((r) => {
      if (r?.ok) setEffects(new Map([].concat(r.data.changes || []).map((c) => [c.id || `${c.action}|${c.at}`, c])));
    }).catch(() => {});
  }, [busy, measured]);
  return (
    <>
      <header className="page-header">
        <div><h1>{t('hs.title')}</h1><p className="subtitle">{t('hs.subtitle')}</p></div>
        <div className="header-actions">
          <button className="btn-ghost" onClick={onRestorePoint} disabled={!!busy}><ShieldCheck size={14} /> {t('hs.createRp')}</button>
          <button className="btn-ghost" onClick={() => api.openSystemRestore()}><Undo2 size={14} /> {t('hs.restoreRp')}</button>
        </div>
      </header>
      <section className="panel">
        <div className="panel-title"><span>{t('hs.reportTitle')}</span>
          <button className="btn-ghost small" onClick={onExportReport} disabled={!!busy}><Download size={14} /> {t('hs.reportExport')}</button>
        </div>
        <p className="dmeta" style={{ padding: '0 16px 12px' }}>{t('hs.reportNote')}</p>
      </section>
      <RecoveryReview busy={busy} historyRevision={historyRevision} />
      <section className="panel">
        {historyStatus === 'loading' && <div className="center-msg" role="status">{t('hs.loading')}</div>}
        {historyStatus === 'error' && <div className="center-msg" role="status">{t('hs.loadFailed')}</div>}
        {historyStatus === 'damaged' && <div className="center-msg" role="status">{t('hs.historyDamaged')}</div>}
        {historyStatus === 'ready' && items.length === 0 && <div className="center-msg">{t('hs.empty')}</div>}
        {items.map((h, i) => (
          <div key={h.id || i} className="drow">
            <span className="dicon"><RotateCcw size={16} /></span>
            <div style={{ minWidth: 0 }}>
              <div className="dname" style={{ whiteSpace: 'normal' }}>{describeChange(h, t)}</div>
              <div className="dmeta">{fmtDate(h.at, t)}</div>
              {h.detail.operationState && <div className="dmeta">{t(['running', 'unknown', 'interrupted'].includes(h.detail.operationState) ? 'h.unknownHint' : 'h.recordedHint')}</div>}
              {[].concat(h.detail.results || h.detail.result?.data?.results || []).map((r, j) => <div key={r.id || j} className="dmeta">{r.title || r.id}: {t(`h.driver.${driverOutcome(r.code)}`)}</div>)}
              {h.detail.result?.error && <div className="dmeta">{h.detail.result.error}</div>}
              {h.detail.result?.data?.reboot && <div className="dmeta">{t('h.reboot')}</div>}
              <CleanupWarnings entry={h} t={t} />
              {restoreOutcome(h) && <div className="dmeta">{t(`h.restoreOutcome.${restoreOutcome(h)}`)}</div>}
              <ChangeEffect change={effects.get(h.id || `${h.action}|${h.at}`)} />
            </div>
            <span />
          </div>
        ))}
      </section>
    </>
  );
}
