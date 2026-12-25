const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('tune', {
  scanHardware: call('hw:scan'),
  cacheGet: call('cache:get'),
  cacheSet: call('cache:set'),
  driverUpdates: call('drv:updates'),
  gpuCheck: call('drv:gpu'),
  installDrivers: call('drv:install'),
  gpuInstaller: call('drv:gpuInstaller'),
  enableDevice: call('dev:enable'),
  biosCheck: call('bios:check'),
  biosDownload: call('bios:download'),
  exportHardware: call('hw:export'),
  openFolder: call('folder:open'),
  serviceStatus: call('service:status'),
  openPawnioInfo: call('service:pawnio-info'),
  serviceLater: call('service:later'),
  installService: call('service:install'),
  uninstallService: call('service:uninstall'),
  adminStatus: call('admin:status'),
  adminStart: call('admin:start'),
  adminStop: call('admin:stop'),
  getSettings: call('settings:get'),
  pickSaveDir: call('settings:pickDir'),
  setLanguage: call('settings:setLang'),
  setSound: call('settings:setSound'),
  setOnboarding: call('settings:setOnboarding'),
  onProgress: (cb) => {
    const handler = (_e, p) => cb(p);
    ipcRenderer.on('task:progress', handler);
    return () => ipcRenderer.removeListener('task:progress', handler);
  },
  junkScan: call('junk:scan'),
  junkClean: call('junk:clean'),
  startupList: call('startup:list'),
  startupToggle: call('startup:toggle'),
  performance: call('perf:get'),
  sensors: call('perf:sensors'),
  measureTake: call('measure:take'),
  measureList: call('measure:list'),
  measureExport: call('measure:export'),
  customerReportExport: call('measure:report'),
  licenseStatus: call('license:status'),
  licenseOwnerStart: call('license:ownerStart'),
  licenseOwnerConfirm: call('license:ownerConfirm'),
  licenseActivate: call('license:activate'),
  licenseRecover: call('license:recover'),
  licenseRetry: call('license:retry'),
  licenseRefresh: call('license:refresh'),
  licenseReset: call('license:reset'),
  recommendations: call('rec:list'),
  applyRecommendation: call('rec:apply'),
  createRestorePoint: call('restore:create'),
  openSystemRestore: call('restore:open'),
  getHistory: call('history:get'),
  recoveryList: call('recovery:list'),
  recoveryReconcile: call('recovery:reconcile'),
  recoveryReconcileAll: call('recovery:reconcileAll'),
  openLink: call('link:open'),
  appVersion: call('app:version'),
  checkAppUpdate: call('update:check'),
  downloadAppUpdate: call('update:download'),
  installAppUpdate: call('update:install'),
  onLicenseChange: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('license:changed', handler);
    return () => ipcRenderer.removeListener('license:changed', handler);
  },
  onAppUpdate: (cb) => {
    const handler = (_e, s) => cb(s);
    ipcRenderer.on('update:status', handler);
    return () => ipcRenderer.removeListener('update:status', handler);
  },
});
