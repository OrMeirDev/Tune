'use strict';
// TEST ONLY: build a separate unsigned Velopack package in a disposable Windows runner.
// The existing public NSIS release and its feed remain untouched. Nothing is uploaded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { APP_ID, CHANNEL, PRODUCTION_CHANNEL } = require('../../electron/updates/manifest.cjs');
const { productionConfig } = require('../../electron/updates/production-source.cjs');
const { requireProductionPreparation, requireSignedFixture, fixtureSignParams, signParams, assertSignatureResult, signProductionAsset } = require('./production.cjs');
const ROOT = path.resolve(__dirname, '..', '..');
const NATIVE_PATH = ['node_modules','velopack','lib','native'];
const LICENSE_PATH = ['node_modules','velopack','LICENSE'];
const sdkLicense = () => fs.readFileSync(path.join(ROOT,'build','Velopack-LICENSE.txt'),'utf8').replace(/\r\n/g,'\n');
const WIN_NATIVE = 'velopack_nodeffi_win_x64_msvc.node';
const OTHER_NATIVE = ['velopack_nodeffi_linux_arm64_gnu.node','velopack_nodeffi_linux_x64_gnu.node','velopack_nodeffi_osx.node','velopack_nodeffi_win_arm64_msvc.node','velopack_nodeffi_win_x86_msvc.node'];
function verifyNativeFolder(dir) {
  assert.deepEqual(fs.readdirSync(dir).sort(), [WIN_NATIVE], 'only Windows x64 native SDK may ship');
  const stat=fs.lstatSync(path.join(dir,WIN_NATIVE));
  assert.ok(stat.isFile()&&!stat.isSymbolicLink(),'native SDK must be a regular file');
}
function pruneStagedNative(app) {
  const dir=path.join(app,...NATIVE_PATH);
  assert.deepEqual(fs.readdirSync(dir).sort(), [WIN_NATIVE,...OTHER_NATIVE].sort(), 'unexpected pinned SDK native contents');
  for(const name of OTHER_NATIVE) {
    const file=path.join(dir,name),stat=fs.lstatSync(file);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink(),'foreign SDK must be a regular file');
    fs.unlinkSync(file);
  }
  verifyNativeFolder(dir);
  // The pinned npm tarball omits its MIT license; ship the exact upstream notice.
  fs.writeFileSync(path.join(app,...LICENSE_PATH),sdkLicense(),{flag:'wx'});
}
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
// Upstream pinned VPK matches against full file paths. Only the known service manifest's
// PE files are already frozen (TuneService signed, vendor DLLs checksum-pinned). Never
// exclude arbitrary DLLs, similarly named files outside resources/service, or native SDK.
function serviceSignExclusion(manifest){
  const names=Object.keys(manifest?.files||{}).filter(name=>/\.(exe|dll)$/i.test(name));
  assert.ok(names.includes('TuneService.exe')&&names.every(name=>/^[A-Za-z0-9_.-]+\.(exe|dll)$/i.test(name)),'verified service PE names required');
  return '(?i)(^|[\\\\/])resources[\\\\/]service[\\\\/](?:'+names.sort().map(name=>name.replace(/\./g,'\\.')).join('|')+')$';
}
function packArguments({ packageDir, output, version, channel = CHANNEL, thumbprint = null, signedFixture = false, manifest }) {
  assert.ok(channel === CHANNEL && (!thumbprint && !signedFixture || thumbprint && signedFixture) || channel === PRODUCTION_CHANNEL && thumbprint && !signedFixture, 'channel/signing mismatch');
  const args = ['tool', 'run', 'vpk', 'pack', '--skip-updates', '--packId', APP_ID, '--packTitle', 'Tune',
    '--packVersion', version, '--packDir', packageDir, '--mainExe', 'Tune.exe', '--runtime', 'win-x64',
    '--channel', channel, '--aumid', APP_ID, '--icon', path.join(ROOT, 'build', 'icon.ico'),
    '--outputDir', output, '--delta', 'None', '--noPortable'];
  if (thumbprint) args.push('--signExclude', serviceSignExclusion(manifest));
  if (thumbprint) args.push('--signParams', signedFixture ? fixtureSignParams(thumbprint) : signParams(thumbprint));
  return args;
}
// Bound the native external packaging stages; a hung tool is a failed build, never a partial
// success or a silently retried run. Hosted runner disposal cleans up any abandoned children.
const BUILD_TIMEOUT_MS=5*60*1000;
function runBuildStage(label,exe,args,execute=execFileSync,timeout=BUILD_TIMEOUT_MS){
  try{return execute(exe,args,{cwd:ROOT,stdio:'inherit',timeout,killSignal:'SIGKILL'});}
  catch(e){if(e.code==='ETIMEDOUT')throw new Error(label+' exceeded '+Math.ceil(timeout/1000)+' seconds; build stopped, no retry or publication',{cause:e});throw e;}
}
function configSource(config) { return "'use strict';\nmodule.exports = Object.freeze(" + JSON.stringify(config) + ");\n"; }
async function verifyPackaged(resources, manifest, config = null) {
  const asar = await import('@electron/asar');
  const archive = path.join(resources, 'app.asar');
  const files = asar.listPackage(archive).map(f => f.replace(/\\/g, '/'));
  for (const file of ['/electron/bootstrap.cjs', '/electron/main.cjs', '/electron/updates/poc-config.cjs',
    '/electron/privilege/service-manifest.json', '/dist/index.html', '/package.json',
    '/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node']) assert.ok(files.includes(file), file);
  const bad = files.filter(f => /^\/(licensing|tests|e2e|docs|scripts|service|\.npm-cache)(\/|$)/.test(f));
  assert.deepEqual(bad, [], 'only application assets may be packed');
  assert.deepEqual(JSON.parse(asar.extractFile(archive, path.join('electron','privilege','service-manifest.json')).toString()), manifest);
  if (config) assert.equal(asar.extractFile(archive,path.join('electron','updates','poc-config.cjs')).toString(),configSource(config),'staged update configuration changed');
  const nativePrefix='/'+NATIVE_PATH.join('/')+'/';
  assert.deepEqual(files.filter(f=>f.startsWith(nativePrefix)),[nativePrefix+WIN_NATIVE],'ASAR contains only Windows x64 native SDK');
  verifyNativeFolder(path.join(resources,'app.asar.unpacked',...NATIVE_PATH));
  assert.equal(asar.extractFile(archive,path.join(...LICENSE_PATH)).toString(),sdkLicense(),'exact Velopack license must ship');
  verifyServiceBundle(path.join(resources, 'service'), manifest);
}
// Windows PowerShell 5.1 must load modules from its own $PSHOME, not inherited pwsh
// PSModulePath. Use the same trusted module isolation as build-service.cjs. Missing or
// invalid signature evidence must terminate before any release metadata is created.
function readAuthenticodeSignature(file,execute=execFileSync){
  const quoted="'"+file.replace(/'/g,"''")+"'";
  const command="$ErrorActionPreference='Stop'; $env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules'); Import-Module Microsoft.PowerShell.Security -ErrorAction Stop; " +
    '$s=Get-AuthenticodeSignature -LiteralPath '+quoted+' -ErrorAction Stop; '+
    "if ($null -eq $s -or $null -eq $s.SignerCertificate) { throw 'Missing Authenticode signer evidence' }; "+
    '@{Status=[string]$s.Status;Thumbprint=$s.SignerCertificate.Thumbprint;Timestamped=($null -ne $s.TimeStamperCertificate);SelfSigned=($s.SignerCertificate.Subject -eq $s.SignerCertificate.Issuer);ExpiresUtc=[long]([DateTimeOffset]$s.SignerCertificate.NotAfter).ToUnixTimeMilliseconds()} | ConvertTo-Json -Compress';
  const raw=execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{encoding:'utf8',timeout:30000});
  const signature=JSON.parse(raw);
  assert.ok(signature&&typeof signature.Status==='string'&&/^[0-9A-Fa-f]{40}$/.test(signature.Thumbprint)&&typeof signature.Timestamped==='boolean'&&typeof signature.SelfSigned==='boolean'&&Number.isFinite(signature.ExpiresUtc),'incomplete Authenticode signer evidence');
  return signature;
}
async function main(argv = process.argv.slice(2)) {
  if (argv.length !== 4 || argv[0] !== '--version' || !['--fixture-config','--signed-fixture-config','--production-config'].includes(argv[2]))
    throw Error('usage: --version <version> --fixture-config|--production-config <runner JSON>');
  const production = argv[2] === '--production-config';
  const signedFixture = argv[2] === '--signed-fixture-config';
  const thumbprint = production ? requireProductionPreparation() : signedFixture ? requireSignedFixture() : (requireDisposable(), null);
  const channel = production ? PRODUCTION_CHANNEL : CHANNEL;
  const source = require('../../package.json'), version = argv[1];
  if (production && (version !== source.version || !require('../../electron/updates/manifest.cjs').isNewer(version,'1.4.2'))) throw Error('production preparation requires reviewed version above published NSIS 1.4.2');
  const config = (production ? productionConfig : configForFixture)(JSON.parse(fs.readFileSync(argv[3], 'utf8')));
  const stage = stagePackage(source, version);
  const runnerTemp = fs.realpathSync(process.env.RUNNER_TEMP);
  const inRunnerTemp = file => {
    const resolved = fs.realpathSync(file), relative = path.relative(runnerTemp, resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'input must be within runner temp');
    return resolved;
  };
  let keyPath = null;
  if (production) { inRunnerTemp(argv[3]); inRunnerTemp(process.env.CSC_LINK); keyPath = inRunnerTemp(process.env.TUNE_RELEASE_METADATA_KEY_FILE); }
  else config.sourceDirectory = inRunnerTemp(config.sourceDirectory);
  if (signedFixture) {
    inRunnerTemp(process.env.CSC_LINK);
    const raw = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$c=New-Object Security.Cryptography.X509Certificates.X509Certificate2($env:CSC_LINK,$env:CSC_KEY_PASSWORD); @{Subject=$c.Subject;Issuer=$c.Issuer;Thumbprint=$c.Thumbprint;HasPrivateKey=$c.HasPrivateKey} | ConvertTo-Json -Compress"],{encoding:'utf8'});
    const c=JSON.parse(raw);
    assert.equal(c.Subject,'CN=Tune CI throwaway signing');assert.equal(c.Issuer,c.Subject);
    assert.equal(c.Thumbprint,thumbprint);assert.equal(c.HasPrivateKey,true);
  }
  const output = path.join(ROOT, production ? 'velopack-prepared-output' : 'velopack-poc-output', version);
  assert.ok(!fs.existsSync(output), 'test output already exists; no overwrites');
  fs.mkdirSync(output, { recursive: true });
  const app = path.join(output, 'stage'), extras = path.join(output, 'extras'), service = path.join(extras, 'service');
  fs.mkdirSync(app); fs.mkdirSync(extras);
  // Restore tools via `dotnet tool restore` before running; this command only builds.
  runBuildStage('service compilation',process.execPath,[path.join(ROOT,'scripts','build-service.cjs')]);
  runBuildStage('renderer build','cmd.exe',['/d','/s','/c','npm run build']);
  const manifest = require('../../electron/privilege/service-manifest.json');
  if (production || signedFixture) assert.equal(manifest.signer?.toUpperCase(), thumbprint, 'service signer must match preparation signer');
  else assert.ok(!manifest.signer, 'POC service must not be signed with production credentials');
  verifyServiceBundle(path.join(ROOT, 'service', 'bin'), manifest);
  fs.cpSync(path.join(ROOT, 'electron'), path.join(app, 'electron'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'dist'), path.join(app, 'dist'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'service', 'bin'), service, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(extras, 'THIRD_PARTY_NOTICES.md'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(stage, null, 2));
  fs.writeFileSync(path.join(app, 'electron', 'updates', 'poc-config.cjs'), configSource(config));
  // Only the exact production dependency graph, not source, caches, unrelated local files or dev tooling.
  const dependencyPaths = execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm ls --omit=dev --parseable --all'], { cwd: ROOT, encoding: 'utf8' }).trim().split(/\r?\n/).slice(1);
  for (const dependency of dependencyPaths) {
    const relative = path.relative(ROOT, dependency);
    assert.ok(relative.startsWith('node_modules' + path.sep) && !relative.includes('..'));
    const dst = path.join(app, relative);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(dependency, dst, { recursive: true, errorOnExist: true, force: false });
  }
  // Windows x64 signing must never receive unused ELF, Mach-O or other-architecture SDK modules.
  // Prune the staged copy only, not the npm install or dependency lock. Package metadata/README
  // and the project third-party notices are retained. Fail closed on unexpected SDK layout.
  pruneStagedNative(app);
  const { packager } = await import('@electron/packager');
  const [packageDir] = await packager({ dir: app, name: 'Tune', platform: 'win32', arch: 'x64',
    electronVersion: source.devDependencies.electron, appVersion: version, out: path.join(output, 'unpacked'),
    prune: false, asar: { unpack: '**/*.node' }, asarIntegrityDigest: true,
    icon: path.join(ROOT, 'build', 'icon.ico'), extraResource: [service, path.join(extras, 'THIRD_PARTY_NOTICES.md')],
    win32metadata: { ProductName: 'Tune', FileDescription: 'Tune', 'requested-execution-level': 'asInvoker' } });
  await verifyPackaged(path.join(packageDir, 'resources'), manifest, config);
  const release = path.join(output, 'feed');
  runBuildStage('Velopack native packaging','dotnet',packArguments({packageDir,output:release,version,channel,thumbprint,signedFixture,manifest}));
  const name = fs.readdirSync(release).find(n => n.endsWith('-full.nupkg'));
  assert.ok(name, 'full update package missing');
  const unpack = path.join(output, 'verified-package');
  fs.mkdirSync(unpack);
  const { default: extract } = await import('@electron-internal/extract-zip');
  await extract(path.join(release, name), { dir: unpack });
  // Verify the final .nupkg (not merely the pre-packaging directory) retains service bytes.
  await verifyPackaged(path.join(unpack, 'lib', 'app', 'resources'), manifest, config);
  const setup = fs.readdirSync(release).find(n => n.endsWith('-Setup.exe'));
  assert.ok(setup, 'setup missing');
  const feed = JSON.parse(fs.readFileSync(path.join(release, 'releases.' + channel + '.json'), 'utf8'));
  const entry = feed.Assets.find(a => a.Type === 'Full' && a.Version === version && a.FileName === name);
  assert.ok(entry && entry.SHA256.toUpperCase() === digest(path.join(release, name)) && entry.Size === fs.statSync(path.join(release, name)).size);
  if (production || signedFixture) {
    // Verify the actual final package and standalone installer, not a pre-packaging copy.
    for (const file of [path.join(release,setup), path.join(unpack,'lib','app','Tune.exe'),
      path.join(unpack,'lib','app','resources','service','TuneService.exe'),
      path.join(unpack,'lib','app','resources','app.asar.unpacked',...NATIVE_PATH,WIN_NATIVE)]) {
      const signature=readAuthenticodeSignature(file);
      if (production) assertSignatureResult(signature,thumbprint);
      else { assert.equal(signature.Status,'Valid');assert.equal(signature.Thumbprint,thumbprint);assert.equal(signature.SelfSigned,true); }
    }
  }
  if (production) {
    const envelope = signProductionAsset(entry, fs.readFileSync(keyPath), config.publicKey);
    fs.writeFileSync(path.join(release,'tune-release.json'),JSON.stringify(envelope),{flag:'wx'});
    fs.writeFileSync(path.join(output,'PREPARED-NOT-PUBLISHED.txt'),'Signed preparation only. Native recovery, real signing and owner release approval remain required.\n',{flag:'wx'});
    console.log('PASS signed local release preparation. NOT uploaded or published.');
  } else {
    fs.writeFileSync(path.join(output, 'TEST-ONLY.txt'), (signedFixture ? 'THROWAWAY-SIGNED ' : 'UNSIGNED ') + 'LOCAL EXPERIMENT. Disposable VM only. NOT a production release.\n');
    console.log('PASS final package service manifest/native module and update asset hash; local POC only.');
  }
}
if (require.main === module) main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
module.exports = { readAuthenticodeSignature, serviceSignExclusion, runBuildStage, pruneStagedNative, requireDisposable, configForFixture, stagePackage, verifyServiceBundle, verifyPackaged, configSource, packArguments, main };
