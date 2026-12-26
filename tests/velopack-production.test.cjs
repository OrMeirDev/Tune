'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { APP_ID, CHANNEL, PRODUCTION_CHANNEL, verifyManifest } = require('../electron/updates/manifest.cjs');
const { REPO, MANIFEST_URL, productionConfig, readProductionManifest } = require('../electron/updates/production-source.cjs');
const { requireProductionPreparation, signParams, assertSignatureResult, signProductionAsset } = require('../scripts/velopack-poc/production.cjs');
const { packArguments } = require('../scripts/velopack-poc/package.cjs');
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
  const args=packArguments({packageDir:'fixture',output:'fixture',version:'1.4.3',channel:PRODUCTION_CHANNEL,thumbprint:signer});
  assert.equal(args[args.indexOf('--channel')+1],PRODUCTION_CHANNEL);assert.equal(args[args.indexOf('--signParams')+1],signParams(signer));assert.match(args[args.indexOf('--signExclude')+1],/TuneService/);
  assert.equal(args[args.indexOf('--delta')+1],'None');
});
