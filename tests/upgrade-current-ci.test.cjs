'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requireDisposable, rehearsalVersion, rehearsalPackage, feedConfig, quarantineNormalCache, feedServer, OLD, NEXT, FEED, OUTPUT } = require('../scripts/ci/upgrade-current-check.cjs');
const { REQUIRED } = require('../scripts/ci/release-gate.cjs');

test('current-upgrade harness refuses desktops and self-hosted or non-Windows CI', () => {
  const fixture = { CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Windows' };
  assert.doesNotThrow(() => requireDisposable(fixture, 'win32'));
  for (const patch of [{ CI: 'false' }, { GITHUB_ACTIONS: 'false' }, { RUNNER_ENVIRONMENT: 'self-hosted' },
    { RUNNER_ENVIRONMENT: undefined }, { RUNNER_OS: 'Linux' }]) {
    assert.throws(() => requireDisposable({ ...fixture, ...patch }, 'win32'), /disposable/);
  }
  assert.throws(() => requireDisposable(fixture, 'linux'), /disposable/);
});

test('rehearsal version/feed/output never mutate the production package', () => {
  const pkg = require('../package.json');
  const before = JSON.stringify(pkg);
  const next = rehearsalPackage(pkg);
  assert.equal(JSON.stringify(pkg), before);
  assert.equal(pkg.build.publish[0].provider, 'github');
  assert.equal(pkg.build.directories.output, 'release');
  assert.equal(next.version, NEXT);
  assert.equal(next.build.directories.output, OUTPUT);
  assert.deepEqual(next.build.publish, [{ provider: 'generic', url: FEED, useMultipleRangeRequest: false }]);
  assert.equal(next.build.appId, pkg.build.appId);
  assert.deepEqual(next.build.nsis, pkg.build.nsis);
  const cache = 'tune-ci-updater-11111111-1111-4111-8111-111111111111';
  assert.match(feedConfig(cache), /^provider: generic\nurl: http:\/\/127\.0\.0\.1:/);
  assert.ok(feedConfig(cache).includes('updaterCacheDirName: ' + cache));
  assert.throws(() => feedConfig('tune-updater'), /match/);
  assert.equal(rehearsalVersion(OLD), '1.4.3');
  assert.equal(rehearsalVersion('1.4.3-beta.1'), '1.4.3');
  assert.equal(rehearsalVersion('2.0.0'), '2.0.0');
  assert.throws(() => rehearsalVersion('not-a-version'), /invalid source version/);
});

test('loopback feed serves exact update files and cache-busting query only, no arbitrary paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-ci-feed-'));
  const names = ['latest.yml', 'Tune-Setup-' + NEXT + '.exe', 'Tune-Setup-' + NEXT + '.exe.blockmap'];
  for (const name of names) fs.writeFileSync(path.join(dir, name), name);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'private fixture');
  const requests = []; const server = feedServer(dir, requests);
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const name of names) {
      const r = await fetch(base + '/' + name + '?noCache=abc');
      assert.equal(r.status, 200); assert.equal(await r.text(), name);
    }
    const head = await fetch(base + '/' + names[1], { method: 'HEAD' });
    assert.equal(Number(head.headers.get('content-length')), names[1].length);
    assert.equal(await head.text(), '');
    for (const url of ['/other.txt', '/%2e%2e%2fother.txt', '/Tune-Setup-1.4.2.exe', '/latest.yml/anything']) {
      assert.equal((await fetch(base + url)).status, 404);
    }
    assert.equal((await fetch(base + '/latest.yml', { method: 'POST' })).status, 404);
    assert.equal(requests.length, 4);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function upgradeJob(text) {
  return text.replace(/\r\n/g, '\n').split(/^  upgrade:\n/m)[1];
}
test('updater cache isolation preserves preexisting runner bytes, including on cleanup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-ci-cache-'));
  const name = 'tune-ci-updater-11111111-1111-4111-8111-111111111111';
  const normal = path.join(root, 'tune-updater');
  try {
    fs.mkdirSync(normal); fs.writeFileSync(path.join(normal, 'old'), 'prior installer cache');
    const restore = quarantineNormalCache(root, name);
    assert.equal(fs.existsSync(normal), false);
    assert.throws(() => {
      try {
        fs.mkdirSync(normal); fs.writeFileSync(path.join(normal, 'new'), 'rehearsal bytes');
        throw new Error('simulated acceptance failure');
      } finally { restore(); }
    }, /simulated acceptance failure/);
    restore();
    assert.equal(fs.readFileSync(path.join(normal, 'old'), 'utf8'), 'prior installer cache');
    assert.equal(fs.existsSync(path.join(normal, 'new')), false);
    assert.equal(fs.readFileSync(path.join(root, name + '-generated', 'new'), 'utf8'), 'rehearsal bytes');
    assert.equal(fs.existsSync(path.join(root, name + '-preserved')), false);
    // Already existing quarantine names are rejected; no production cache is touched.
    assert.throws(() => quarantineNormalCache(root, name), /unique cache quarantine/);
    assert.equal(fs.readFileSync(path.join(normal, 'old'), 'utf8'), 'prior installer cache');
    const fresh = 'tune-ci-updater-22222222-2222-4222-8222-222222222222';
    fs.rmSync(normal, { recursive: true });
    const restoreFresh = quarantineNormalCache(root, fresh);
    fs.mkdirSync(normal); fs.writeFileSync(path.join(normal, 'new'), 'fresh fixture');
    restoreFresh();
    assert.equal(fs.existsSync(normal), false);
    assert.equal(fs.readFileSync(path.join(root, fresh + '-generated', 'new'), 'utf8'), 'fresh fixture');
    fs.writeFileSync(normal, 'unexpected file');
    assert.throws(() => quarantineNormalCache(root, 'tune-ci-updater-33333333-3333-4333-8333-333333333333'), /unexpected updater cache type/);
    assert.equal(fs.readFileSync(normal, 'utf8'), 'unexpected file');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('both published cutovers and native update/repair remain required before the VM test artifact', () => {
  const ci = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const upgrade = upgradeJob(ci);
  assert.equal(upgradeJob(ci.replace(/\n/g, '\r\n')), upgrade, 'Windows CRLF checkout must parse identically');
  assert.ok(upgrade);
  const a = upgrade.indexOf('node scripts/velopack-poc/nsis-cutover.cjs');
  const b = upgrade.indexOf('node scripts/velopack-poc/acceptance.cjs');
  const c = upgrade.indexOf('uses: actions/upload-artifact@v4');
  assert.ok(a >= 0 && b > a && c > b);
  assert.match(upgrade, /gh release download v1\.3\.1 .*--dir old/);
  assert.match(upgrade, /gh release download v1\.4\.2 .*--dir old-current/);
  assert.doesNotMatch(upgrade, /continue-on-error/);
  assert.match(upgrade,/Tune-1\.4\.3-UNSIGNED-VM-TEST-ONLY-Setup\.exe/);
  assert.doesNotMatch(upgrade, /path:\s*\|[\s\S]*(update-rehearsal|fixture-key\.pem|tune-release\.json)/);
  assert.ok(REQUIRED.includes('upgrade from the published 1.3.1 (disposable runner)'));
});
