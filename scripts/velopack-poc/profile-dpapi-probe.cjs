'use strict';
// Actual protected-store probe restricted to the disposable hosted runner.
const {requireAcceptanceRunner}=require('./acceptance.cjs');
const path=require('node:path'),{app,safeStorage}=require('electron');
const {runProfileProbe}=require('./dpapi-profile.cjs');
try{console.error('DPAPI synthetic stage reached: guard');requireAcceptanceRunner();
  const [mode,marker]=process.argv.slice(2);
  runProfileProbe({app,safeStorage,profile:path.join(process.env.APPDATA,'Tune'),mode,marker});
}
catch{console.error('FAIL synthetic DPAPI stage: guard');app.exit(1);}