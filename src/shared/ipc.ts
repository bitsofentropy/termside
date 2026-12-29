import type {
  DesktopFrame,
  DesktopInput,
  DesktopSize,
  DirListing,
  Forward,
  ForwardView,
  ImportPreview,
  Profile,
  PromptAnswer,
  PromptRequest,
  RemoteFiles,
  SaveRequest,
  SecretsPatch,
  ServerInfo,
  ServerStats,
  SessionState,
  TextFile,
  Transfer,
  Update,
} from './types'

/** Request/response calls from the renderer to the main process. */
export interface IpcCalls {
  'app:info': () => { platform: string; version: string; canStoreSecrets: boolean }
  /** Asks GitHub for a newer version. */
  'update:find': () => Update | null
  /** Downloads and checks the new version. */
  'update:prepare': () => void
  'update:cancel': () => void
  /** Quits, installs the new version and starts it. Asks before if there are unsaved changes. */
  'update:install': () => void
  /** The shells to choose from. Only Windows has more than the default one. */
  'app:shells': () => string[]
  'app:pickKeyFile': () => string | null
  'app:clipboardRead': () => string
  'app:clipboardWrite': (text: string) => void
  'app:setAppearance': (a: { dark: boolean; background: string; foreground: string }) => void
  'app:setDirtyCount': (count: number) => void

  'profiles:list': () => Profile[]
  'profiles:save': (profile: Profile, secrets: SecretsPatch) => Profile[]
  'profiles:delete': (id: string) => Profile[]

  /** Reads ~/.ssh/config if no path is given. */
  'sshConfig:read': (path?: string) => ImportPreview
  'sshConfig:import': (
    path: string,
    aliases: string[],
    group: string,
  ) => { profiles: Profile[]; count: number }

  'session:connect': (id: string, profile: Profile, size: { cols: number; rows: number }) => void
  /** Opens a remote desktop. It reports its state like other sessions. */
  'desktop:connect': (id: string, profile: Profile, size: DesktopSize) => void
  /** RDP: downloads the files that were copied on the server, and puts them into the clipboard. */
  'desktop:fetchFiles': (id: string) => void
  /** Also for remote desktops. */
  'session:close': (id: string) => void

  'forwards:get': (profileId: string) => ForwardView[]
  'forwards:set': (profileId: string, forwards: Forward[]) => void

  'fs:list': (id: string, path: string) => DirListing
  'fs:mtimes': (id: string, paths: string[]) => (number | null)[]
  'fs:resolve': (id: string, path: string) => string
  'fs:mkdir': (id: string, path: string) => void
  'fs:createFile': (id: string, path: string) => void
  'fs:rename': (id: string, from: string, to: string) => void
  'fs:remove': (id: string, paths: string[]) => void
  'fs:chmod': (id: string, path: string, mode: number) => void
  'fs:readText': (id: string, path: string, sudo: boolean) => TextFile
  'fs:writeText': (id: string, request: SaveRequest) => { mtime: number; size: number }

  'transfer:upload': (id: string, localPaths: string[], remoteDir: string) => void
  'transfer:pickAndUpload': (id: string, remoteDir: string) => void
  'transfer:download': (id: string, remotePaths: string[]) => void
  /** Downloads to a temporary folder so that the files can be dragged out of the window. */
  'transfer:prepareDrag': (id: string, remotePaths: string[]) => string[]
  'transfer:cancel': (transferId: string) => void
}

/** Fire-and-forget messages from the renderer to the main process. */
export interface IpcSends {
  'session:write': (id: string, data: string) => void
  'session:resize': (id: string, cols: number, rows: number) => void
  /** Flow control: the terminal has processed this many bytes. */
  'session:ack': (id: string, bytes: number) => void
  /** VNC: a message for the server. */
  'desktop:write': (id: string, data: Uint8Array) => void
  /** RDP: mouse and keyboard. */
  'desktop:input': (id: string, inputs: DesktopInput[]) => void
  'desktop:resize': (id: string, size: DesktopSize) => void
  /** Flow control of RDP: the last frame was drawn. */
  'desktop:drawn': (id: string) => void
  /** RDP: the clipboard is only shared while the desktop has the focus. */
  'desktop:focus': (id: string, focused: boolean) => void
  'transfer:startDrag': (localPaths: string[]) => void
  'prompt:answer': (promptId: string, answer: PromptAnswer) => void
}

/** Messages from the main process to the renderer. */
export interface IpcEvents {
  'session:data': (id: string, data: Uint8Array) => void
  'session:state': (id: string, state: SessionState) => void
  'session:cwd': (id: string, path: string) => void
  'session:stats': (id: string, stats: ServerStats) => void
  'session:info': (id: string, info: ServerInfo) => void
  /** VNC: messages of the server, after the main process signed in. */
  'desktop:data': (id: string, data: Uint8Array) => void
  'desktop:frame': (id: string, frame: DesktopFrame) => void
  /** RDP: a mouse pointer as a value for CSS. */
  'desktop:cursor': (id: string, cursor: string) => void
  /** RDP: files were copied on the server. */
  'desktop:files': (id: string, files: RemoteFiles) => void
  'forwards:update': (profileId: string, forwards: ForwardView[]) => void
  'transfer:update': (transfer: Transfer) => void
  'update:progress': (percent: number) => void
  'prompt:request': (request: PromptRequest) => void
  'prompt:cancel': (promptId: string) => void
}

export type ErrorCode = 'EACCES' | 'ENOENT' | 'ECONFLICT' | 'EBINARY' | 'ETOOBIG' | 'ECANCELLED' | 'EFAIL'

/** Errors are sent as values because Electron strips custom properties from rejections. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string }

export interface Bridge {
  call<K extends keyof IpcCalls>(
    channel: K,
    ...args: Parameters<IpcCalls[K]>
  ): Promise<IpcResult<ReturnType<IpcCalls[K]>>>
  send<K extends keyof IpcSends>(channel: K, ...args: Parameters<IpcSends[K]>): void
  on<K extends keyof IpcEvents>(channel: K, listener: IpcEvents[K]): () => void
  pathForFile(file: File): string
}
