// Tune's own update status banner.
import { useRef, useState } from 'react';
import { Download, RefreshCw, Sparkles } from 'lucide-react';
import { api } from '../api.js';
import { useT } from '../i18n.js';

export function UpdateBanner({ status, busy, onError }) {
  const t = useT();
  const active = useRef(false);
  const [pending, setPending] = useState(false);
  const run = async (install) => {
    if (active.current || (install && busy)) return;
    active.current = true;
    setPending(true);
    try {
      const result = await (install ? api.installAppUpdate() : api.downloadAppUpdate());
      if (result?.ok === false) onError?.(result.code);
    } catch { onError?.(); }
    finally { active.current = false; setPending(false); }
  };
  if (!status || !['available', 'downloading', 'ready'].includes(status.state)) return null;
  return (
    <div className="banner info">
      <Sparkles size={16} />
      <span>
        {status.state === 'available' && <>{t('upd.available')} <b>{status.version}</b></>}
        {status.state === 'downloading' && t('upd.downloading', { p: status.percent || 0 })}
        {status.state === 'ready' && t('upd.ready', { v: status.version })}
      </span>
      {status.state === 'available' && <button className="btn-primary" disabled={pending} onClick={() => run(false)}><Download size={14} /> {t('upd.now')}</button>}
      {status.state === 'ready' && <button className="btn-primary" disabled={!!busy || pending} onClick={() => run(true)}><RefreshCw size={14} /> {t('upd.restart')}</button>}
    </div>
  );
}
