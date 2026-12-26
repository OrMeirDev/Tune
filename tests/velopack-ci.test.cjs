'use strict';
const test=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const { requireAcceptanceRunner, assertLockedRefusal }=require('../scripts/velopack-poc/acceptance.cjs');
const BRANCH='refs/heads/experiment/velopack-stable-poc-20261226';
const env={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',TUNE_VELOPACK_POC:'1',GITHUB_REF:BRANCH,GITHUB_EVENT_NAME:'push'};
test('acceptance guard requires exact opted-in experiment branch on disposable hosted Windows',()=>{
  assert.doesNotThrow(()=>requireAcceptanceRunner(env,'win32'));
  for(const patch of [{GITHUB_REF:'refs/heads/main'},{GITHUB_EVENT_NAME:'pull_request'},{RUNNER_ENVIRONMENT:'self-hosted'},{TUNE_VELOPACK_POC:'0'},{CSC_LINK:'do-not-use'}]) {
    assert.throws(()=>requireAcceptanceRunner({...env,...patch},'win32'));
  }
  assert.throws(()=>requireAcceptanceRunner(env,'linux'));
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
  assert.match(workflow,/^on:\n  push:\n    branches:\n      - experiment\/velopack-stable-poc-20261226\n/m);
  assert.doesNotMatch(workflow,/pull_request:|workflow_dispatch:|contents:\s*write|secrets\.|continue-on-error|upload-artifact|gh release|--publish/);
  assert.match(workflow,/permissions:\n  contents: read/);
  assert.match(workflow,/runs-on: windows-latest/);
  assert.match(workflow,/persist-credentials: false/);
  assert.match(workflow,/production-readiness:\n    needs: acceptance/);
  assert.match(workflow,/post-backup transactional rollback[^\n]*not verified/);
  assert.match(workflow,/exit 1/);
  for(const step of ['npm ci','npm audit --audit-level=moderate','npm test','npm run e2e:licensing','npm run e2e:smoke','dotnet tool restore','npm run dist:velopack-poc -- --version 1.4.2','npm run dist:velopack-poc -- --version 1.4.3','node scripts/velopack-poc/acceptance.cjs']){
    assert.ok(workflow.includes(step),step);
  }
});
