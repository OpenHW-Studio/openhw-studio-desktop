const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openhwDesktop', {
  isDesktop: true,
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('desktop:get-settings'),
  saveSettings: (next) => ipcRenderer.invoke('desktop:save-settings', next),
  probeCli: (customPath) => ipcRenderer.invoke('desktop:probe-cli', customPath),
  installBuiltinCli: () => ipcRenderer.invoke('desktop:install-builtin-cli'),
  installCompilerPack: () => ipcRenderer.invoke('desktop:install-compiler-pack'),
  onCompilerPackProgress: (cb) => {
    const handler = (_ev, payload) => cb(payload);
    ipcRenderer.on('desktop:compiler-pack-progress', handler);
    return () => ipcRenderer.removeListener('desktop:compiler-pack-progress', handler);
  },
  installCore: (coreId) => ipcRenderer.invoke('desktop:install-core', coreId),
  listLibraries: () => ipcRenderer.invoke('desktop:list-libs'),
  searchLibraries: (query) => ipcRenderer.invoke('desktop:search-libs', query),
  installLibrary: (name) => ipcRenderer.invoke('desktop:install-lib', name),
  uninstallLibrary: (name) => ipcRenderer.invoke('desktop:uninstall-lib', name),
  updateAllCores: () => ipcRenderer.invoke('desktop:update-all-cores'),
  openGatewayWindow: () => ipcRenderer.invoke('desktop:open-gateway-window'),
  exportSettings: () => ipcRenderer.invoke('desktop:export-settings'),
  importSettings: () => ipcRenderer.invoke('desktop:import-settings'),
  backupData: () => ipcRenderer.invoke('desktop:backup-data'),
  resetSettings: () => ipcRenderer.invoke('desktop:reset-settings'),
  openDataFolder: () => ipcRenderer.invoke('desktop:open-data-folder'),
  openGatewayGui: () => ipcRenderer.invoke('desktop:open-gateway-gui'),
  getGatewayStatus: () => ipcRenderer.invoke('desktop:gateway-status'),
  startGateway: () => ipcRenderer.invoke('desktop:gateway-start'),
  stopGateway: () => ipcRenderer.invoke('desktop:gateway-stop'),
});
