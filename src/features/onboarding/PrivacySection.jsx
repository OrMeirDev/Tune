// Settings: review and change the onboarding/privacy choices at any time. Every
// change is an explicit decision saved locally through the main process; choosing
// "customer device" turns all sharing off there too, not only in this UI.
import { useRef, useState } from 'react';
import { normalizeOnboarding } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';
import { ConsentToggles } from './ConsentToggles.jsx';
import { OwnershipChoices } from './OwnershipChoices.jsx';

export function PrivacySection({ settings, onDecision, onRerun, operationBusy }) {
  const t = useT();
  const state = normalizeOnboarding(settings?.onboarding);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef(false);

  const decide = async (action, ownership, consent) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setSaved(false);
    setError(false);
    try {
      await onDecision(action, ownership, consent);
      setSaved(true);
    } catch { setError(true); } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <div className="setting">
        <div>
          <div className="row-meta">{t('ob.settingsNote')}</div>
          <div className="row-meta" role="status">
            {t(state.status === 'completed' ? 'ob.settingsStatusDone'
              : state.status === 'deferred' ? 'ob.settingsStatusDeferred' : 'ob.settingsStatusPending')}
            {saved ? ` ${t('ob.saved')}` : ''}
          </div>
        </div>
        <div className="acts">
          <button type="button" className="btn-ghost" onClick={onRerun} disabled={busy || !!operationBusy}>{t('ob.rerun')}</button>
          <button type="button" className="btn-ghost" onClick={() => decide('reset', 'none', state.consent)} disabled={busy}>{t('ob.reset')}</button>
        </div>
      </div>
      <div className="setting">
        <div><div className="setting-title">{t('ob.ownershipTitle')}</div></div>
        <OwnershipChoices ownership={state.ownership} disabled={busy}
          onChange={(value) => decide('update', value, normalizeOnboarding(null).consent)} />
      </div>
      {error && <p role="alert" className="row-meta warn-text">{t('ob.saveError')}</p>}
      <ConsentToggles
        consent={state.consent}
        ownership={state.status === 'completed' ? state.ownership : null}
        disabled={busy}
        onChange={(key, on) => { if (state.ownership === 'mine' && state.status === 'completed') decide('update', 'mine', { ...state.consent, [key]: on }); }}
      />
    </>
  );
}
