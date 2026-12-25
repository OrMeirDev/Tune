// Draft ownership selection for Settings. Exploring the radio group (arrow keys,
// stray clicks) changes only this draft: nothing persists and no consent is
// cleared until the user explicitly applies. Applying "customer" forces all
// sharing off; applying "mine" (or cancelling) preserves prior consent choices.
import { normalizeOnboarding } from '../../domain/onboarding.mjs';

const noConsent = () => normalizeOnboarding(null).consent;
const anyConsentOn = (consent) => Object.values(consent || {}).some((v) => v === true);

// draft === null means "following the saved state, no pending change".
export function exploreOwnership(state, value) {
  if (value !== 'mine' && value !== 'customer') return null;
  return value === state?.ownership ? null : value;
}

export function ownershipDraftView(state, draft) {
  const dirty = draft !== null && draft !== undefined && draft !== state?.ownership;
  return {
    shown: dirty ? draft : state?.ownership ?? null,
    dirty,
    // Applying this draft would clear existing consent: warn before, not after.
    wouldClearConsent: dirty && draft === 'customer' && anyConsentOn(state?.consent),
  };
}

export function cancelOwnershipDraft() {
  return null;
}

// The explicit decision to persist, or null when there is nothing to apply.
// Consent is preserved exactly when confirming "mine"; "customer" forces off.
export function confirmOwnershipDraft(state, draft) {
  if (!ownershipDraftView(state, draft).dirty) return null;
  return {
    action: 'update',
    ownership: draft,
    consent: draft === 'mine' ? { ...state.consent } : noConsent(),
  };
}

// --- Component state controller (used by PrivacySection; unit-tested directly) ---
// While a dirty "customer" draft is staged, persisted consent toggles, reset and
// rerun are disabled: applying customer would wipe consent, so changing saved
// consent underneath the draft (or resetting/rerunning) would race the draft.
// The user must Apply or Cancel first. A failed Apply keeps the draft and the
// saved consent untouched, shows an error, and can be retried.
export function createPrivacySectionController({ getState, onDecision, onRerun }) {
  const s = { draft: null, busy: false, saved: false, error: false, confirmReset: false };
  let pending = false;

  const view = () => {
    const state = getState();
    const v = ownershipDraftView(state, s.draft);
    const dirtyCustomer = v.dirty && s.draft === 'customer';
    return {
      ...v, dirtyCustomer, busy: s.busy, saved: s.saved, error: s.error,
      confirmReset: s.confirmReset,
      // Persisted controls are locked while a customer draft is staged.
      persistedDisabled: s.busy || dirtyCustomer,
    };
  };

  const decide = async (action, ownership, consent) => {
    if (pending) return false;
    pending = true; s.busy = true; s.saved = false; s.error = false;
    try { await onDecision(action, ownership, consent); s.saved = true; return true; }
    catch { s.error = true; return false; }
    finally { pending = false; s.busy = false; }
  };

  return {
    view,
    // Radio change (arrow keys / click): draft only, never persists.
    explore(value) { if (!s.busy) { s.draft = exploreOwnership(getState(), value); s.error = false; } },
    // Native radios move selection with arrows; simulate that mapping here so
    // keyboard behavior is testable without a DOM.
    arrow(direction) {
      const order = ['mine', 'customer'];
      const cur = view().shown;
      const i = order.indexOf(cur);
      const next = order[(i + (direction === 'next' ? 1 : order.length - 1)) % order.length];
      this.explore(next);
    },
    cancel() { if (!s.busy) { s.draft = cancelOwnershipDraft(); s.error = false; } },
    escape() { if (view().dirty) this.cancel(); },
    async apply() {
      const d = confirmOwnershipDraft(getState(), s.draft);
      if (!d || s.busy) return false;
      const ok = await decide(d.action, d.ownership, d.consent);
      if (ok) s.draft = cancelOwnershipDraft(); // failure: draft preserved for retry
      return ok;
    },
    async toggleConsent(key, on) {
      const state = getState();
      if (view().persistedDisabled) return false;
      if (state.ownership !== 'mine' || state.status !== 'completed') return false;
      return decide('update', 'mine', { ...state.consent, [key]: on });
    },
    rerun() { if (!view().persistedDisabled && onRerun) { onRerun(); return true; } return false; },
    requestReset() { if (!view().persistedDisabled) s.confirmReset = true; },
    cancelReset() { s.confirmReset = false; },
    async confirmResetAction() {
      if (view().persistedDisabled || !s.confirmReset) return false;
      s.confirmReset = false; s.draft = cancelOwnershipDraft();
      return decide('reset', 'none', getState().consent);
    },
  };
}
