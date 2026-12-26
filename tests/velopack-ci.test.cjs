'use strict';
const test=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const { resolveDpapiElectron, dpapiFailure, moveInterruptedCurrent, requireAcceptanceRunner, assertLockedRefusal }=require('../scripts/velopack-poc/acceptance.cjs');
const BRANCH='refs/heads/experiment/velopack-qa-integrated-20261226';
const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',TUNE_VELOPACK_POC:'1',GITHUB_REF:BRANCH,GITHUB_EVENT_NAME:'push'};
test('acceptance guard requires exact opted-in experiment branch on disposable hosted Windows',()=>{
  assert.doesNotThrow(()=>requireAcceptanceRunner(env,'win32'));
  for(const patch of [{GITHUB_REF:'refs/heads/main'},{GITHUB_EVENT_NAME:'pull_request'},{RUNNER_ENVIRONMENT:'self-hosted'},{TUNE_VELOPACK_POC:'0'},{CSC_LINK:'do-not-use'}]) {
    assert.throws(()=>requireAcceptanceRunner({...env,...patch},'win32'));
  }
  assert.throws(()=>requireAcceptanceRunner(env,'linux'));
  assert.doesNotThrow(()=>requireAcceptanceRunner({...env,GITHUB_REF:'refs/heads/main',GITHUB_REPOSITORY:'OrMeirDev/Tune',GITHUB_WORKFLOW_REF:'OrMeirDev/Tune/.github/workflows/ci.yml@refs/heads/main'},'win32'));
  assert.throws(()=>requireAcceptanceRunner({...env,GITHUB_REF:'refs/heads/main',GITHUB_REPOSITORY:'other/Tune',GITHUB_WORKFLOW_REF:'other/Tune/.github/workflows/ci.yml@refs/heads/main'},'win32'));
});
test('locked-current refusal requires actual nonzero updater exit, reason, retained old app/service and live lock',()=>{
  const proof={exitCode:1,log:'Unable to start the update, because one or more running processes prevented it.',installedVersion:'1.4.2',lockAlive:true,
    serviceBefore:{path:'fixture',version:'12'},serviceAfter:{path:'fixture',version:'12'}};
  assert.doesNotThrow(()=>assertLockedRefusal(proof));
  for(const patch of [{exitCode:0},{exitCode:null},{log:'other failure'},{installedVersion:'1.4.3'},{lockAlive:false},{serviceAfter:{path:'different',version:'12'}}]){
    assert.throws(()=>assertLockedRefusal({...proof,...patch}));
  }
});
test('dedicated workflow has only exact branch push, read-only permissions and no publication or waiver',()=>{
  const workflow=fs.readFileSync(path.join(__dirname,'../.github/workflows/velopack-poc.yml'),'utf8').replace(/\r\n/g,'\n');
  assert.match(workflow,/^on:\n  push:\n    branches:\n      - experiment\/velopack-qa-integrated-20261226\n/m);
  assert.doesNotMatch(workflow,/pull_request:|workflow_dispatch:|contents:\s*write|secrets\.|continue-on-error|gh release|--publish/);
  assert.match(workflow,/permissions:\n  contents: read/);
  assert.match(workflow,/runs-on: windows-latest/);
  assert.match(workflow,/persist-credentials: false/);
  assert.equal((workflow.match(/uses: actions\/upload-artifact@v4/g)||[]).length,1);
  assert.ok(workflow.indexOf('uses: actions/upload-artifact@v4') > workflow.indexOf('node scripts/velopack-poc/acceptance.cjs'));
  assert.match(workflow,/path: \|\n            velopack-poc-output\/test-only-artifact\/Tune-1\.4\.3-UNSIGNED-VM-TEST-ONLY-Setup\.exe\n            velopack-poc-output\/test-only-artifact\/SHA256\.txt\n            velopack-poc-output\/test-only-artifact\/READ-ME-VM-ONLY\.txt\n          if-no-files-found: error/);
  assert.match(workflow,/production-readiness:\n    needs: acceptance/);
  assert.match(workflow,/post-backup transactional rollback[^\n]*not verified/);
  assert.match(workflow,/exit 1/);
  for(const step of ['npm ci','npm audit --audit-level=moderate','npm test','npm run e2e:licensing','npm run e2e:smoke','dotnet tool restore','npm run dist:velopack-poc -- --version 1.4.2','npm run dist:velopack-poc -- --version 1.4.3','node scripts/velopack-poc/acceptance.cjs']){
    assert.ok(workflow.includes(step),step);
  }
});

test('DPAPI probe uses same installed profile, graceful quit, and independent preinstall readback',()=>{
  const probe=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/profile-dpapi-probe.cjs'),'utf8');
  const helper=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/dpapi-profile.cjs'),'utf8');
  const acceptance=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/acceptance.cjs'),'utf8');
  assert.match(probe,/requireAcceptanceRunner\(\);/);
  assert.match(probe,/profile:path\.join\(process\.env\.APPDATA,'Tune'\)/);
  assert.match(helper,/file=path\.join\(profile,'license\.bin'\)/);
  assert.match(helper,/app\.setName\('Tune'\)/);
  assert.match(helper,/app\.setPath\('userData',profile\)/);
  assert.ok(helper.indexOf("app.setPath('userData',profile)")<helper.indexOf('await app.whenReady()'));
  assert.match(helper,/app\.quit\(\);/);
  assert.doesNotMatch(helper,/app\.exit\(0\)/);
  assert.match(acceptance,/dpapi\('write',marker\);\s+assert\.ok\(fs\.existsSync\(path\.join\(profile,'Local State'\)\),[^\n]+\);\s+dpapi\('read',marker\);/);
});

test('repair fixture waits for every exact installation process and a transient share lock, never moves early',async()=>{
  let time=0,attempts=0,calls=0;
  const states=[[{id:1,name:'Tune.exe'},{id:2,name:'Update.exe'}],[{id:3,name:'Tune.exe'}],[],[]];
  const inst={root:path.join('fixture','installed')};
  await moveInterruptedCurrent(inst,'backup',{processes:()=>states[calls++],now:()=>time,pause:async n=>{time+=n;},rename:(from,to)=>{
    assert.ok(calls>=3);assert.equal(from,path.join(inst.root,'current'));assert.equal(to,'backup');
    attempts++;if(attempts===1)throw Object.assign(Error('locked'),{code:'EPERM'});
  }});
  assert.equal(attempts,2);assert.equal(calls,4);
});

test('repair fixture fails closed on persistent lock, live process or unexpected filesystem error',async()=>{
  let time=0,attempts=0;const inst={root:'fixture'};
  const base={now:()=>time,pause:async n=>{time+=n;},timeout:1500};
  await assert.rejects(moveInterruptedCurrent(inst,'backup',{...base,processes:()=>[{id:55,name:'Tune.exe'}],rename:()=>{attempts++;}}),/Tune.exe#55/);
  assert.equal(attempts,0);time=0;
  await assert.rejects(moveInterruptedCurrent(inst,'backup',{...base,processes:()=>[],rename:()=>{attempts++;throw Object.assign(Error('locked'),{code:'EPERM'});}}),/EPERM/);
  assert.equal(attempts,3);time=0;
  await assert.rejects(moveInterruptedCurrent(inst,'backup',{...base,processes:()=>[],rename:()=>{throw Object.assign(Error('missing'),{code:'ENOENT'});}}),/missing/);
  assert.equal(time,0);
});


test('DPAPI fixture diagnostic reveals bounded stage, exit code and timeout only, no fixture marker',()=>{
  const failure=dpapiFailure('write',{stderr:'DPAPI synthetic stage reached: profile\nDPAPI synthetic stage reached: ready\nprivate marker',code:'ETIMEDOUT',signal:'SIGTERM',status:null});
  assert.match(failure.message,/write failed at ready \(exit unknown, code ETIMEDOUT, signal SIGTERM\)/);
  assert.doesNotMatch(failure.message,/private marker/);
  assert.match(dpapiFailure('read',{stderr:'DPAPI synthetic stage reached: ready\nFAIL synthetic DPAPI stage: read',status:1}).message,/read failed at read .*exit 1/);
});

test('legacy cutover proves protected profile before old Setup, after old Setup and after new Setup',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/nsis-cutover.cjs'),'utf8');
  const write=source.indexOf("dpapi('write',marker)"),old=source.indexOf('const oldChild=Native'),backup=source.indexOf('const backup=path.join'),uninstall=source.indexOf('const un=Native'),newSetup=source.indexOf('const setup=Native');
  assert.ok(write<old&&old<backup&&backup<uninstall&&uninstall<newSetup);
  assert.match(source.slice(old,backup),/assertNonHistoryBytes\(afterSetup,expected\)/);
  assert.match(source.slice(old,backup),/observeLegacyHistory\(previousHistory,\(\)=>readHistory\(profile\),old.version,'setup',setupStarted\)/);
  assert.match(source.slice(old,backup),/dpapi\('read',marker\)/);
  assert.match(source.slice(newSetup),/licensing.data.storage,'dpapi'/);
});


test('pinned Electron runtime preflight resolves the ordinary CI missing-dist case without a PATH fallback',t=>{
  const os=require('node:os'),root=fs.mkdtempSync(path.join(os.tmpdir(),'tune-lazy-electron-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'node_modules','electron'),dist=path.join(dir,'dist');fs.mkdirSync(dir,{recursive:true});
  const version=require('../package.json').devDependencies.electron;
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({devDependencies:{electron:version}}));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({version}));
  const installer=path.join(dir,'install.js');fs.writeFileSync(installer,'// inert');
  const exe=path.join(dist,'electron.exe');
  assert.throws(()=>require('node:child_process').execFileSync(exe,[]),e=>e.code==='ENOENT');
  let calls=0;
  const install=(program,args,timeout)=>{calls++;assert.equal(program,process.execPath);assert.deepEqual(args,[installer]);assert.equal(timeout,180000);fs.mkdirSync(dist);fs.writeFileSync(exe,'inert');fs.writeFileSync(path.join(dist,'version'),'v'+version);fs.writeFileSync(path.join(dir,'path.txt'),'electron.exe');};
  assert.equal(resolveDpapiElectron({root,install}),exe);assert.equal(calls,1);
  assert.equal(resolveDpapiElectron({root,install}),exe);assert.equal(calls,1);
  fs.writeFileSync(path.join(dist,'version'),'wrong');
  assert.throws(()=>resolveDpapiElectron({root,install}),/exact Electron runtime version/);assert.equal(calls,1);
  fs.unlinkSync(exe);
  assert.throws(()=>resolveDpapiElectron({root,install:()=>{throw Object.assign(Error('fixture'),{code:'ETIMEDOUT'});}}),/ETIMEDOUT/);
});


test('legacy installer activity permits only exact historical setup/removal records and retains all existing entries',()=>{
  const {assertLegacyHistory}=require('../scripts/velopack-poc/nsis-cutover.cjs');
  const now=Date.now(),at=new Date(now).toISOString(),id='12345678-1234-4234-8234-123456789abc';
  const before=[{id:'older',action:'service',detail:{installed:true},at:new Date(now-1000).toISOString()},{id:'oldest',action:'restore',detail:{restore:'created'},at:new Date(now-2000).toISOString()}];
  const removal={action:'service',detail:{installed:false},at};
  const setup={action:'service',detail:{installed:true,pawnio:'present',at:'setup'},at};
  for(const version of ['1.3.1','1.4.2']){
    const row=version==='1.4.2'?{...removal,id}:removal,installed=version==='1.4.2'?{...setup,id}:setup;
    assert.doesNotThrow(()=>assertLegacyHistory(before,before,version,'setup',now,now));
    assert.doesNotThrow(()=>assertLegacyHistory(before,[installed,...before],version,'setup',now,now));
    assert.doesNotThrow(()=>assertLegacyHistory(before,[row,...before],version,'remove',now,now));
    for(const after of [before,[row,before[0]],[row,before[1],before[0]],[row,{...before[0],action:'other'},before[1]],[{...row,detail:{installed:false,extra:true}},...before],[{...row,at:new Date(now-1).toISOString()},...before],[row,row,...before]])assert.throws(()=>assertLegacyHistory(before,after,version,'remove',now,now));
    const wrongId=version==='1.4.2'?removal:{...removal,id};assert.throws(()=>assertLegacyHistory(before,[wrongId,...before],version,'remove',now,now));
  }
});

test('NSIS history exception cannot relax byte checks for settings, licence or DPAPI Local State',()=>{
  const {assertNonHistoryBytes}=require('../scripts/velopack-poc/nsis-cutover.cjs');
  const before={'settings.json':'a','history.json':'b','license.bin':'c','Local State':'d'};
  assert.doesNotThrow(()=>assertNonHistoryBytes({...before,'history.json':'changed'},before));
  for(const name of ['settings.json','license.bin','Local State'])assert.throws(()=>assertNonHistoryBytes({...before,[name]:'wrong'},before));
});


test('legacy action written after NSIS launcher exit is accepted only within actual observed completion',()=>{
  const {observeLegacyHistory}=require('../scripts/velopack-poc/nsis-cutover.cjs');
  const started=1000,launcherExit=2000,completed=3000;
  const before=[{id:'original',action:'service',detail:{installed:true},at:new Date(started-100).toISOString()}];
  const row={action:'service',detail:{installed:false},at:new Date(launcherExit+100).toISOString()};
  const actual=[row,...before];let read=false;
  assert.deepEqual(observeLegacyHistory(before,()=>{read=true;return actual;},'1.3.1','remove',started,()=>{assert.equal(read,true);return completed;}),actual);
  for(const timestamp of [started-1,completed+1]){
    assert.throws(()=>observeLegacyHistory(before,()=>[{...row,at:new Date(timestamp).toISOString()},...before],'1.3.1','remove',started,()=>completed),/ISO true, start delta ms .* observed end delta ms/);
  }
  assert.throws(()=>observeLegacyHistory(before,()=>[{...row,at:'bad'},...before],'1.3.1','remove',started,()=>completed),/ISO false/);
  const source=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/nsis-cutover.cjs'),'utf8');
  assert.ok(source.indexOf("assert.equal(remnants,'absent'")<source.indexOf("observeLegacyHistory(previousHistory,()=>readHistory(profile),old.version,'remove'"));
  assert.doesNotMatch(source,/const removeEnded=Date.now\(\)/);
});

test('legacy profile onboarding must wait for explicit prompt and persisted all-off decision before service consent',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../scripts/velopack-poc/nsis-cutover.cjs'),'utf8');
  const prompt=source.indexOf('old-profile onboarding prompt is available');
  const persisted=source.indexOf("saved.onboarding.status==='deferred'");
  const consent=source.indexOf('Object.values(deferred.onboarding.consent).every');
  const service=source.indexOf("await go(app,'settings');");
  assert.ok(prompt>0&&prompt<persisted&&persisted<consent&&consent<service);
  assert.match(source,/assert.equal\(settings.onboarding.status,null/);
});


test('completed cutover archives exact profile on same volume without deleting or overwriting it',t=>{
  const os=require('node:os'),{archiveVerifiedProfile,profileHashes}=require('../scripts/velopack-poc/nsis-cutover.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tune-archive-fixture-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const appData=path.join(root,'appdata'),other=path.join(root,'other'),profile=path.join(appData,'Tune');
  fs.mkdirSync(profile,{recursive:true});fs.mkdirSync(other);
  for(const name of ['settings.json','history.json','license.bin','Local State'])fs.writeFileSync(path.join(profile,name),name+'-synthetic');
  fs.writeFileSync(path.join(profile,'extra-fixture'),'preserve entire directory');
  const expected=profileHashes(profile);
  assert.throws(()=>archiveVerifiedProfile(profile,other,'1.3.1'),/exact synthetic Tune profile/);
  assert.throws(()=>archiveVerifiedProfile(profile,appData,'unknown'));
  const archive=archiveVerifiedProfile(profile,appData,'1.3.1');
  assert.equal(path.dirname(path.dirname(archive)),fs.realpathSync(appData));
  assert.ok(!fs.existsSync(profile));assert.deepEqual(profileHashes(archive),expected);
  assert.equal(fs.readFileSync(path.join(archive,'extra-fixture'),'utf8'),'preserve entire directory');
  fs.mkdirSync(profile);for(const name of Object.keys(expected))fs.writeFileSync(path.join(profile,name),name+'-second');
  const another=archiveVerifiedProfile(profile,appData,'1.4.2');assert.notEqual(archive,another);assert.deepEqual(profileHashes(archive),expected);
});
