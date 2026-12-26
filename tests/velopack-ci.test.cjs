'use strict';
const test=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const { moveInterruptedCurrent, requireAcceptanceRunner, assertLockedRefusal }=require('../scripts/velopack-poc/acceptance.cjs');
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
