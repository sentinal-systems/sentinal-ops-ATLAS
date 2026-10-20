const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('atlas', {
  getAtlas: () => ipcRenderer.invoke('get-atlas'),
  runAtlas: () => ipcRenderer.invoke('run-atlas'),
  onAtlasProgress: cb => ipcRenderer.on('atlas-progress', (_e, p) => cb(p)),
  exportReport: () => ipcRenderer.invoke('export-report'),
});
