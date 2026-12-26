// Actual published 1.4.2 -> higher-version LOCAL unsigned rehearsal. Never runs on a real PC,
// never uses or publishes the GitHub update feed, and never asks the service to make a PC change.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const OLD = '1.4.2';
// Always a stable version newer than the published baseline, even when the source package
// already carries a later or prerelease version. The original package is restored unchanged.
function rehearsalVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(version);
  if (!m) throw new Error('invalid source version');
  const parts = m.slice(1).map(Number);
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 65535)) throw new Error('invalid source version');
  const old = OLD.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (parts[i] > old[i]) return parts.join('.');
    if (parts[i] < old[i]) break;
  }
  return '1.4.3';
}
const NEXT = rehearsalVersion(require('../../package.json').version);
const OLD_SHA = '42c6ea602c652fb38cc8608972d724ef1f8c86b84ccf0a7f9fe229d4b041d7e6';
const FEED_PORT = 18765;
const FEED = 'http://127.0.0.1:' + FEED_PORT;
const OUTPUT = 'update-rehearsal';
const wait = ms => new Promise(r => setTimeout(r, ms));
const sha256 = filename => crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const quoted = s => "'" + s.replace(/'/g, "''") + "'";
function requireDisposable(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows') {
    throw new Error('the current-release upgrade changes the machine: GitHub-hosted disposable Windows runner only');
  }
}
function rehearsalPackage(pkg) {
  return { ...pkg, version: rehearsalVersion(pkg.version), build: { ...pkg.build,
    directories: { ...pkg.build.directories, output: OUTPUT },
    publish: [{ provider: 'generic', url: FEED, useMultipleRangeRequest: false }],
  } };
}
function feedConfig(cacheName) {
  assert.match(cacheName, /^tune-ci-updater-[a-f0-9-]{36}$/);
  return 'provider: generic\nurl: ' + FEED + '\nuseMultipleRangeRequest: false\nupdaterCacheDirName: ' + cacheName + '\n';
}
// The earlier installer-only rehearsal can legitimately leave a normal NSIS update cache.
// Preserve it on this disposable runner, never reuse it as evidence for the new feed, and
// restore the original directory even if the updater rehearsal fails. No recursive deletion.
function quarantineNormalCache(localAppData, cacheName) {
  assert.match(cacheName, /^tune-ci-updater-[a-f0-9-]{36}$/);
  const normal = path.join(localAppData, 'tune-updater');
  const saved = path.join(localAppData, cacheName + '-preserved');
  const generated = path.join(localAppData, cacheName + '-generated');
  const info = file => {
    try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  };
  const safeDirectory = file => {
    const stat = info(file);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('unexpected updater cache type: ' + path.basename(file));
    return !!stat;
  };
  assert.ok(!info(saved) && !info(generated), 'unique cache quarantine must not exist');
  const hadNormal = safeDirectory(normal);
  if (hadNormal) fs.renameSync(normal, saved);
  let restored = false;
  return () => {
    if (restored) return;
    if (safeDirectory(normal)) fs.renameSync(normal, generated);
    if (hadNormal) fs.renameSync(saved, normal);
    restored = true;
  };
}
function feedServer(directory, requests = []) {
  const names = new Set(['latest.yml', 'Tune-Setup-' + NEXT + '.exe', 'Tune-Setup-' + NEXT + '.exe.blockmap']);
  return http.createServer((req, res) => {
    // electron-updater appends a cache-busting query to latest.yml.
    // Never decode paths or follow redirects; only these literal local filenames exist.
    const name = req.url?.split('?')[0].slice(1);
    if (!['GET', 'HEAD'].includes(req.method) || !names.has(name)) {
      res.writeHead(404); res.end(); return;
    }
    const file = path.join(directory, name);
    let size;
    try { size = fs.statSync(file).size; } catch { res.writeHead(404); res.end(); return; }
    requests.push({ name, method: req.method });
    // Full-file HTTP transfer is deliberate: a missing old blockmap must fall back safely.
    res.writeHead(200, { 'Content-Length': size, 'Cache-Control': 'no-store',
      'Content-Type': name.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream' });
    if (req.method === 'HEAD') return res.end();
    const body = fs.createReadStream(file);
    body.on('error', () => res.destroy());
    res.on('close', () => body.destroy());
    body.pipe(res);
  });
}
async function until(label, fn, seconds = 120) {
  const expires = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < expires) {
    try { const result = await fn(); if (result) return result; } catch (e) { last = e; }
    await wait(500);
  }
  throw new Error(label + ' timed out' + (last ? ': ' + last.message : ''));
}
async function freePort() {
  const s = net.createServer();
  await new Promise((resolve, reject) => { s.on('error', reject); s.listen(0, '127.0.0.1', resolve); });
  const port = s.address().port;
  await new Promise(resolve => s.close(resolve)); return port;
}
async function devtools(port) {
  const page = await until('app page', async () => {
    const list = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })).json();
    return list.find(t => t.type === 'page' && /index\.html/.test(t.url));
  });
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0; const pending = new Map();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) pending.get(msg.id)(msg);
  };
  ws.onclose = () => { for (const finish of pending.values()) finish({ error: { message: 'DevTools disconnected' } }); };
  const evalJS = (expression, timeout = 90000, userGesture = false) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => { pending.delete(n); reject(new Error('DevTools request timed out')); }, timeout);
    pending.set(n, msg => {
      clearTimeout(timer); pending.delete(n);
      if (msg.error || msg.result?.exceptionDetails) reject(new Error(JSON.stringify(msg.error || msg.result.exceptionDetails)));
      else resolve(msg.result?.result?.value);
    });
    try { ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture } })); }
    catch (e) { clearTimeout(timer); pending.delete(n); reject(e); }
  });
  return { evalJS, close: () => ws.close() };
}
function runExe(exe, args, timeout = 300000) {
  return execFileSync(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout, windowsHide: true, encoding: 'utf8' });
}
function installedVersion(exe) {
  // The packaged product metadata is embedded in the real executable, not fixture state.
  const version = runExe('powershell.exe', ['-NoProfile', '-Command', '(Get-Item -LiteralPath ' + quoted(exe) + ').VersionInfo.ProductVersion']).trim();
  return version.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
}
function serviceIdentity() {
  const svc = JSON.parse(runExe('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Service -Filter \"Name='TuneService'\" | Select-Object PathName, State | ConvertTo-Json -Compress"]));
  assert.equal(svc.State, 'Running');
  const answer = JSON.parse(runExe(process.execPath, [path.join(__dirname, 'pipe-call.cjs'), 'version'], 25000));
  assert.equal(answer.ok, true); assert.ok(answer.data.version);
  return { path: svc.PathName, version: String(answer.data.version) };
}
function stopInstalled(exe) {
  // Only the exact installed test executable on the disposable runner, not other processes.
  const cmd = "Get-CimInstance Win32_Process -Filter \"Name='Tune.exe'\" | Where-Object { $_.ExecutablePath -eq " +
    quoted(exe) + " } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  runExe('powershell.exe', ['-NoProfile', '-Command', cmd]);
}
function installedPids(exe) {
  const cmd = "Get-CimInstance Win32_Process -Filter \"Name='Tune.exe'\" | Where-Object { ($_.ExecutablePath -eq " +
    quoted(exe) + ") -and $_.CommandLine -notmatch \" --type=\" } | ForEach-Object { $_.ProcessId }";
  return runExe('powershell.exe', ['-NoProfile', '-Command', cmd]).trim().split(/\s+/).map(Number).filter(Boolean);
}
async function launch(exe) {
  const port = await freePort();
  const child = spawn(exe, ['--remote-debugging-port=' + port], { stdio: 'ignore' });
  child.on('error', () => {});
  const page = await devtools(port);
  await until('preload API', () => page.evalJS('!!window.tune?.appVersion'));
  return { child, ...page };
}
async function closeApp(app) {
  try { await app.evalJS('setTimeout(() => window.close(), 20); true'); } finally { app.close(); }
  await until('application exits', () => app.child.exitCode !== null || app.child.signalCode !== null);
}
async function watchUpdate(app) {
  await app.evalJS("window.__ciUpdate = []; window.tune.onAppUpdate(s => window.__ciUpdate.push(s)); true");
  assert.equal(await app.evalJS('window.tune.checkAppUpdate()'), true);
  await until('higher local version offered', () => app.evalJS("window.__ciUpdate.some(s => s.state==='available' && s.version===" + JSON.stringify(NEXT) + ")"));
}
async function main() {
  requireDisposable();
  const root = path.resolve(__dirname, '..', '..');
  const inst = path.join(process.env.LOCALAPPDATA, 'Programs', 'Tune');
  const exe = path.join(inst, 'Tune.exe');
  const data = path.join(process.env.APPDATA, 'Tune');
  const oldSetup = path.join(root, 'old-current', 'Tune-Setup-' + OLD + '.exe');
  const out = path.join(root, OUTPUT);
  const pkgFile = path.join(root, 'package.json');
  const original = fs.readFileSync(pkgFile);
  const cacheName = 'tune-ci-updater-' + crypto.randomUUID();
  const cacheDirectory = path.join(process.env.LOCALAPPDATA, cacheName);
  assert.ok(!fs.existsSync(cacheDirectory), 'old updater fixture has a unique, empty cache');
  assert.equal(sha256(oldSetup), OLD_SHA, 'published installer checksum');
  assert.ok(!fs.existsSync(out), 'isolated build output must not exist');
  const requests = [];
  const server = feedServer(out, requests);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(FEED_PORT, '127.0.0.1', resolve); });
  let installed = false, restoreCache = null;
  try {
    restoreCache = quarantineNormalCache(process.env.LOCALAPPDATA, cacheName);
    // Only this CI working tree is changed, restored byte-for-byte before installation/testing.
    try {
      fs.writeFileSync(pkgFile, JSON.stringify(rehearsalPackage(JSON.parse(original)), null, 2) + '\n');
      execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm run dist -- --publish never'], { cwd: root, timeout: 600000, stdio: 'inherit' });
    } finally { fs.writeFileSync(pkgFile, original); }
    const metadata = fs.readFileSync(path.join(out, 'latest.yml'), 'utf8');
    assert.match(metadata, new RegExp('^version: ' + NEXT.replaceAll('.', '\\.') + '\\r?$', 'm'));
    const payload = path.join(out, 'Tune-Setup-' + NEXT + '.exe');
    assert.ok(fs.statSync(payload).size > 10_000_000);
    // No production update URL is consulted: replace the installed fixture's config before launch.
    runExe(oldSetup, ['/S']); installed = true;
    assert.equal(installedVersion(exe), OLD);
    assert.equal(installedPids(exe).length, 0, 'silent installation must not launch old app before local feed is configured');
    fs.writeFileSync(path.join(inst, 'resources', 'app-update.yml'), feedConfig(cacheName));
    const oldService = await until('old service running', serviceIdentity);
    assert.equal(oldService.version, '11', 'published 1.4.2 service contract');
    const historyId = crypto.randomUUID();
    const historyFile = path.join(data, 'history.json');
    fs.mkdirSync(data, { recursive: true });
    const prior = fs.existsSync(historyFile) ? JSON.parse(fs.readFileSync(historyFile, 'utf8')) : [];
    assert.ok(Array.isArray(prior));
    fs.writeFileSync(historyFile, JSON.stringify([{ id: historyId, action: 'service', detail: { installed: true, at: 'synthetic-ci-fixture' }, at: new Date().toISOString() }, ...prior]));
    let app = await launch(exe);
    assert.equal(await app.evalJS('window.tune.appVersion()'), OLD);
    await app.evalJS("window.tune.setLanguage('he')");
    await app.evalJS("window.tune.setSound(false)");
    await watchUpdate(app);
    assert.equal(requests.some(r => r.name.endsWith('.exe')), false, 'check alone never downloads installer');
    await closeApp(app);
    assert.equal(installedVersion(exe), OLD, 'declining/defer before download leaves current version installed');
    assert.deepEqual(serviceIdentity(), oldService);
    console.log('PASS offer, defer before download, restart preserves old app/service');

    app = await launch(exe);
    assert.equal(await app.evalJS('window.tune.appVersion()'), OLD);
    const before = await app.evalJS('window.tune.getSettings()');
    assert.equal(before.lang, 'he'); assert.equal(before.sound, false);
    assert.ok((await app.evalJS('window.tune.getHistory()')).some(h => h.id === historyId));
    await watchUpdate(app);
    await app.evalJS('window.tune.downloadAppUpdate(); true');
    await until('actual local download reaches ready', () => app.evalJS("window.__ciUpdate.some(s => s.state==='ready' && s.version===" + JSON.stringify(NEXT) + ")"), 240);
    assert.ok(requests.some(r => r.name === 'Tune-Setup-' + NEXT + '.exe' && r.method === 'GET'), 'the actual candidate executable was served');
    assert.equal(installedVersion(exe), OLD, 'download alone is not an install');
    // Normal renderer IPC calls NSIS updater. A disconnect after quit is expected, not success:
    // independently verify new installed binary on disk and restart the actual new app below.
    const previousPids = installedPids(exe);
    assert.ok(previousPids.includes(app.child.pid), 'the fixture is the installed old application');
    await app.evalJS('setTimeout(() => window.tune.installAppUpdate(), 20); true');
    app.close();
    await until('NSIS update replaced app', () => installedVersion(exe) === NEXT, 240);
    await until('candidate local feed config installed', () => fs.readFileSync(path.join(inst, 'resources', 'app-update.yml'), 'utf8').includes(FEED), 30);
    await until('updater relaunches installed app', () => installedPids(exe).some(pid => !previousPids.includes(pid)), 90);
    stopInstalled(exe); await wait(1500);
    app = await launch(exe);
    assert.equal(await app.evalJS('window.tune.appVersion()'), NEXT);
    const after = await app.evalJS('window.tune.getSettings()');
    assert.equal(after.lang, 'he'); assert.equal(after.sound, false);
    assert.ok((await app.evalJS('window.tune.getHistory()')).some(h => h.id === historyId && h.detail?.at === 'synthetic-ci-fixture'));
    assert.deepEqual(serviceIdentity(), oldService, 'automatic update preserves running service path/contract');
    console.log('PASS real updater download/install, higher installed version and relaunch, settings/history/service preserved');
    const bundled = String(require('../../electron/privilege/service-version.cjs'));
    const status = await app.evalJS('window.tune.serviceStatus()');
    assert.equal(String(status.version), oldService.version);
    assert.equal(String(status.bundled), bundled);
    if (bundled !== oldService.version) {
      assert.equal(status.needsUpdate, true); assert.equal(status.notice, true);
      const later = await app.evalJS('window.tune.serviceLater()');
      assert.equal(later.needsUpdate, true); assert.equal(later.notice, false);
      await closeApp(app);
      app = await launch(exe);
      const deferred = await app.evalJS('window.tune.serviceStatus()');
      assert.equal(deferred.needsUpdate, true); assert.equal(deferred.notice, false);
      assert.deepEqual(serviceIdentity(), oldService, 'Later/restart never updates the service');
      // Explicit service update, only on this disposable runner; the normal renderer bridge
      // uses the installer, not an arbitrary privileged operation or a raw pipe request.
      const upgraded = await app.evalJS('window.tune.installService()', 240000);
      assert.equal(upgraded?.ok, true, JSON.stringify(upgraded).slice(0, 500));
      const nextService = await until('new service contract', () => {
        const current = serviceIdentity(); return current.version === bundled && current.path !== oldService.path && current;
      }, 120);
      const current = await app.evalJS('window.tune.serviceStatus()');
      assert.equal(current.current, true); assert.equal(current.needsUpdate, false);
      assert.equal(current.notice, false); assert.equal(String(current.version), nextService.version);
      assert.ok((await app.evalJS('window.tune.getHistory()')).some(h => h.id === historyId));
      console.log('PASS actual old-service reminder, Later persists through restart without upgrade, explicit update reaches current contract');
    } else {
      assert.equal(status.current, true);
      assert.equal(status.needsUpdate, false);
      assert.equal(status.notice, false);
      assert.deepEqual(serviceIdentity(), oldService, 'same service contract needs no mutation');
      console.log('PASS unchanged service contract remains current, no reminder or service mutation');
    }
    await closeApp(app);
  } finally {
    try {
      if (installed) {
        stopInstalled(exe);
        const uninstall = path.join(inst, 'Uninstall Tune.exe');
        if (fs.existsSync(uninstall)) runExe(uninstall, ['/S']);
      }
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      // Remove only the uniquely named temporary updater fixture, never a production cache.
      try { fs.rmSync(cacheDirectory, { recursive: true, force: true }); }
      finally { restoreCache?.(); }
    }
  }
}
if (require.main === module) main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
module.exports = { requireDisposable, rehearsalVersion, rehearsalPackage, feedConfig, quarantineNormalCache, feedServer, OLD, NEXT, FEED, OUTPUT, wait, until, freePort, devtools, runExe, installedVersion, serviceIdentity, stopInstalled, installedPids };
