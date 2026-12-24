// Local-first onboarding and privacy consent: the pure rules both processes share.
// The renderer copy is src/domain/onboarding.mjs and the main-process copy is
// electron/domain/onboarding.cjs; they must stay identical in shape and behaviour
// (tests/onboarding.test.cjs checks both against the same cases).
//
// Consent is explicit and local: every sharing choice defaults to off, nothing here
// talks to a network or an account, and a customer device can never carry sharing
// consent. Stored values are untrusted (settings.json can be edited or damaged), so
// normalizing drops unknown keys and treats anything but boolean true as off.

const CONSENT_KEYS = ['scanSummaries', 'deviceName', 'hardwareList', 'analytics'];
const OWNERSHIPS = ['mine', 'customer'];
const ACTIONS = ['confirm', 'skip', 'update', 'reset'];

const noConsent = () => Object.fromEntries(CONSENT_KEYS.map((k) => [k, false]));

function defaultOnboarding() {
  return { completed: false, ownership: null, consent: noConsent() };
}

function normalizeConsent(value, ownership) {
  const consent = noConsent();
  if (ownership === 'customer' || !value || typeof value !== 'object' || Array.isArray(value)) return consent;
  for (const k of CONSENT_KEYS) consent[k] = value[k] === true;
  return consent;
}

function normalizeOnboarding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultOnboarding();
  const ownership = OWNERSHIPS.includes(value.ownership) ? value.ownership : null;
  return {
    completed: value.completed === true,
    ownership,
    consent: normalizeConsent(value.consent, ownership),
  };
}

// One explicit decision. 'confirm' needs a valid ownership; 'skip' (use without an
// account) completes with all sharing off; 'update' is a later change from Settings
// and also completes; 'reset' returns to first-run defaults so onboarding runs again.
// Anything unrecognized changes nothing: cancelling, or a malformed decision, must
// never persist partial consent.
function applyOnboardingDecision(current, decision) {
  const before = normalizeOnboarding(current);
  if (!decision || typeof decision !== 'object' || !ACTIONS.includes(decision.action)) return before;
  if (decision.action === 'reset') return defaultOnboarding();
  const ownership = OWNERSHIPS.includes(decision.ownership) ? decision.ownership : null;
  if (decision.action === 'skip') {
    return { completed: true, ownership: ownership ?? before.ownership, consent: noConsent() };
  }
  if (!ownership) return before;
  return { completed: true, ownership, consent: normalizeConsent(decision.consent, ownership) };
}

// Closing the dialog without confirming: the stored state, unchanged.
function cancelOnboarding(current) {
  return normalizeOnboarding(current);
}

module.exports = { CONSENT_KEYS, OWNERSHIPS, ACTIONS, defaultOnboarding, normalizeOnboarding, applyOnboardingDecision, cancelOnboarding };
