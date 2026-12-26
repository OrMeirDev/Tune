'use strict';
// Internal provider-neutral billing boundary. No provider or catalogue is configured by default.
// An adapter must authenticate the raw body before returning a normalized event.
const crypto = require('node:crypto');
const { canonical } = require('./certificate.cjs');
const { createLimiter } = require('./rate-limit.cjs');
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const CHECKOUT = /^chk_[0-9a-f]{24}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DAY = 86_400_000;
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const hash = (data) => crypto.createHash('sha256').update(canonical(data)).digest('hex');
const valid = (s, re) => typeof s === 'string' && re.test(s);
const money = (amount, currency) => Number.isSafeInteger(amount) && amount > 0 && valid(currency, CURRENCY);

function normalize(value) {
  if (!value || !valid(value.eventId, ID) || !valid(value.checkoutId, CHECKOUT)
      || !valid(value.subscriptionId, ID)) return null;
  const base = { eventId: value.eventId, checkoutId: value.checkoutId, subscriptionId: value.subscriptionId, type: value.type };
  switch (value.type) {
    case 'paid':
      if (!valid(value.paymentId, ID) || !money(value.amountMinor, value.currency)
          || !Number.isSafeInteger(value.periodStart) || value.periodStart < 0
          || !Number.isSafeInteger(value.periodEnd) || value.periodEnd <= value.periodStart) return null;
      return { ...base, paymentId: value.paymentId, amountMinor: value.amountMinor, currency: value.currency,
        periodStart: value.periodStart, periodEnd: value.periodEnd };
    case 'cancelled':
    case 'payment_failed':
      return base;
    case 'refunded':
    case 'chargeback':
      return valid(value.paymentId, ID) ? { ...base, paymentId: value.paymentId } : null;
    default: return null;
  }
}

function createBilling({ configuration, store, now, ownerOf, newId, issueOrder, refundUnit, deliverUnit, event }) {
  const disabled = () => ({ result: 'not_found' });
  if (!configuration) return { checkout: disabled, checkoutStatus: disabled, billingWebhook: disabled };
  const { adapter, catalogue, intentTtlMs, maxPendingPerOwner, creationLimit } = configuration;
  if (!adapter || !valid(adapter.id, ID) || typeof adapter.verify !== 'function' || !Array.isArray(catalogue) || !catalogue.length) {
    throw new Error('Invalid billing configuration');
  }
  // Only fixed integer-millisecond test periods are supported; calendar billing needs an adapter policy.
  if (!bounded(intentTtlMs, 1000, DAY) || !bounded(maxPendingPerOwner, 1, 20)
      || !creationLimit || !bounded(creationLimit.max, 1, 100)
      || !bounded(creationLimit.windowMs, 1000, DAY)) throw new Error('Invalid billing intent limits');
  const limiter = createLimiter({ ...creationLimit, now });
  const offers = new Map();
  for (const offer of catalogue) {
    if (!offer || !store.getPlan(offer.planId) || offers.has(offer.planId) || !money(offer.amountMinor, offer.currency) || !bounded(offer.periodMs, 1000, 366 * DAY)) {
      throw new Error('Invalid billing offer');
    }
    offers.set(offer.planId, { amountMinor: offer.amountMinor, currency: offer.currency, periodMs: offer.periodMs });
  }
  const provider = adapter.id;
  const stateAt = (c, at) => c.state === 'pending' && at >= c.expiresAt ? 'expired' : c.state;
  const receipt = (c, at) => ({ result: 'ok', checkoutId: c.id, planId: c.planId, amountMinor: c.amountMinor,
    currency: c.currency, periodMs: c.periodMs, expiresAt: c.expiresAt, state: stateAt(c, at) });
  function checkout(input) {
    const at = now();
    const owner = ownerOf(input && input.ownerToken, at);
    if (!owner) return { result: 'owner_unverified' };
    if (!valid(input.idempotencyKey, /^[A-Za-z0-9_-]{16,80}$/)) return { result: 'invalid_request' };
    const result = store.transaction(() => {
      const prior = store.getCheckoutByRequest(provider, owner.id, input.idempotencyKey);
      if (prior) {
        if (prior.planId !== input.planId) return { result: 'idempotency_conflict' };
        return { ...receipt(prior, at), replayed: true };
      }
      const offer = offers.get(input.planId);
      if (!offer) return { result: 'invalid_request' };
      const pending = store.pendingCheckoutStats(provider, owner.id, at);
      if (pending.count >= maxPendingPerOwner) return { result: 'rate_limited', retryAfterSeconds: Math.ceil((pending.earliest - at) / 1000) };
      // Retried checkout keys do not consume new-intent quota. The persistent pending count above
      // applies across processes; the existing in-memory creation limiter is PoC-only.
      if (limiter.blocked(owner.id)) return { result: 'rate_limited', retryAfterSeconds: Math.ceil(limiter.retryAfterMs(owner.id) / 1000) };
      const expiresAt = at + intentTtlMs;
      if (!Number.isSafeInteger(expiresAt)) return { result: 'invalid_request' };
      const c = { id: newId('chk'), ownerId: owner.id, requestKey: input.idempotencyKey, planId: input.planId, provider, ...offer, createdAt: at, expiresAt, state: 'pending' };
      store.insertCheckout(c);
      return receipt(c, at);
    });
    // The in-memory counter cannot roll back with SQLite. Only committed new intents count.
    if (result.result === 'ok' && !result.replayed) limiter.hit(owner.id);
    return result;
  }

  // A customer can retrieve their own encrypted delivery once paid, never a different owner's.
  function checkoutStatus(input, ctx) {
    const at = now();
    const owner = ownerOf(input && input.ownerToken, at);
    if (!owner) return { result: 'owner_unverified' };
    if (!valid(input.checkoutId, CHECKOUT)) return { result: 'invalid_request' };
    return store.transaction(() => {
      const c = store.getCheckout(input.checkoutId);
      if (!c || c.ownerId !== owner.id || c.provider !== provider) return { result: 'not_found' };
      const out = { result: 'ok', checkoutId: c.id, state: stateAt(c, at), expiresAt: c.expiresAt, paidThrough: c.paidThrough };
      if (!c.unitId || c.state === 'revoked' || at >= c.paidThrough) return out;
      const code = store.getCodeByUnit(c.unitId);
      const license = store.getLicenseByCode(code.id);
      if (license) return { ...out, licenseId: license.id };
      const delivery = deliverUnit(c.unitId, at, ctx);
      return delivery.result === 'ok' ? { ...out, code: delivery.code } : { ...out, deliveryStatus: delivery.reason };
    });
  }

  function billingWebhook(raw, ctx) {
    const at = now();
    let value;
    try { value = adapter.verify(raw, ctx.headers, at); } catch { return { result: 'bad_signature' }; }
    if (!value) return { result: 'bad_signature' };
    const e = normalize(value);
    if (!e) return { result: 'invalid_request' };
    const { eventId, ...details } = e;
    const fingerprint = hash(details);
    return store.transaction(() => {
      const previous = store.getBillingEvent(provider, eventId);
      if (previous) return previous.fingerprint === fingerprint ? { result: 'ok', replayed: true } : { result: 'idempotency_conflict' };
      const c = store.getCheckout(e.checkoutId);
      if (!c || c.provider !== provider) return { result: 'not_found' };
      if ((c.subscriptionId && c.subscriptionId !== e.subscriptionId)
          || (!c.subscriptionId && store.getCheckoutBySubscription(provider, e.subscriptionId))) return { result: 'billing_conflict' };
      if (e.type === 'paid') {
        const prior = store.getBillingPayment(provider, e.paymentId);
        if (prior && (prior.checkoutId !== c.id || prior.fingerprint !== fingerprint)) return { result: 'idempotency_conflict' };
        if (!prior) {
          if (e.amountMinor !== c.amountMinor || e.currency !== c.currency || e.periodStart > at
              || e.periodEnd <= at || e.periodStart < c.createdAt || e.periodEnd - e.periodStart !== c.periodMs) return { result: 'billing_conflict' };
          if (c.state !== 'pending' && c.state !== 'active') return { result: 'billing_conflict' };
          if (c.state === 'pending') {
            // Reject an unbound late settlement even if its claimed period started before expiry.
            if (at >= c.expiresAt || e.periodStart >= c.expiresAt) return { result: 'billing_conflict' };
            const owner = store.getOwner(c.ownerId);
            const issued = issueOrder({ channel: 'direct', planId: c.planId, quantity: 1,
              purchaserEmail: owner.email, paymentId: 'billing:' + hash({ provider, paymentId: e.paymentId }), at }, ctx);
            if (issued.result !== 'ok') return issued;
            store.activateCheckout(c.id, e.subscriptionId, issued.units[0].unitId, e.periodEnd);
          } else {
            // Never shorten or overlap an already paid period. A late renewal can start after expiry.
            if (e.periodStart < c.paidThrough || e.periodEnd <= c.paidThrough) return { result: 'billing_conflict' };
            const unit = store.getUnit(c.unitId);
            if (!unit || unit.state !== 'paid') return { result: 'billing_conflict' };
            const code = store.getCodeByUnit(c.unitId);
            const license = store.getLicenseByCode(code.id);
            if (license && license.state !== 'active') return { result: 'billing_conflict' };
            store.extendCheckout(c.id, e.periodEnd);
            if (license) store.extendLicense(license.id, e.periodEnd);
          }
          store.insertBillingPayment({ provider, paymentId: e.paymentId, checkoutId: c.id, fingerprint });
        }
      } else {
        // Do not silently drop out-of-order lifecycle events: the adapter must retry or reconcile.
        if (!c.unitId || c.subscriptionId !== e.subscriptionId) return { result: 'billing_conflict' };
        if (e.type === 'cancelled') {
          if (c.state === 'active') store.setCheckoutState(c.id, 'cancelled');
        } else if (e.type !== 'payment_failed') {
          const p = store.getBillingPayment(provider, e.paymentId);
          if (!p || p.checkoutId !== c.id) return { result: 'billing_conflict' };
          const outcome = refundUnit(c.unitId, e.type, at, ctx);
          if (outcome.result !== 'ok') return outcome;
        }
      }
      store.insertBillingEvent({ provider, eventId, checkoutId: c.id, fingerprint, createdAt: at });
      event('billing.' + e.type, { requestId: ctx.requestId, ownerId: c.ownerId }, { checkoutId: c.id, provider, eventId });
      return { result: 'ok' };  // never expose a code, customer email or entitlement certificate to a provider
    });
  }
  return { checkout, checkoutStatus, billingWebhook };
}

module.exports = { createBilling };
