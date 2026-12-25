// Settings ownership radio: exploring must not persist or wipe consent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

let draftMod; let domain;
test.before(async () => {
  draftMod = await import('../src/features/onboarding/ownershipDraft.mjs');
  domain = await import('../src/domain/onboarding.mjs');
});
const mineConsentOn = () => domain.normalizeOnboarding({
  status: 'completed', policyVersion: 1, completed: true, ownership: 'mine',
  consent: { scanSummaries: true, deviceName: true, hardwareList: false, analytics: true },
});

test('arrow-key exploration changes draft only; saved state and consent untouched', () => {
  const state = mineConsentOn();
  const draft = draftMod.exploreOwnership(state, 'customer');
  assert.equal(draft, 'customer');
  const view = draftMod.ownershipDraftView(state, draft);
  assert.equal(view.dirty, true);
  assert.equal(view.wouldClearConsent, true);
  // Nothing persisted: the saved state object is unchanged.
  assert.equal(state.ownership, 'mine');
  assert.equal(state.consent.scanSummaries, true);
  assert.equal(state.consent.analytics, true);
});

test('exploring back to saved ownership clears the draft (no pending change)', () => {
  const state = mineConsentOn();
  assert.equal(draftMod.exploreOwnership(state, 'mine'), null);
  assert.equal(draftMod.ownershipDraftView(state, null).dirty, false);
  assert.equal(draftMod.confirmOwnershipDraft(state, null), null);
});

test('cancel restores: no decision, prior consent preserved exactly', () => {
  const state = mineConsentOn();
  const draft = draftMod.cancelOwnershipDraft();
  assert.equal(draft, null);
  assert.equal(draftMod.confirmOwnershipDraft(state, draft), null);
  assert.deepEqual(state.consent, { scanSummaries: true, deviceName: true, hardwareList: false, analytics: true });
});

test('confirm customer forces all sharing off through the domain', () => {
  const state = mineConsentOn();
  const decision = draftMod.confirmOwnershipDraft(state, 'customer');
  assert.deepEqual(decision, {
    action: 'update', ownership: 'customer',
    consent: { scanSummaries: false, deviceName: false, hardwareList: false, analytics: false },
  });
  const next = domain.applyOnboardingDecision(state, decision);
  assert.equal(next.ownership, 'customer');
  assert.ok(Object.values(next.consent).every((v) => v === false));
});

test('confirm mine preserves prior consent choices exactly', () => {
  const customer = domain.normalizeOnboarding({
    status: 'completed', policyVersion: 1, completed: true, ownership: 'customer', consent: {},
  });
  const decision = draftMod.confirmOwnershipDraft(customer, 'mine');
  assert.equal(decision.ownership, 'mine');
  assert.deepEqual(decision.consent, customer.consent);
  // And a mine state explored then re-confirmed keeps its choices:
  const state = mineConsentOn();
  const explored = draftMod.exploreOwnership(state, 'customer');
  const back = draftMod.exploreOwnership(state, 'mine');
  assert.equal(explored, 'customer');
  assert.equal(back, null);
  assert.deepEqual(state.consent, { scanSummaries: true, deviceName: true, hardwareList: false, analytics: true });
});

test('invalid exploration values never create a draft', () => {
  const state = mineConsentOn();
  for (const v of ['none', '', null, undefined, 42, {}]) {
    assert.equal(draftMod.exploreOwnership(state, v), null);
  }
});

test('Settings UI stages ownership (no instant decide on radio change); reset needs confirm', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/features/onboarding/PrivacySection.jsx'), 'utf8');
  assert.ok(!/onChange=\{\(value\) => decide\(/.test(src), 'radio onChange must not persist instantly');
  assert.match(src, /ctrl\.explore\(value\)/);
  assert.match(src, /createPrivacySectionController/);
  assert.match(src, /ob\.resetConfirm/);
  assert.match(src, /Escape/);
});

test('onboarding dialog exploration does not wipe draft consent', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/features/onboarding/OnboardingDialog.jsx'), 'utf8');
  const choose = src.slice(src.indexOf('const chooseOwner'), src.indexOf('return (', src.indexOf('const chooseOwner')));
  assert.ok(!/setConsent\(/.test(choose), 'chooseOwner must not clear draft consent while exploring');
});

// --- Controller behavior (the exact state machine PrivacySection renders) ---
const makeCtrl = (overrides = {}) => {
  const state = mineConsentOn();
  const calls = { decisions: [], reruns: 0 };
  const ctrl = draftMod.createPrivacySectionController({
    getState: () => state,
    onDecision: overrides.onDecision || (async (...a) => { calls.decisions.push(a); }),
    onRerun: () => { calls.reruns += 1; },
  });
  return { state, calls, ctrl };
};

test('keyboard arrows stage dirty customer and lock persisted controls', async () => {
  const { calls, ctrl } = makeCtrl();
  ctrl.arrow('next'); // mine -> customer, as native radio arrow does
  const v = ctrl.view();
  assert.equal(v.dirty, true); assert.equal(v.dirtyCustomer, true);
  assert.equal(v.persistedDisabled, true);
  assert.equal(await ctrl.toggleConsent('analytics', false), false);
  assert.equal(ctrl.rerun(), false);
  ctrl.requestReset(); assert.equal(ctrl.view().confirmReset, false);
  assert.equal(await ctrl.confirmResetAction(), false);
  assert.deepEqual(calls.decisions, []); assert.equal(calls.reruns, 0);
  ctrl.arrow('next'); // back to mine: draft clears, controls unlock
  assert.equal(ctrl.view().dirty, false);
  assert.equal(ctrl.view().persistedDisabled, false);
});

test('save failure preserves draft + consent, shows error, retry succeeds', async () => {
  let fail = true; const decisions = [];
  const { state, ctrl } = makeCtrl({ onDecision: async (...a) => { if (fail) throw new Error('ipc'); decisions.push(a); } });
  ctrl.explore('customer');
  assert.equal(await ctrl.apply(), false);
  assert.equal(ctrl.view().dirty, true); assert.equal(ctrl.view().error, true);
  assert.equal(ctrl.view().persistedDisabled, true);
  assert.deepEqual(state.consent, { scanSummaries: true, deviceName: true, hardwareList: false, analytics: true });
  fail = false;
  assert.equal(await ctrl.apply(), true);
  assert.equal(ctrl.view().dirty, false); assert.equal(ctrl.view().error, false);
  assert.deepEqual(decisions, [['update', 'customer', { scanSummaries: false, deviceName: false, hardwareList: false, analytics: false }]]);
});

test('cancel and Escape unlock controls and persist nothing', async () => {
  const { calls, ctrl } = makeCtrl();
  ctrl.explore('customer'); ctrl.cancel();
  assert.equal(ctrl.view().persistedDisabled, false);
  ctrl.explore('customer'); ctrl.escape();
  assert.equal(ctrl.view().dirty, false);
  assert.equal(await ctrl.toggleConsent('analytics', false), true);
  assert.equal(calls.decisions.length, 1);
});

test('confirm mine via controller preserves consent; wiring + i18n parity', async () => {
  const customer = domain.normalizeOnboarding({ status: 'completed', policyVersion: 1, completed: true, ownership: 'customer', consent: {} });
  const decisions = [];
  const ctrl = draftMod.createPrivacySectionController({ getState: () => customer, onDecision: async (...a) => decisions.push(a), onRerun: () => {} });
  ctrl.arrow('prev');
  assert.equal(ctrl.view().dirtyCustomer, false);
  assert.equal(ctrl.view().persistedDisabled, false);
  assert.equal(await ctrl.apply(), true);
  assert.equal(decisions[0][1], 'mine');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/features/onboarding/PrivacySection.jsx'), 'utf8');
  assert.match(src, /disabled=\{view\.persistedDisabled\}/);
  assert.match(src, /aria-describedby=\{view\.dirtyCustomer \? lockedNoteId : undefined\}/);
  assert.match(src, /ob\.ownershipDraftControlsDisabled/);
  const i18n = fs.readFileSync(path.join(__dirname, '..', 'src/i18n.js'), 'utf8');
  assert.equal((i18n.match(/ob\.ownershipDraftControlsDisabled/g) || []).length, 2, 'EN+HE key');
});
