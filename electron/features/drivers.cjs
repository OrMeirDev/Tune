// Driver updates offered by Windows Update, installing them, and enabling a disabled device.
const { runPS } = require('../infra/powershell.cjs');
const { privileged } = require('../privilege/service.cjs');

// Windows Update's driver catalog: drivers manufacturers publish to Microsoft, already matched to
// this PC's exact hardware IDs by Windows itself.
async function driverUpdates() {
  const response = await runPS(`
$s = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher(); $s.ServerSelection = 2
$r = $s.Search("IsInstalled=0 and Type='Driver'")
$items = @(foreach ($u in $r.Updates) { @{
  id = $u.Identity.UpdateID; title = $u.Title; model = $u.DriverModel; maker = $u.DriverManufacturer; cls = $u.DriverClass
  hwid = $u.DriverHardwareID; date = $(if ($u.DriverVerDate) { $u.DriverVerDate.ToString('yyyy-MM-dd') } else { $null })
  size = [int64]$u.MaxDownloadSize; reboot = [bool]$u.InstallationBehavior.RebootBehavior } })
$result = @{ resultCode = [int]$r.ResultCode; warningCount = [int]$r.Warnings.Count; items = $items }`, { timeoutMs: 5 * 60 * 1000 });
  if (!response.ok) return response;
  const { resultCode, warningCount, items } = response.data || {};
  // A successful COM call can still contain a partial or aborted search.
  if (resultCode !== 2 || warningCount !== 0 || !Array.isArray(items)) {
    return { ok: false, resultCode, warningCount,
      error: `Windows Update incomplete (code ${resultCode ?? '?'}, warnings ${warningCount ?? '?'})` };
  }
  return { ok: true, data: items };
}

const installDrivers = (ids, onProgress) => privileged({ op: 'drivers', ids }, { timeoutMs: 30 * 60 * 1000, onProgress });

const enableDevice = (id) => privileged({ op: 'enable', id: String(id) });

module.exports = { driverUpdates, installDrivers, enableDevice };
