// Local-first onboarding and privacy consent: the pure rules both processes share.
// The renderer copy is src/domain/onboarding.mjs and the main-process copy is
// electron/domain/onboarding.cjs; they must stay identical in shape and behaviour
// (tests/onboarding.test.cjs checks both against the same cases).
//
// Consent is explicit and local: every sharing choice defaults to off, nothing here
// talks to a network or an account, and a customer device can never carry sharing
// consent. Stored values are untrusted (settings.json can be edited or damaged), so
// normalizing drops unknown keys and treats anything but boolean true as off.
//
// Versioned prompt state: { status, policyVersion }. Fresh installs AND existing
// users upgrading from a version without onboarding (no stored state) are asked
// once. 'completed' (explicit confirm/update) and 'deferred' (Skip for now /
// Continue locally, Escape, backdrop) both silence the prompt at that
// policyVersion; it returns only when POLICY_VERSION increases for a material
// privacy change. Skipping is never consent: a deferral stores all sharing off.

const CONSENT_KEYS = ['scanSummaries', 'deviceName', 'hardwareList', 'analytics'];
const OWNERSHIPS = ['mine', 'customer'];
const ACTIONS = ['confirm', 'skip', 'update', 'reset'];
const STATUSES = ['completed', 'deferred'];
// Bump only for a material privacy-policy change; that re-prompts everyone once.
const POLICY_VERSION = 1;

const noConsent = () => Object.fromEntries(CONSENT_KEYS.map((k) => [k, false]));

function defaultOnboarding() {
  return { status: null, policyVersion: 0, completed: false, ownership: null, consent: noConsent() };
}

function normalizeConsent(value, ownership) {
  const consent = noConsent();
  if (ownership !== 'mine' || !value || typeof value !== 'object' || Array.isArray(value)) return consent;
  for (const k of CONSENT_KEYS) consent[k] = Object.hasOwn(value, k) && value[k] === true;
  return consent;
}

function normalizeOnboarding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultOnboarding();
  // Only a current-policy, explicit completed decision with a known owner can carry
  // consent. Legacy, unknown, damaged, old and future shapes are treated as undecided.
  if (!Object.hasOwn(value, 'policyVersion') || !Object.hasOwn(value, 'status') ||
      value.policyVersion !== POLICY_VERSION || !STATUSES.includes(value.status) ||
      (Object.hasOwn(value, 'completed') && value.completed !== (value.status === 'completed'))) return defaultOnboarding();
  if (value.status === 'deferred') {
    return { status: 'deferred', policyVersion: POLICY_VERSION, completed: false, ownership: null, consent: noConsent() };
  }
  if (!Object.hasOwn(value, 'ownership') || !OWNERSHIPS.includes(value.ownership)) return defaultOnboarding();
  return {
    status: 'completed', policyVersion: POLICY_VERSION, completed: true,
    ownership: value.ownership, consent: normalizeConsent(value.consent, value.ownership),
  };
}

// A policy mismatch (including future/unknown versions) is never authorization.
function needsOnboardingPrompt(value, currentVersion = POLICY_VERSION) {
  const state = normalizeOnboarding(value);
  return state.status === null || state.policyVersion !== currentVersion;
}

// One explicit decision. 'confirm' needs a valid ownership and completes at the
// current policy version; 'skip' defers at the current version with all sharing
// off (never consent); 'update' is a later change from Settings and completes;
// 'reset' clears to absent so onboarding prompts again next launch. Anything
// unrecognized changes nothing: a malformed decision must never persist
// partial consent.
function applyOnboardingDecision(current, decision) {
  const before = normalizeOnboarding(current);
  if (!decision || typeof decision !== 'object' || !ACTIONS.includes(decision.action)) return before;
  if (decision.action === 'reset') return defaultOnboarding();
  const ownership = OWNERSHIPS.includes(decision.ownership) ? decision.ownership : null;
  if (decision.action === 'skip') {
    return {
      status: 'deferred', policyVersion: POLICY_VERSION, completed: false,
      ownership: null, consent: noConsent(),
    };
  }
  if (!ownership) return before;
  return {
    status: 'completed', policyVersion: POLICY_VERSION, completed: true,
    ownership, consent: decision.action === 'update' && (before.status !== 'completed' || before.ownership !== ownership)
      ? noConsent() : normalizeConsent(decision.consent, ownership),
  };
}

// Closing without a decision at the domain level: the stored state, unchanged.
// (The dialog turns Skip/Escape/backdrop into an explicit 'skip' decision when
// a prompt is due, so a deferral is recorded and the prompt does not nag.)
function cancelOnboarding(current) {
  return normalizeOnboarding(current);
}

module.exports = { CONSENT_KEYS, OWNERSHIPS, ACTIONS, STATUSES, POLICY_VERSION, defaultOnboarding, normalizeOnboarding, needsOnboardingPrompt, applyOnboardingDecision, cancelOnboarding };
