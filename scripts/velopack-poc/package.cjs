'use strict';
// TEST ONLY: build a separate unsigned Velopack package in a disposable Windows runner.
// The existing public NSIS release and its feed remain untouched. Nothing is uploaded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { APP_ID, CHANNEL } = require('../../electron/updates/manifest.cjs');
const ROOT = path.resolve(__dirname, '..', '..');
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
function requireDisposable(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' ||
      env.TUNE_VELOPACK_POC !== '1') throw new Error('Velopack POC packaging requires an explicitly enabled disposable GitHub-hosted Windows runner');
  // Never use real signing credentials or ambient VPK options for this experiment.
  const blocked = Object.keys(env).filter(k => /^(?:CSC_LINK|CSC_KEY_PASSWORD|WIN_CSC_LINK|WIN_CSC_KEY_PASSWORD|TUNE_SIGN_COMMAND|TUNE_SIGN_TIMESTAMP_URL|VPK_)/i.test(k) && env[k]);
  if (blocked.length) throw new Error('signing/ambient Velopack options are forbidden in this POC');
}
function configForFixture(input) {
  if (!input || input.mode !== 'local-poc' || !path.isAbsolute(input.sourceDirectory || '') ||
    typeof input.publicKey !== 'string' || !input.publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('local test feed and an Ed25519 public test key are required');
  const key = crypto.createPublicKey(input.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('invalid public test key');
  return { mode: 'local-poc', sourceDirectory: path.normalize(input.sourceDirectory), publicKey: key.export({ type: 'spki', format: 'pem' }).toString() };
}
function stagePackage(source, version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error('use a stable synthetic version');
  return { name: source.name, productName: 'Tune', version, description: source.description, author: source.author,
    main: 'electron/bootstrap.cjs', private: true, dependencies: { velopack: source.dependencies.velopack } };
}
function verifyServiceBundle(dir, manifest) {
  assert.equal(String(manifest.version), String(require('../../electron/privilege/service-version.cjs')));
  const list = fs.readdirSync(dir).sort();
  const expected = Object.keys(manifest.files).sort();
  assert.deepEqual(list, expected, 'only the manifest-named service files may ship');
  for (const name of expected) {
    const file = path.join(dir, name);
    assert.ok(fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink());
    assert.equal(digest(file), manifest.files[name], 'service bytes changed after manifest: ' + name);
  }
}
function packArguments({ packageDir, output, version }) {
  return ['tool', 'run', 'vpk', 'pack', '--skip-updates', '--packId', APP_ID, '--packTitle', 'Tune',
    '--packVersion', version, '--packDir', packageDir, '--mainExe', 'Tune.exe', '--runtime', 'win-x64',
    '--channel', CHANNEL, '--aumid', APP_ID, '--icon', path.join(ROOT, 'build', 'icon.ico'),
    '--outputDir', output, '--delta', 'None', '--noPortable', '--signExclude', '(?i)(^|[\\\\/])TuneService\\.exe$'];
}
async function verifyPackaged(resources, manifest) {
  const asar = await import('@electron/asar');
  const archive = path.join(resources, 'app.asar');
  const files = asar.listPackage(archive).map(f => f.replace(/\\/g, '/'));
  for (const file of ['/electron/bootstrap.cjs', '/electron/main.cjs', '/electron/updates/poc-config.cjs',
    '/electron/privilege/service-manifest.json', '/dist/index.html', '/package.json',
    '/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node']) assert.ok(files.includes(file), file);
  const bad = files.filter(f => /^\/(licensing|tests|e2e|docs|scripts|service|\.npm-cache)(\/|$)/.test(f));
  assert.deepEqual(bad, [], 'only application assets may be packed');
  assert.deepEqual(JSON.parse(asar.extractFile(archive, path.join('electron','privilege','service-manifest.json')).toString()), manifest);
  assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked', 'node_modules', 'velopack', 'lib', 'native', 'velopack_nodeffi_win_x64_msvc.node')), 'native SDK must be unpacked');
  verifyServiceBundle(path.join(resources, 'service'), manifest);
}
async function main() {
  requireDisposable();
  const argv = process.argv.slice(2);
  if (argv.length !== 4 || argv[0] !== '--version' || argv[2] !== '--fixture-config') throw new Error('usage: npm run dist:velopack-poc -- --version 1.4.3 --fixture-config <local JSON>');
  const source = require('../../package.json'), version = argv[1], config = configForFixture(JSON.parse(fs.readFileSync(argv[3], 'utf8')));
  const stage = stagePackage(source, version);
  const runnerTemp = fs.realpathSync(process.env.RUNNER_TEMP);
  const actualSource = fs.realpathSync(config.sourceDirectory);
  const relativeSource = path.relative(runnerTemp, actualSource);
  assert.ok(relativeSource && !relativeSource.startsWith('..') && !path.isAbsolute(relativeSource), 'local feed must be inside the disposable runner temporary directory');
  config.sourceDirectory = actualSource;
  const output = path.join(ROOT, 'velopack-poc-output', version);
  assert.ok(!fs.existsSync(output), 'test output already exists; no overwrites');
  fs.mkdirSync(output, { recursive: true });
  const app = path.join(output, 'stage'), extras = path.join(output, 'extras'), service = path.join(extras, 'service');
  fs.mkdirSync(app); fs.mkdirSync(extras);
  // Restore tools via `dotnet tool restore` before running; this command only builds.
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-service.cjs')], { cwd: ROOT, stdio: 'inherit' });
  execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm run build'], { cwd: ROOT, stdio: 'inherit' });
  const manifest = require('../../electron/privilege/service-manifest.json');
  assert.ok(!manifest.signer, 'POC service must not be signed with production credentials');
  verifyServiceBundle(path.join(ROOT, 'service', 'bin'), manifest);
  fs.cpSync(path.join(ROOT, 'electron'), path.join(app, 'electron'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'dist'), path.join(app, 'dist'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'service', 'bin'), service, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(extras, 'THIRD_PARTY_NOTICES.md'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(stage, null, 2));
  fs.writeFileSync(path.join(app, 'electron', 'updates', 'poc-config.cjs'), "'use strict';\nmodule.exports = Object.freeze(" + JSON.stringify(config) + ");\n");
  // Only the exact production dependency graph, not source, caches, unrelated local files or dev tooling.
  const dependencyPaths = execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm ls --omit=dev --parseable --all'], { cwd: ROOT, encoding: 'utf8' }).trim().split(/\r?\n/).slice(1);
  for (const dependency of dependencyPaths) {
    const relative = path.relative(ROOT, dependency);
    assert.ok(relative.startsWith('node_modules' + path.sep) && !relative.includes('..'));
    const dst = path.join(app, relative);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(dependency, dst, { recursive: true, errorOnExist: true, force: false });
  }
  const { packager } = await import('@electron/packager');
  const [packageDir] = await packager({ dir: app, name: 'Tune', platform: 'win32', arch: 'x64',
    electronVersion: source.devDependencies.electron, appVersion: version, out: path.join(output, 'unpacked'),
    prune: false, asar: { unpack: '**/*.node' }, asarIntegrityDigest: true,
    icon: path.join(ROOT, 'build', 'icon.ico'), extraResource: [service, path.join(extras, 'THIRD_PARTY_NOTICES.md')],
    win32metadata: { ProductName: 'Tune', FileDescription: 'Tune', 'requested-execution-level': 'asInvoker' } });
  await verifyPackaged(path.join(packageDir, 'resources'), manifest);
  const release = path.join(output, 'feed');
  execFileSync('dotnet', packArguments({ packageDir, output: release, version }), { cwd: ROOT, stdio: 'inherit' });
  const name = fs.readdirSync(release).find(n => n.endsWith('-full.nupkg'));
  assert.ok(name, 'full update package missing');
  const unpack = path.join(output, 'verified-package');
  fs.mkdirSync(unpack);
  const { default: extract } = await import('@electron-internal/extract-zip');
  await extract(path.join(release, name), { dir: unpack });
  // Verify the final .nupkg (not merely the pre-packaging directory) retains service bytes.
  await verifyPackaged(path.join(unpack, 'lib', 'app', 'resources'), manifest);
  const setup = fs.readdirSync(release).find(n => n.endsWith('-Setup.exe'));
  assert.ok(setup, 'setup missing');
  const feed = JSON.parse(fs.readFileSync(path.join(release, 'releases.' + CHANNEL + '.json'), 'utf8'));
  const entry = feed.Assets.find(a => a.Type === 'Full' && a.Version === version && a.FileName === name);
  assert.ok(entry && entry.SHA256.toUpperCase() === digest(path.join(release, name)) && entry.Size === fs.statSync(path.join(release, name)).size);
  fs.writeFileSync(path.join(output, 'TEST-ONLY.txt'), 'UNSIGNED LOCAL EXPERIMENT. Disposable VM only. NOT a production release.\n');
  console.log('PASS final package service manifest/native module and update asset hash; local unsigned POC only.');
}
if (require.main === module) main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
module.exports = { requireDisposable, configForFixture, stagePackage, verifyServiceBundle, verifyPackaged, packArguments };
