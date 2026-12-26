'use strict';
// Signed full-package identity. The release metadata (not merely the Velopack feed hash) must
// be approved by a pinned Ed25519 key before any download or update is offered. No key ships yet.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const APP_ID = 'com.tune.optimizer';
const CHANNEL = 'tune-poc';
const PRODUCTION_CHANNEL = 'tune-stable';
const FORMAT = 'tune-velopack-release/1';
const MAX_PACKAGE = 1_000_000_000;
const versionParts = version => {
  const m = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every(n => Number.isSafeInteger(n) && n <= 65535) ? parts : null;
};
function isNewer(next, current) {
  const a = versionParts(next), b = versionParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
function message(p) {
  return Buffer.from(JSON.stringify([p.format, p.appId, p.channel, p.version, p.fileName, p.sha256, p.size, p.issuedAt, p.expiresAt]));
}
function verifyManifest(envelope, publicKey, current, now = Date.now(), expectedChannel = CHANNEL) {
  try {
    const p = envelope?.payload;
    if (!p || Object.keys(p).length !== 9 || p.format !== FORMAT || p.appId !== APP_ID || ![CHANNEL, PRODUCTION_CHANNEL].includes(expectedChannel) || p.channel !== expectedChannel ||
      (!versionParts(current) || (p.version !== current && !isNewer(p.version, current))) || typeof p.fileName !== 'string' ||
      !/^[A-Za-z0-9._-]{1,180}-full\.nupkg$/.test(p.fileName) ||
      typeof p.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(p.sha256) ||
      !Number.isSafeInteger(p.size) || p.size <= 0 || p.size > MAX_PACKAGE ||
      !Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt) ||
      p.issuedAt > now + 300000 || p.expiresAt <= now || p.expiresAt <= p.issuedAt ||
      p.expiresAt - p.issuedAt > 7 * 86400000 ||
      typeof envelope.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)) return null;
    const key = crypto.createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519') return null;
    if (!crypto.verify(null, message(p), key, Buffer.from(envelope.signature, 'base64url'))) return null;
    return Object.freeze({ ...p });
  } catch { return null; }
}
function matchesPending(asset, p) {
  // The pinned native SDK scans local .nupkg metadata and returns empty SHA fields for a
  // pending package. It is NOT a checksum proof: verifyPackageFile must independently hash bytes.
  return !!(asset && p && asset.PackageId === p.appId && asset.Version === p.version &&
    asset.Type === 'Full' && asset.FileName === p.fileName && asset.Size === p.size &&
    (asset.SHA256 === '' || (typeof asset.SHA256 === 'string' && asset.SHA256.toLowerCase() === p.sha256)));
}
function matchesAsset(asset, p) {
  return matchesPending(asset, p) && asset.SHA256.length === 64;
}
async function verifyPackageFile(packagesDir, p) {
  // Only the installed app's own package directory and a signed basename. No caller paths.
  const dir = await fs.promises.lstat(packagesDir);
  if (!dir.isDirectory() || dir.isSymbolicLink()) return false;
  const root = await fs.promises.realpath(packagesDir);
  const filename = path.join(root, p.fileName);
  if (path.dirname(filename) !== root || (await fs.promises.realpath(filename)) !== filename) return false;
  const before = await fs.promises.lstat(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.size !== p.size) return false;
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filename)) {
    size += chunk.length;
    if (size > p.size) return false;
    hash.update(chunk);
  }
  const after = await fs.promises.lstat(filename);
  return after.isFile() && before.ino === after.ino && before.mtimeMs === after.mtimeMs &&
    size === p.size && after.size === p.size && hash.digest('hex') === p.sha256;
}
module.exports = { APP_ID, CHANNEL, PRODUCTION_CHANNEL, FORMAT, message, verifyManifest, matchesAsset, matchesPending, verifyPackageFile, isNewer };
