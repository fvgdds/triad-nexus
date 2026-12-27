const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nexusDesktop', {
  isDesktop: true,
  minimize: () => ipcRenderer.invoke('nexus:window-minimize'),
  toggleMaximize: () => ipcRenderer.invoke('nexus:window-maximize'),
  close: () => ipcRenderer.invoke('nexus:window-close'),
  togglePin: () => ipcRenderer.invoke('nexus:window-pin'),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('nexus:pick-directory', defaultPath),
  openPath: (targetPath) => ipcRenderer.invoke('nexus:open-path', targetPath),
  createShortcut: () => ipcRenderer.invoke('nexus:create-shortcut'),
  openLoginTerminal: (agentId) => ipcRenderer.invoke('nexus:open-login-terminal', agentId),
  getRuntimeInfo: () => ipcRenderer.invoke('nexus:runtime-info')
});
