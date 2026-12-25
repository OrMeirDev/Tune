// Onboarding (fresh install and upgrade alike): language, whose PC this is, and
// explicit privacy consent. Local-first and honest about it: preferences are
// stored only on this PC, this version has no account or sharing connection, and
// nothing is uploaded. Non-blocking: "Skip for now / Continue locally" is always
// visible; Skip, Escape and backdrop record a deferral at the current policy
// version with all sharing off (skip is never consent) and do not re-ask until
// the policy version changes. Confirm records the explicit choices. Decisions go
// through the main process (settings:setOnboarding), which re-normalizes them.
import { useRef, useState } from 'react';
import { Check, ShieldCheck } from 'lucide-react';
import { DialogFrame } from '../../components/DialogFrame.jsx';
import { needsOnboardingPrompt, normalizeOnboarding } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';
import { ConsentToggles } from './ConsentToggles.jsx';
import { OwnershipChoices } from './OwnershipChoices.jsx';

const STEPS = ['ob.stepLanguage', 'ob.stepDevice', 'ob.stepPrivacy'];
const LOCAL_POINTS = ['ob.localScan', 'ob.localFindings', 'ob.localApproval', 'ob.localDrivers'];

export function OnboardingDialog({ settings, onLang, onDecision, onClose }) {
  const t = useT();
  const initial = normalizeOnboarding(settings?.onboarding);
  const due = needsOnboardingPrompt(initial);
  const [step, setStep] = useState(0);
  const [ownership, setOwnership] = useState(due ? null : initial.ownership);
  const [consent, setConsent] = useState(due ? normalizeOnboarding(null).consent : initial.consent);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState(false);
  const run = async (fn, close = false) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      await fn();
      if (close) onClose();
    } catch { setError(true); }
    finally { pending.current = false; setBusy(false); }
  };
  const decide = (action) => run(() => onDecision(action, ownership, consent), true);
  const dismiss = () => {
    if (pending.current) return;
    if (due) return decide('skip');
    onClose();
  };
  const advance = () => {
    if (pending.current || (step === 1 && !ownership)) return;
    // Exploring the radio group is draft-only. Explicitly advancing with a
    // customer device clears every local sharing choice so Back → mine
    // cannot revive earlier opt-ins. Persistence still requires Confirm.
    if (step === 1 && ownership === 'customer') setConsent(normalizeOnboarding(null).consent);
    setStep(step + 1);
  };
  const chooseOwner = (value) => {
    if (pending.current || value === ownership) return;
    setOwnership(value);
    // Draft only: radio exploration is reversible until the explicit Next.
    // Confirm still applies the main process's customer-off domain rule.
  };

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
            <button type="button" className={t.lang === 'en' ? 'on' : ''} aria-pressed={t.lang === 'en'} disabled={busy} onClick={() => run(() => onLang('en'))}>English</button>
            <button type="button" className={t.lang === 'he' ? 'on' : ''} aria-pressed={t.lang === 'he'} disabled={busy} onClick={() => run(() => onLang('he'))}>עברית</button>
          </div>
          <p className="row-meta">{t('ob.languageNote')}</p>
        </div>
      )}

      {step === 1 && (
        <div className="ob-panel">
          <h3>{t('ob.ownershipTitle')}</h3>
          <OwnershipChoices ownership={ownership} onChange={chooseOwner} disabled={busy} detailed />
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
        <button type="button" className="btn-ghost" data-onboarding-skip onClick={dismiss} disabled={busy}>{t(due ? 'ob.skip' : 'ob.cancel')}</button>
        {step > 0 && <button type="button" className="btn-ghost" onClick={() => setStep(step - 1)} disabled={busy}>{t('ob.back')}</button>}
        <span className="ob-actions-spacer" />
        {step < 2 && <button type="button" className="btn-primary" data-onboarding-next onClick={advance} disabled={busy || (step === 1 && !ownership)}>{t('ob.next')}</button>}
        {step === 2 && (
          <button type="button" className="btn-primary" data-onboarding-confirm onClick={() => decide('confirm')} disabled={busy || !ownership}>{t('ob.confirm')}</button>
        )}
      </div>
      <p className="row-meta ob-cancel-note">{t(due ? 'ob.cancelNote' : 'ob.closeNote')}</p>
      {error && <div role="alert" className="row-meta warn-text">{t('ob.saveError')}
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>{t('ob.closeWithoutSaving')}</button>
      </div>}
    </DialogFrame>
  );
}
