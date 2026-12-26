'use strict';
// Ephemeral signing identity for the local experiment, never a production key. Only the
// disposable runner creates it; the private key remains outside the packaged app and repo.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { requireDisposable } = require('./package.cjs');
const { APP_ID, CHANNEL, FORMAT, message } = require('../../electron/updates/manifest.cjs');
function signAsset(asset, privateKey, now = Date.now()) {
  assert.equal(asset.PackageId, APP_ID); assert.equal(asset.Type, 'Full');
  const payload = { format: FORMAT, appId: APP_ID, channel: CHANNEL, version: asset.Version,
    fileName: asset.FileName, sha256: asset.SHA256.toLowerCase(), size: asset.Size,
    issuedAt: now, expiresAt: now + 86400000 };
  return { payload, signature: crypto.sign(null, message(payload), privateKey).toString('base64url') };
}
function main() {
  requireDisposable();
  const [action, rawDir, release, version, extra] = process.argv.slice(2);
  if (!rawDir || extra || !['init','sign'].includes(action)) throw new Error('usage: fixture.cjs init <unique-runner-temp-dir> | sign <dir> <local-build-feed> <version>');
  const dir = path.resolve(rawDir);
  const runner = fs.realpathSync(process.env.RUNNER_TEMP);
  const relative = path.relative(runner, dir);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'fixture must be inside runner temporary directory');
  const feed = path.join(dir, 'feed'), config = path.join(dir, 'config.json'), keyFile = path.join(dir, 'fixture-key.pem');
  if (action === 'init') {
    assert.ok(!fs.existsSync(dir), 'fresh fixture directory required');
    fs.mkdirSync(dir); fs.mkdirSync(feed);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(config, JSON.stringify({ mode: 'local-poc', sourceDirectory: feed,
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }), { flag: 'wx' });
    console.log('Created local fixture configuration, not a production key.');
    return;
  }
  assert.ok(release && version);
  const metadata = 'releases.' + CHANNEL + '.json';
  const assets = JSON.parse(fs.readFileSync(path.join(release, metadata), 'utf8')).Assets;
  const asset = assets.find(a => a.Type === 'Full' && a.Version === version && a.PackageId === APP_ID);
  assert.ok(asset && /^[A-Za-z0-9._-]{1,180}-full\.nupkg$/.test(asset.FileName), 'full asset identity');
  const source = path.join(release, asset.FileName), raw = fs.readFileSync(source);
  assert.equal(raw.length, asset.Size);
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), asset.SHA256.toLowerCase());
  const envelope = signAsset(asset, fs.readFileSync(keyFile));
  fs.copyFileSync(source, path.join(feed, asset.FileName), fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(feed, metadata), JSON.stringify({ Assets: [asset] }));
  fs.writeFileSync(path.join(feed, 'tune-release.json'), JSON.stringify(envelope));
  console.log('Signed local full package metadata for fixture version ' + version + '; no upload.');
}
if (require.main === module) { try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; } }
module.exports = { signAsset };
