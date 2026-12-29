import { randomUUID } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { join, posix } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  app,
  type BrowserWindow,
  clipboard,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  nativeImage,
  net,
  safeStorage,
} from 'electron'
import type { IpcCalls, IpcEvents, IpcResult, IpcSends } from '../shared/ipc'
import { KEYBOARDS, keyboardLayout } from '../shared/keyboards'
import { type DesktopSize, hasLocalFiles, type Profile, type PromptAnswer, protocolOf } from '../shared/types'
import { Desktop, type DesktopEvents } from './desktop/desktop'
import { RdpSession } from './desktop/rdp'
import { VncSession } from './desktop/vnc'
import { AppError, toAppError } from './errors'
import type { Connection, TerminalHost } from './host'
import { runAsAdministrator } from './local/elevated'
import { toNative } from './local/local-files'
import { LocalSession } from './local/local-session'
import { listShells } from './local/shells'
import { type Ask, agentSocket } from './ssh/auth'
import type { SessionDeps } from './ssh/clients'
import { type ImportEnv, importHosts, previewImport } from './ssh/config-import'
import { ForwardManager } from './ssh/forwards'
import { KnownHosts } from './ssh/known-hosts'
import * as remote from './ssh/remote-fs'
import { Session, type SessionEvents } from './ssh/session'
import { SshConfig } from './ssh/ssh-config'
import { TransferManager } from './ssh/transfers'
import { ProfileStore } from './store'
import { systemClipboard } from './system-clipboard'
import { createTempFolder } from './temp'
import { findInstallation, LATEST_RELEASE, Updater } from './updates'

type Handlers<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : never
}

// A 32x32 document icon that is shown while dragging files out.
const DRAG_ICON =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAYUlEQVR42u3XQQoAIAgEwH7Yx/ppl3qBnTqntZLILux9EBEshYmc2kS0dQP0KeNUN4QW4IawAFwQVgAccQOAIm4BMMQLAIJ4BWxEHoD2KuadAAHcAQK4AwQQ8AWAKF+80FkdXhl/EswrtQAAAABJRU5ErkJggg=='

export interface IpcContext {
  window: BrowserWindow
  dataDir: string
  setDirtyCount(count: number): void
  /** Asks the user if there are unsaved changes. */
  confirmQuit(): boolean
  /** Quits without asking. */
  quit(): void
}

export function registerIpc(context: IpcContext): { closeAll(): void } {
  const { window, dataDir, setDirtyCount, confirmQuit, quit } = context
  const emit = <K extends keyof IpcEvents>(channel: K, ...args: Parameters<IpcEvents[K]>) => {
    if (!window.isDestroyed()) window.webContents.send('termside:event', channel, ...args)
  }

  // On Linux without a keyring Electron only obfuscates the data. Do not store secrets then.
  const canStoreSecrets = () =>
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')

  const profiles = new ProfileStore(dataDir, {
    available: canStoreSecrets,
    encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
    decrypt: (data) => safeStorage.decryptString(Buffer.from(data, 'base64')),
  })
  const knownHosts = new KnownHosts(join(dataDir, 'known-hosts.json'))
  /** The connections of all tabs: terminals and remote desktops. */
  const sessions = new Map<string, Connection>()
  const forwards = new ForwardManager(
    join(dataDir, 'forwards.json'),
    (profileId) => !!profiles.get(profileId),
    (profileId, views) => emit('forwards:update', profileId, views),
  )

  // --- Prompts -----------------------------------------------------------------------

  const pending = new Map<string, { sessionId?: string; resolve(answer: PromptAnswer): void }>()

  const askFor =
    (sessionId?: string): Ask =>
    (request) =>
      new Promise((resolve) => {
        const id = randomUUID()
        pending.set(id, { sessionId, resolve })
        emit('prompt:request', { ...request, id })
      })

  const answerPrompt = (id: string, answer: PromptAnswer) => {
    pending.get(id)?.resolve(answer)
    pending.delete(id)
  }

  const cancelPrompts = (sessionId: string) => {
    for (const [id, prompt] of pending) {
      if (prompt.sessionId !== sessionId) continue
      answerPrompt(id, null)
      emit('prompt:cancel', id)
    }
  }

  // --- Sessions and transfers -----------------------------------------------------------

  const terminal = (id: string): TerminalHost | undefined => {
    const session = sessions.get(id)
    return session instanceof Desktop ? undefined : (session as TerminalHost | undefined)
  }

  const need = (id: string): TerminalHost => {
    const session = terminal(id)
    if (!session) throw new AppError('EFAIL', 'Not connected')
    return session
  }

  const transfers = new TransferManager(
    (transfer) => emit('transfer:update', transfer),
    async (names) => !!(await askFor()({ kind: 'overwrite', title: '', names })),
  )

  /** Files that were downloaded for a drag, so that a drop inside the app can move them. */
  const dragged = new Map<string, { sessionId: string; path: string }>()

  const sessionDeps = (id: string, profile: Profile): SessionDeps => ({
    knownHosts,
    ask: (request) => {
      // Offer to save a secret only if there is a place for it.
      const canSave = canStoreSecrets() && !!profiles.get(profile.id)
      return askFor(id)(
        request.kind === 'fields' ? { ...request, canSave: canSave && request.canSave } : request,
      )
    },
    findProfile: (profileId) => profiles.get(profileId),
    secret: (profileId, key) => profiles.secret(profileId, key),
    remember: (p, key, value) => {
      if (profiles.get(p.id)) profiles.patchSecrets(p.id, { [key]: value })
    },
  })

  /** Replaces the connection of a tab and reports the state of the new one. */
  const open = (id: string, create: (onState: SessionEvents['state']) => Connection) => {
    sessions.get(id)?.close()
    const session = create((state) => {
      // Ignore the old connection if the tab was already reconnected.
      if (sessions.get(id) !== session) return
      if (state.status === 'closed') {
        sessions.delete(id)
        cancelPrompts(id)
        if (session instanceof Session) void forwards.detach(session)
      } else if (state.status === 'connected' && session instanceof Session) void forwards.attach(session)
      emit('session:state', id, state)
    })
    sessions.set(id, session)
    void session.connect()
  }

  const connect = (id: string, profile: Profile, size: { cols: number; rows: number }) =>
    open(id, (state) => {
      const events: SessionEvents = {
        state,
        data: (data) => emit('session:data', id, data),
        cwd: (path) => emit('session:cwd', id, path),
        stats: (stats) => emit('session:stats', id, stats),
        info: (info) => emit('session:info', id, info),
      }
      if (!profile.local) return new Session(profile, size, sessionDeps(id, profile), events)
      return new LocalSession(profile, size, events, {
        elevate: (args) =>
          runAsAdministrator(process.execPath, app.isPackaged ? args : [app.getAppPath(), ...args]),
      })
    })

  const connectDesktop = (id: string, profile: Profile, size: DesktopSize) =>
    open(id, (state) => {
      const events: DesktopEvents = {
        state,
        data: (data) => emit('desktop:data', id, data),
        frame: (frame) => emit('desktop:frame', id, frame),
        cursor: (cursor) => emit('desktop:cursor', id, cursor),
      }
      const deps = sessionDeps(id, profile)
      if (protocolOf(profile) === 'vnc') return new VncSession(profile, deps, events)
      return new RdpSession(profile, size, deps, events, {
        clipboard: systemClipboard,
        createFolder: createTempFolder,
        transfer: (transfer) => emit('transfer:update', { ...transfer, sessionId: id }),
        files: (files) => emit('desktop:files', id, files),
        createWorker: () => new Worker(join(import.meta.dirname, 'rdp-worker.js')),
        keyboardLayout:
          KEYBOARDS[profile.keyboard ?? ''] ?? keyboardLayout(app.getPreferredSystemLanguages()[0] ?? ''),
      })
    })

  const rdp = (id: string): RdpSession | undefined => {
    const session = sessions.get(id)
    return session instanceof RdpSession ? session : undefined
  }

  const upload = async (id: string, localPaths: string[], remoteDir: string) => {
    const session = need(id)
    const uploads: string[] = []
    for (const path of localPaths) {
      const origin = dragged.get(path)
      if (origin?.sessionId !== id) uploads.push(path)
      else if (posix.dirname(origin.path) !== remoteDir) {
        // Dragged from one folder of a server to another one: move instead of uploading.
        await remote.rename(session, origin.path, posix.join(remoteDir, posix.basename(origin.path)))
      }
    }
    if (uploads.length) await transfers.upload(session, id, uploads, remoteDir)
  }

  const updater = new Updater({
    version: app.getVersion(),
    // Tests use their own address, or an empty one to turn it off.
    url: process.env.TERMSIDE_UPDATE_URL ?? (app.isPackaged ? LATEST_RELEASE : ''),
    // Unlike the one of Node.js, this fetch uses the proxy of the system.
    request: (...args) => net.fetch(...args),
    installation: app.isPackaged
      ? findInstallation(process.execPath, app.runningUnderARM64Translation ? 'arm64' : process.arch)
      : undefined,
    directory: join(dataDir, 'update'),
    onProgress: (percent) => emit('update:progress', percent),
  })

  const importEnv = (): ImportEnv => ({
    home: homedir(),
    username: userInfo().username,
    // On Windows the socket always has a name, even if no agent is running.
    hasAgent: process.platform !== 'win32' && !!agentSocket(),
  })

  const calls: Handlers<IpcCalls> = {
    'app:info': () => ({
      platform: process.platform,
      version: app.getVersion(),
      canStoreSecrets: canStoreSecrets(),
    }),
    'update:find': () => updater.find(),
    'update:prepare': () => updater.prepare(),
    'update:cancel': () => updater.cancel(),
    'update:install': async () => {
      if (!confirmQuit()) return
      await updater.install()
      quit()
    },
    'app:shells': listShells,
    'app:pickKeyFile': async () => {
      const result = await dialog.showOpenDialog(window, {
        defaultPath: join(homedir(), '.ssh'),
        properties: ['openFile', 'showHiddenFiles'],
      })
      return result.filePaths[0] ?? null
    },
    'app:clipboardRead': () => clipboard.readText(),
    'app:clipboardWrite': (text) => clipboard.writeText(text),
    'app:setAppearance': ({ background, foreground }) => {
      window.setBackgroundColor(background)
      if (process.platform !== 'darwin') {
        window.setTitleBarOverlay({ color: background, symbolColor: foreground, height: 43 })
      }
    },
    'app:setDirtyCount': setDirtyCount,

    'profiles:list': () => profiles.list(),
    'profiles:save': (profile, secrets) => {
      profiles.save(profile, secrets)
      return profiles.list()
    },
    'profiles:delete': (id) => {
      profiles.delete(id)
      void forwards.forget(id)
      return profiles.list()
    },

    'sshConfig:read': (path = join(homedir(), '.ssh', 'config')) => {
      const env = importEnv()
      try {
        const config = SshConfig.read(path, env)
        const hosts = previewImport(config, profiles.list(), env)
        return { path, found: true, hosts, unsupportedMatch: config.hasUnsupportedMatch() }
      } catch (error) {
        if (toAppError(error).code !== 'ENOENT') throw error
        return { path, found: false, hosts: [], unsupportedMatch: false }
      }
    },
    'sshConfig:import': async (path, aliases, group) => {
      const env = importEnv()
      const result = importHosts(SshConfig.read(path, env), aliases, group, profiles.list(), env)
      for (const profile of result.profiles) profiles.save(profile, {})
      for (const [id, list] of result.forwards) await forwards.set(id, list)
      return { profiles: profiles.list(), count: result.profiles.length }
    },

    'session:connect': connect,
    'desktop:connect': connectDesktop,
    'desktop:fetchFiles': (id) => rdp(id)?.clipboard.fetchFiles(),
    'session:close': (id) => {
      const session = sessions.get(id)
      session?.close()
    },

    'forwards:get': (profileId) => forwards.views(profileId),
    'forwards:set': (profileId, list) => forwards.set(profileId, list),

    'fs:list': (id, path) => remote.list(need(id), path),
    'fs:mtimes': (id, paths) => remote.mtimes(need(id), paths),
    'fs:resolve': (id, path) => remote.resolvePath(need(id), path),
    'fs:mkdir': (id, path) => remote.mkdir(need(id), path),
    'fs:createFile': (id, path) => remote.createFile(need(id), path),
    'fs:rename': (id, from, to) => remote.rename(need(id), from, to),
    'fs:remove': (id, paths) => remote.remove(need(id), paths),
    'fs:chmod': (id, path, mode) => remote.chmod(need(id), path, mode),
    'fs:readText': async (id, path, sudo) => {
      if (sudo) await remote.unlockSudo(need(id), askFor(id))
      return remote.readText(need(id), path, sudo)
    },
    'fs:writeText': async (id, request) => {
      if (request.sudo) await remote.unlockSudo(need(id), askFor(id))
      return remote.writeText(need(id), request)
    },

    'transfer:upload': upload,
    'transfer:pickAndUpload': async (id, remoteDir) => {
      const { filePaths } = await dialog.showOpenDialog(window, {
        properties: ['openFile', 'multiSelections', 'showHiddenFiles'],
      })
      if (filePaths.length) await transfers.upload(need(id), id, filePaths, remoteDir)
    },
    'transfer:download': async (id, remotePaths) => {
      const { filePaths } = await dialog.showOpenDialog(window, {
        defaultPath: app.getPath('downloads'),
        properties: ['openDirectory', 'createDirectory'],
      })
      if (filePaths[0]) await transfers.download(need(id), id, remotePaths, filePaths[0])
    },
    'transfer:prepareDrag': async (id, remotePaths) => {
      if (hasLocalFiles(need(id).profile)) {
        // These files are already here, so the originals can be dragged.
        const files = remotePaths.map(toNative)
        files.forEach((file, i) => {
          dragged.set(file, { sessionId: id, path: remotePaths[i] as string })
        })
        return files
      }
      const local = await transfers.download(need(id), id, remotePaths, createTempFolder())
      local.forEach((path, i) => {
        dragged.set(path, { sessionId: id, path: remotePaths[i] as string })
      })
      return local
    },
    'transfer:cancel': (id) => {
      transfers.cancel(id)
      for (const session of sessions.values()) {
        if (session instanceof RdpSession) session.clipboard.cancel(id)
      }
    },
  }

  const sends: Handlers<IpcSends> = {
    'session:write': (id, data) => terminal(id)?.write(data),
    'session:resize': (id, cols, rows) => terminal(id)?.resize(cols, rows),
    'session:ack': (id, bytes) => terminal(id)?.ack(bytes),
    'desktop:write': (id, data) => {
      const session = sessions.get(id)
      if (session instanceof VncSession) session.write(data)
    },
    'desktop:input': (id, inputs) => rdp(id)?.input(inputs),
    'desktop:resize': (id, size) => rdp(id)?.resize(size),
    'desktop:drawn': (id) => rdp(id)?.drawn(),
    'desktop:focus': (id, focused) => rdp(id)?.clipboard.setFocus(focused),
    'transfer:startDrag': (files) => {
      // Only files that this process prepared itself may leave the window.
      const [file] = files
      if (!file || !files.every((f) => dragged.has(f))) return
      window.webContents.startDrag({
        file,
        files,
        icon: nativeImage.createFromBuffer(Buffer.from(DRAG_ICON, 'base64')),
      })
    },
    'prompt:answer': answerPrompt,
  }

  // --- Wiring -----------------------------------------------------------------------------

  /** Only our own top-level page may talk to the main process. */
  const isTrusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.senderFrame !== null && event.senderFrame === window.webContents.mainFrame

  ipcMain.handle(
    'termside:call',
    async (event, channel: string, ...args: unknown[]): Promise<IpcResult<unknown>> => {
      if (!isTrusted(event) || !Object.hasOwn(calls, channel)) throw new Error('Unknown call')
      const handler = calls[channel as keyof IpcCalls] as (...args: unknown[]) => unknown
      try {
        return { ok: true, value: await handler(...args) }
      } catch (error) {
        const { code, message } = toAppError(error)
        return { ok: false, code, message }
      }
    },
  )

  ipcMain.on('termside:send', (event, channel: string, ...args: unknown[]) => {
    if (!isTrusted(event) || !Object.hasOwn(sends, channel)) return
    ;(sends[channel as keyof IpcSends] as (...args: unknown[]) => void)(...args)
  })

  return {
    closeAll() {
      updater.close()
      for (const session of [...sessions.values()]) session.close()
      ipcMain.removeHandler('termside:call')
      ipcMain.removeAllListeners('termside:send')
    },
  }
}
