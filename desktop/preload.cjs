const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('workbenchDesktop', {
  pickDirectory: () => ipcRenderer.invoke('workbench:directory'),
  openPath: path => ipcRenderer.invoke('workbench:open', path),
  setBadge: count => ipcRenderer.send('workbench:badge', count)
});
