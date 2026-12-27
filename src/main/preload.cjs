// The page's only way to the backend: see main.ts for the commands, and the renderer's api.ts for
// what they do. Plain JavaScript, since Electron loads it as it is.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('backend', {
  invoke: (command, args) => ipcRenderer.invoke('invoke', command, args),
  // Calls `cb` for each event; returns a function that stops it.
  on(event, cb) {
    const listener = (_, name, payload) => name === event && cb(payload)
    ipcRenderer.on('event', listener)
    return () => void ipcRenderer.off('event', listener)
  }
})
