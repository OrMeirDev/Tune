// Settings: review and change the onboarding/privacy choices at any time. Every
// change is an explicit decision saved locally through the main process; choosing
// "customer device" turns all sharing off there too, not only in this UI.
import { useState } from 'react';
import { normalizeOnboarding } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';
import { ConsentToggles } from './ConsentToggles.jsx';

export function PrivacySection({ settings, onDecision, onRerun }) {
  const t = useT();
  const state = normalizeOnboarding(settings?.onboarding);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const decide = async (action, ownership, consent) => {
    if (busy) return;
    setBusy(true);
    setSaved(false);
    try {
      await onDecision(action, ownership, consent);
      setSaved(true);
    } finally {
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
          <button type="button" className="btn-ghost" onClick={onRerun} disabled={busy}>{t('ob.rerun')}</button>
          <button type="button" className="btn-ghost" onClick={() => decide('reset', 'none', state.consent)} disabled={busy}>{t('ob.reset')}</button>
        </div>
      </div>
      <div className="setting">
        <div><div className="setting-title">{t('ob.ownershipTitle')}</div></div>
        <div className="segmented" role="radiogroup" aria-label={t('ob.ownershipTitle')}>
          {[
            ['mine', 'ob.ownershipMine'],
            ['customer', 'ob.ownershipCustomer'],
          ].map(([value, key]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={state.ownership === value}
              className={state.ownership === value ? 'on' : ''}
              disabled={busy}
              onClick={() => decide('update', value, state.consent)}
            >
              {t(key)}
            </button>
          ))}
        </div>
      </div>
      <ConsentToggles
        consent={state.consent}
        ownership={state.ownership || 'mine'}
        disabled={busy}
        onChange={(key, on) => decide('update', state.ownership || 'mine', { ...state.consent, [key]: on })}
      />
    </>
  );
}
