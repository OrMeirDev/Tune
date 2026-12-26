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
  let expected=profileHashes(profile);
  console.log('PASS pre-NSIS isolated DPAPI profile preflight '+old.version);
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
  assert.deepEqual(profileHashes(profile),expected);
  dpapi('read',marker);
  // Chromium may update Local State bookkeeping on a successful read; backup the exact
  // post-read bytes, and still demand identical settings/history/licence bytes.
  const afterRead=profileHashes(profile);
  for(const name of ['settings.json','history.json','license.bin'])assert.equal(afterRead[name],expected[name]);
  expected=afterRead;
  const backup=path.join(fixture,'nsis-profile-backup-'+old.version);
  fs.cpSync(profile,backup,{recursive:true,errorOnExist:true,force:false});assert.deepEqual(profileHashes(backup),expected);
  const un=Native(oldUninstall,['/S']);await until('old NSIS uninstall exits',()=>un.exitCode!==null,180);assert.equal(un.exitCode,0);
  await until('old NSIS app and service removed before new Setup',()=>!fs.existsSync(oldExe)&&!fs.existsSync(oldUninstall)&&serviceAbsent(),120);
  const remnants=runExe('powershell.exe',['-NoProfile','-Command',"$un=@(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -match '^Tune(?:\\s|$)'}); $links=@([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs')) | Where-Object {Test-Path -LiteralPath (Join-Path $_ 'Tune.lnk')}; if($un.Count -eq 0 -and @($links).Count -eq 0){'absent'}else{'present'}"]).trim();
  assert.equal(remnants,'absent','old uninstall entry and shortcuts removed before new Setup');
  // If an old uninstall deleted the profile, restore only the checked synthetic backup from this runner.
  if(!fs.existsSync(profile))fs.cpSync(backup,profile,{recursive:true,errorOnExist:true,force:false});
  assert.deepEqual(profileHashes(profile),expected);
  const setup=Native(targetSetup,['--silent','--installto',instRoot]);await until('Velopack Setup exits',()=>setup.exitCode!==null,240);assert.equal(setup.exitCode,0);
  assert.equal(installedVersion(inst.exe),'1.4.3');assert.ok(serviceAbsent(),'new setup does not opt in to elevated service');
  let app=await openStub(inst);
  try{
    const settings=await app.evalJS('window.tune.getSettings()');assert.equal(settings.lang,'he');assert.equal(settings.sound,false);
    assert.ok((await app.evalJS('window.tune.getHistory()')).some(h=>h.id===id));
    const licensing=await app.evalJS('window.tune.licenseStatus()');assert.equal(licensing.data.storage,'dpapi');
    // Skip the old-user welcome if shown, then use the actual Settings consent.
    if(await app.evalJS("!!document.querySelector('[data-onboarding-skip]')")){
      await app.evalJS("document.querySelector('[data-onboarding-skip]').click()");
      await until('old-profile onboarding skip completes',()=>app.evalJS("!document.querySelector('[data-onboarding-skip]')"));
    }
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
    fs.renameSync(profile,path.join(fixture,'verified-cutover-profile-'+old.version));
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
module.exports={OLD,profileHashes};