'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('./poc-config.cjs');
const { createUpdater } = require('./controller.cjs');
const { createQuitCoordinator } = require('./quit.cjs');
const { CHANNEL, PRODUCTION_CHANNEL, verifyPackageFile } = require('./manifest.cjs');
const { REPO, productionConfig, readProductionManifest } = require('./production-source.cjs');
function createInstalledUpdater({ app, send, canApply, execPath = process.execPath, platform = process.platform }) {
  // Only the immutable staged build config selects one source. No runtime env or renderer URL.
  let production = false, valid = false;
  try {
    production = config.mode === 'production';
    valid = production ? !!productionConfig(config) :
      config.mode === 'local-poc' && path.isAbsolute(config.sourceDirectory || '') && typeof config.publicKey === 'string';
  } catch { /* invalid configuration disables updates */ }
  if (!app.isPackaged || platform !== 'win32' || !valid ||
      path.basename(path.dirname(execPath)).toLowerCase() !== 'current') {
    return { check: async () => { if (app.isPackaged) { send({ state: 'error' }); return { ok: false, code: 'updateCheckFailed' }; } return false; },
      download: async () => false, install: async () => false };
  }
  const packagesDir = path.join(path.dirname(path.dirname(execPath)), 'packages');
  const { UpdateManager, FileSource, GithubSource } = require('velopack');
  const channel = production ? PRODUCTION_CHANNEL : CHANNEL;
  const updater = createUpdater({
    channel, managerFactory: () => new UpdateManager(production ? new GithubSource(REPO, undefined, false) : new FileSource(config.sourceDirectory),
      { AllowVersionDowngrade: false, ExplicitChannel: channel, MaximumDeltasBeforeFallback: -1 }),
    readManifest: production ? readProductionManifest : async () => {
      const file = path.join(config.sourceDirectory, 'tune-release.json');
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error('invalid release metadata file');
      return JSON.parse(await fs.promises.readFile(file, 'utf8'));
    },
    verifyDownloaded: p => verifyPackageFile(packagesDir, p),
    publicKey: config.publicKey, currentVersion: () => app.getVersion(), send, canApply, applyAfterQuit: createQuitCoordinator(app),
  });
  return { ...updater, check: async () => (await updater.check()) ? true : { ok: false, code: 'updateCheckFailed' } };
}
module.exports = { createInstalledUpdater };
