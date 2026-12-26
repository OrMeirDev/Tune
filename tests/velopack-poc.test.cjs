'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { crc32 } = require('node:zlib');
const { APP_ID, CHANNEL, FORMAT, message, verifyManifest, matchesAsset, matchesPending, verifyPackageFile } = require('../electron/updates/manifest.cjs');
const { createUpdater } = require('../electron/updates/controller.cjs');
const { createInstalledUpdater } = require('../electron/updates/installed.cjs');
const { signAsset } = require('../scripts/velopack-poc/fixture.cjs');
const { serviceSignExclusion, runBuildStage, pruneStagedNative, requireDisposable, configForFixture, stagePackage, verifyServiceBundle, verifyPackaged, configSource, packArguments } = require('../scripts/velopack-poc/package.cjs');
const NOW = Date.now();
const keys = crypto.generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
const sha = (data, algo = 'sha256') => crypto.createHash(algo).update(data).digest('hex');
const assetOf = (data, version = '1.4.3') => ({ PackageId: APP_ID, Version: version, Type: 'Full',
  FileName: APP_ID + '-' + version + '-full.nupkg', SHA1: sha(data,'sha1').toUpperCase(),
  SHA256: sha(data).toUpperCase(), Size: data.length, NotesMarkdown: '', NotesHtml: '' });
const envelopeFor = asset => signAsset(asset, keys.privateKey, NOW);
function temp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tune-velopack-poc-')); }
function makeMock(options = {}) {
  const asset = assetOf(Buffer.from('synthetic package'));
  let envelope = envelopeFor(asset), pending = null, authenticated = true, allowed = true;
  let downloads = 0, applies = 0, quits = 0, checks = 0;
  const statuses = [];
  const manager = { getAppId: () => APP_ID, getCurrentVersion: () => '1.4.2',
    checkForUpdatesAsync: async () => { checks++; return { TargetFullRelease: asset, DeltasToTarget: [{ malicious: 'never used' }], IsDowngrade: false }; },
    getUpdatePendingRestart: () => pending,
    downloadUpdateAsync: async (info, progress) => {
      downloads++; assert.deepEqual(info.DeltasToTarget, []);
      progress(0); progress(100); pending = { ...asset, SHA1: '', SHA256: '' };
    },
    waitExitThenApplyUpdate: (info, silent, restart) => { applies++; assert.equal(info.TargetFullRelease.Version, '1.4.3'); assert.equal(silent, false); assert.equal(restart, true); },
    ...options.manager };
  const updater = createUpdater({ managerFactory: () => manager, readManifest: async () => envelope, publicKey,
    currentVersion: () => '1.4.2', verifyDownloaded: async () => authenticated, canApply: () => allowed,
    send: s => statuses.push(s), applyAfterQuit: async apply => { apply(); quits++; return true; }, now: () => NOW, ...options.deps });
  return { updater, asset, manager, statuses, setManifest: e => { envelope = e; }, setPending: p => { pending = p; },
    setValid: v => { authenticated = v; }, setAllowed: v => { allowed = v; }, counts: () => ({ downloads, applies, quits, checks }) };
}

test('release metadata is bound to app, channel, full basename, SHA256, size, valid time and pinned Ed25519 signer', () => {
  const a = assetOf(Buffer.from('ok')), e = envelopeFor(a);
  const p = verifyManifest(e, publicKey, '1.4.2', NOW);
  assert.ok(p); assert.ok(matchesAsset(a,p));
  assert.ok(matchesPending({ ...a, SHA256: '' },p));
  assert.equal(matchesAsset({ ...a, SHA256: '' },p), false);
  for (const change of [{ appId: 'other' }, { channel: 'stable' }, { size: 1 }, { sha256: '0'.repeat(64) }, { fileName: '../a-full.nupkg' }]) {
    assert.equal(verifyManifest({ ...e, payload: { ...e.payload, ...change } }, publicKey, '1.4.2', NOW), null);
    const payload = { ...e.payload, ...change };
    // Even a correctly signed wrong identity or traversal is rejected by shape rules.
    if (change.appId || change.channel || change.fileName) assert.equal(verifyManifest({ payload, signature: crypto.sign(null, message(payload), keys.privateKey).toString('base64url') }, publicKey,'1.4.2',NOW), null);
  }
  assert.equal(verifyManifest(e, publicKey,'1.4.4',NOW), null);
  assert.equal(verifyManifest(e, publicKey,'1.4.2',NOW+86400001), null);
  assert.equal(verifyManifest(e, crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),'1.4.2',NOW), null);
});

test('offer/download/apply are distinct and require explicit local consent, with full-only native parameters', async () => {
  const f = makeMock();
  assert.equal(await f.updater.install(),false);
  assert.equal(await f.updater.download(),false);
  assert.equal(await f.updater.check(),true);
  assert.deepEqual(f.statuses.at(-1),{ state:'available',version:'1.4.3' });
  assert.deepEqual(f.counts(),{ downloads:0,applies:0,quits:0,checks:1 });
  assert.equal(await f.updater.download(),true);
  assert.deepEqual(f.statuses.at(-1),{ state:'ready',version:'1.4.3' });
  assert.equal(f.counts().applies,0);
  f.setAllowed(false); assert.equal(await f.updater.install(),false);
  f.setAllowed(true); assert.equal(await f.updater.install(),true);
  assert.equal(f.counts().applies,1); assert.equal(f.counts().quits,1);
  assert.equal(await f.updater.install(),false);
});

test('missing or tampered signed metadata, changed feed, stale pending package and tamper at apply never install', async () => {
  const f = makeMock();
  f.setManifest({ payload:{}, signature:'bad' });
  await f.updater.check(); assert.equal(f.statuses.at(-1).state,'error'); assert.equal(f.counts().checks,0);
  f.setManifest(envelopeFor(f.asset)); await f.updater.check();
  f.setValid(false); assert.equal(await f.updater.download(),false); assert.equal(f.statuses.at(-1).state,'error');
  f.setValid(true); await f.updater.check(); await f.updater.download();
  f.setValid(false); assert.equal(await f.updater.install(),false);
  assert.equal(f.counts().applies,0); assert.equal(f.counts().quits,0);
  const mismatch = makeMock({ manager:{ checkForUpdatesAsync:async () => ({ TargetFullRelease:assetOf(Buffer.from('wrong')),DeltasToTarget:[],IsDowngrade:false }) } });
  await mismatch.updater.check(); assert.equal(mismatch.statuses.at(-1).state,'error');
});

test('unsigned empty feed is not an up-to-date claim; only signed current version and no native offer is none', async () => {
  const f = makeMock({manager:{checkForUpdatesAsync:async()=>null}});
  await f.updater.check(); assert.equal(f.statuses.at(-1).state,'error');
  f.setManifest(envelopeFor(assetOf(Buffer.from('current'),'1.4.2')));
  await f.updater.check(); assert.deepEqual(f.statuses.at(-1),{state:'none'});
});

test('a second check or download while the native check is pending cannot start another request', async () => {
  let resolve;
  const gate = new Promise(r=>{resolve=r;});
  const f = makeMock({manager:{ checkForUpdatesAsync:async()=>gate }});
  const first = f.updater.check();
  assert.equal(await f.updater.check(),true);
  assert.equal(await f.updater.download(),false);
  resolve({TargetFullRelease:f.asset,DeltasToTarget:[],IsDowngrade:false});
  await first; assert.equal(f.statuses.at(-1).state,'available');
});

// A tiny standards-compliant uncompressed ZIP: no external process, executable or installer.
function fixtureZip(entries) {
  const local=[], central=[]; let offset=0, length=0;
  for (const [name, value] of entries) {
    const n=Buffer.from(name), data=Buffer.from(value), crc=crc32(data);
    const l=Buffer.alloc(30); l.writeUInt32LE(0x04034b50); l.writeUInt16LE(20,4); l.writeUInt32LE(crc,14);
    l.writeUInt32LE(data.length,18); l.writeUInt32LE(data.length,22); l.writeUInt16LE(n.length,26);
    const c=Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20,4); c.writeUInt16LE(20,6);
    c.writeUInt32LE(crc,16); c.writeUInt32LE(data.length,20); c.writeUInt32LE(data.length,24); c.writeUInt16LE(n.length,28); c.writeUInt32LE(offset,42);
    local.push(l,n,data); central.push(c,n); offset+=l.length+n.length+data.length; length+=c.length+n.length;
  }
  const end=Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length,8); end.writeUInt16LE(entries.length,10); end.writeUInt32LE(length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...central,end]);
}

test('actual stable native SDK FileSource downloads a signed synthetic package; pending hashes are empty, byte verification and tamper refusal are real', async () => {
  const { UpdateManager, FileSource } = require('velopack');
  const root=temp(), feed=path.join(root,'feed'), pkg=path.join(root,'packages'), current=path.join(root,'current');
  try {
    for(const dir of [feed,pkg,current])fs.mkdirSync(dir);
    // Velopack 1.2.161 bundle.rs requires mainExe on Windows (in addition to id/version).
    // Both the installed sq.version and downloaded nuspec must be valid there. Match the
    // upstream Windows fixture metadata, without putting an executable in this test.
    const metadata = version => '<package><metadata><id>'+APP_ID+'</id><version>'+version+'</version><channel>'+CHANNEL+'</channel><title>Tune</title><authors>Tune</authors><description>fixture</description><mainExe>Tune.exe</mainExe><os>win</os><rid>win-x64</rid><machineArchitecture>x64</machineArchitecture></metadata></package>';
    const manifest=path.join(current,'sq.version'), exe=path.join(root,'Update.exe');
    fs.writeFileSync(manifest,metadata('1.4.2')); fs.writeFileSync(exe,'inert placeholder; must never run');
    const bytes=fixtureZip([[APP_ID+'.nuspec',metadata('1.4.3')],['lib/app/fixture.txt','not executable']]);
    const asset=assetOf(bytes), envelope=envelopeFor(asset);
    fs.writeFileSync(path.join(feed,asset.FileName),bytes);
    fs.writeFileSync(path.join(feed,'releases.'+CHANNEL+'.json'),JSON.stringify({Assets:[asset]}));
    const native=new UpdateManager(new FileSource(feed),{AllowVersionDowngrade:false,ExplicitChannel:CHANNEL,MaximumDeltasBeforeFallback:-1},
      {RootAppDir:root,UpdateExePath:exe,PackagesDir:pkg,ManifestPath:manifest,CurrentBinaryDir:current,IsPortable:true});
    assert.equal(native.getAppId(),APP_ID); assert.equal(native.getCurrentVersion(),'1.4.2');
    let applied=0; const statuses=[];
    const manager={getAppId:()=>native.getAppId(),getCurrentVersion:()=>native.getCurrentVersion(),
      checkForUpdatesAsync:()=>native.checkForUpdatesAsync(),downloadUpdateAsync:(...args)=>native.downloadUpdateAsync(...args),
      getUpdatePendingRestart:()=>native.getUpdatePendingRestart(),waitExitThenApplyUpdate:()=>{applied++;throw Error('native apply is forbidden in this test');}};
    const updater=createUpdater({managerFactory:()=>manager,readManifest:async()=>envelope,publicKey,currentVersion:()=> '1.4.2',now:()=>NOW,
      verifyDownloaded:p=>verifyPackageFile(pkg,p),send:s=>statuses.push(s),applyAfterQuit:()=>{throw Error('quit forbidden');}});
    await updater.check(); assert.equal(statuses.at(-1).state,'available');
    assert.equal(fs.existsSync(path.join(pkg,asset.FileName)),false);
    assert.equal(await updater.download(),true); assert.equal(statuses.at(-1).state,'ready');
    const pending=native.getUpdatePendingRestart(); assert.equal(pending.SHA256,'');
    assert.deepEqual(fs.readFileSync(path.join(pkg,asset.FileName)),bytes);
    const corrupt=Buffer.from(bytes); corrupt[corrupt.length-1]^=1;
    fs.writeFileSync(path.join(pkg,asset.FileName),corrupt);
    assert.equal(await updater.install(),false); assert.equal(applied,0);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('packaged default has no live feed; Windows POC packaging refuses real desktops and ambient signing', async () => {
  const statuses=[]; const u=createInstalledUpdater({app:{isPackaged:true},send:s=>statuses.push(s),platform:'win32'});
  assert.deepEqual(await u.check(),{ok:false,code:'updateCheckFailed'}); assert.equal(statuses.at(-1).state,'error');
  assert.equal(await u.download(),false); assert.equal(await u.install(),false);
  const fixture={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',TUNE_VELOPACK_POC:'1'};
  assert.doesNotThrow(()=>requireDisposable(fixture,'win32'));
  for (const env of [{...fixture,RUNNER_ENVIRONMENT:'self-hosted'},{...fixture,CSC_LINK:'not-used'},{...fixture,VPK_SIGN_PARAMS:'not-used'},{...fixture,TUNE_VELOPACK_POC:'0'}]) {
    assert.throws(()=>requireDisposable(env,'win32'));
  }
  assert.throws(()=>requireDisposable(fixture,'linux'));
  const cfg=configForFixture({mode:'local-poc',sourceDirectory:os.tmpdir(),publicKey});
  assert.equal(cfg.publicKey,publicKey); assert.throws(()=>configForFixture({mode:'local-poc',sourceDirectory:'https://example.test',publicKey}));
  const source=require('../package.json');
  const stage=stagePackage(source,'1.4.3'); assert.equal(stage.productName,'Tune'); assert.equal(stage.main,'electron/bootstrap.cjs');
  assert.equal(stage.version,'1.4.3'); assert.equal(stage.build,undefined); assert.equal(stage.devDependencies,undefined);
  const args=packArguments({packageDir:'/fixture/stage',output:'/fixture/out',version:'1.4.3'});
  assert.equal(args[args.indexOf('--packId')+1],APP_ID); assert.equal(args[args.indexOf('--aumid')+1],APP_ID);
  assert.equal(args[args.indexOf('--channel')+1],CHANNEL); assert.ok(!args.includes('--signExclude'),'unsigned fixture does not need a signing exclusion'); assert.ok(!args.includes('upload')&&!args.includes('publish'));
});

test('the service bundle verifier rejects mutated bytes and additional files', () => {
  const root=temp();
  try {
    const f=path.join(root,'TuneService.exe'); fs.writeFileSync(f,'synthetic bytes');
    const config={mode:'disabled'};
    const manifest={version:require('../electron/privilege/service-version.cjs'),files:{'TuneService.exe':sha(fs.readFileSync(f)).toUpperCase()}};
    assert.doesNotThrow(()=>verifyServiceBundle(root,manifest));
    fs.writeFileSync(f,'changed bytes'); assert.throws(()=>verifyServiceBundle(root,manifest),/bytes changed/);
    fs.writeFileSync(f,'synthetic bytes'); fs.writeFileSync(path.join(root,'extra.dll'),'unexpected');
    assert.throws(()=>verifyServiceBundle(root,manifest),/manifest-named/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('restart revalidates a pending package and expired metadata refuses apply even after a prior ready state', async () => {
  let clock=NOW;
  const f=makeMock({deps:{now:()=>clock}});
  f.setPending({...f.asset,SHA1:'',SHA256:''});
  await f.updater.check(); assert.deepEqual(f.statuses.at(-1),{state:'ready',version:'1.4.3'});
  assert.equal(f.counts().downloads,0);
  clock=NOW+86400001;
  assert.equal(await f.updater.install(),false); assert.equal(f.counts().applies,0);
  clock=NOW; f.setValid(false); await f.updater.check();
  assert.deepEqual(f.statuses.at(-1),{state:'available',version:'1.4.3'},'unverified pending bytes are never ready');
  assert.equal(await f.updater.install(),false); assert.equal(f.counts().quits,0);
});

test('bootstrap disables native automatic apply before main and the experimental release path fails before signing', () => {
  const root=path.resolve(__dirname,'..');
  const bootstrap=fs.readFileSync(path.join(root,'electron','bootstrap.cjs'),'utf8');
  assert.ok(bootstrap.indexOf('setAutoApplyOnStartup(false).run()')>=0);
  assert.ok(bootstrap.indexOf('setAutoApplyOnStartup(false).run()')<bootstrap.indexOf("require('./main.cjs')"));
  const release=fs.readFileSync(path.join(root,'.github','workflows','release.yml'),'utf8');
  assert.match(release,/workflow_dispatch:/);
  assert.doesNotMatch(release,/push:|tags:|gh release create|upload-artifact|contents: write/);
  assert.match(require('../package.json').scripts.dist,/velopack-release\/prepare/);
  assert.match(require('../package.json').scripts.release,/blocked-release/);
});

test('canceled Electron quit never launches the updater; retry schedules only after final will-quit', async () => {
  const { EventEmitter } = require('node:events');
  const { createQuitCoordinator } = require('../electron/updates/quit.cjs');
  const app = new EventEmitter();
  let applies=0, exits=0;
  app.quit=()=>{}; // a renderer beforeunload prevents will-quit
  app.exit=()=>{exits++;};
  const afterQuit=createQuitCoordinator(app,{timeoutMs:10});
  assert.equal(await afterQuit(()=>{applies++;}),false);
  assert.equal(applies,0); assert.equal(exits,0); assert.equal(app.listenerCount('will-quit'),0);
  app.quit=()=>app.emit('will-quit',{defaultPrevented:true,preventDefault(){}});
  assert.equal(await afterQuit(()=>{applies++;}),false);
  assert.equal(applies,0); assert.equal(exits,0);
  let held=false;
  app.quit=()=>app.emit('will-quit',{defaultPrevented:false,preventDefault(){held=true;}});
  assert.equal(await afterQuit(()=>{assert.equal(held,true);applies++;}),true);
  assert.equal(applies,1); assert.equal(exits,1); assert.equal(app.listenerCount('will-quit'),0);
});

test('canceled quit keeps update ready and releases the IPC lock; native apply is never called until final quit', async () => {
  let allowQuit=false;
  const f=makeMock({deps:{applyAfterQuit:async apply=>{if(!allowQuit)return false;apply();return true;}}});
  await f.updater.check(); await f.updater.download();
  assert.equal(await f.updater.install(),false); assert.equal(f.counts().applies,0);
  assert.equal(f.statuses.at(-1).state,'ready');
  allowQuit=true;
  assert.equal(await f.updater.install(),true); assert.equal(f.counts().applies,1);
});

test('real ASAR packaging verification reads native paths and rejects mismatched manifest or service bytes', async () => {
  const asar = await import('@electron/asar');
  const root=temp(), stage=path.join(root,'stage'), resources=path.join(root,'resources');
  try {
    const service=path.join(resources,'service');
    fs.mkdirSync(service,{recursive:true});
    const content=Buffer.from('inert service fixture');
    fs.writeFileSync(path.join(service,'TuneService.exe'),content);
    const config={mode:'disabled'};
    const manifest={version:require('../electron/privilege/service-version.cjs'),files:{'TuneService.exe':crypto.createHash('sha256').update(content).digest('hex').toUpperCase()}};
    for(const [relative,value] of [
      ['electron/bootstrap.cjs','inert'],['electron/main.cjs','inert'],
      ['electron/updates/poc-config.cjs',configSource(config)],['electron/privilege/service-manifest.json',JSON.stringify(manifest)],
      ['dist/index.html','inert'],['package.json','{}'],['node_modules/velopack/LICENSE',fs.readFileSync(path.join(__dirname,'../build/Velopack-LICENSE.txt'),'utf8').replace(/\r\n/g,'\n')],['node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node','inert'],
    ]) {
      const file=path.join(stage,...relative.split('/'));
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);
    }
    await asar.createPackageWithOptions(stage,path.join(resources,'app.asar'),{unpack:'**/*.node'});
    await verifyPackaged(resources,manifest,config);
    await assert.rejects(verifyPackaged(resources,manifest,{mode:'other'}),/staged update configuration changed/);
    const extraNative=path.join(resources,'app.asar.unpacked','node_modules','velopack','lib','native','foreign.node');
    fs.writeFileSync(extraNative,'inert');
    await assert.rejects(verifyPackaged(resources,manifest),/only Windows x64 native SDK/);
    fs.unlinkSync(extraNative);
    await assert.rejects(verifyPackaged(resources,{...manifest,version:'wrong'}));
    fs.writeFileSync(path.join(service,'TuneService.exe'),'tampered');
    await assert.rejects(verifyPackaged(resources,manifest),/service bytes changed/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});


test('staged Windows x64 SDK pruning preserves installed pinned dependency and rejects unknown files',()=>{
  const root=temp(),source=path.resolve(__dirname,'../node_modules/velopack'),stage=path.join(root,'node_modules','velopack');
  const sourceNative=path.join(source,'lib','native'),stagedNative=path.join(stage,'lib','native');
  try {
    const before=fs.readdirSync(sourceNative).sort();
    fs.cpSync(source,stage,{recursive:true});
    const retained=fs.readFileSync(path.join(sourceNative,'velopack_nodeffi_win_x64_msvc.node'));
    pruneStagedNative(root);
    assert.deepEqual(fs.readdirSync(stagedNative),['velopack_nodeffi_win_x64_msvc.node']);
    assert.deepEqual(fs.readFileSync(path.join(stagedNative,'velopack_nodeffi_win_x64_msvc.node')),retained);
    assert.ok(fs.existsSync(path.join(stage,'package.json'))&&fs.existsSync(path.join(stage,'README.md')));
    assert.equal(fs.readFileSync(path.join(stage,'LICENSE'),'utf8'),fs.readFileSync(path.join(__dirname,'../build/Velopack-LICENSE.txt'),'utf8').replace(/\r\n/g,'\n'));
    assert.ok(!fs.existsSync(path.join(source,'LICENSE')));
    assert.deepEqual(fs.readdirSync(sourceNative).sort(),before);
    assert.throws(()=>pruneStagedNative(root),/unexpected pinned SDK native contents/);
    fs.writeFileSync(path.join(stagedNative,'unexpected.node'),'inert');
    assert.throws(()=>pruneStagedNative(root),/unexpected pinned SDK native contents/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});


test('external build stages have a bounded kill timeout; timeout fails without retry and normal failures remain failures',()=>{
  let calls=0;
  assert.throws(()=>runBuildStage('native packaging','fixture',[],(_exe,_args,options)=>{
    calls++;assert.equal(options.timeout,300000);assert.equal(options.killSignal,'SIGKILL');
    throw Object.assign(Error('timed out'),{code:'ETIMEDOUT'});
  }),/native packaging exceeded 300 seconds; build stopped, no retry or publication/);
  assert.equal(calls,1);
  const failure=Object.assign(Error('fixture nonzero'),{status:1});
  assert.throws(()=>runBuildStage('native packaging','fixture',[],()=>{throw failure;}),e=>e===failure);
  assert.equal(runBuildStage('native packaging','fixture',[],()=>42),42);
});

test('real inert child process timeout fails closed (no native build or system changes)',()=>{
  assert.throws(()=>runBuildStage('synthetic hung process',process.execPath,['-e','setInterval(()=>{},1000)'],undefined,100),/synthetic hung process exceeded 1 seconds/);
});


test('second signing excludes only exact manifest-named service PE paths, retains SDK and unrelated signing',()=>{
  const manifest={files:{'TuneService.exe':'x','BlackSharp.Core.dll':'x','ops.ps1':'x'}};
  const regex=new RegExp(serviceSignExclusion(manifest).replace(/^\(\?i\)/,''),'i');
  for(const file of ['C:\\temporary\\resources\\service\\TuneService.exe','C:/temporary/resources/service/BlackSharp.Core.dll'])assert.match(file,regex);
  for(const file of ['C:/temporary/TuneService.exe','C:/temporary/resources/service/other.dll','C:/temporary/resources/service/ops.ps1','C:/temporary/resources/service/inner/BlackSharp.Core.dll','C:/temporary/resources/service/BlackSharpXCore.dll','C:/temporary/resources/app.asar.unpacked/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node','C:/temporary/resources/service2/BlackSharp.Core.dll'])assert.doesNotMatch(file,regex);
  assert.throws(()=>serviceSignExclusion({files:{'../foreign.dll':'x','TuneService.exe':'x'}}));
  // VPK 1.2.161 uses .NET Regex.IsMatch(fullPath), so exercise the same actual regex
  // engine on Windows in addition to the portable equivalent above.
  if(process.platform==='win32'){
    const cases=[['C:\\temp\\resources\\service\\TuneService.exe',true],['C:/temp/resources/service/BlackSharp.Core.dll',true],['C:/temp/resources/service/other.dll',false],['C:/temp/TuneService.exe',false],['C:/temp/resources/app.asar.unpacked/node_modules/velopack/lib/native/velopack_nodeffi_win_x64_msvc.node',false]];
    const encoded=Buffer.from(JSON.stringify({regex:serviceSignExclusion(manifest),cases})).toString('base64');
    const cmd="$ErrorActionPreference='Stop'; $x=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+encoded+"'))|ConvertFrom-Json; foreach($case in $x.cases){if([Text.RegularExpressions.Regex]::IsMatch([string]$case[0],$x.regex) -ne [bool]$case[1]){throw 'VPK regex selection mismatch'}}; 'PASS exact .NET regex'";
    assert.match(require('node:child_process').execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',cmd],{encoding:'utf8',timeout:15000}),/PASS exact .NET regex/);
  }
});

test('manifest verification refuses a modified original service vendor DLL after signing',()=>{
  const root=temp();
  try{
    fs.writeFileSync(path.join(root,'TuneService.exe'),'synthetic signed service');
    const vendor=path.join(root,'BlackSharp.Core.dll');fs.writeFileSync(vendor,'pinned original bytes');
    const m={version:require('../electron/privilege/service-version.cjs'),files:Object.fromEntries(fs.readdirSync(root).map(name=>[name,sha(fs.readFileSync(path.join(root,name))).toUpperCase()]))};
    verifyServiceBundle(root,m);
    fs.appendFileSync(vendor,'synthetic second signature');
    assert.throws(()=>verifyServiceBundle(root,m),/service bytes changed after manifest: BlackSharp.Core.dll/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
