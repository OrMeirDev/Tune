// Onboarding (fresh install and upgrade alike): language, whose PC this is, and
// explicit privacy consent. Local-first and honest about it: preferences are
// stored only on this PC, this version has no account or sharing connection, and
// nothing is uploaded. Non-blocking: "Skip for now / Continue locally" is always
// visible; Skip, Escape and backdrop record a deferral at the current policy
// version with all sharing off (skip is never consent) and do not re-ask until
// the policy version changes. Confirm records the explicit choices. Decisions go
// through the main process (settings:setOnboarding), which re-normalizes them.
import { useState } from 'react';
import { Check, ShieldCheck } from 'lucide-react';
import { DialogFrame } from '../../components/DialogFrame.jsx';
import { needsOnboardingPrompt, normalizeOnboarding } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';
import { ConsentToggles } from './ConsentToggles.jsx';

const STEPS = ['ob.stepLanguage', 'ob.stepDevice', 'ob.stepPrivacy'];
const LOCAL_POINTS = ['ob.localScan', 'ob.localFindings', 'ob.localApproval', 'ob.localDrivers'];

export function OnboardingDialog({ settings, onLang, onDecision, onClose }) {
  const t = useT();
  const initial = normalizeOnboarding(settings?.onboarding);
  const [step, setStep] = useState(0);
  const [ownership, setOwnership] = useState(initial.ownership || 'mine');
  const [consent, setConsent] = useState(initial.consent);
  const [busy, setBusy] = useState(false);

  const decide = async (action) => {
    if (busy) return;
    setBusy(true);
    try {
      await onDecision(action, ownership, consent);
      onClose();
    } finally {
      setBusy(false);
    }
  };
  // Dismissing a due prompt is a deferral, recorded as such. Dismissing a
  // voluntary re-run (already decided at this version) changes nothing, so it
  // can never wipe a completed consent back to deferred.
  const dismiss = () => (needsOnboardingPrompt(initial) ? decide('skip') : onClose());

  return (
    <DialogFrame onClose={dismiss} labelledBy="ob-title" className="onboarding">
      <div className="modal-head">
        <div>
          <h2 id="ob-title">{t('ob.title')}</h2>
          <div className="row-meta">{t('ob.stepOf', { n: step + 1 })}</div>
        </div>
      </div>
      <ol className="ob-steps" aria-label={t('ob.title')}>
        {STEPS.map((key, i) => (
          <li key={key} className={i === step ? 'on' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <span className="ob-step-dot">{i < step ? <Check size={13} /> : i + 1}</span>
            <span>{t(key)}</span>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div className="ob-panel">
          <div className="segmented" role="group" aria-label={t('ob.stepLanguage')}>
            <button type="button" className={t.lang === 'en' ? 'on' : ''} aria-pressed={t.lang === 'en'} onClick={() => onLang('en')}>English</button>
            <button type="button" className={t.lang === 'he' ? 'on' : ''} aria-pressed={t.lang === 'he'} onClick={() => onLang('he')}>עברית</button>
          </div>
          <p className="row-meta">{t('ob.languageNote')}</p>
        </div>
      )}

      {step === 1 && (
        <div className="ob-panel">
          <h3>{t('ob.ownershipTitle')}</h3>
          <div role="radiogroup" aria-label={t('ob.ownershipTitle')} className="ob-ownership">
            {[
              ['mine', 'ob.ownershipMine', 'ob.ownershipMineNote'],
              ['customer', 'ob.ownershipCustomer', 'ob.ownershipCustomerNote'],
            ].map(([value, title, note]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={ownership === value}
                className={`ob-choice ${ownership === value ? 'on' : ''}`}
                onClick={() => setOwnership(value)}
              >
                <span className="setting-title">{t(title)}</span>
                <span className="row-meta">{t(note)}</span>
              </button>
            ))}
          </div>
          <h3><ShieldCheck size={16} style={{ verticalAlign: -3 }} /> {t('ob.localTitle')}</h3>
          <ul className="ob-local">
            {LOCAL_POINTS.map((key) => (
              <li key={key}><Check size={15} /> <span>{t(key)}</span></li>
            ))}
          </ul>
        </div>
      )}

      {step === 2 && (
        <div className="ob-panel">
          <h3>{t('ob.privacyTitle')}</h3>
          <p className="row-meta">{t('ob.privacyNote')}</p>
          <ConsentToggles
            consent={consent}
            ownership={ownership}
            disabled={busy}
            onChange={(key, on) => setConsent((c) => ({ ...c, [key]: on }))}
          />
        </div>
      )}

      <div className="modal-actions ob-actions">
        <button type="button" className="btn-ghost" onClick={dismiss} disabled={busy}>{t('ob.skip')}</button>
        {step > 0 && <button type="button" className="btn-ghost" onClick={() => setStep(step - 1)} disabled={busy}>{t('ob.back')}</button>}
        <span className="ob-actions-spacer" />
        {step < 2 && <button type="button" className="btn-primary" onClick={() => setStep(step + 1)} disabled={busy}>{t('ob.next')}</button>}
        {step === 2 && (
          <button type="button" className="btn-primary" onClick={() => decide('confirm')} disabled={busy}>{t('ob.confirm')}</button>
        )}
      </div>
      <p className="row-meta ob-cancel-note">{t('ob.cancelNote')}</p>
    </DialogFrame>
  );
}
