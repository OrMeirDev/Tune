// Builds the background service into service/bin (bundled with the app as resources/service):
// - LibreHardwareMonitor 0.9.6 (official .NET Framework release, pinned by hash): only the library
//   and the files it needs, plus its MPL-2.0 license;
// - TuneService.exe, compiled with the C# compiler that ships with Windows (.NET Framework 4.8), with
//   its version from electron/privilege/service-version.cjs (the one the app expects);
// - ops.ps1, generated from the same operations Tune runs through the admin session;
// - electron/privilege/service-manifest.json (packed into the app): the SHA-256 of every file above,
//   which the elevated installer checks each copy against inside Program Files (audit TUN-02), and the
//   thumbprint of the certificate TuneService.exe is signed with, when it is.
//
// Signing (audit TUN-09): with a certificate configured, TuneService.exe is signed here, before it is
// hashed; electron-builder is told not to sign it again (package.json win.signExts "!TuneService.exe"),
// which would change the file after its hash was taken. TUNE_SIGN_COMMAND (a command with {file}) is
// for a certificate on a token or in a signing service; otherwise CSC_LINK (the path of a .pfx) and
// CSC_KEY_PASSWORD, the variables electron-builder signs Tune.exe and the installer with.
// TUNE_SIGN_TIMESTAMP_URL adds a timestamp. Without any of them the build is unsigned.
const { execFileSync, execSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'service', 'bin');
const LHM = {
  url: 'https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v0.9.6/LibreHardwareMonitor.zip',
  sha256: '086D9F1B5A99E643EDC2CFAAAC16051685B551E4C5AC0B32A57C58C0E529C001',
  license: 'https://raw.githubusercontent.com/LibreHardwareMonitor/LibreHardwareMonitor/v0.9.6/LICENSE',
  licenseSha256: '1F256ECAD192880510E84AD60474EAB7589218784B9A50BC7CEEE34C2B91F1D5',
  // LibreHardwareMonitorLib.dll and everything it loads; the app's own UI files are left out.
  files: ['LibreHardwareMonitorLib.dll', 'HidSharp.dll', 'BlackSharp.Core.dll', 'DiskInfoToolkit.dll', 'RAMSPDToolkit-NDD.dll',
    'System.Buffers.dll', 'System.Memory.dll', 'System.Numerics.Vectors.dll', 'System.Runtime.CompilerServices.Unsafe.dll',
    'System.Security.AccessControl.dll', 'System.Security.Principal.Windows.dll', 'System.Threading.AccessControl.dll'],
};

const version = require('../electron/privilege/service-version.cjs');

// The C# side of the one version number.
const buildInfo = (v) => {
  if (!/^\d+$/.test(v)) throw new Error(`serviceVersion must be a whole number, not ${v}`);
  return `namespace Tune { static class BuildInfo { public const string Version = "${v}"; } }\n`;
};

// Windows PowerShell with its own modules only (started from PowerShell 7 it would inherit 7's module
// path, where Set-AuthenticodeSignature's module doesn't load).
const powershell = (command) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules'); ${command}`], { encoding: 'utf8', env: process.env }).trim();

// Use the same isolated Windows PowerShell module path for extraction. PowerShell 7's
// Archive module can otherwise be resolved by Windows PowerShell, whose .NET Framework
// lacks the overload it uses. Treat extraction errors as terminating before copying DLLs.
function expandArchive(archive, destination) {
  const literal = (value) => "'" + value.replace(/'/g, "''") + "'";
  powershell(`$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath ${literal(archive)} -DestinationPath ${literal(destination)} -Force`);
}

// The thumbprint of the certificate a file is signed with, or null.
const signerOf = (file) => powershell(`$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint }`) || null;

// Signs TuneService.exe when a certificate is configured; returns the signer's thumbprint, or null.
function signService(file) {
  if (process.env.TUNE_SIGN_COMMAND) {
    execSync(process.env.TUNE_SIGN_COMMAND.split('{file}').join(`"${file}"`), { stdio: 'inherit' });
  } else if (process.env.CSC_LINK) {
    if (!fs.existsSync(process.env.CSC_LINK)) throw new Error('CSC_LINK must be the path of a .pfx file to sign the service');
    const ts = process.env.TUNE_SIGN_TIMESTAMP_URL ? ' -TimestampServer $env:TUNE_SIGN_TIMESTAMP_URL' : '';
    powershell('$c = New-Object Security.Cryptography.X509Certificates.X509Certificate2($env:CSC_LINK, $env:CSC_KEY_PASSWORD); '
      + `$r = Set-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}' -Certificate $c -HashAlgorithm SHA256${ts}; `
      + "if (-not $r.SignerCertificate) { throw \"signing failed: $($r.StatusMessage)\" }");
  } else {
    return null;
  }
  const signer = signerOf(file);
  if (!signer) throw new Error('TuneService.exe is not signed after signing');
  return signer;
}

// Every file the service folder gets, with its SHA-256 (upper-case hex, as Get-FileHash prints it),
// and an id for this exact set (a new folder per build in Program Files).
function manifestOf(dir, v) {
  const files = {};
  for (const name of fs.readdirSync(dir).filter((n) => /\.(exe|dll|ps1|txt)$/i.test(n)).sort()) {
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex').toUpperCase();
  }
  const id = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12);
  return { version: v, id, files };
}

async function download(url, sha256, {fetchImpl=fetch, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
  // Allow two bounded retries only for transient HTTP responses from the exact same
  // pinned source. Every successful response still has to match the original digest;
  // no retry on a permanent HTTP failure, an unexpected checksum, or a network exception.
  for(let attempt=0;attempt<3;attempt++){
    const res=await fetchImpl(url,{signal:AbortSignal.timeout(30000)});
    if(!res.ok){
      const retryable=res.status===429||(res.status>=500&&res.status<=599);
      if(res.body)await res.body.cancel();
      if(retryable&&attempt<2){await sleep(attempt===0?500:1500);continue;}
      throw new Error(`${url}: HTTP ${res.status} (attempt ${attempt+1})`);
    }
    const buf=Buffer.from(await res.arrayBuffer());
    const hash=crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
    if(hash!==sha256)throw new Error(`${url}: unexpected file (sha256 ${hash})`);
    return buf;
  }
}

async function fetchLibreHardwareMonitor() {
  if (LHM.files.every((f) => fs.existsSync(path.join(out, f))) && fs.existsSync(path.join(out, 'LibreHardwareMonitor-LICENSE.txt'))) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lhm-'));
  fs.writeFileSync(path.join(tmp, 'lhm.zip'), await download(LHM.url, LHM.sha256));
  expandArchive(path.join(tmp, 'lhm.zip'), path.join(tmp, 'x'));
  for (const f of LHM.files) fs.copyFileSync(path.join(tmp, 'x', f), path.join(out, f));
  fs.writeFileSync(path.join(out, 'LibreHardwareMonitor-LICENSE.txt'), await download(LHM.license, LHM.licenseSha256));
  fs.rmSync(tmp, { recursive: true, force: true });
}

const csc = () => path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

// TuneService.exe from service/TuneService.cs, with this version compiled in; `defines` only for the
// fault-injection test copy (below).
function compile(exe, defines = []) {
  const gen = fs.mkdtempSync(path.join(os.tmpdir(), 'tune-service-'));
  try {
    fs.writeFileSync(path.join(gen, 'BuildInfo.g.cs'), buildInfo(version));
    execFileSync(csc(), ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${exe}`, ...defines.map((d) => `/define:${d}`),
      '/r:System.ServiceProcess.dll', '/r:System.Web.Extensions.dll', '/r:System.Core.dll',
      ...LHM.files.map((f) => `/r:${path.join(out, f)}`), path.join(root, 'service', 'TuneService.cs'), path.join(root, 'service', 'OperationJournal.cs'), path.join(gen, 'BuildInfo.g.cs')], { stdio: 'inherit' });
  } finally {
    fs.rmSync(gen, { recursive: true, force: true });
  }
}

(async () => {
  if (require.main !== module) return;
  // `--test-faults <folder>`: a copy of the service whose console mode can make one native step of
  // containment fail (TUNE_FAULTS), for scripts/ci/service-containment-check.ps1 on a CI runner. It
  // goes only to that folder: never service/bin, the manifest or the installer.
  const faults = process.argv.indexOf('--test-faults');
  if (faults > 0) {
    const dir = process.argv[faults + 1];
    if (!dir || path.resolve(dir).startsWith(path.resolve(out))) throw new Error('--test-faults needs a folder outside service/bin');
    if (!fs.existsSync(path.join(out, 'LibreHardwareMonitorLib.dll'))) throw new Error('build the service first (npm run build:service)');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(out).filter((n) => /\.(dll|txt)$/i.test(n))) fs.copyFileSync(path.join(out, f), path.join(dir, f));
    compile(path.join(dir, 'TuneService.exe'), ['TUNE_FAULTS']);
    console.log(`service ${version} test copy with fault injection built in ${dir}`);
    return;
  }
  fs.mkdirSync(out, { recursive: true });
  // Left over from the first version, which read the CPU through its own PawnIO module.
  for (const f of ['IntelMSR.bin', 'PawnIO-modules-COPYING.txt']) fs.rmSync(path.join(out, f), { force: true });
  await fetchLibreHardwareMonitor();
  compile(path.join(out, 'TuneService.exe'));
  fs.writeFileSync(path.join(out, 'ops.ps1'), '\ufeff' + require('../electron/system.cjs').serviceOpsScript(), 'utf8');
  const signer = signService(path.join(out, 'TuneService.exe'));
  const manifest = { ...manifestOf(out, version), ...(signer ? { signer } : {}) };
  fs.writeFileSync(path.join(root, 'electron', 'privilege', 'service-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`service ${version} built (${manifest.id}${signer ? `, signed by ${signer}` : ', unsigned'}):`, Object.keys(manifest.files).join(', '));
})().catch((e) => { console.error(e.message || e); process.exit(1); });

module.exports = { buildInfo, manifestOf, expandArchive, download };
