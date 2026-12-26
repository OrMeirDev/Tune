'use strict';
// Real installed application rehearsal, only the explicitly authorized hosted runner.
// No production feed, signing credential, real driver operation, real customer profile or upload.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const { spawn,execFileSync }=require('node:child_process');
const { requireDisposable, verifyServiceBundle }=require('./package.cjs');
const { verifyManifest,verifyPackageFile,APP_ID,CHANNEL }=require('../../electron/updates/manifest.cjs');
const {wait,until,freePort,devtools,runExe,installedVersion,serviceIdentity,stopInstalled,installedPids}=require('../ci/upgrade-current-check.cjs');
const BRANCH='refs/heads/experiment/velopack-qa-integrated-20261226';
const OLD='1.4.2',NEXT='1.4.3',ROOT=path.resolve(__dirname,'../..');
function requireAcceptanceRunner(env=process.env,platform=process.platform){
  requireDisposable(env,platform);
  const experiment=env.GITHUB_REF===BRANCH&&env.GITHUB_EVENT_NAME==='push';
  const ordinary=env.GITHUB_REPOSITORY==='OrMeirDev/Tune'&&
    /^OrMeirDev\/Tune\/\.github\/workflows\/ci\.yml@refs\/(heads\/main|heads\/claude\/[^\s]+|pull\/\d+\/merge)$/.test(env.GITHUB_WORKFLOW_REF||'')&&
    ['push','pull_request','workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  if(!experiment&&!ordinary)throw Error('only exact opted-in experiment or ordinary repository CI may run this acceptance');
}
function assertLockedRefusal(p){
  assert.ok(Number.isInteger(p.exitCode)&&p.exitCode!==0,'native updater must exit nonzero');
  assert.match(p.log,/Unable to start the update, because one or more running processes prevented it/i);
  assert.equal(p.installedVersion,OLD); assert.equal(p.lockAlive,true);
  assert.deepEqual(p.serviceAfter,p.serviceBefore);
}
const ps=s=>"'"+s.replace(/'/g,"''")+"'";
function digest(file){return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function serviceSnapshot(){
  const svc=serviceIdentity();
  const binary=/^"([^"]+\.exe)"/i.exec(svc.path)?.[1]||/^(.*?\.exe)(?:\s|$)/i.exec(svc.path)?.[1];
  assert.ok(binary&&fs.existsSync(binary),'running service binary exists');
  return {...svc,sha256:digest(binary)};
}
function serviceAbsent(){
  const x=runExe('powershell.exe',['-NoProfile','-Command',"$s=Get-Service TuneService -ErrorAction SilentlyContinue; if ($s) {'present'} else {'absent'}"]).trim();
  return x==='absent'&&!fs.existsSync(path.join(process.env.ProgramFiles,'Tune Service'));
}
function Native(exe,args,options={}){
  const child=spawn(exe,args,{stdio:'ignore',windowsHide:true,cwd:process.env.RUNNER_TEMP,...options});
  child.on('error',e=>{child.fixtureError=e;});
  return child;
}
// Unlike installedPids (main renderer only), include EVERY process whose executable lives
// under this test installation, including Chromium subprocesses, stub and native Update.exe.
function fixtureProcesses(root){
  const prefix=path.resolve(root)+path.sep;
  const result=JSON.parse(runExe('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; $p="+ps(prefix)+'; $rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($p,[StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { @{id=[int]$_.ProcessId;name=$_.Name} }); ConvertTo-Json -InputObject $rows -Compress'],25000));
  assert.ok(Array.isArray(result)&&result.every(v=>Number.isInteger(v.id)&&typeof v.name==='string'),'fixture process snapshot');
  return result;
}
async function moveInterruptedCurrent(inst,interrupted,{processes=fixtureProcesses,rename=fs.renameSync,pause=wait,now=Date.now,timeout=60000}={}){
  const current=path.join(inst.root,'current'),deadline=now()+timeout;
  let remaining=[],lastCode='none';
  do {
    remaining=await processes(inst.root);
    if(!remaining.length){
      try{rename(current,interrupted);return;}catch(e){
        if(!['EPERM','EACCES','EBUSY'].includes(e.code))throw e;
        lastCode=e.code;
      }
    }
    await pause(500);
  }while(now()<deadline);
  throw Error('fixture current move blocked: '+lastCode+'; remaining fixture processes: '+remaining.map(v=>v.name+'#'+v.id).join(',')+'; no process was terminated');
}
async function openStub(inst){
  const port=await freePort();
  const child=Native(inst.stub,['--remote-debugging-port='+port]);
  child.on('error',()=>{});
  const page=await devtools(port);
  await until('normal installed app preload',()=>page.evalJS('!!window.tune?.appVersion'));
  assert.ok(installedPids(inst.exe).length>0,'shortcut stub launches current Tune.exe');
  return page;
}
async function closeApp(app,inst){
  try{await app.evalJS('setTimeout(()=>window.close(),20);true');}finally{app.close();}
  await until('installed app closes',()=>installedPids(inst.exe).length===0);
}
async function button(app,selector,text){
  const expr="(()=>{const n=[...document.querySelectorAll("+JSON.stringify(selector)+")].find(x=>x.textContent.trim()==="+JSON.stringify(text)+"&&!x.disabled);if(!n)return false;n.click();return true;})()";
  await until('available button '+text,()=>app.evalJS(expr,90000,true),90);
}
async function go(app,page){
  await until('page '+page,()=>app.evalJS("(()=>{const b=document.querySelector('[data-page-id="+page+"]');if(!b)return false;b.click();return true;})()"),90);
  await until('render page '+page,()=>app.evalJS("document.querySelector('.main')?.dataset.page==="+JSON.stringify(page)),90);
}
async function watch(app){
  await app.evalJS("window.__pocUpdate=[];window.tune.onAppUpdate(s=>window.__pocUpdate.push(s));true");
}
async function checkState(app,state,version=null){
  await app.evalJS('window.__pocUpdate=[];true');
  const checked = await app.evalJS('window.tune.checkAppUpdate()');
  if (state === 'error') assert.equal(checked?.ok, false); else assert.equal(checked, true);
  await until('update state '+state,()=>app.evalJS("window.__pocUpdate.some(s=>s.state==="+JSON.stringify(state)+(version?"&&s.version==="+JSON.stringify(version):"")+")"),90);
}
function dpapiFailure(mode,e){
  const combined=String(e.stderr||'')+'\n'+String(e.stdout||'');
  const stage=combined.match(/FAIL synthetic DPAPI stage: (guard|profile|ready|availability|write|read|plaintext|quit)\b/)?.[1]||
    [...combined.matchAll(/DPAPI synthetic stage reached: (guard|profile|ready|availability|write|read|plaintext|quit)\b/g)].at(-1)?.[1]||'process';
  const code=['ETIMEDOUT','ENOENT','EACCES','EPERM','EPIPE','ENOBUFS','UNKNOWN'].includes(e.code)?e.code:'unknown';
  const signal=['SIGTERM','SIGKILL','SIGINT'].includes(e.signal)?e.signal:'none';
  return Error('DPAPI synthetic '+mode+' failed at '+stage+' (exit '+(Number.isInteger(e.status)?e.status:'unknown')+', code '+code+', signal '+signal+')');
}
// Electron 44's npm package lazy-downloads its binary when the CLI/require is first used.
// Ordinary upgrade CI does not run E2E first, and @electron/packager uses a separate cache.
// Explicitly install the pinned LOCAL package's runtime if absent, never resolve another
// Electron from PATH or accept an override distribution. Only called inside hosted acceptance.
function resolveDpapiElectron({root=ROOT,install=runExe}={}){
  const dir=path.join(root,'node_modules','electron'),expected=require(path.join(root,'package.json')).devDependencies.electron;
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8')).version,expected,'exact pinned Electron package');
  const exe=path.join(dir,'dist','electron.exe'),installer=path.join(dir,'install.js');
  if(!fs.existsSync(exe)) {
    assert.ok(fs.lstatSync(installer).isFile(),'exact local Electron installer script');
    try{install(process.execPath,[installer],180000);}catch(e){throw Error('pinned Electron runtime preparation failed ('+String(e.code||e.status||'unknown')+')');}
  }
  assert.ok(fs.lstatSync(exe).isFile()&&!fs.lstatSync(exe).isSymbolicLink(),'pinned Electron executable required');
  assert.equal(fs.readFileSync(path.join(dir,'path.txt'),'utf8').trim(),'electron.exe');
  assert.equal(fs.readFileSync(path.join(dir,'dist','version'),'utf8').trim().replace(/^v/,''),expected,'exact Electron runtime version');
  return exe;
}
function dpapi(mode,marker){
  const electron=resolveDpapiElectron();
  let output;
  try{output=runExe(electron,[path.join(__dirname,'profile-dpapi-probe.cjs'),mode,marker],90000);}
  catch(e){throw dpapiFailure(mode,e);}
  assert.match(output,/PASS synthetic profile marker encrypted and readable by same Windows user/);
}
function flipByte(file){
  const fd=fs.openSync(file,'r+'),p=Buffer.alloc(1),offset=65536;
  try{assert.equal(fs.readSync(fd,p,0,1,offset),1);const old=p[0];p[0]^=1;fs.writeSync(fd,p,0,1,offset);return ()=>{
    const f=fs.openSync(file,'r+');try{p[0]=old;fs.writeSync(f,p,0,1,offset);}finally{fs.closeSync(f);}
  };}finally{fs.closeSync(fd);}
}
async function assertProfile(app,historyId,version,service){
  assert.equal(await app.evalJS('window.tune.appVersion()'),version);
  const settings=await app.evalJS('window.tune.getSettings()');
  assert.equal(settings.lang,'he'); assert.equal(settings.sound,false);
  assert.equal(settings.onboarding.status,'deferred');assert.ok(Object.values(settings.onboarding.consent).every(x=>x===false));
  await until('Hebrew right-to-left UI',()=>app.evalJS("document.documentElement.dir==='rtl' && document.documentElement.lang==='he'"));
  assert.ok((await app.evalJS('window.tune.getHistory()')).some(h=>h.id===historyId && h.detail?.at==='synthetic-velopack-poc'));
  await go(app,'history');await until('actual activity row rendered',()=>app.evalJS("document.querySelectorAll('.main .drow').length>0"));
  const licensing=await app.evalJS('window.tune.licenseStatus()');
  assert.equal(licensing.data.storage,'dpapi'); assert.equal(licensing.data.available,false);
  const status=await app.evalJS('window.tune.serviceStatus()');
  assert.equal(status.current,true); assert.equal(status.needsUpdate,false); assert.equal(status.notice,false);
  assert.deepEqual(serviceSnapshot(),service);
}
async function lockedRefusal(inst,pending,service,fixtureDir){
  // Actual folder lock held by a separate process outside the install tree. The native updater's
  // documented silent mode is used solely for this failure-injection test; successful update
  // below still uses the installed app's ordinary renderer-triggered UpdateManager path.
  const ready=path.join(fixtureDir,'lock-ready'),stop=path.join(fixtureDir,'lock-stop');
  const locked=path.join(inst.root,'current','resources','app.asar');
  const command="$f=[IO.File]::Open("+ps(locked)+",[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);try{[IO.File]::WriteAllText("+ps(ready)+",'ready');while(-not(Test-Path -LiteralPath "+ps(stop)+")){Start-Sleep -Milliseconds 250}}finally{$f.Dispose()}";
  const locker=Native('powershell.exe',['-NoProfile','-NonInteractive','-Command',command]);
  locker.on('error',()=>{});
  try{
    await until('external file lock acquired',()=>fs.existsSync(ready)&&locker.exitCode===null);
    const port=await freePort(),logFile=path.join(fixtureDir,'locked-update.log');
    const child=Native(inst.update,['--silent','--log',logFile,'apply','--package',pending,'--','--remote-debugging-port='+port]);
    let result; await until('native locked-file apply exits',()=>{if(child.exitCode===null)return false;result=child.exitCode;return true;},180);
    assertLockedRefusal({exitCode:result,log:fs.readFileSync(logFile,'utf8'),installedVersion:installedVersion(inst.exe),
      lockAlive:locker.exitCode===null,serviceBefore:service,serviceAfter:serviceSnapshot()});
    const oldApp=await devtools(port);
    assert.equal(await oldApp.evalJS('window.tune.appVersion()'),OLD,'native failed update relaunched old app');
    console.log('PASS actual external locked-current refusal and automatic old app relaunch; service unchanged');
    return oldApp;
  }finally{
    fs.writeFileSync(stop,'stop');
    try{await until('fixture lock released',()=>locker.exitCode!==null,15);}catch{locker.kill();throw Error('fixture locker did not exit');}
  }
}
async function main(){
  requireAcceptanceRunner();
  const fixtureDir=path.resolve(process.argv[2]||'');
  const relative=path.relative(fs.realpathSync(process.env.RUNNER_TEMP),fs.realpathSync(fixtureDir));
  assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'fixture directory must be inside runner temp');
  const feed=path.join(fixtureDir,'feed'),config=JSON.parse(fs.readFileSync(path.join(fixtureDir,'config.json'),'utf8'));
  assert.equal(fs.realpathSync(config.sourceDirectory),fs.realpathSync(feed));
  const instRoot=path.join(fixtureDir,'installed'),inst={root:instRoot,exe:path.join(instRoot,'current','Tune.exe'),stub:path.join(instRoot,'Tune.exe'),update:path.join(instRoot,'Update.exe')};
  const profile=path.join(process.env.APPDATA,'Tune');
  assert.ok(!fs.existsSync(instRoot)&&!fs.existsSync(profile)&&serviceAbsent(),'fresh disposable runner, no prior Tune profile or service');
  const oldFeed=path.join(ROOT,'velopack-poc-output',OLD,'feed'),nextFeed=path.join(ROOT,'velopack-poc-output',NEXT,'feed');
  const setup=fs.readdirSync(oldFeed).find(n=>n.endsWith('-Setup.exe'));assert.ok(setup);
  const setupPath=path.join(oldFeed,setup);
  const marker='TUNE_POC_'+crypto.randomUUID(),historyId=crypto.randomUUID(),historyFile=path.join(profile,'history.json');
  const manifestFile=path.join(feed,'tune-release.json');
  let app=null,installed=false;
  try{
    fs.mkdirSync(profile,{recursive:true});
    fs.writeFileSync(historyFile,JSON.stringify([{id:historyId,action:'service',detail:{installed:true,at:'synthetic-velopack-poc'},at:new Date().toISOString()}]));
    dpapi('write',marker);
    assert.ok(fs.existsSync(path.join(profile,'Local State')),'Chromium profile key persisted before install');
    dpapi('read',marker);
    // Use the locally signed baseline as the initial feed, never the real GitHub releases.
    runExe(process.execPath,[path.join(__dirname,'fixture.cjs'),'sign',fixtureDir,oldFeed,OLD]);
    const setupResult=Native(setupPath,['--silent','--installto',instRoot]);
    await until('silent Velopack setup exits',()=>setupResult.exitCode!==null,240);
    assert.equal(setupResult.exitCode,0);installed=true;
    assert.equal(installedVersion(inst.exe),OLD);
    assert.ok(fs.existsSync(inst.stub)&&fs.existsSync(inst.update));
    assert.ok(serviceAbsent(),'installer itself must not register privileged service');
    app=await openStub(inst);
    assert.equal(await app.evalJS('window.tune.appVersion()'),OLD);
    await until('fresh onboarding',()=>app.evalJS("!!document.querySelector('[data-onboarding-skip]')"));
    await app.evalJS("document.querySelector('[data-onboarding-skip]').click()");
    await until('skip completes',()=>app.evalJS("!document.querySelector('[data-onboarding-skip]')"));
    await go(app,'settings');
    await button(app,'.segmented button','עברית');
    await until('Hebrew UI',()=>app.evalJS("document.documentElement.dir==='rtl'"));
    await app.evalJS("document.querySelector('[role=switch][aria-label=\"צליל הצלחה\"]').click()");
    await until('sound setting persisted',async()=>!(await app.evalJS('window.tune.getSettings()')).sound);
    await button(app,'.setting button.btn-primary','התקן');
    const service=await until('explicit Settings service install',()=>serviceSnapshot(),180);
    await assertProfile(app,historyId,OLD,service);
    await watch(app);await checkState(app,'none');
    runExe(process.execPath,[path.join(__dirname,'fixture.cjs'),'sign',fixtureDir,nextFeed,NEXT]);
    const authentic=fs.readFileSync(manifestFile);
    const envelope=JSON.parse(authentic);
    const signed=verifyManifest(envelope,config.publicKey,OLD);
    assert.ok(signed,'higher fixture release is signed');
    const pending=path.join(instRoot,'packages',signed.fileName);
    try{envelope.signature='x'.repeat(86);fs.writeFileSync(manifestFile,JSON.stringify(envelope));await checkState(app,'error');assert.ok(!fs.existsSync(pending));}
    finally{fs.writeFileSync(manifestFile,authentic);}
    await checkState(app,'available',NEXT);
    assert.ok(!fs.existsSync(pending),'check does not download');
    await closeApp(app,inst);app=null;assert.equal(installedVersion(inst.exe),OLD);
    app=await openStub(inst);await assertProfile(app,historyId,OLD,service);await watch(app);await checkState(app,'available',NEXT);
    await button(app,'.banner.info button.btn-primary','עדכן עכשיו');
    await until('actual native update downloaded',()=>app.evalJS("window.__pocUpdate.some(s=>s.state==='ready'&&s.version==='1.4.3')"),240);
    assert.ok(await verifyPackageFile(path.dirname(pending),signed));
    await closeApp(app,inst);app=null;assert.equal(installedVersion(inst.exe),OLD,'downloaded updates never auto-apply on exit');
    app=await openStub(inst);await assertProfile(app,historyId,OLD,service);await watch(app);await checkState(app,'ready',NEXT);
    const restore=flipByte(pending);
    try{
      assert.equal((await app.evalJS('window.tune.installAppUpdate()'))?.ok,false,'tampered ready package must refuse');
      assert.equal(installedVersion(inst.exe),OLD);assert.ok(installedPids(inst.exe).length);
      assert.deepEqual(serviceSnapshot(),service);
    }finally{restore();}
    await checkState(app,'ready',NEXT);assert.ok(await verifyPackageFile(path.dirname(pending),signed));
    console.log('PASS signed metadata refusal, defer before/after download, actual pending byte tamper refused');
    await closeApp(app,inst);app=null;
    app=await lockedRefusal(inst,pending,service,fixtureDir);
    await assertProfile(app,historyId,OLD,service);await watch(app);await checkState(app,'ready',NEXT);
    // Real renderer cancellation: Electron must not schedule Velopack until final will-quit.
    await app.evalJS("window.onbeforeunload=()=>false;true");
    assert.equal((await app.evalJS('window.tune.installAppUpdate()',30000,true))?.ok,false,'canceled quit must not schedule updater');
    assert.equal(installedVersion(inst.exe),OLD);assert.ok(installedPids(inst.exe).length);
    await app.evalJS('window.onbeforeunload=null;true');
    console.log('PASS canceled app quit keeps installed app, retry remains possible');
    await checkState(app,'ready',NEXT);
    const priorPids=installedPids(inst.exe);
    await app.evalJS("setTimeout(()=>window.tune.installAppUpdate(),20);true");app.close();app=null;
    await until('real high-version installation',()=>installedVersion(inst.exe)===NEXT,240);
    await until('native updater automatically relaunches new app',()=>installedPids(inst.exe).some(pid=>!priorPids.includes(pid)),90);
    stopInstalled(inst.exe);await until('relaunched app stopped for inspection',()=>installedPids(inst.exe).length===0);
    app=await openStub(inst);await assertProfile(app,historyId,NEXT,service);
    await closeApp(app,inst);app=null;dpapi('read',marker);
    console.log('PASS explicit native update/relaunch, Hebrew UI, history/settings/DPAPI and unchanged service preserved');
    app=await openStub(inst);
    assert.equal((await app.evalJS('window.tune.uninstallService()',240000)).ok,true);
    await until('explicit service removal',serviceAbsent,120);
    await closeApp(app,inst);app=null;
    const uninstall=Native(inst.update,['--silent','uninstall']);
    await until('Velopack uninstall exits',()=>uninstall.exitCode!==null,180);
    assert.equal(uninstall.exitCode,0);await until('installed app removed',()=>!fs.existsSync(inst.exe),120);
    assert.ok(serviceAbsent()&&fs.existsSync(historyFile)&&fs.existsSync(path.join(profile,'license.bin')));
    dpapi('read',marker);installed=false;
    console.log('PASS explicit service removal before actual Velopack uninstall, profile preserved');
    // Verify the very Setup.exe that may be retained as a test-only CI artifact.
    const nextSetup=fs.readdirSync(nextFeed).filter(n=>n.endsWith('-Setup.exe'));
    assert.equal(nextSetup.length,1);
    const nextSetupPath=path.join(nextFeed,nextSetup[0]);
    const fresh=Native(nextSetupPath,['--silent','--installto',instRoot]);
    await until('target Setup exits',()=>fresh.exitCode!==null,240);
    assert.equal(fresh.exitCode,0);installed=true;
    assert.equal(installedVersion(inst.exe),NEXT);
    assert.ok(serviceAbsent(),'standalone target Setup must not register service');
    app=await openStub(inst);
    assert.equal(await app.evalJS('window.tune.appVersion()'),NEXT);
    assert.equal((await app.evalJS('window.tune.getSettings()')).lang,'he');
    assert.ok((await app.evalJS('window.tune.getHistory()')).some(h=>h.id===historyId));
    // The exact standalone target Setup must also opt in to its own matching service.
    const beforeTargetService=await app.evalJS('window.tune.serviceStatus()');
    assert.equal(beforeTargetService.installed,false);
    const asar=await import('@electron/asar');
    const targetArchive=path.join(instRoot,'current','resources','app.asar');
    const targetManifest=JSON.parse(asar.extractFile(targetArchive,path.join('electron','privilege','service-manifest.json')).toString());
    verifyServiceBundle(path.join(instRoot,'current','resources','service'),targetManifest);
    await go(app,'settings');
    await button(app,'.setting button.btn-primary','התקן');
    const targetService=await until('standalone target explicit service install',()=>serviceSnapshot(),180);
    assert.equal(targetService.version,String(targetManifest.version));
    assert.equal(targetService.sha256.toUpperCase(),targetManifest.files['TuneService.exe']);
    await assertProfile(app,historyId,NEXT,targetService);
    // Rehearse the upstream documented manual Setup repair after the replacement step
    // leaves current missing. This simulates the interrupted state, not an actual crash
    // or automatic rollback. No custom service/privileged recovery code is introduced.
    await closeApp(app,inst);app=null;
    const interrupted=path.join(fixtureDir,'interrupted-current-backup');
    await moveInterruptedCurrent(inst,interrupted);
    assert.ok(!fs.existsSync(inst.exe)&&fs.existsSync(path.join(interrupted,'Tune.exe')));
    assert.deepEqual(serviceSnapshot(),targetService);
    const repair=Native(nextSetupPath,['--silent','--installto',instRoot]);
    await until('standalone target repair exits',()=>repair.exitCode!==null,240);
    assert.equal(repair.exitCode,0); assert.equal(installedVersion(inst.exe),NEXT);
    app=await openStub(inst);
    await assertProfile(app,historyId,NEXT,targetService);
    await closeApp(app,inst);app=null;dpapi('read',marker);
    app=await openStub(inst);
    console.log('PASS manual Setup repair of simulated missing current, unchanged profile/DPAPI/service');
    assert.equal((await app.evalJS('window.tune.uninstallService()',240000)).ok,true);
    await until('standalone target explicit service removal',serviceAbsent,120);
    console.log('PASS exact target Setup explicit service consent, bundled version and bytes, then native removal');
    await closeApp(app,inst);app=null;dpapi('read',marker);
    const freshUninstall=Native(inst.update,['--silent','uninstall']);
    await until('target uninstall exits',()=>freshUninstall.exitCode!==null,180);
    assert.equal(freshUninstall.exitCode,0);await until('target removed',()=>!fs.existsSync(inst.exe),120);
    assert.ok(serviceAbsent());installed=false;
    // Only transfer the exact tested unsigned Setup and its checksum/usage note, never the
    // ephemeral key, test feed, profile, logs, service binary separately, or credentials.
    const artifact=path.join(ROOT,'velopack-poc-output','test-only-artifact');
    fs.mkdirSync(artifact,{recursive:false});
    const name='Tune-1.4.3-UNSIGNED-VM-TEST-ONLY-Setup.exe';
    const copy=path.join(artifact,name);fs.copyFileSync(nextSetupPath,copy,fs.constants.COPYFILE_EXCL);
    const hash=crypto.createHash('sha256').update(fs.readFileSync(copy)).digest('hex');
    fs.writeFileSync(path.join(artifact,'SHA256.txt'),hash+'  '+name+'\n');
    fs.writeFileSync(path.join(artifact,'READ-ME-VM-ONLY.txt'),'Unsigned disposable VM experiment only; no production update feed, no transactional rollback assurance. Do not install alongside or replace a real NSIS installation. Test-only local feed path is unavailable outside the runner.\n');
    console.log('PASS exact target Setup installed and uninstalled; test-only artifact SHA256 '+hash);
    console.log('ALL AUTOMATED DISPOSABLE VELOPACK ACCEPTANCE CHECKS PASSED');
  }finally{
    if(app){try{app.close();}catch{}}
    if(installed||fs.existsSync(inst.exe)){
      // Only fixture paths and fixed service commands on the disposable hosted runner.
      if(fs.existsSync(inst.exe)){
        stopInstalled(inst.exe);
        if(!serviceAbsent())runExe(inst.exe,['--uninstall-service'],240000);
      }
      if(fs.existsSync(inst.update)){const removal=Native(inst.update,['--silent','uninstall']);await until('fixture cleanup',()=>removal.exitCode!==null,180);}
    }
  }
}
if(require.main===module)main().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
module.exports={resolveDpapiElectron,dpapiFailure,moveInterruptedCurrent,requireAcceptanceRunner,assertLockedRefusal,serviceSnapshot,serviceAbsent,Native,openStub,closeApp,button,go,dpapi,assertProfile};
