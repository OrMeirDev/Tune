'use strict';
// Production preparation only: no release, upload, credential provisioning or certificate import.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { APP_ID, PRODUCTION_CHANNEL, FORMAT, message, verifyManifest, matchesAsset } = require('../../electron/updates/manifest.cjs');
function requireProductionPreparation(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' || env.TUNE_VELOPACK_RELEASE_PREPARE !== '1')
    throw Error('signed preparation requires an explicitly approved hosted Windows runner');
  if (env.TUNE_VELOPACK_POC === '1' || env.TUNE_SIGN_COMMAND || Object.keys(env).some(k => /^VPK_/i.test(k) && env[k]))
    throw Error('ambiguous or ambient signing configuration');
  if (!/^[a-fA-F0-9]{40}$/.test(env.TUNE_CI_SIGNER || '') || !env.CSC_LINK || !env.CSC_KEY_PASSWORD ||
      !env.TUNE_RELEASE_METADATA_KEY_FILE || env.TUNE_SIGN_TIMESTAMP_URL !== 'http://timestamp.digicert.com')
    throw Error('approved certificate, timestamp and release metadata key required');
  return env.TUNE_CI_SIGNER.toUpperCase();
}
function requireSignedFixture(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' ||
      env.TUNE_VELOPACK_POC !== '1' || env.TUNE_VELOPACK_SIGNED_FIXTURE !== '1' ||
      env.TUNE_VELOPACK_RELEASE_PREPARE || env.TUNE_RELEASE_METADATA_KEY_FILE || env.TUNE_SIGN_COMMAND ||
      Object.keys(env).some(k => /^VPK_/i.test(k) && env[k]) ||
      !/^[a-fA-F0-9]{40}$/.test(env.TUNE_CI_SIGNER || '') || !env.CSC_LINK || !env.CSC_KEY_PASSWORD)
    throw Error('signed fixture requires explicitly enabled disposable hosted runner');
  return env.TUNE_CI_SIGNER.toUpperCase();
}
function fixtureSignParams(thumbprint) {
  assert.match(thumbprint,/^[A-F0-9]{40}$/);
  return '/sha1 ' + thumbprint + ' /fd SHA256';
}
function signParams(thumbprint) {
  assert.match(thumbprint, /^[A-F0-9]{40}$/);
  // The certificate must already be provisioned in the current runner user's store. Never
  // put its password or private key on this command line, and never import it here.
  return '/sha1 ' + thumbprint + ' /fd SHA256 /tr http://timestamp.digicert.com /td SHA256';
}
function assertSignatureResult(result, thumbprint) {
  assert.equal(result?.Status, 'Valid', 'production Authenticode verification failed');
  assert.equal(result?.Thumbprint?.toUpperCase(), thumbprint, 'unexpected production signer');
  assert.ok(result?.Timestamped === true, 'production signature lacks timestamp');
  assert.ok(result?.SelfSigned === false && Number.isSafeInteger(result?.ExpiresUtc) && result.ExpiresUtc > Date.now(), 'production certificate self-signed or expired');
}
function signProductionAsset(asset, privateKey, publicKey, now = Date.now()) {
  const key = crypto.createPrivateKey(privateKey);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.equal(crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString(), publicKey,
    'release metadata private key does not match pinned public key');
  const payload = { format: FORMAT, appId: APP_ID, channel: PRODUCTION_CHANNEL, version: asset.Version,
    fileName: asset.FileName, sha256: asset.SHA256.toLowerCase(), size: asset.Size, issuedAt: now, expiresAt: now + 7 * 86400000 };
  const envelope = { payload, signature: crypto.sign(null, message(payload), key).toString('base64url') };
  assert.ok(verifyManifest(envelope, publicKey, asset.Version, now, PRODUCTION_CHANNEL) && matchesAsset(asset, payload),
    'invalid production full asset');
  return envelope;
}
module.exports = { requireProductionPreparation, requireSignedFixture, fixtureSignParams, signParams, assertSignatureResult, signProductionAsset };
