'use strict';
// Explicit synthetic marker in the fresh disposable runner's installed Tune profile.
// Uses real Electron safeStorage and the real application protected-store implementation.
const { requireAcceptanceRunner } = require('./acceptance.cjs');
requireAcceptanceRunner();
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const { app,safeStorage }=require('electron');
const { createProtectedStore,electronCrypt }=require('../../electron/licensing/protected-store.cjs');
const [mode,marker]=process.argv.slice(2);
assert.ok(['write','read'].includes(mode) && /^TUNE_POC_[a-f0-9-]{36}$/.test(marker||''),'synthetic marker required');
const profile=path.join(process.env.APPDATA,'Tune');
const file=path.join(profile,'license.bin');
const own=path.join(process.env.RUNNER_TEMP,'tune-velopack-dpapi-probe');
fs.mkdirSync(own,{recursive:true}); app.setPath('userData',own);
app.whenReady().then(()=>{
  const store=createProtectedStore({file,crypt:electronCrypt(safeStorage)});
  if(mode==='write'){
    assert.ok(!fs.existsSync(file),'refuse preexisting licence');
    assert.equal(store.write({marker,synthetic:true}).ok,true);
  }
  assert.equal(store.kind(),'dpapi');
  assert.equal(store.read().data?.marker,marker);
  assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)),false);
  console.log('PASS synthetic profile marker encrypted and readable by same Windows user ('+mode+')');
  app.exit(0);
}).catch(e=>{console.error(e.message);app.exit(1);});
