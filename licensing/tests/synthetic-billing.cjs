'use strict';
// Fixture adapter only: no production provider's signature format or payment protocol.
const crypto = require('node:crypto');
function syntheticBilling(secret, { toleranceMs = 300_000 } = {}) {
  const sign = (timestamp, body) => crypto.createHmac('sha256', secret).update(String(timestamp)).update('.').update(body).digest('hex');
  const headers = (body, timestamp) => ({ 'x-synthetic-time': String(timestamp), 'x-synthetic-signature': sign(timestamp, body) });
  return {
    headers,
    id: 'synthetic',
    verify(body, headers, now) {
      const stamp = headers['x-synthetic-time'];
      const received = headers['x-synthetic-signature'];
      if (typeof stamp !== 'string' || !/^\d{1,16}$/.test(stamp)
          || !Number.isSafeInteger(Number(stamp)) || Math.abs(now - Number(stamp)) > toleranceMs
          || typeof received !== 'string' || !/^[0-9a-f]{64}$/.test(received)) return null;
      if (!crypto.timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(sign(stamp, body), 'hex'))) return null;
      return JSON.parse(body.toString('utf8'));
    },
  };
}
module.exports = { syntheticBilling };
