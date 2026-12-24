import { useId } from 'react';
import { useT } from '../../i18n.js';

// Native radio inputs provide arrow-key navigation, one Tab stop and the
// browser's direction-aware behavior in both English and Hebrew.
export function OwnershipChoices({ ownership, onChange, disabled = false, detailed = false }) {
  const t = useT();
  const name = useId();
  return (
    <div role="radiogroup" aria-label={t('ob.ownershipTitle')} className={detailed ? 'ob-ownership' : 'segmented ob-ownership-settings'}>
      {['mine', 'customer'].map((value) => {
        const key = value === 'mine' ? 'ob.ownershipMine' : 'ob.ownershipCustomer';
        return (
          <label key={value} className={`ob-choice ${ownership === value ? 'on' : ''}`}>
            <input type="radio" name={name} value={value} checked={ownership === value}
              disabled={disabled} onChange={() => onChange(value)} />
            <span className="setting-title">{t(key)}</span>
            {detailed && <span className="row-meta">{t(`${key}Note`)}</span>}
          </label>
        );
      })}
    </div>
  );
}
