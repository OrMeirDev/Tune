// The device list, with search and export.
import { useMemo, useState } from 'react';
import { FileSpreadsheet, FileText, Search } from 'lucide-react';
import { DetailsDisclosure } from '../../components/DetailsDisclosure.jsx';
import { useT } from '../../i18n.js';
import { shownDate } from '../../presentation/format.jsx';
import { classIcon } from './devicePresentation.js';

export function HardwarePage({ hw, onExport, failed, at, retry, scanning, busy, canExport = false }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const pageSize = 50;
  const list = useMemo(() => (hw?.devices || [])
    .filter((d) => !/^(Microsoft|\(Standard)/.test(d.provider || '') || q)
    .filter((d) => !q || `${d.name} ${d.provider} ${d.cls}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (a.cls || '').localeCompare(b.cls || '')), [hw, q]);
  const pages = Math.ceil(list.length / pageSize);
  const index = Math.min(page, Math.max(0, pages - 1));
  return (
    <>
      <header className="page-header">
        <div><h1>{t('hw.title')}</h1><p className="subtitle">{hw ? t('hw.subtitle', { computer: hw.computer, v: hw.bios.version, d: hw.bios.date, ram: hw.ramGB }) : failed ? t('rec.unchecked') : t('scanning')}</p></div>
        <div className="header-actions">
          <button className="btn-ghost" disabled={!hw || !canExport} onClick={() => onExport('csv')} title={t('hw.exportExcelTitle')}><FileSpreadsheet size={14} /> {t('hw.exportExcel')}</button>
          <button className="btn-ghost" disabled={!hw || !canExport} onClick={() => onExport('txt')} title={t('hw.exportTextTitle')}><FileText size={14} /> {t('hw.exportText')}</button>
        </div>
      </header>
      {failed && <div className="finding warn scan-failed" role="alert">
        <span>{t(hw ? 'scan.failedLast' : 'scan.failedNone')} {hw && at && t('hw.at', { at: new Date(at).toLocaleString(t.locale) })}</span>
        <button className="btn-ghost" disabled={scanning || !!busy} onClick={retry}>{t('up.scanNow')}</button>
      </div>}
      <label className="search"><Search size={16} /><input placeholder={t('hw.search')} value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} /></label>
      <section className="panel">
        <div className="panel-title">{q ? t('hw.results', { n: list.length }) : t('hw.count', { n: list.length })}</div>
        {pages > 1 && <div className="panel-title">
          <button className="btn-ghost small" disabled={!index} onClick={() => setPage(index - 1)}>{t('hw.previous')}</button>
          <span role="status">{t('hw.page', { page: index + 1, total: pages })}</span>
          <button className="btn-ghost small" disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}>{t('hw.next')}</button>
        </div>}
        {list.slice(index * pageSize, (index + 1) * pageSize).map((d) => {
          const Icon = classIcon(d.cls, d.name);
          return (
            <div key={d.id} className="drow">
              <span className="dicon"><Icon size={17} /></span>
              <div style={{ minWidth: 0 }}>
                <div className="dname">{d.name}</div>
                <DetailsDisclosure label={t('ui.driverDetails')} context={d.name}>
                  <p><bdi dir="ltr">{d.version}</bdi> · {shownDate(d.date)} · {d.provider || d.maker}</p>
                </DetailsDisclosure>
              </div>
              <span className="src">{d.cls || t('hw.other')}</span>
            </div>
          );
        })}
      </section>
    </>
  );
}
