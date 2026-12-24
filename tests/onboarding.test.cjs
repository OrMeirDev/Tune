// Local-first onboarding / privacy consent: defaults off, explicit decisions only,
// customer devices never carry sharing consent, stored garbage normalizes safely,
// and the IPC channel accepts nothing but an action enum, an ownership enum and
// four booleans. Both domain copies (renderer .mjs, main .cjs) must agree.
const test = require('node:test');
const assert = require('node:assert/strict');
const main = require('../electron/domain/onboarding.cjs');
const { createChannels } = require('../electron/ipc/channels.cjs');
const { dispatch, isTrustedSender, INVALID } = require('../electron/ipc/guard.cjs');

const ALL_OFF = { scanSummaries: false, deviceName: false, hardwareList: false, analytics: false };
const ALL_ON = { scanSummaries: true, deviceName: true, hardwareList: true, analytics: true };

async function both() {
  const renderer = await import('../src/domain/onboarding.mjs');
  return [main, renderer];
}

test('consent defaults to all off and onboarding starts incomplete', async () => {
  for (const d of await both()) {
    assert.deepEqual(d.defaultOnboarding(), { status: null, policyVersion: 0, completed: false, ownership: null, consent: ALL_OFF });
    assert.deepEqual(d.normalizeOnboarding(undefined), d.defaultOnboarding());
    assert.deepEqual(d.normalizeOnboarding(null), d.defaultOnboarding());
  }
});

test('explicit opt-in persists exactly the chosen shape', async () => {
  for (const d of await both()) {
    const next = d.applyOnboardingDecision(d.defaultOnboarding(), {
      action: 'confirm', ownership: 'mine',
      consent: { scanSummaries: true, deviceName: false, hardwareList: true, analytics: false },
    });
    assert.deepEqual(next, {
      status: 'completed', policyVersion: d.POLICY_VERSION, completed: true, ownership: 'mine',
      consent: { scanSummaries: true, deviceName: false, hardwareList: true, analytics: false },
    });
    // and it round-trips through normalization unchanged (the stored shape)
    assert.deepEqual(d.normalizeOnboarding(JSON.parse(JSON.stringify(next))), next);
  }
});

test('cancel persists no consent and does not complete onboarding', async () => {
  for (const d of await both()) {
    const before = d.defaultOnboarding();
    assert.deepEqual(d.cancelOnboarding(before), before);
    // a malformed or unknown decision is also a no-op, never partial consent
    for (const bad of [null, undefined, 'confirm', {}, { action: 'yes' },
      { action: 'confirm' }, { action: 'confirm', ownership: 'theirs', consent: ALL_ON },
      { action: 'update', ownership: 42, consent: ALL_ON }]) {
      assert.deepEqual(d.applyOnboardingDecision(before, bad), before, JSON.stringify(bad));
    }
  }
});

test('skip defers with all sharing off; skipping is never consent', async () => {
  for (const d of await both()) {
    assert.deepEqual(
      d.applyOnboardingDecision(d.defaultOnboarding(), { action: 'skip', ownership: 'mine', consent: ALL_ON }),
      { status: 'deferred', policyVersion: d.POLICY_VERSION, completed: false, ownership: null, consent: ALL_OFF });
    assert.deepEqual(
      d.applyOnboardingDecision(d.defaultOnboarding(), { action: 'skip' }),
      { status: 'deferred', policyVersion: d.POLICY_VERSION, completed: false, ownership: null, consent: ALL_OFF });
    // a stored deferral claiming consent normalizes back to all-off
    assert.deepEqual(
      d.normalizeOnboarding({ status: 'deferred', policyVersion: 1, ownership: 'mine', consent: ALL_ON }).consent,
      ALL_OFF);
  }
});

test('a customer device forces sharing off, in decisions and in stored values', async () => {
  for (const d of await both()) {
    assert.deepEqual(
      d.applyOnboardingDecision(d.defaultOnboarding(), { action: 'confirm', ownership: 'customer', consent: ALL_ON }),
      { status: 'completed', policyVersion: d.POLICY_VERSION, completed: true, ownership: 'customer', consent: ALL_OFF });
    assert.deepEqual(
      d.normalizeOnboarding({ status: 'completed', policyVersion: 1, completed: true, ownership: 'customer', consent: ALL_ON }),
      { status: 'completed', policyVersion: 1, completed: true, ownership: 'customer', consent: ALL_OFF });
    // switching back to "mine" in Settings does not resurrect old consent
    const customer = { status: 'completed', policyVersion: 1, completed: true, ownership: 'customer', consent: ALL_OFF };
    assert.deepEqual(
      d.applyOnboardingDecision(customer, { action: 'update', ownership: 'mine', consent: customer.consent }).consent,
      ALL_OFF);
  }
});

test('normalize rejects garbage, unknown keys and non-boolean consent', async () => {
  for (const d of await both()) {
    for (const garbage of [42, 'yes', [], [true], () => {}]) {
      assert.deepEqual(d.normalizeOnboarding(garbage), d.defaultOnboarding());
    }
    assert.deepEqual(
      d.normalizeOnboarding({
        completed: 'yes', ownership: 'mine', admin: true,
        consent: { scanSummaries: 'true', deviceName: 1, hardwareList: true, analytics: null, extra: true },
      }),
      d.defaultOnboarding());
    assert.deepEqual(
      d.normalizeOnboarding({ completed: true, ownership: 'root', consent: ALL_ON }),
      d.defaultOnboarding());
    // bogus status/version never silence the prompt
    for (const bad of [{ status: 'done', policyVersion: 1 }, { status: 'deferred', policyVersion: '1' },
      { status: 'deferred', policyVersion: -1 }, { status: 'deferred', policyVersion: 1.5 }]) {
      assert.equal(d.needsOnboardingPrompt(bad), true, JSON.stringify(bad));
    }
  }
});

test('reset returns to first-run defaults; update from Settings is reversible', async () => {
  for (const d of await both()) {
    const done = { status: 'completed', policyVersion: 1, completed: true, ownership: 'mine', consent: ALL_ON };
    assert.deepEqual(d.applyOnboardingDecision(done, { action: 'reset' }), d.defaultOnboarding());
    const off = d.applyOnboardingDecision(done, { action: 'update', ownership: 'mine', consent: ALL_OFF });
    assert.deepEqual(off, { status: 'completed', policyVersion: 1, completed: true, ownership: 'mine', consent: ALL_OFF });
    assert.deepEqual(d.applyOnboardingDecision(off, { action: 'update', ownership: 'mine', consent: ALL_ON }), done);
  }
});

test('renderer and main-process domain copies agree on every case', async () => {
  const [a, b] = await both();
  const inputs = [null, {}, { status: 'completed', policyVersion: 1, ownership: 'customer', consent: ALL_ON },
    { status: 'deferred', policyVersion: 1, ownership: 'mine', consent: ALL_ON },
    { completed: 1, ownership: 'mine', consent: { analytics: true, junk: 1 } }];
  for (const input of inputs) assert.deepEqual(a.normalizeOnboarding(input), b.normalizeOnboarding(input));
  const decisions = [{ action: 'confirm', ownership: 'mine', consent: ALL_ON },
    { action: 'skip' }, { action: 'reset' }, { action: 'update', ownership: 'customer', consent: ALL_ON }, { action: 'nope' }];
  for (const decision of decisions) {
    assert.deepEqual(
      a.applyOnboardingDecision(a.defaultOnboarding(), decision),
      b.applyOnboardingDecision(b.defaultOnboarding(), decision));
  }
  assert.deepEqual(a.CONSENT_KEYS, b.CONSENT_KEYS);
  assert.equal(a.POLICY_VERSION, b.POLICY_VERSION);
  for (const input of inputs) assert.equal(a.needsOnboardingPrompt(input), b.needsOnboardingPrompt(input));
});

// The channel, through the real table and guard, with a fake settings store that
// behaves like main.cjs: normalize on read, apply the decision, preserve other fields.
function world() {
  let stored = { saveDir: 'C:\\dl', lang: 'he', sound: false, serviceLater: '3>6' };
  const settings = {
    get: () => ({ ...stored, onboarding: main.normalizeOnboarding(stored.onboarding) }),
    save: (s) => { stored = s; },
    setOnboarding: (action, ownership, consent) => {
      const current = settings.get();
      stored = { ...current, onboarding: main.applyOnboardingDecision(current.onboarding, { action, ownership, consent }) };
      return settings.get();
    },
    pickDir: () => settings.get(),
  };
  const d = {
    sys: {}, offers: { remember: (k, r) => r }, warmOr: (k, fn) => fn(), progressTo: () => () => {},
    history: { add: () => 'id', read: () => [] },
    measurements: { add: () => {}, addDiskPair: () => {}, view: () => ({}) },
    exportMeasurements: () => {}, licensing: {}, entitlements: { featureOf: () => null, check: () => ({ ok: true }) },
    settings, shell: {}, cache: { read: () => ({}), write: () => {} },
    updater: { check: () => false, download: () => null, install: () => {} },
    appVersion: () => '1.4.2', serviceDir: () => '', exportHardware: () => {},
  };
  const channels = createChannels(d);
  const PAGE = 'file:///C:/Program%20Files/Tune/resources/app.asar/dist/index.html';
  const mainFrame = { url: PAGE };
  const webContents = { mainFrame };
  const ev = { sender: webContents, senderFrame: mainFrame };
  const trusted = (e) => isTrustedSender(e, { webContents, pageUrl: PAGE });
  return { channels, call: (name, ...args) => dispatch(channels[name], ev, args, trusted), stored: () => stored };
}

test('IPC: a valid decision persists locally and preserves existing settings fields', async () => {
  const w = world();
  const r = await w.call('settings:setOnboarding', 'confirm', 'mine', true, false, false, false);
  assert.deepEqual(r.onboarding, { status: 'completed', policyVersion: main.POLICY_VERSION, completed: true, ownership: 'mine', consent: { ...ALL_OFF, scanSummaries: true } });
  // regression: nothing else in settings moved
  assert.equal(r.lang, 'he');
  assert.equal(r.sound, false);
  assert.equal(r.serviceLater, '3>6');
  assert.equal(r.saveDir, 'C:\\dl');
  // customer device through the channel still forces sharing off in the main process
  const r2 = await w.call('settings:setOnboarding', 'update', 'customer', true, true, true, true);
  assert.deepEqual(r2.onboarding, { status: 'completed', policyVersion: main.POLICY_VERSION, completed: true, ownership: 'customer', consent: ALL_OFF });
  // skip and reset round-trip
  assert.deepEqual((await w.call('settings:setOnboarding', 'skip', 'none', true, true, true, true)).onboarding,
    { status: 'deferred', policyVersion: main.POLICY_VERSION, completed: false, ownership: null, consent: ALL_OFF });
  assert.deepEqual((await w.call('settings:setOnboarding', 'reset', 'none', false, false, false, false)).onboarding,
    main.defaultOnboarding());
});

test('IPC: malformed onboarding requests are refused and store nothing', async () => {
  const w = world();
  const bad = [
    ['confirm', 'mine', 'yes', false, false, false],
    ['confirm', 'theirs', true, false, false, false],
    ['confirm', 'none', true, false, false, false],
    ['update', 'none', true, false, false, false],
    ['yes', 'mine', true, false, false, false],
    ['confirm', 'mine', true, false, false],
    ['confirm', 'mine', true, false, false, false, 'extra'],
    [{ action: 'confirm', ownership: 'mine', consent: ALL_ON }],
    ['confirm', 'C:\\Windows', true, false, false, false],
    ['confirm', 'https://evil.example', true, false, false, false],
    [],
  ];
  for (const args of bad) {
    assert.deepEqual(await w.call('settings:setOnboarding', ...args), INVALID, JSON.stringify(args));
  }
  assert.equal(w.stored().onboarding, undefined, 'nothing was persisted');
});

test('offline/default privacy: no account or network is needed to decide or read back', async () => {
  // The whole flow above runs with no licensing, network or account objects at all;
  // defaults read back all-off, which is the state a fresh offline install ships in.
  const w = world();
  assert.deepEqual((await w.call('settings:get')).onboarding, main.defaultOnboarding());
});


test('fresh install and upgrade without stored state are both prompted once', async () => {
  for (const d of await both()) {
    // fresh install: nothing stored
    assert.equal(d.needsOnboardingPrompt(undefined), true);
    assert.equal(d.needsOnboardingPrompt(d.defaultOnboarding()), true);
    // upgrade: existing settings.json has other fields but no onboarding key,
    // so the read-back state is the default and the prompt is due, all-off
    const upgraded = d.normalizeOnboarding(undefined);
    assert.equal(d.needsOnboardingPrompt(upgraded), true);
    assert.deepEqual(upgraded.consent, ALL_OFF);
  }
});

test('completed or deferred at the current version never re-prompts; a version bump does', async () => {
  for (const d of await both()) {
    const done = d.applyOnboardingDecision(d.defaultOnboarding(),
      { action: 'confirm', ownership: 'mine', consent: ALL_OFF });
    const deferred = d.applyOnboardingDecision(d.defaultOnboarding(), { action: 'skip' });
    for (const state of [done, deferred]) {
      assert.equal(d.needsOnboardingPrompt(state), false);
      // restart: the persisted shape round-trips and still does not prompt
      const restarted = d.normalizeOnboarding(JSON.parse(JSON.stringify(state)));
      assert.deepEqual(restarted, state);
      assert.equal(d.needsOnboardingPrompt(restarted), false);
      // material policy change: exactly one more prompt
      assert.equal(d.needsOnboardingPrompt(restarted, d.POLICY_VERSION + 1), true);
    }
    // reset clears to absent, so it prompts next launch (documented behaviour)
    const reset = d.applyOnboardingDecision(done, { action: 'reset' });
    assert.deepEqual(reset, d.defaultOnboarding());
    assert.equal(d.needsOnboardingPrompt(reset), true);
  }
});

test('IPC upgrade: existing settings are preserved and the prompt is due once', async () => {
  const w = world(); // stored settings predate onboarding (no onboarding key)
  const before = await w.call('settings:get');
  assert.equal(main.needsOnboardingPrompt(before.onboarding), true);
  assert.deepEqual(before.onboarding.consent, ALL_OFF);
  // Skip for now / Continue locally: deferral recorded, nothing else moves
  const r = await w.call('settings:setOnboarding', 'skip', 'none', true, true, true, true);
  assert.deepEqual(r.onboarding, {
    status: 'deferred', policyVersion: main.POLICY_VERSION, completed: false,
    ownership: null, consent: ALL_OFF,
  });
  assert.equal(r.lang, 'he');
  assert.equal(r.sound, false);
  assert.equal(r.serviceLater, '3>6');
  assert.equal(r.saveDir, 'C:\\dl');
  // restart read-back: no re-prompt at the same version
  const after = await w.call('settings:get');
  assert.equal(main.needsOnboardingPrompt(after.onboarding), false);
  // reversal from Settings: an explicit update completes with chosen consent
  const rev = await w.call('settings:setOnboarding', 'update', 'mine', true, false, false, false);
  assert.equal(rev.onboarding.status, 'completed');
  assert.deepEqual(rev.onboarding.consent, ALL_OFF);
  const explicit = await w.call('settings:setOnboarding', 'update', 'mine', true, false, false, false);
  assert.deepEqual(explicit.onboarding.consent, { ...ALL_OFF, scanSummaries: true });
});

test('every onboarding string exists in English and Hebrew (RTL parity)', async () => {
  const { STRINGS } = await import('../src/i18n.js');
  const enKeys = Object.keys(STRINGS.en).filter((k) => k.startsWith('ob.'));
  assert.ok(enKeys.length >= 35, `expected the ob.* set, got ${enKeys.length}`);
  for (const k of enKeys) {
    assert.equal(typeof STRINGS.he[k], 'string', `he missing ${k}`);
    assert.ok(STRINGS.he[k].length > 0, `he empty ${k}`);
    assert.ok(STRINGS.en[k].length > 0, `en empty ${k}`);
  }
  // no Hebrew-only orphans either
  for (const k of Object.keys(STRINGS.he).filter((k) => k.startsWith('ob.'))) {
    assert.ok(k in STRINGS.en, `en missing ${k}`);
  }
  // the honesty copy is present in both languages: stored locally, nothing uploaded
  assert.match(STRINGS.en['ob.privacyNote'], /only on this PC/);
  assert.match(STRINGS.en['ob.privacyNote'], /does not upload scan results/);
  assert.match(STRINGS.en['ob.privacyNote'], /licensing may use the network/);
  // skip is equally explicit in both languages and never reads as consent
  assert.match(STRINGS.en['ob.skip'], /Skip for now/);
  assert.match(STRINGS.en['ob.skip'], /Continue locally/);
  assert.ok(STRINGS.he['ob.skip'].length > 0);
  assert.ok(STRINGS.he['ob.settingsStatusDeferred'].length > 0);
});

test('invalid, legacy, old and future consent states fail closed and prompt again', async () => {
  for (const d of await both()) {
    const stale = [
      {status:null,policyVersion:1,ownership:'mine',consent:ALL_ON},
      {completed:true,ownership:'mine',consent:ALL_ON},
      {status:'completed',policyVersion:1,ownership:'none',consent:ALL_ON},
      {status:'completed',policyVersion:0,ownership:'mine',consent:ALL_ON},
      {status:'completed',policyVersion:99,ownership:'mine',consent:ALL_ON},
      {status:'completed',policyVersion:1,completed:false,ownership:'mine',consent:ALL_ON},
      {status:'deferred',policyVersion:1,completed:true,ownership:'mine',consent:ALL_ON},
      Object.create({status:'completed',policyVersion:1,ownership:'mine',consent:ALL_ON}),
      {status:'deferred',policyVersion:99,ownership:'mine',consent:ALL_ON},
    ];
    for (const v of stale) {
      assert.deepEqual(d.normalizeOnboarding(v), d.defaultOnboarding(), JSON.stringify(v));
      assert.equal(d.needsOnboardingPrompt(v), true);
      assert.deepEqual(d.applyOnboardingDecision(v, {action:'update',ownership:'mine',consent:ALL_ON}).consent, ALL_OFF);
    }
    const customer = d.applyOnboardingDecision(d.defaultOnboarding(), {action:'confirm',ownership:'customer',consent:ALL_ON});
    const mine = d.applyOnboardingDecision(customer,{action:'update',ownership:'mine',consent:ALL_ON});
    assert.deepEqual(mine.consent, ALL_OFF);
    assert.deepEqual(d.applyOnboardingDecision(mine,{action:'update',ownership:'mine',consent:ALL_ON}).consent, ALL_ON);
    assert.deepEqual(d.applyOnboardingDecision(mine,{action:'skip',ownership:'mine',consent:ALL_ON}).ownership,null);
    const inherited = Object.create(ALL_ON);
    assert.deepEqual(d.applyOnboardingDecision(mine,{action:'confirm',ownership:'mine',consent:inherited}).consent,ALL_OFF);
  }
});
