'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('./poc-config.cjs');
const { createUpdater } = require('./controller.cjs');
const { createQuitCoordinator } = require('./quit.cjs');
const { CHANNEL, verifyPackageFile } = require('./manifest.cjs');
function createInstalledUpdater({ app, send, canApply, execPath = process.execPath, platform = process.platform }) {
  // The POC is deliberately not a production transport. Only an explicit staged, local
  // test key/source can enable the packaged app. Never trust environment or renderer settings.
  if (!app.isPackaged || platform !== 'win32' || config.mode !== 'local-poc' ||
      !path.isAbsolute(config.sourceDirectory || '') || typeof config.publicKey !== 'string' ||
      path.basename(path.dirname(execPath)).toLowerCase() !== 'current') {
    return { check: async () => { if (app.isPackaged) { send({ state: 'error' }); return { ok: false, code: 'updateCheckFailed' }; } return false; },
      download: async () => false, install: async () => false };
  }
  const packagesDir = path.join(path.dirname(path.dirname(execPath)), 'packages');
  const { UpdateManager, FileSource } = require('velopack');
  const updater = createUpdater({
    managerFactory: () => new UpdateManager(new FileSource(config.sourceDirectory),
      { AllowVersionDowngrade: false, ExplicitChannel: CHANNEL, MaximumDeltasBeforeFallback: -1 }),
    readManifest: async () => {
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
