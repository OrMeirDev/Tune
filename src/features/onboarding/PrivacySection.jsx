// Settings: review and change the onboarding/privacy choices at any time. Every
// change is an explicit decision saved locally through the main process; choosing
// "customer device" turns all sharing off there too, not only in this UI.
// Ownership is staged as a draft (ownershipDraft.mjs controller): while a dirty
// "customer" draft is staged, persisted consent toggles/reset/rerun are disabled
// until Apply or Cancel, and a failed Apply preserves the draft for retry.
import { useReducer, useRef } from 'react';
import { normalizeOnboarding } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';
import { ConsentToggles } from './ConsentToggles.jsx';
import { createPrivacySectionController } from './ownershipDraft.mjs';
import { OwnershipChoices } from './OwnershipChoices.jsx';

export function PrivacySection({ settings, onDecision, onRerun, operationBusy }) {
  const t = useT();
  const state = normalizeOnboarding(settings?.onboarding);
  const [, rerender] = useReducer((n) => n + 1, 0);
  const latest = useRef({});
  latest.current = { state, onDecision, onRerun };
  const ctrlRef = useRef(null);
  if (!ctrlRef.current) {
    ctrlRef.current = createPrivacySectionController({
      getState: () => latest.current.state,
      onDecision: (...a) => latest.current.onDecision(...a),
      onRerun: () => latest.current.onRerun(),
    });
  }
  const ctrl = ctrlRef.current;
  const view = ctrl.view();
  const act = (fn) => (...a) => { const r = fn(...a); rerender(); if (r?.finally) r.finally(rerender); return r; };
  const lockedNoteId = 'ob-draft-locked-note';

  return (
    <>
      <div className="setting">
        <div>
          <div className="row-meta">{t('ob.settingsNote')}</div>
          <div className="row-meta" role="status">
            {t(state.status === 'completed' ? 'ob.settingsStatusDone'
              : state.status === 'deferred' ? 'ob.settingsStatusDeferred' : 'ob.settingsStatusPending')}
            {view.saved ? ` ${t('ob.saved')}` : ''}
          </div>
        </div>
        <div className="acts">
          <button type="button" className="btn-ghost" onClick={act(() => ctrl.rerun())}
            disabled={view.persistedDisabled || !!operationBusy}
            aria-describedby={view.dirtyCustomer ? lockedNoteId : undefined}>{t('ob.rerun')}</button>
          {view.confirmReset ? (<>
            <button type="button" className="btn-ghost" onClick={act(() => ctrl.confirmResetAction())} disabled={view.persistedDisabled}>{t('ob.resetConfirm')}</button>
            <button type="button" className="btn-ghost" onClick={act(() => ctrl.cancelReset())} disabled={view.busy}>{t('ob.cancelChange')}</button>
          </>) : (
            <button type="button" className="btn-ghost" onClick={act(() => ctrl.requestReset())}
              disabled={view.persistedDisabled}
              aria-describedby={view.dirtyCustomer ? lockedNoteId : undefined}>{t('ob.reset')}</button>
          )}
        </div>
      </div>
      <div className="setting" onKeyDown={(e) => { if (e.key === 'Escape') act(() => ctrl.escape())(); }}>
        <div>
          <div className="setting-title">{t('ob.ownershipTitle')}</div>
          {view.dirty && (
            <div className="row-meta" role="status" id={lockedNoteId}>
              {t(view.wouldClearConsent ? 'ob.ownershipDraftCustomerWarning' : 'ob.ownershipDraftNote')}
              {view.dirtyCustomer ? ` ${t('ob.ownershipDraftControlsDisabled')}` : ''}
            </div>
          )}
        </div>
        <div className="acts">
          <OwnershipChoices ownership={view.shown} disabled={view.busy}
            onChange={act((value) => ctrl.explore(value))} />
          {view.dirty && (<>
            <button type="button" className="btn-primary" disabled={view.busy}
              onClick={act(() => ctrl.apply())}>{t('ob.applyOwnership')}</button>
            <button type="button" className="btn-ghost" disabled={view.busy}
              onClick={act(() => ctrl.cancel())}>{t('ob.cancelChange')}</button>
          </>)}
        </div>
      </div>
      {view.error && <p role="alert" className="row-meta warn-text">{t('ob.saveError')}</p>}
      <ConsentToggles
        consent={state.consent}
        ownership={state.status === 'completed' ? state.ownership : null}
        disabled={view.persistedDisabled}
        onChange={act((key, on) => ctrl.toggleConsent(key, on))}
      />
    </>
  );
}
