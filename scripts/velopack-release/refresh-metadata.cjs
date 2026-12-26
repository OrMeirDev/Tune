'use strict';
// Local metadata renewal only. No package rebuild or publish. The prior signed asset identity
// must verify, the exact original bytes must match, and the approved key cannot change.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {PRODUCTION_CHANNEL,verifyManifest,verifyPackageFile}=require('../../electron/updates/manifest.cjs');
const {productionConfig}=require('../../electron/updates/production-source.cjs');
const {signProductionAsset}=require('../velopack-poc/production.cjs');
function requireRefreshRunner(env=process.env,platform=process.platform){
  if(platform!=='win32'||env.CI!=='true'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.RUNNER_OS!=='Windows'||env.TUNE_VELOPACK_METADATA_REFRESH!=='1'||!env.TUNE_RELEASE_METADATA_KEY_FILE||env.TUNE_VELOPACK_POC==='1') throw Error('metadata refresh requires separate hosted runner approval');
}
async function renew({prior,publicKey,privateKey,packageDir,now=Date.now()}){
  const issued=prior?.payload?.issuedAt,version=prior?.payload?.version;
  if(!Number.isSafeInteger(issued)||issued>now)throw Error('prior issuance not valid');
  const p=verifyManifest(prior,publicKey,version,issued,PRODUCTION_CHANNEL);
  if(!p||!(await verifyPackageFile(packageDir,p)))throw Error('prior signed asset or exact bytes invalid');
  return signProductionAsset({PackageId:p.appId,Version:p.version,Type:'Full',FileName:p.fileName,SHA256:p.sha256,Size:p.size},privateKey,publicKey,now);
}
async function main(){
  requireRefreshRunner();
  const [configPath,priorPath,packageDir,outPath,extra]=process.argv.slice(2);if(!outPath||extra)throw Error('config prior-manifest package-directory output required');
  const runner=fs.realpathSync(process.env.RUNNER_TEMP);
  const within=input=>{const r=fs.realpathSync(input),rel=path.relative(runner,r);assert.ok(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel),'input outside runner temp');return r};
  const config=productionConfig(JSON.parse(fs.readFileSync(within(configPath),'utf8')));
  const prior=JSON.parse(fs.readFileSync(within(priorPath),'utf8'));
  const dir=within(packageDir),outDir=within(path.dirname(path.resolve(outPath)));
  assert.equal(path.basename(outPath),'tune-release.json');
  const envelope=await renew({prior,publicKey:config.publicKey,privateKey:fs.readFileSync(within(process.env.TUNE_RELEASE_METADATA_KEY_FILE)),packageDir:dir});
  fs.writeFileSync(path.join(outDir,'tune-release.json'),JSON.stringify(envelope),{flag:'wx'});
  console.log('PASS exact asset metadata renewed locally; nothing uploaded.');
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
module.exports={renew,requireRefreshRunner};