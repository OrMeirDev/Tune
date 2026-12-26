'use strict';
// Never accept a renderer path, URL, token, or environment override. The release repository
// is compiled into the app; the public key is supplied in the signed build, not at runtime.
const crypto = require('node:crypto');
const REPO = 'https://github.com/OrMeirDev/Tune';
const MANIFEST_URL = REPO + '/releases/latest/download/tune-release.json';
const MAX_BYTES = 16384;
function productionConfig(input) {
  if (!input || input.mode !== 'production' || Object.keys(input).sort().join(',') !== 'mode,publicKey' ||
      typeof input.publicKey !== 'string' || !input.publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('production public key required');
  const key = crypto.createPublicKey(input.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('invalid production metadata key');
  return Object.freeze({ mode: 'production', publicKey: key.export({ type: 'spki', format: 'pem' }).toString() });
}
function allowedRedirect(url) {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (url.hostname === 'github.com' && /^\/OrMeirDev\/Tune\/releases\/download\//.test(url.pathname) ||
      ['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(url.hostname));
}
async function readProductionManifest(fetchImpl = globalThis.fetch) {
  const signal = AbortSignal.timeout(15000);
  let url = new URL(MANIFEST_URL);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetchImpl(url.href, { redirect: 'manual', signal, credentials: 'omit', cache: 'no-store' });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      if (response.body) await response.body.cancel();
      if (!location) throw Error('missing download redirect');
      url = new URL(location, url);
      if (!allowedRedirect(url)) throw Error('untrusted download redirect');
      continue;
    }
    if (!response.ok || !response.body) throw Error('release metadata unavailable');
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BYTES)) {
      await response.body.cancel(); throw Error('release metadata too large');
    }
    const reader = response.body.getReader(), chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) throw Error('release metadata too large');
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  throw Error('release metadata redirect limit');
}
module.exports = { REPO, MANIFEST_URL, productionConfig, readProductionManifest, allowedRedirect };
