const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

// Exercise the real build script's extraction function with a subprocess spy, without
// downloading an archive or invoking PowerShell on the developer's system.
function loadBuild(execFileSync) {
  const filename = path.join(__dirname, '../scripts/build-service.cjs');
  const module = { exports: {} };
  const fakeRequire = (name) => name === 'child_process' ? { execFileSync } :
    name === '../electron/privilege/service-version.cjs' ? '1' : require(name);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: fakeRequire, module, __dirname: path.dirname(filename), process,
  }, { filename });
  return module.exports;
}

test('archive extraction isolates legacy PowerShell modules and fails fast', () => {
  const calls = [];
  const { expandArchive } = loadBuild((...args) => { calls.push(args); return ''; });
  expandArchive("C:/tmp/it's ready/source.zip", "C:/tmp/it's ready/x");
  assert.equal(calls.length, 1);
  const [exe, args] = calls[0];
  assert.equal(exe, 'powershell.exe');
  assert.equal(Array.from(args).slice(0, 3).join(' '), '-NoProfile -NonInteractive -Command');
  assert.match(args[3], /\$env:PSModulePath=\[IO.Path\]::Combine\(\$PSHOME,'Modules'\);/);
  assert.match(args[3], /\$ErrorActionPreference = 'Stop';/);
  assert.match(args[3], /Expand-Archive -LiteralPath 'C:\/tmp\/it''s ready\/source.zip' -DestinationPath 'C:\/tmp\/it''s ready\/x' -Force/);
});

test('archive extraction propagates a nonzero subprocess exit', () => {
  const error = new Error('archive failed');
  const { expandArchive } = loadBuild(() => { throw error; });
  assert.throws(() => expandArchive('archive.zip', 'out'), (actual) => actual === error);
});

test('Windows PowerShell extracts a local ZIP with a PowerShell 7 module path', {
  skip: process.platform !== 'win32',
}, () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tune-archive-'"));
  const saved = process.env.PSModulePath;
  try {
    process.env.PSModulePath = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'Modules');
    const archive = path.join(dir, 'fixture.zip');
    const destination = path.join(dir, 'extracted');
    fs.writeFileSync(archive, Buffer.from('UEsDBBQAAAAAAMFBmF2sqpMbFwAAABcAAAALAAAAZml4dHVyZS50eHRUdW5lIGV4dHJhY3Rpb24gZml4dHVyZVBLAQIUAxQAAAAAAMFBmF2sqpMbFwAAABcAAAALAAAAAAAAAAAAAACAAQAAAABmaXh0dXJlLnR4dFBLBQYAAAAAAQABADkAAABAAAAAAAA=', 'base64'));
    const { expandArchive } = require('../scripts/build-service.cjs');
    expandArchive(archive, destination);
    assert.equal(fs.readFileSync(path.join(destination, 'fixture.txt'), 'utf8'), 'Tune extraction fixture');
    assert.throws(() => expandArchive(path.join(dir, 'missing.zip'), destination));
  } finally {
    if (saved === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
