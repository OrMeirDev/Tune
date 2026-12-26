'use strict';
const { APP_ID, CHANNEL, verifyManifest, matchesAsset, matchesPending, isNewer } = require('./manifest.cjs');
// Main-owned state: renderer IPC supplies no asset, version, hash, path or URL. A check only
// offers a signed full release. Download/apply are separate deliberate actions; no startup apply.
function createUpdater({ managerFactory, readManifest, verifyDownloaded, publicKey, currentVersion, send, applyAfterQuit, canApply = () => true, now = Date.now, channel = CHANNEL }) {
  let manager = null, offer = null, busy = false, ready = false;
  const emit = status => { try { send(status); } catch { /* a closed window is not a new state */ } };
  const fail = () => { offer = null; ready = false; emit({ state: 'error' }); };
  const authorize = async () => {
    const p = verifyManifest(await readManifest(), publicKey, currentVersion(), now(), channel);
    if (!p) throw new Error('untrusted update metadata');
    return p;
  };
  const getManager = () => {
    if (!manager) manager = managerFactory();
    if (manager.getAppId() !== APP_ID || manager.getCurrentVersion() !== currentVersion()) throw new Error('installed app identity mismatch');
    return manager;
  };
  async function check() {
    if (busy) return true;
    busy = true;
    try {
      const m = getManager(), p = await authorize();
      const info = await m.checkForUpdatesAsync();
      if (!info) {
        if (p.version !== currentVersion()) throw new Error('signed update missing from feed');
        offer = null; ready = false; emit({ state: 'none' }); return true;
      }
      if (!isNewer(p.version, currentVersion()) || info.IsDowngrade !== false || !matchesAsset(info.TargetFullRelease, p)) throw new Error('feed mismatch');
      // Only a full package whose identity is signed. Delta payloads are disabled even if a
      // server advertises them. Keep the returned SDK asset in the main process only.
      offer = { p, info: { TargetFullRelease: { ...info.TargetFullRelease }, DeltasToTarget: [], IsDowngrade: false } };
      ready = false;
      const pending = m.getUpdatePendingRestart();
      if (matchesPending(pending, p) && await verifyDownloaded(p)) {
        ready = true; emit({ state: 'ready', version: p.version });
      } else emit({ state: 'available', version: p.version });
    } catch { fail(); return false; } finally { busy = false; }
    return true;
  }
  async function download() {
    if (busy || !offer || ready) return false;
    busy = true;
    try {
      const m = getManager(), p = await authorize();
      if (!matchesAsset(offer.info.TargetFullRelease, p)) throw new Error('offer expired or changed');
      emit({ state: 'downloading', percent: 0 });
      const activeOffer = offer;
      await m.downloadUpdateAsync(activeOffer.info, percent => {
        if (busy && offer === activeOffer && !ready && Number.isFinite(percent)) emit({ state: 'downloading', percent: Math.max(0, Math.min(100, Math.round(percent))) });
      });
      if (!matchesPending(m.getUpdatePendingRestart(), p) || !(await verifyDownloaded(p))) throw new Error('download hash mismatch');
      ready = true; emit({ state: 'ready', version: p.version }); return true;
    } catch { fail(); return false; } finally { busy = false; }
  }
  async function install() {
    if (busy || !offer || !ready || !canApply()) return false;
    busy = true;
    try {
      const m = getManager(), p = await authorize();
      if (!matchesAsset(offer.info.TargetFullRelease, p) || !matchesPending(m.getUpdatePendingRestart(), p) ||
          !(await verifyDownloaded(p))) throw new Error('ready update no longer authentic');
      if (!canApply()) return false;
      const applied = await applyAfterQuit(() => m.waitExitThenApplyUpdate(offer.info, false, true));
      if (!applied) return false;
      ready = false;
      return true;
    } catch { fail(); return false; } finally { busy = false; }
  }
  return { check, download, install };
}
module.exports = { createUpdater };
