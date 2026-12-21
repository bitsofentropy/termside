import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Bridge } from '../shared/ipc'

// Everything runs over three fixed Electron channels. The main process looks up the
// logical channel in its handler table and rejects anything it does not know.
// biome-ignore lint/suspicious/noExplicitAny: the Bridge type checks every listener signature
const listeners = new Map<string, Set<(...args: any[]) => void>>()

ipcRenderer.on('termside:event', (_event, channel: string, ...args: unknown[]) => {
  for (const listener of listeners.get(channel) ?? []) listener(...args)
})

const bridge: Bridge = {
  call: (channel, ...args) => ipcRenderer.invoke('termside:call', channel, ...args),
  send: (channel, ...args) => ipcRenderer.send('termside:send', channel, ...args),
  on(channel, listener) {
    const set = listeners.get(channel) ?? new Set()
    listeners.set(channel, set)
    set.add(listener)
    return () => set.delete(listener)
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
}

contextBridge.exposeInMainWorld('termside', bridge)
