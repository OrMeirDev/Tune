'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { APP_ID, CHANNEL, PRODUCTION_CHANNEL, verifyManifest } = require('../electron/updates/manifest.cjs');
const { REPO, MANIFEST_URL, productionConfig, readProductionManifest } = require('../electron/updates/production-source.cjs');
const { requireProductionPreparation, requireSignedFixture, signParams, assertSignatureResult, signProductionAsset } = require('../scripts/velopack-poc/production.cjs');
const { readAuthenticodeSignature, packArguments } = require('../scripts/velopack-poc/package.cjs');
const { createUpdater } = require('../electron/updates/controller.cjs');
const keys = crypto.generateKeyPairSync('ed25519'), pub = keys.publicKey.export({ type:'spki',format:'pem' }).toString(),
  priv = keys.privateKey.export({ type:'pkcs8',format:'pem' });
const asset = { PackageId:APP_ID,Type:'Full',Version:'1.4.3',FileName:'Tune-1.4.3-full.nupkg',Size:100,SHA256:'a'.repeat(64) };
const now = Date.now(), signer = 'A'.repeat(40);
test('production configuration only accepts canonical public key and no caller source or token', () => {
  assert.deepEqual(productionConfig({mode:'production',publicKey:pub}),{mode:'production',publicKey:pub});
  for (const input of [{mode:'local-poc',publicKey:pub},{mode:'production',publicKey:priv.toString()},{mode:'production',publicKey:pub,sourceDirectory:'elsewhere'},{mode:'production',publicKey:pub,url:'https://example.invalid'}]) assert.throws(()=>productionConfig(input));
  assert.equal(REPO,'https://github.com/OrMeirDev/Tune');
});
test('production release transport permits only bounded HTTPS GitHub asset redirects and rejects invalid bodies',async()=>{
  const calls=[];
  const body={hello:'signed envelope will be independently validated'};
  const fetch=async(url,options)=>{calls.push(url);assert.equal(options.redirect,'manual');assert.equal(options.credentials,'omit');assert.ok(options.signal);
    if(calls.length===1)return new Response(null,{status:302,headers:{Location:REPO+'/releases/download/v1.4.3/tune-release.json'}});
    if(calls.length===2)return new Response(null,{status:302,headers:{Location:'https://release-assets.githubusercontent.com/fixture'}});
    return new Response(JSON.stringify(body));};
  assert.deepEqual(await readProductionManifest(fetch),body);assert.equal(calls[0],MANIFEST_URL);assert.equal(calls.length,3);
  for (const target of ['http://github.com/OrMeirDev/Tune/releases/download/x','https://github.com/Other/Repo/releases/download/x','https://example.invalid/a','https://release-assets.githubusercontent.com:444/a','https://user@release-assets.githubusercontent.com/a']) {
    let n=0;await assert.rejects(readProductionManifest(async()=>{n++;return new Response(null,{status:302,headers:{Location:target}})}),/untrusted/);assert.equal(n,1);
  }
  await assert.rejects(readProductionManifest(async()=>new Response('x'.repeat(16385))),/too large/);
  await assert.rejects(readProductionManifest(async()=>new Response('{}',{headers:{'content-length':'999999'}})),/too large/);
  await assert.rejects(readProductionManifest(async()=>new Response(null,{status:404})),/unavailable/);
});
test('production manifest authorizes exact stable assets and never local channel, wrong key, stale or downgrade',()=>{
  const env=signProductionAsset(asset,priv,pub,now);
  assert.equal(env.payload.channel,PRODUCTION_CHANNEL);
  assert.ok(verifyManifest(env,pub,'1.4.2',now,PRODUCTION_CHANNEL));
  assert.equal(verifyManifest(env,pub,'1.4.2',now,CHANNEL),null);
  assert.equal(verifyManifest(env,pub,'1.4.4',now,PRODUCTION_CHANNEL),null);
  assert.equal(verifyManifest(env,pub,'1.4.2',now+7*86400000,PRODUCTION_CHANNEL),null);
  const bad={...env,payload:{...env.payload,sha256:'b'.repeat(64)}};
  assert.equal(verifyManifest(bad,pub,'1.4.2',now,PRODUCTION_CHANNEL),null);
  assert.throws(()=>signProductionAsset(asset,crypto.generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}),pub,now),/does not match/);
  assert.throws(()=>signProductionAsset({...asset,Type:'Delta'},priv,pub,now),/invalid production/);
});
test('same controller refuses unsigned or mismatched stable feed; explicit download then quit remain required',async()=>{
  let envelope=signProductionAsset(asset,priv,pub,now), pending=null, downloads=0,applies=0;
  const statuses=[];
  const updater=createUpdater({channel:PRODUCTION_CHANNEL,managerFactory:()=>({getAppId:()=>APP_ID,getCurrentVersion:()=> '1.4.2',
    checkForUpdatesAsync:async()=>({TargetFullRelease:asset,DeltasToTarget:[],IsDowngrade:false}),downloadUpdateAsync:async()=>{downloads++;pending=asset},
    getUpdatePendingRestart:()=>pending,waitExitThenApplyUpdate:()=>{applies++}}),readManifest:async()=>envelope,
    verifyDownloaded:async()=>true,publicKey:pub,currentVersion:()=> '1.4.2',now:()=>now,send:s=>statuses.push(s),applyAfterQuit:async f=>{f();return true}});
  assert.equal(await updater.install(),false);assert.equal(await updater.check(),true); assert.equal(statuses.at(-1).state,'available');
  assert.equal(downloads,0);assert.equal(await updater.download(),true);assert.equal(applies,0);
  envelope={...envelope,signature:'a'.repeat(86)};assert.equal(await updater.install(),false);assert.equal(applies,0);
});
test('signed preparation refuses real PC, ambient signing, unverified certificates or unmatched packaging channel',()=>{
  const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',TUNE_VELOPACK_RELEASE_PREPARE:'1',TUNE_CI_SIGNER:signer,CSC_LINK:'fixture',CSC_KEY_PASSWORD:'synthetic',TUNE_RELEASE_METADATA_KEY_FILE:'fixture',TUNE_SIGN_TIMESTAMP_URL:'http://timestamp.digicert.com'};
  assert.equal(requireProductionPreparation(env,'win32'),signer);
  for (const patch of [{RUNNER_ENVIRONMENT:'self-hosted'},{TUNE_VELOPACK_POC:'1'},{VPK_SIGN_PARAMS:'ambient'},{TUNE_SIGN_COMMAND:'other'},{CSC_LINK:''},{TUNE_CI_SIGNER:'invalid'}]) assert.throws(()=>requireProductionPreparation({...env,...patch},'win32'));
  assert.throws(()=>requireProductionPreparation(env,'linux'));
  assert.match(signParams(signer),/\/sha1 A{40} \/fd SHA256/);
  const valid={Status:'Valid',Thumbprint:signer,Timestamped:true,SelfSigned:false,ExpiresUtc:now+86400000};
  assert.doesNotThrow(()=>assertSignatureResult(valid,signer));
  for(const patch of [{Status:'NotSigned'},{Thumbprint:'B'.repeat(40)},{Timestamped:false},{SelfSigned:true},{ExpiresUtc:now-1}])assert.throws(()=>assertSignatureResult({...valid,...patch},signer));
  assert.throws(()=>packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:PRODUCTION_CHANNEL}));
  assert.throws(()=>packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:CHANNEL,thumbprint:signer}));
  const args=packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:PRODUCTION_CHANNEL,thumbprint:signer,manifest:{files:{'TuneService.exe':'fixture','BlackSharp.Core.dll':'fixture'}}});
  assert.equal(args[args.indexOf('--channel')+1],PRODUCTION_CHANNEL);assert.equal(args[args.indexOf('--signParams')+1],signParams(signer));assert.match(args[args.indexOf('--signExclude')+1],/TuneService/);
  assert.equal(args[args.indexOf('--delta')+1],'None');
});


test('ordinary CI retains native security and old cutover gates; dist cannot publish',()=>{
  const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const root=path.join(__dirname,'..'), ci=fs.readFileSync(path.join(root,'.github/workflows/ci.yml'),'utf8'), release=fs.readFileSync(path.join(root,'.github/workflows/release.yml'),'utf8');
  for(const required of ['--signed-fixture-config','packaged-check.cjs --velopack','dpapi-users-check.ps1','service-deadlines-check.ps1','service-journal-check.cjs','service-containment-check.ps1','admin-session-check.cjs','installer-check.ps1 -Velopack','nsis-cutover.cjs','acceptance.cjs','npm audit --audit-level=moderate'])assert.ok(ci.includes(required),required);
  assert.doesNotMatch(ci,/continue-on-error|npm run dist -- --publish/);
  assert.match(ci,/branches: \[main, 'claude\/\*\*', 'experiment\/velopack-qa-integrated-20261226'\]/);
  assert.match(release,/workflow_dispatch:/);assert.doesNotMatch(release,/push:|gh release create|upload-artifact|contents: write/);
  assert.match(release,/release-gate\.cjs/);assert.match(release,/environment: tune-production-signing/);
  const r=spawnSync(process.execPath,[path.join(root,'scripts/velopack-release/prepare.cjs')],{encoding:'utf8'});
  assert.notEqual(r.status,0);assert.match(r.stderr,/Usage:/);
  const blocked=spawnSync(process.execPath,[path.join(root,'scripts/velopack-poc/blocked-release.cjs')],{encoding:'utf8'});
  assert.notEqual(blocked.status,0);assert.match(blocked.stderr,/Publication held/);
});

test('metadata refresh reauthorizes only exact prior signed bytes, no package rebuild', async t=>{
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const {renew,requireRefreshRunner}=require('../scripts/velopack-release/refresh-metadata.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tune-refresh-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes=Buffer.from('inert full fixture'); const a={...asset,Size:bytes.length,SHA256:crypto.createHash('sha256').update(bytes).digest('hex')};
  fs.writeFileSync(path.join(dir,a.FileName),bytes);
  const stale=signProductionAsset(a,priv,pub,now-8*86400000);
  assert.equal(verifyManifest(stale,pub,'1.4.2',now,PRODUCTION_CHANNEL),null);
  const renewed=await renew({prior:stale,publicKey:pub,privateKey:priv,packageDir:dir,now});
  assert.ok(verifyManifest(renewed,pub,'1.4.2',now,PRODUCTION_CHANNEL));
  assert.equal(renewed.payload.sha256,stale.payload.sha256);assert.equal(renewed.payload.version,stale.payload.version);
  fs.writeFileSync(path.join(dir,a.FileName),Buffer.from('tampered payload'));
  await assert.rejects(renew({prior:stale,publicKey:pub,privateKey:priv,packageDir:dir,now}),/invalid/);
  assert.throws(()=>requireRefreshRunner({},'win32'));
});

test('signed test fixture permits only a hosted throwaway signing mode and keeps test channel',()=>{
  const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',TUNE_VELOPACK_POC:'1',TUNE_VELOPACK_SIGNED_FIXTURE:'1',TUNE_CI_SIGNER:signer,CSC_LINK:'fixture',CSC_KEY_PASSWORD:'synthetic'};
  assert.equal(requireSignedFixture(env,'win32'),signer);
  for(const patch of [{TUNE_VELOPACK_RELEASE_PREPARE:'1'},{TUNE_RELEASE_METADATA_KEY_FILE:'other'},{VPK_SIGN_PARAMS:'ambient'},{RUNNER_ENVIRONMENT:'self-hosted'}])assert.throws(()=>requireSignedFixture({...env,...patch},'win32'));
  const args=packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:CHANNEL,thumbprint:signer,signedFixture:true,manifest:{files:{'TuneService.exe':'fixture','BlackSharp.Core.dll':'fixture'}}});
  assert.equal(args[args.indexOf('--channel')+1],CHANNEL);assert.match(args[args.indexOf('--signParams')+1],/\/sha1 A{40} \/fd SHA256/);
  assert.throws(()=>packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:PRODUCTION_CHANNEL,thumbprint:signer,signedFixture:true}));
});


test('day-eight expired production metadata refuses current, older and pending clients; exact byte renewal restores all three',async t=>{
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const {renew}=require('../scripts/velopack-release/refresh-metadata.cjs');
  const {verifyPackageFile}=require('../electron/updates/manifest.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tune-day8-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes=Buffer.from('inert signed full package fixture');
  const a={...asset,Size:bytes.length,SHA256:crypto.createHash('sha256').update(bytes).digest('hex')};
  fs.writeFileSync(path.join(dir,a.FileName),bytes);
  let clock=now,envelope=signProductionAsset(a,priv,pub,clock);
  const original=envelope;
  function client(version,pending=null){
    const statuses=[];let applies=0,downloads=0;
    const updater=createUpdater({channel:PRODUCTION_CHANNEL,managerFactory:()=>({getAppId:()=>APP_ID,getCurrentVersion:()=>version,
      checkForUpdatesAsync:async()=>version===a.Version?null:{TargetFullRelease:a,DeltasToTarget:[],IsDowngrade:false},
      downloadUpdateAsync:async()=>{downloads++;pending=a;},getUpdatePendingRestart:()=>pending,waitExitThenApplyUpdate:()=>{applies++;}}),
      readManifest:async()=>envelope,verifyDownloaded:p=>verifyPackageFile(dir,p),publicKey:pub,currentVersion:()=>version,now:()=>clock,send:s=>statuses.push(s),applyAfterQuit:async f=>{f();return true;}});
    return {updater,status:()=>statuses.at(-1).state,applies:()=>applies,downloads:()=>downloads};
  }
  const current=client(a.Version),older=client('1.4.2'),ready=client('1.4.2',a);
  for(const [c,status] of [[current,'none'],[older,'available'],[ready,'ready']]){assert.equal(await c.updater.check(),true);assert.equal(c.status(),status);}
  clock+=8*86400000;
  assert.equal(await ready.updater.install(),false,'even a previously verified ready download may not apply expired authorization');
  assert.equal(await older.updater.download(),false,'an expired old offer may not download');
  for(const c of [current,older,ready]){assert.equal(await c.updater.check(),false);assert.equal(c.status(),'error');assert.equal(c.applies(),0);assert.equal(c.downloads(),0);}
  envelope=await renew({prior:original,publicKey:pub,privateKey:priv,packageDir:dir,now:clock});
  assert.equal(envelope.payload.sha256,original.payload.sha256);assert.equal(envelope.payload.version,original.payload.version);
  assert.deepEqual(fs.readFileSync(path.join(dir,a.FileName)),bytes);
  for(const [c,status] of [[current,'none'],[older,'available'],[ready,'ready']]){assert.equal(await c.updater.check(),true);assert.equal(c.status(),status);assert.equal(c.applies(),0);assert.equal(c.downloads(),0);}
  assert.equal(await ready.updater.install(),true);assert.equal(ready.applies(),1);assert.equal(ready.downloads(),0);
});


test('final signature verifier isolates Windows PowerShell modules and refuses missing or incomplete evidence',()=>{
  const valid={Status:'Valid',Thumbprint:signer,Timestamped:true,SelfSigned:false,ExpiresUtc:now+86400000};
  const result=readAuthenticodeSignature("C:/fixture/owner's file.exe",(exe,args,options)=>{
    assert.equal(exe,'powershell.exe');assert.equal(options.timeout,30000);
    assert.deepEqual(args.slice(0,3),['-NoProfile','-NonInteractive','-Command']);
    const cmd=args[3];assert.match(cmd,/\$ErrorActionPreference='Stop'/);assert.match(cmd,/\$env:PSModulePath=\[IO.Path\]::Combine\(\$PSHOME,'Modules'\)/);
    assert.match(cmd,/Import-Module Microsoft.PowerShell.Security -ErrorAction Stop/);
    assert.match(cmd,/Get-AuthenticodeSignature -LiteralPath 'C:\/fixture\/owner''s file.exe' -ErrorAction Stop/);
    assert.match(cmd,/Missing Authenticode signer evidence/);
    return JSON.stringify(valid);
  });
  assert.deepEqual(result,valid);assert.doesNotThrow(()=>assertSignatureResult(result,signer));
  for(const change of [{Thumbprint:null},{Timestamped:null},{ExpiresUtc:null},{SelfSigned:null}])assert.throws(()=>readAuthenticodeSignature('fixture',()=>JSON.stringify({...valid,...change})),/incomplete Authenticode signer evidence/);
  assert.throws(()=>readAuthenticodeSignature('fixture',()=>{throw Error('CouldNotAutoloadMatchingModule');}),/CouldNotAutoloadMatchingModule/);
});
