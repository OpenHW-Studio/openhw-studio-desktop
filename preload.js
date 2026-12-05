const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('openhwDesktop', {
  isDesktop: true,
  platform: process.platform,
});

