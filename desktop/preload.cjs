const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbenchDesktop', {
  pickDirectory: () => ipcRenderer.invoke('workbench:directory'),
  openPath: path => ipcRenderer.invoke('workbench:open', path),
  setBadge: count => ipcRenderer.send('workbench:badge', count),
  setTitleBarTheme: dark => ipcRenderer.send('workbench:theme', Boolean(dark)),
  listLiveSources: () => ipcRenderer.invoke('workbench:live-sources'),
  captureLiveFrame: id => ipcRenderer.invoke('workbench:live-frame', id),
  openLiveAudience: () => ipcRenderer.invoke('workbench:live-audience'),
  startLiveOcr: () => ipcRenderer.invoke('workbench:live-start-ocr'),
});
