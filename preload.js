const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('todoAPI', {
  loadData: () => ipcRenderer.invoke('data:load'),
  saveData: (data) => ipcRenderer.invoke('data:save', data),
  purgeRecycle: () => ipcRenderer.invoke('recycle:purge'),
  hideWindow: () => ipcRenderer.invoke('window:hide'),
  quitApp: () => ipcRenderer.invoke('window:quit'),
  setLocked: (locked) => ipcRenderer.invoke('window:set-locked', locked),
  setTransparency: (value) => ipcRenderer.invoke('window:set-opacity', value),
  getStartup: () => ipcRenderer.invoke('window:get-startup'),
  setStartup: (enabled) => ipcRenderer.invoke('window:set-startup', enabled),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  startUpdate: () => ipcRenderer.invoke('update:start'),
  onUpdateAvailable: (cb) => ipcRenderer.on('update:available', (_e, info) => cb(info)),
  onUpdateProgress: (cb) => ipcRenderer.on('update:progress', (_e, progress) => cb(progress)),
  onUpdateError: (cb) => ipcRenderer.on('update:error', (_e, message) => cb(message)),
  onUpdateToast: (cb) => ipcRenderer.on('update:toast', (_e, message) => cb(message)),
  onLockedChanged: (cb) => ipcRenderer.on('window:locked-changed', (_e, locked) => cb(locked)),
  onOpenRecycle: (cb) => ipcRenderer.on('window:open-recycle', cb),
  onOpenSettings: (cb) => ipcRenderer.on('window:open-settings', cb),
  onToast: (cb) => ipcRenderer.on('window:toast', (_e, msg) => cb(msg)),
});
