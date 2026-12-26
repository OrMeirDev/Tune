'use strict';
// Explicit manual NSIS -> Velopack cutover only in a disposable hosted Windows CI runner.
// Old installer never launches an updater; no live GitHub feed or actual hardware operations.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {requireAcceptanceRunner,serviceSnapshot,serviceAbsent,Native,openStub,closeApp,button,go,dpapi}=require('./acceptance.cjs');
const {until,runExe,installedVersion,installedPids,stopInstalled}=require('../ci/upgrade-current-check.cjs');
const ROOT=path.resolve(__dirname,'../..');
const OLD=[
  {version:'1.3.1',service:'6',folder:'old',hash:'a54219eea27285700ea6bc52990baa6bdde171899536cc448d00ae98d66ff309'},
  {version:'1.4.2',service:'11',folder:'old-current',hash:'42c6ea602c652fb38cc8608972d724ef1f8c86b84ccf0a7f9fe229d4b041d7e6'},
];
const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function profileHashes(dir){
  return Object.fromEntries(['settings.json','history.json','license.bin','Local State'].map(n=>[n,hash(path.join(dir,n))]));
}
const readHistory=dir=>JSON.parse(fs.readFileSync(path.join(dir,'history.json'),'utf8'));
function assertNonHistoryBytes(actual,expected){
  for(const name of ['settings.json','license.bin','Local State'])assert.equal(actual[name],expected[name],name+' changed during old NSIS phase');
}
// Exact published tag behavior: v1.3.1 electron/main.cjs:16,172 and v1.4.2:24,232
// prepend one service action after successful installer CLI. v1.4.2 adds a UUID;
// v1.3.1 does not. The fixture has far fewer than the legacy 500-entry cap.
function assertLegacyHistory(before,after,version,phase,started,ended){
  assert.ok(Array.isArray(before)&&Array.isArray(after)&&before.length<500&&['1.3.1','1.4.2'].includes(version)&&['setup','remove'].includes(phase));
  if(phase==='setup'&&after.length===before.length){assert.deepEqual(after,before,'unchanged setup must retain every record');return;}
  assert.equal(after.length,before.length+1,'legacy CLI must add exactly one expected history record');
  assert.deepEqual(after.slice(1),before,'pre-existing history entries/order must remain unchanged');
  const row=after[0],keys=version==='1.4.2'?['action','at','detail','id']:['action','at','detail'];
  assert.ok(row&&typeof row==='object');assert.deepEqual(Object.keys(row).sort(),keys);
  assert.equal(row.action,'service');
  const at=Date.parse(row.at),iso=Number.isFinite(at)&&new Date(at).toISOString()===row.at;
  assert.ok(iso&&at>=started&&at<=ended,'legacy action timestamp within actual installer phase (ISO '+iso+', start delta ms '+(iso?at-started:'invalid')+', observed end delta ms '+(iso?at-ended:'invalid')+')');
  if(version==='1.4.2'){
    assert.match(row.id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.ok(!before.some(item=>item?.id===row.id),'legacy history ID must be new');
  }
  if(phase==='remove')assert.deepEqual(row.detail,{installed:false});
  else {
    assert.deepEqual(Object.keys(row.detail).sort(),['at','installed','pawnio']);
    assert.equal(row.detail.installed,true);assert.equal(row.detail.at,'setup');
    assert.match(row.detail.pawnio,/^(?:present|installed|reboot|failed \(\-?\d+\)|failed: [^\r\n]+)$/);
  }
}
// The initial NSIS uninstaller launcher can exit before its temporary child runs
// customRemoveFiles/ExecWait. Record the upper bound only after actual completion
// (service/file/shortcut removal) AND observing the history bytes, not parent exit.
function observeLegacyHistory(before,read,version,phase,started,now=Date.now){
  const after=read(),observed=now();
  assertLegacyHistory(before,after,version,phase,started,observed);
  return after;
}
// Hosted RUNNER_TEMP can be on D: while the synthetic AppData profile is on C:.
// Preserve the entire verified fixture on its original volume in a unique sibling;
// do not delete or move an unvalidated path, and never replace an existing archive.
function archiveVerifiedProfile(profile,appData,version){
  assert.ok(['1.3.1','1.4.2'].includes(version));
  assert.equal(path.resolve(profile),path.resolve(appData,'Tune'),'exact synthetic Tune profile required');
  const parent=fs.realpathSync(appData),stat=fs.lstatSync(profile);
  assert.ok(stat.isDirectory()&&!stat.isSymbolicLink(),'regular synthetic profile directory required');
  assert.equal(fs.realpathSync(profile),path.join(parent,'Tune'));
  const expected=profileHashes(profile);
  const archive=fs.mkdtempSync(path.join(parent,'Tune-ci-verified-'+version+'-'));
  assert.equal(path.dirname(fs.realpathSync(archive)),parent);
  const target=path.join(archive,'profile');
  assert.ok(!fs.existsSync(target),'new same-volume archive only');
  fs.renameSync(profile,target);
  assert.ok(!fs.existsSync(profile),'next fixture starts with no previous active profile');
  assert.deepEqual(profileHashes(target),expected,'all verified profile bytes retained on same volume');
  return target;
}
async function cutover(fixture,old,targetSetup){
  const nsis=path.join(process.env.LOCALAPPDATA,'Programs','Tune'),oldExe=path.join(nsis,'Tune.exe'),oldUninstall=path.join(nsis,'Uninstall Tune.exe');
  const profile=path.join(process.env.APPDATA,'Tune'),instRoot=path.join(fixture,'cutover-'+old.version),inst={root:instRoot,exe:path.join(instRoot,'current','Tune.exe'),stub:path.join(instRoot,'Tune.exe'),update:path.join(instRoot,'Update.exe')};
  assert.ok(!fs.existsSync(profile)&&!fs.existsSync(oldExe)&&!fs.existsSync(instRoot)&&serviceAbsent(),'fresh runner cutover required');
  const installer=path.join(ROOT,old.folder,'Tune-Setup-'+old.version+'.exe');
  assert.equal(hash(installer),old.hash,'published baseline installer digest');
  fs.mkdirSync(profile,{recursive:true});
  const marker='TUNE_POC_'+crypto.randomUUID(),id=crypto.randomUUID();
  fs.writeFileSync(path.join(profile,'settings.json'),JSON.stringify({lang:'he',sound:false}));
  fs.writeFileSync(path.join(profile,'history.json'),JSON.stringify([{id,action:'service',detail:{installed:true},at:new Date().toISOString()}]));
  dpapi('write',marker);
  assert.ok(fs.existsSync(path.join(profile,'Local State')),'Chromium profile key persisted before old Setup');
  dpapi('read',marker);
  let expected=profileHashes(profile),previousHistory=readHistory(profile);
  console.log('PASS pre-NSIS isolated DPAPI profile preflight '+old.version);
  const setupStarted=Date.now();
  const oldChild=Native(installer,['/S']);
  await until('NSIS install exits',()=>oldChild.exitCode!==null,240);assert.equal(oldChild.exitCode,0);
  assert.equal(installedVersion(oldExe),old.version);assert.equal(installedPids(oldExe).length,0,'old installer may not launch live updater');
  if(old.version==='1.3.1'){
    const legacy=await until('legacy registered service',()=>runExe('powershell.exe',['-NoProfile','-Command',"(Get-CimInstance Win32_Service -Filter \"Name='TuneService'\").PathName"]).trim(),120);
    assert.match(legacy,/Tune Service[\\/]TuneService\.exe/i);
  }else{
    const oldService=await until('old service running',()=>serviceSnapshot(),120);assert.equal(oldService.version,old.service);
  }
  // Old setup must not corrupt an existing protected profile. Prove its actual encrypted
  // bytes before setup, then re-read after the old setup before making the backup.
  const afterSetup=profileHashes(profile);assertNonHistoryBytes(afterSetup,expected);
  previousHistory=observeLegacyHistory(previousHistory,()=>readHistory(profile),old.version,'setup',setupStarted);
  expected=afterSetup;
  dpapi('read',marker);
  // Chromium may update Local State bookkeeping on a successful read; backup the exact
  // post-read bytes, and still demand identical settings/history/licence bytes.
  const afterRead=profileHashes(profile);
  for(const name of ['settings.json','history.json','license.bin'])assert.equal(afterRead[name],expected[name]);
  expected=afterRead;
  const backup=path.join(fixture,'nsis-profile-backup-'+old.version);
  fs.cpSync(profile,backup,{recursive:true,errorOnExist:true,force:false});assert.deepEqual(profileHashes(backup),expected);
  const removeStarted=Date.now();
  const un=Native(oldUninstall,['/S']);await until('old NSIS uninstall exits',()=>un.exitCode!==null,180);assert.equal(un.exitCode,0);
  await until('old NSIS app and service removed before new Setup',()=>!fs.existsSync(oldExe)&&!fs.existsSync(oldUninstall)&&serviceAbsent(),120);
  const remnants=runExe('powershell.exe',['-NoProfile','-Command',"$un=@(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -match '^Tune(?:\\s|$)'}); $links=@([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs')) | Where-Object {Test-Path -LiteralPath (Join-Path $_ 'Tune.lnk')}; if($un.Count -eq 0 -and @($links).Count -eq 0){'absent'}else{'present'}"]).trim();
  assert.equal(remnants,'absent','old uninstall entry and shortcuts removed before new Setup');
  // Keep the verified backup immutable. Only a known successful removal record can change
  // existing history; if the entire profile was removed, restore the exact verified backup.
  assert.deepEqual(profileHashes(backup),expected,'original backup preserved after old uninstall');
  if(!fs.existsSync(profile)){
    fs.cpSync(backup,profile,{recursive:true,errorOnExist:true,force:false});
    assert.deepEqual(profileHashes(profile),expected,'restored complete verified backup');
  }else{
    assertNonHistoryBytes(profileHashes(profile),expected);
    observeLegacyHistory(previousHistory,()=>readHistory(profile),old.version,'remove',removeStarted);
  }
  const preservedHistory=readHistory(profile);
  const setup=Native(targetSetup,['--silent','--installto',instRoot]);await until('Velopack Setup exits',()=>setup.exitCode!==null,240);assert.equal(setup.exitCode,0);
  assert.equal(installedVersion(inst.exe),'1.4.3');assert.ok(serviceAbsent(),'new setup does not opt in to elevated service');
  let app=await openStub(inst);
  try{
    const settings=await app.evalJS('window.tune.getSettings()');assert.equal(settings.lang,'he');assert.equal(settings.sound,false);
    const migratedHistory=await app.evalJS('window.tune.getHistory()');
    assert.deepEqual(migratedHistory.slice(0,preservedHistory.length),preservedHistory,'all original and legitimate legacy audit rows survived migration');
    assert.ok(migratedHistory.some(h=>h.id===id));
    const licensing=await app.evalJS('window.tune.licenseStatus()');assert.equal(licensing.data.storage,'dpapi');
    // Legacy settings have no onboarding decision. Wait for the renderer effect to
    // open the actual prompt (a one-off DOM check can miss it); verify the skip persisted.
    assert.equal(settings.onboarding.status,null,'old profile must initially require a current policy decision');
    await until('old-profile onboarding prompt is available',()=>app.evalJS("!!document.querySelector('[data-onboarding-skip]:not([disabled])')"));
    await app.evalJS("document.querySelector('[data-onboarding-skip]').click()");
    await until('old-profile onboarding skip completes',async()=>{
      const saved=await app.evalJS('window.tune.getSettings()');
      return saved.onboarding.status==='deferred'&&await app.evalJS("!document.querySelector('[data-onboarding-skip]')");
    });
    const deferred=await app.evalJS('window.tune.getSettings()');
    assert.equal(deferred.lang,'he');assert.equal(deferred.sound,false);
    assert.ok(Object.values(deferred.onboarding.consent).every(value=>value===false));
    await go(app,'settings');await button(app,'.setting button.btn-primary','התקן');
    const current=await until('new service explicitly opted in',()=>serviceSnapshot(),180);
    const status=await app.evalJS('window.tune.serviceStatus()');assert.equal(status.current,true);assert.equal(status.needsUpdate,false);
    const manifest=require('../../electron/privilege/service-manifest.json');
    assert.equal(current.version,String(manifest.version));assert.equal(current.sha256.toUpperCase(),manifest.files['TuneService.exe']);
    assert.equal((await app.evalJS('window.tune.uninstallService()',240000)).ok,true);
    await until('explicit new service removal',serviceAbsent,120);
    await closeApp(app,inst);app=null;dpapi('read',marker);
    const removal=Native(inst.update,['--silent','uninstall']);await until('Velopack uninstall exits',()=>removal.exitCode!==null,180);assert.equal(removal.exitCode,0);
    await until('new app removed',()=>!fs.existsSync(inst.exe)&&serviceAbsent(),120);
    dpapi('read',marker);
    assert.deepEqual(readHistory(profile).slice(-preservedHistory.length),preservedHistory,'new service actions did not erase legacy history');
    assert.deepEqual(profileHashes(backup),expected,'backup remained unchanged through migration');
    archiveVerifiedProfile(profile,process.env.APPDATA,old.version);
    console.log('PASS published '+old.version+' manual NSIS uninstall → verified backup → Velopack explicit service and retained profile');
  }finally{if(app){try{app.close();}catch{}stopInstalled(inst.exe)}}
}
async function main(){
  requireAcceptanceRunner();
  const fixture=fs.realpathSync(process.argv[2]),relative=path.relative(fs.realpathSync(process.env.RUNNER_TEMP),fixture);
  assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'isolated runner fixture');
  const feed=path.join(ROOT,'velopack-poc-output','1.4.3','feed'),names=fs.readdirSync(feed).filter(n=>n.endsWith('-Setup.exe'));assert.equal(names.length,1);
  for(const old of OLD)await cutover(fixture,old,path.join(feed,names[0]));
}
if(require.main===module)main().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
module.exports={archiveVerifiedProfile,OLD,profileHashes,assertLegacyHistory,assertNonHistoryBytes,observeLegacyHistory};