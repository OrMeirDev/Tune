'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { start } = require('../server.cjs');
const { verify } = require('../certificate.cjs');
const { createService } = require('../service.cjs');
const { openStore } = require('../store.cjs');
const { syntheticBilling } = require('./synthetic-billing.cjs');
const { setup, pc, DAY, clock, idemKey } = require('./helpers.cjs');

const INTENT_TTL = 60_000;
const offer = { planId: 'tune-pro', amountMinor: 1234, currency: 'USD', periodMs: DAY };
// setup() closes these handles before its main store and temporary directory. Registering
// independent t.after hooks runs those later, which leaves Windows SQLite files locked.
function openFixtureStore(env) {
  const store = openStore(env.file);
  env.defer(() => store.close());
  return store;
}
async function fixture(t, enabled = true, config = {}) {
  const adapter = syntheticBilling(crypto.randomBytes(32));
  const now = clock();
  const env = setup(t, { now, ...(enabled ? { billing: { adapter, catalogue: [offer], intentTtlMs: INTENT_TTL, maxPendingPerOwner: 2, creationLimit: { max: 3, windowMs: 120_000 }, ...config } } : {}) });
  const logs = [];
  const srv = await start({ service: env.service, adminToken: env.keys.adminToken, log: l => logs.push(l) });
  env.defer(() => srv.close());
  async function call(path, payload, headers = {}) {
    const res = await fetch(srv.url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    return { status: res.status, body: await res.json() };
  }
  const webhook = (event, stamp = now(), altered = false) => {
    const body = JSON.stringify(event);
    return call('/v1/billing/webhook', altered ? body + ' ' : body, adapter.headers(body, stamp));
  };
  const alice = env.owner('alice@example.invalid');
  const bob = env.owner('bob@example.invalid');
  const makeCheckout = async (ownerToken = alice, idempotencyKey = idemKey()) => (await call('/v1/billing/checkout', { ownerToken, planId: 'tune-pro', idempotencyKey })).body;
  const status = (checkoutId, ownerToken = alice) => call('/v1/billing/status', { ownerToken, checkoutId });
  const paid = (checkoutId, overrides = {}) => ({ eventId: 'event1', checkoutId, subscriptionId: 'sub1',
    type: 'paid', paymentId: 'pay1', amountMinor: 1234, currency: 'USD', periodStart: now(), periodEnd: now() + DAY, ...overrides });
  return { env, adapter, now, logs, call, webhook, alice, bob, makeCheckout, status, paid };
}

test('billing is unreachable when not explicitly injected; manual licensing remains available', async t => {
  const f = await fixture(t, false);
  assert.equal((await f.call('/v1/billing/checkout', { ownerToken: f.alice, planId: 'tune-pro' })).status, 404);
  assert.equal((await f.webhook(f.paid('chk_' + 'a'.repeat(24)))).status, 404);
  assert.equal(f.env.order().result, 'ok');
  assert.equal(f.env.count('billing_checkouts'), 0);
});

test('owner checkout, raw signature, idempotent initial payment, isolation, entitlement expiry and renewal', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/v1/billing/checkout', { planId: 'tune-pro' })).status, 401);
  assert.equal((await f.call('/v1/billing/checkout', { ownerToken: f.alice, planId: 'unknown' })).status, 400);
  const key = idemKey();
  const { checkoutId } = await f.makeCheckout(f.alice, key);
  assert.deepEqual(await f.makeCheckout(f.alice, key), { result: 'ok', checkoutId, planId: 'tune-pro', amountMinor: 1234, currency: 'USD', periodMs: DAY, expiresAt: f.now() + INTENT_TTL, state: 'pending', replayed: true });
  assert.equal(f.env.count('billing_checkouts'), 1);
  assert.equal((await f.status(checkoutId, f.bob)).status, 404);
  assert.equal((await f.status(checkoutId)).body.state, 'pending');
  const e = f.paid(checkoutId);
  assert.equal((await f.webhook(e, f.now(), true)).status, 401);
  assert.equal((await f.webhook(e, f.now() - 300001)).status, 401);
  assert.equal((await f.webhook({ ...e, amountMinor: 1 })).status, 409);
  assert.equal((await f.webhook({ ...e, currency: 'EUR' })).status, 409);
  assert.equal((await f.webhook({ ...e, periodEnd: e.periodEnd + 1 })).status, 409);
  assert.equal((await f.webhook({ ...e, periodEnd: Number.MAX_SAFE_INTEGER })).status, 409);
  assert.equal(f.env.count('orders'), 0);
  const race = await Promise.all(Array.from({ length: 8 }, () => f.webhook(e)));
  assert.ok(race.every(x => x.status === 200 && !('code' in x.body)));
  assert.equal(race.filter(x => !x.body.replayed).length, 1);
  assert.equal(f.env.count('orders'), 1);
  assert.equal(f.env.count('billing_events'), 1);
  assert.equal((await f.webhook({ ...e, amountMinor: 1235 })).body.result, 'idempotency_conflict');
  assert.equal((await f.webhook({ ...e, eventId: 'event2' })).status, 200);
  assert.equal(f.env.count('orders'), 1);
  const other = await f.makeCheckout(f.bob);
  assert.equal((await f.webhook({ ...e, checkoutId: other.checkoutId, eventId: 'event3' })).status, 409);
  const { body: status } = await f.status(checkoutId);
  assert.equal(status.paidThrough, e.periodEnd);
  const machine = pc('billing-pc');
  assert.equal(f.env.redeem(f.bob, status.code, machine).result, 'owner_mismatch');
  const license = f.env.redeem(f.alice, status.code, machine);
  assert.equal(license.result, 'ok');
  assert.equal(license.licenseExpiresAt, e.periodEnd);
  const payload = verify(license.certificate, f.env.service.publicKey, { now: f.now(), machineId: machine.machineId, devicePublicKey: machine.publicKey });
  assert.equal(payload.ok, true);
  assert.equal((await f.status(checkoutId)).body.licenseId, license.licenseId);
  assert.ok(!('code' in (await f.status(checkoutId)).body));
  f.now.advance(DAY);
  assert.equal(f.env.store.getLicense(license.licenseId).expiresAt, f.now());
  const renewal = f.paid(checkoutId, { eventId: 'event4', paymentId: 'pay2' });
  assert.equal((await f.webhook({ ...renewal, periodEnd: renewal.periodEnd + 1 })).status, 409);
  assert.equal(f.env.store.getLicense(license.licenseId).expiresAt, e.periodEnd);
  assert.equal((await f.webhook(renewal)).status, 200);
  assert.equal(f.env.store.getLicense(license.licenseId).expiresAt, renewal.periodEnd);
  assert.equal(f.env.count('licenses'), 1);
  assert.equal(f.env.count('codes'), 1);
  assert.equal(f.env.count('billing_payments'), 2);
  assert.ok(!f.logs.join('\n').includes(status.code));
});

test('payment failure and cancellation keep paid-through access; refund permanently revokes', async t => {
  const f = await fixture(t);
  const { checkoutId } = await f.makeCheckout();
  const e = f.paid(checkoutId);
  assert.equal((await f.webhook(e)).status, 200);
  const { body } = await f.status(checkoutId);
  const grant = f.env.redeem(f.alice, body.code, pc('cancelled-pc'));
  assert.equal(grant.result, 'ok');
  const lifecycle = (type, eventId, extra = {}) => ({ checkoutId, subscriptionId: e.subscriptionId, type, eventId, ...extra });
  assert.equal((await f.webhook(lifecycle('payment_failed', 'failed1'))).status, 200);
  assert.equal(f.env.store.getCheckout(checkoutId).state, 'active');
  assert.equal((await f.webhook(lifecycle('cancelled', 'cancel1'))).status, 200);
  assert.equal(f.env.store.getLicense(grant.licenseId).expiresAt, e.periodEnd);
  assert.equal((await f.webhook(lifecycle('refunded', 'refundUnknown', { paymentId: 'unknown' }))).status, 409);
  assert.equal((await f.webhook(lifecycle('refunded', 'refund1', { paymentId: e.paymentId }))).status, 200);
  assert.equal(f.env.store.getCheckout(checkoutId).state, 'revoked');
  assert.equal(f.env.store.getLicense(grant.licenseId).state, 'revoked');
  f.now.advance(DAY);
  assert.equal((await f.webhook(f.paid(checkoutId, { eventId: 'event3', paymentId: 'pay3' }))).status, 409);
  assert.equal(f.env.count('licenses'), 1);
});

test('unredeemed subscription expires and cannot be redeemed until a valid renewal', async t => {
  const f = await fixture(t);
  const { checkoutId } = await f.makeCheckout();
  assert.equal((await f.webhook(f.paid(checkoutId))).status, 200);
  const { body } = await f.status(checkoutId);
  f.now.advance(DAY);
  const ownerToken = f.env.owner('alice@example.invalid');
  assert.equal(f.env.redeem(ownerToken, body.code, pc('unredeemed')).result, 'license_inactive');
  assert.equal((await f.webhook(f.paid(checkoutId, { eventId: 'event2', paymentId: 'pay2' }))).status, 200);
  const grant = f.env.redeem(ownerToken, body.code, pc('unredeemed'));
  assert.equal(grant.licenseExpiresAt, f.now() + DAY);
});

test('additive v1 migration leaves manual licenses intact', t => {
  const env = setup(t);
  const ownerToken = env.owner('old@example.invalid');
  const old = env.redeem(ownerToken, env.order().units[0].code, pc('old-pc'));
  assert.equal(old.result, 'ok');
  const db = env.sql();
  db.exec('DROP TABLE billing_events; DROP TABLE billing_payments; DROP TABLE billing_checkouts; PRAGMA user_version = 1;');
  const migrated = openFixtureStore(env);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(migrated.getLicense(old.licenseId).expiresAt, old.licenseExpiresAt);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_checkouts').get().n, 0);
});

test('atomic webhook ledger rollback leaves no new order or code when audit persistence fails', async t => {
  const f = await fixture(t);
  const { checkoutId } = await f.makeCheckout();
  const e = f.paid(checkoutId);
  const db = f.env.sql();
  db.exec("CREATE TRIGGER test_ledger_failure BEFORE INSERT ON billing_events BEGIN SELECT RAISE(ABORT, 'injected'); END");
  assert.equal((await f.webhook(e)).status, 500);
  assert.equal(f.env.count('orders'), 0);
  assert.equal(f.env.count('codes'), 0);
  assert.equal(f.env.count('billing_payments'), 0);
  assert.equal(f.env.store.getCheckout(checkoutId).state, 'pending');
  db.exec('DROP TRIGGER test_ledger_failure');
  assert.equal((await f.webhook(e)).status, 200);
  assert.equal(f.env.count('orders'), 1);
});

test('pending cap across service instances, expiry, and creation rate limit preserve checkout key identity', async t => {
  const f = await fixture(t);
  const key = idemKey();
  const a = await f.makeCheckout(f.alice, key);
  const b = await f.makeCheckout();
  assert.equal(b.result, 'ok');
  assert.equal((await f.makeCheckout()).result, 'rate_limited');
  assert.equal((await f.makeCheckout(f.alice, key)).checkoutId, a.checkoutId);
  const secondStore = openFixtureStore(f.env);
  const second = createService({ store: secondStore, keys: f.env.keys, now: f.now,
    billing: { adapter: f.adapter, catalogue: [offer], intentTtlMs: INTENT_TTL, maxPendingPerOwner: 2, creationLimit: { max: 3, windowMs: 120_000 } } });
  assert.equal(second.checkout({ ownerToken: f.alice, planId: offer.planId, idempotencyKey: idemKey() }).result, 'rate_limited');
  const late = f.paid(a.checkoutId);
  f.now.advance(INTENT_TTL);
  assert.equal((await f.status(a.checkoutId)).body.state, 'expired');
  assert.equal((await f.makeCheckout(f.alice, key)).state, 'expired');
  assert.equal((await f.webhook(late)).status, 409);
  assert.equal(f.env.count('orders'), 0);
  assert.equal((await f.makeCheckout()).result, 'ok');
  assert.equal((await f.makeCheckout()).result, 'rate_limited');
  assert.equal(f.env.count('billing_checkouts'), 3);
  f.now.advance(INTENT_TTL);
  assert.equal((await f.makeCheckout()).result, 'ok');
});

test('a failed checkout COMMIT costs no quota; concurrent retries create and count only one intent', async t => {
  const f = await fixture(t, true, { creationLimit: { max: 1, windowMs: 60_000 } });
  const db = f.env.sql();
  // Deferred validation fails at COMMIT, after the service has assembled the receipt.
  db.exec(`CREATE TABLE test_commit (owner TEXT REFERENCES owners(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_checkout AFTER INSERT ON billing_checkouts
    BEGIN INSERT INTO test_commit VALUES ('missing'); END;`);
  const key = idemKey();
  const checkout = () => f.call('/v1/billing/checkout', { ownerToken: f.alice, planId: offer.planId, idempotencyKey: key });
  assert.equal((await checkout()).status, 500);
  assert.equal(f.env.count('billing_checkouts'), 0);
  db.exec('DROP TRIGGER fail_checkout; DROP TABLE test_commit;');
  const retries = await Promise.all(Array.from({ length: 5 }, checkout));
  assert.ok(retries.every(r => r.status === 200 && r.body.checkoutId === retries[0].body.checkoutId));
  assert.equal(retries.filter(r => !r.body.replayed).length, 1);
  assert.equal(f.env.count('billing_checkouts'), 1);
  assert.equal((await f.makeCheckout()).result, 'rate_limited');
  assert.equal((await checkout()).body.replayed, true);
});

test('offer amount and fixed period stay immutable across catalogue changes; timestamps must be exact ms', async t => {
  const f = await fixture(t);
  f.now.advance(123);
  const key = idemKey();
  const a = await f.makeCheckout(f.alice, key);
  const secondStore = openFixtureStore(f.env);
  const second = createService({ store: secondStore, keys: f.env.keys, now: f.now,
    billing: { adapter: f.adapter, catalogue: [{ ...offer, amountMinor: 999, periodMs: 2 * DAY }], intentTtlMs: INTENT_TTL * 2, maxPendingPerOwner: 2, creationLimit: { max: 3, windowMs: 120_000 } } });
  assert.deepEqual(second.checkout({ ownerToken: f.alice, planId: offer.planId, idempotencyKey: key }), { ...a, replayed: true });
  const e = f.paid(a.checkoutId);
  const send = value => {
    const body = Buffer.from(JSON.stringify(value));
    return second.billingWebhook(body, { headers: f.adapter.headers(body, f.now()) });
  };
  const coarse = Math.floor(e.periodStart / 1000) * 1000;
  assert.equal(send({ ...e, periodStart: coarse, periodEnd: coarse + DAY }).result, 'billing_conflict');
  assert.equal(send({ ...e, amountMinor: 999, periodEnd: e.periodStart + 2 * DAY }).result, 'billing_conflict');
  assert.equal(send(e).result, 'ok');
  assert.equal(f.env.store.getCheckout(a.checkoutId).paidThrough, e.periodEnd);
  assert.equal(f.env.count('orders'), 1);
});
