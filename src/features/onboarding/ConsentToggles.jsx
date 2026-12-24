// The four explicit sharing choices, shared by onboarding and Settings. All default
// off; on a customer device they are forced off and disabled (domain/onboarding.mjs
// enforces the same rule when saving, so the UI is never the only guard).
import { useId } from 'react';
import { CONSENT_KEYS } from '../../domain/onboarding.mjs';
import { useT } from '../../i18n.js';

export function ConsentToggles({ consent, ownership, onChange, disabled = false }) {
  const t = useT();
  const labelPrefix = useId();
  const mine = ownership === 'mine';
  const customer = ownership === 'customer';
  return (
    <div className="ob-consent">
      {CONSENT_KEYS.map((key) => {
        const on = mine && consent[key] === true;
        return (
          <div className="setting ob-consent-row" key={key}>
            <div>
              <div className="setting-title" id={`${labelPrefix}-ob-consent-${key}`}>{t(`ob.consent.${key}`)}</div>
              <div className="row-meta">{t(`ob.consent.${key}Note`)}</div>
            </div>
            <button
              type="button"
              className={`toggle ${on ? 'on' : ''}`}
              role="switch"
              aria-checked={on}
              aria-labelledby={`${labelPrefix}-ob-consent-${key}`}
              disabled={disabled || !mine}
              onClick={() => onChange(key, !on)}
            />
          </div>
        );
      })}
      {!mine && <p className="row-meta" role="note">{t(customer ? 'ob.customerSharingOff' : 'ob.chooseOwner')}</p>}
    </div>
  );
}
