const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { writeSettingsFile } = require('../electron/infra/settings-file.cjs');

test('local settings replacement is atomic and a failed rename preserves old settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'tune-settings-'));
  try {
    const file = path.join(dir,'settings.json');
    const old = { lang:'he', sound:false, future:{ useful:true } };
    writeSettingsFile(file, old);
    const next = {...old,onboarding:{status:'deferred'}};
    assert.throws(() => writeSettingsFile(file,next,{io:{...fs, renameSync:()=>{throw Error('disk refused');}}}),/disk refused/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),old);
    assert.deepEqual(fs.readdirSync(dir),['settings.json']);
    writeSettingsFile(file,next);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),next);
    // Exclusive open collision does not delete a pre-existing temporary file.
    const collision = file+'.fixed.tmp';
    fs.writeFileSync(collision,'other');
    assert.throws(()=>writeSettingsFile(file,old,{nonce:()=> 'fixed'}),/EEXIST/);
    assert.equal(fs.readFileSync(collision,'utf8'),'other');
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),next);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
