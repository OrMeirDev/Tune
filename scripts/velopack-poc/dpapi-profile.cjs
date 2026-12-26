'use strict';
// Shared by the hosted acceptance probe and isolated synthetic Electron preflight.
// All messages are fixed stage codes; never print a decrypted value or profile path.
const fs=require('node:fs'),path=require('node:path');
const {createProtectedStore,electronCrypt}=require('../../electron/licensing/protected-store.cjs');
async function runProfileProbe({app,safeStorage,profile,mode,marker}){
  let stage='profile';
  const reached=value=>{stage=value;console.error('DPAPI synthetic stage reached: '+stage);};
  try{
    reached('profile');
    if(!['write','read'].includes(mode)||!/^TUNE_POC_[a-f0-9-]{36}$/.test(marker||''))throw Error();
    const stat=fs.lstatSync(profile);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw Error();
    const file=path.join(profile,'license.bin');
    app.setName('Tune');app.setPath('userData',profile);
    reached('ready');await app.whenReady();
    const store=createProtectedStore({file,crypt:electronCrypt(safeStorage)});
    reached('availability');if(store.kind()!=='dpapi')throw Error();
    if(mode==='write'){
      reached('write');if(fs.existsSync(file)||!store.write({marker,synthetic:true}).ok)throw Error();
    }
    reached('read');if(store.read().data?.marker!==marker)throw Error();
    reached('plaintext');if(fs.readFileSync(file).includes(Buffer.from(marker)))throw Error();
    console.log('PASS synthetic profile marker encrypted and readable by same Windows user ('+mode+')');
    // Graceful Electron shutdown is mandatory: app.exit() skips Chromium Local State
    // persistence, leaving an encrypted license.bin whose profile key was never saved.
    reached('quit');app.quit();
  }catch{
    console.error('FAIL synthetic DPAPI stage: '+stage);
    app.exit(1);
  }
}
module.exports={runProfileProbe};