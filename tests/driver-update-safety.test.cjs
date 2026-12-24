// Safety regression for Windows Update drivers. The code generator and the actual request
// routing are tested off Windows. A second set exercises the generated PowerShell with
// fully synthetic stand-ins on the repository's disposable Windows GitHub Actions runner
// only. Never connect to the installed service, Windows Update, or System Protection here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { OPS_TABLE } = require('../electron/privilege/operations.cjs');
const { serviceOpsScript } = require('../electron/privilege/service.cjs');
const { adminHelper } = require('../electron/privilege/admin-session.cjs');
const { encodedCommand, COMMAND_LINE_MAX } = require('../electron/privilege/elevated.cjs');

// Extract the actual body from the shared table; both privileged transports use this body.
const table = OPS_TABLE();
const start = table.indexOf('  drivers = {');
assert.ok(start >= 0, 'driver operation is present');
const first = start + '  drivers = {'.length;
const last = table.indexOf('\n  }\n  enable = {', first);
assert.ok(first >= 0 && last > first, 'driver operation is present');
const driverBody = table.slice(first, last).trim();
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('the generated driver body never accepts third-party terms and guards the whole batch before restoring or downloading', () => {
  assert.doesNotMatch(driverBody, /\.AcceptEula\s*\(/i);
  const terms = driverBody.indexOf("throw 'driver update terms required'");
  const noTerms = driverBody.indexOf('($accepted -isnot [bool]) -or (-not $accepted)');
  const restore = driverBody.indexOf('Checkpoint-Computer');
  const download = driverBody.indexOf('CreateUpdateDownloader');
  const install = driverBody.indexOf('CreateUpdateInstaller');
  assert.ok(terms >= 0 && noTerms >= 0 && noTerms < restore && terms < restore && restore < download && download < install);
});

test('the generated driver body refuses unverifiable restore evidence at the privileged boundary', () => {
  assert.doesNotMatch(driverBody, /Enable-ComputerRestore/i, 'driver preflight must not enable protection');
  assert.match(driverBody, /Get-ComputerRestorePoint -ErrorAction Stop/);
  assert.match(driverBody, /Checkpoint-Computer[^\n]+-ErrorAction Stop/);
  assert.match(driverBody, /\$time -le \$now -and \$time -gt \$now\.AddHours\(-24\)/);
  assert.match(driverBody, /\[long\]\$after\.SequenceNumber -eq \[long\]\$before\.SequenceNumber -and \$after\.CreationTime -eq \$before\.CreationTime/);
  assert.match(driverBody, /if \(\$restore -notin @\('created', 'recent'\)\) \{ throw 'driver restore point required' \}/);
  assert.ok(driverBody.indexOf("throw 'driver restore point required'") < driverBody.indexOf('CreateUpdateDownloader'));
});

// Cross-platform contract: exercise the actual generated privileged operation, not a copy.
test('new checkpoint requires a valid pre-read, a post-call timestamp and Tune description', () => {
  const before = driverBody.indexOf('$before = & $newest');
  const started = driverBody.indexOf('$started = (Get-Date).ToUniversalTime()');
  const checkedBefore = driverBody.indexOf('$beforeTime -gt $started');
  const checkpoint = driverBody.indexOf('Checkpoint-Computer');
  const after = driverBody.indexOf('$after = & $newest');
  const newTime = driverBody.indexOf('$time -ge $started');
  const label = driverBody.indexOf("$after.Description -eq 'Tune - before driver update'");
  const created = driverBody.indexOf("$restore = 'created'");
  assert.ok(before >= 0 && before < started && started < checkedBefore && checkedBefore < checkpoint && checkpoint < after);
  assert.ok(after < newTime && after < label && newTime < created && label < created);
  assert.match(driverBody, /\$beforeTime = \[Management\.ManagementDateTimeConverter\]::ToDateTime\(\$before\.CreationTime\)\.ToUniversalTime\(\)/);
  assert.match(driverBody, /if \(\$time -ge \$started -and \$after\.Description -eq 'Tune - before driver update'\) \{ \$restore = 'created' \}/);
  assert.match(driverBody, /\$time -le \$now -and \$time -gt \$now\.AddHours\(-24\)/);
});

test('service and elevation helper use exactly the same guarded body; manual restore is unchanged', () => {
  assert.ok(serviceOpsScript().includes(driverBody));
  const helper = adminHelper('TuneMockNotConnected', 12345);
  assert.ok(helper.includes(driverBody));
  assert.ok(encodedCommand(helper).length + 200 <= COMMAND_LINE_MAX, 'still fits the bounded elevated command line');
  const manual = table.slice(table.indexOf('  restore = {'));
  assert.match(manual, /Enable-ComputerRestore/);
  assert.match(manual, /Tune - manual restore point/);
});

test('guard errors have English and Hebrew UI text, and the blanket restore promise is gone', () => {
  const messages = read('src/i18n.js');
  const formatter = read('src/presentation/format.jsx');
  for (const [key, error] of [['driverRestoreRequired', 'driver restore point required'], ['driverTermsRequired', 'driver update terms required']]) {
    assert.equal(messages.split(`'err.${key}':`).length - 1, 2);
    assert.ok(formatter.includes(`'${error}': t('err.${key}')`));
  }
  assert.doesNotMatch(messages, /A restore point is created before every (?:driver )?install/);
});

// Synthetic behavior fixture. Functions shadow every command in the operation capable of
// contacting the OS. An unexpected COM object or asynchronous callback is refused. Windows
// operations cannot escape the mock. No elevation, service pipe, real driver or restore point.
const WINDOWS_MOCK = String.raw`
$ErrorActionPreference = 'Stop'
$script:events = [System.Collections.Generic.List[string]]::new()
function Trace([string]$entry) { $script:events.Add($entry) }
function Report-Progress($o) {}
$script:now = [DateTime]::SpecifyKind([DateTime]'2026-01-15T13:00:00', [DateTimeKind]::Local)
function Get-Date { $script:now }
function Make-Point([long]$number, [double]$ageHours) {
  [pscustomobject]@{ SequenceNumber = $number; CreationTime = [Management.ManagementDateTimeConverter]::ToDmtfDateTime($script:now.AddHours(-$ageHours)); Description = 'Tune - before driver update' }
}
$script:before = @(Make-Point 10 2)
$script:after = @(Make-Point 11 0)
switch ($caseName) {
  'recent' { $script:after = $script:before }
  'emptyListNewPoint' { $script:before = @() }
  'missing' { $script:after = @() }
  'stale' { $script:before = @(Make-Point 10 25); $script:after = $script:before }
  'future' { $script:after = @(Make-Point 11 -1) }
  'regression' { $script:after = @(Make-Point 9 0) }
  'invalidTimestamp' { $script:after = @([pscustomobject]@{ SequenceNumber = 11; CreationTime = 'not-a-date' }) }
  'oldReadCorrupt' { $script:before = @([pscustomobject]@{ SequenceNumber = 'unknown'; CreationTime = 'not-a-date' }) }
  'higherSeqButOlderTime' { $script:after = @(Make-Point 11 1) }
  'emptyListOldPoint' { $script:before = @(); $script:after = @(Make-Point 11 1) }
  'sameSequenceChangedTime' { $script:after = @(Make-Point 10 0) }
  'beforeTimestampInvalid' { $script:before[0].CreationTime = 'not-a-date' }
  'beforeTimestampFuture' { $script:before = @(Make-Point 10 -1) }
  'foreignNewPoint' { $script:after[0].Description = 'Unrelated installer' }
  'missingNewPointDescription' { $script:after[0].PSObject.Properties.Remove('Description') }
}
$script:reads = 0
function Get-ComputerRestorePoint {
  [CmdletBinding()] param()
  $script:reads++
  Trace ('restoreRead' + $script:reads)
  if ($caseName -eq 'firstReadFails' -and $script:reads -eq 1) { throw 'mock query denied' }
  if ($caseName -eq 'secondReadFails' -and $script:reads -gt 1) { throw 'mock query denied' }
  if ($script:reads -eq 1) { $script:before } else { $script:after }
}
function Checkpoint-Computer {
  [CmdletBinding()] param([string]$Description, [string]$RestorePointType)
  Trace 'checkpoint'
  if ($caseName -eq 'checkpointThrows') { throw 'mock System Protection error' }
}
function Enable-ComputerRestore { throw 'forbidden: no real System Protection change' }
function Start-Sleep { throw 'forbidden: mock always synchronously returns' }
function Add-Type { param([string]$TypeDefinition); throw 'mock callback unavailable' }
$id1 = '11111111-2222-3333-4444-555555555555'
$id2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
function Make-Update($id, $accepted) {
  $u = [pscustomobject]@{ Identity = @{ UpdateID = $id }; EulaAccepted = $accepted }
  $u | Add-Member -MemberType ScriptMethod -Name AcceptEula -Value { Trace 'acceptEula'; throw 'forbidden: no automatic EULA acceptance' }
  $u
}
$script:updates = @((Make-Update $id1 $true), (Make-Update $id2 $true))
switch ($caseName) {
  'termsFalse' { $script:updates[0].EulaAccepted = $false }
  'termsNull' { $script:updates[0].EulaAccepted = $null }
  'termsNonBoolean' { $script:updates[0].EulaAccepted = 'true' }
  'mixedTerms' { $script:updates[1].EulaAccepted = $false }
  'termsUnreadable' { $script:updates[0].PSObject.Properties.Remove('EulaAccepted'); $script:updates[0] | Add-Member -MemberType ScriptProperty -Name EulaAccepted -Value { throw 'mock unreadable EULA metadata' } }
  'unselectedTerms' { $script:updates[1].EulaAccepted = $false }
  'notOffered' { $script:updates = @() }
}
$req = @{ op = 'drivers'; ids = @($id1) }
if ($caseName -eq 'mixedTerms') { $req.ids = @($id1, $id2) }
$script:searcher = [pscustomobject]@{ ServerSelection = 0 }
$script:searcher | Add-Member -MemberType ScriptMethod -Name Search -Value { Trace 'search'; [pscustomobject]@{ Updates = $script:updates } }
$script:session = [pscustomobject]@{}
$script:session | Add-Member -MemberType ScriptMethod -Name CreateUpdateSearcher -Value { $script:searcher }
$script:session | Add-Member -MemberType ScriptMethod -Name CreateUpdateDownloader -Value {
  Trace 'createDownloader'
  $d = [pscustomobject]@{ Updates = $null }
  $d | Add-Member -MemberType ScriptMethod -Name Download -Value { Trace 'download' }
  $d
}
$script:session | Add-Member -MemberType ScriptMethod -Name CreateUpdateInstaller -Value {
  Trace 'createInstaller'
  $i = [pscustomobject]@{ Updates = $null }
  $i | Add-Member -MemberType ScriptMethod -Name Install -Value {
    Trace 'install'
    $r = [pscustomobject]@{ RebootRequired = $false }
    $r | Add-Member -MemberType ScriptMethod -Name GetUpdateResult -Value { [pscustomobject]@{ ResultCode = 2 } }
    $r
  }
  $i
}
function New-Object {
  param([string]$ComObject)
  switch ($ComObject) {
    'Microsoft.Update.Session' { $script:session }
    'Microsoft.Update.UpdateColl' {
      $c = [pscustomobject]@{ Count = 0; Entries = [System.Collections.Generic.List[object]]::new() }
      $c | Add-Member -MemberType ScriptMethod -Name Add -Value { $this.Entries.Add($args[0]); $this.Count = $this.Entries.Count; 0 }
      $c | Add-Member -MemberType ScriptMethod -Name Item -Value { $this.Entries[[int]$args[0]] }
      $c
    }
    default { throw ('forbidden: unexpected mock object ' + $ComObject) }
  }
}
`;

const mockOnlyOnDisposableCI = process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_OS === 'Windows';
function runMock(caseName) {
  // caseName comes solely from the constant cases below. This invocation is never elevated.
  const script = `$caseName = '${caseName}'\n${WINDOWS_MOCK}\ntry { . {\n${driverBody}\n}; $out = @{ ok = $true; restore = $result.restore; results = $result.results } } catch { $out = @{ ok = $false; error = $_.Exception.Message } }\n$out.trace = @($script:events.ToArray()); [Console]::WriteLine(($out | ConvertTo-Json -Depth 8 -Compress))`;
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr || String(r.error || ''));
  return JSON.parse(r.stdout.trim());
}

const mockCases = {
  created: { restore: 'created' }, recent: { restore: 'recent' }, emptyListNewPoint: { restore: 'created' },
  unselectedTerms: { restore: 'created' },
  missing: {}, stale: {}, future: {}, regression: {}, invalidTimestamp: {}, oldReadCorrupt: {},
  firstReadFails: {}, secondReadFails: {}, checkpointThrows: {},
  higherSeqButOlderTime: {}, emptyListOldPoint: {}, sameSequenceChangedTime: {},
  beforeTimestampInvalid: {}, beforeTimestampFuture: {}, foreignNewPoint: {}, missingNewPointDescription: {},
  termsFalse: { terms: true }, termsNull: { terms: true }, termsNonBoolean: { terms: true }, termsUnreadable: { terms: true }, mixedTerms: { terms: true },
  notOffered: { notOffered: true },
};
for (const [name, expected] of Object.entries(mockCases)) {
  test(`generated PowerShell with mocks: ${name}`, { skip: !mockOnlyOnDisposableCI && 'disposable Windows GitHub Actions runner only' }, () => {
    const out = runMock(name);
    assert.equal(out.trace.includes('acceptEula'), false);
    if (expected.restore) {
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.restore, expected.restore);
      assert.ok(out.trace.indexOf('checkpoint') < out.trace.indexOf('download'));
      assert.ok(out.trace.indexOf('download') < out.trace.indexOf('install'));
      return;
    }
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.error, expected.notOffered ? 'none of the selected updates are still offered' : expected.terms ? 'driver update terms required' : 'driver restore point required');
    for (const call of ['createDownloader', 'download', 'createInstaller', 'install']) assert.equal(out.trace.includes(call), false, `${name}: ${call}`);
    if (expected.terms || expected.notOffered) assert.equal(out.trace.includes('checkpoint'), false, `${name}: no restore attempt before terms are confirmed`);
  });
}
