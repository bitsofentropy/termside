/** Types shared between the main process, the preload bridge and the renderer. */

export type AuthMethod = 'password' | 'key' | 'agent'

export interface Profile {
  id: string
  name: string
  group: string
  host: string
  port: number
  username: string
  auth: AuthMethod
  privateKeyPath?: string
  /** Id of another profile that is used as a jump host. */
  jumpHostId?: string
  color: string
  /** A shell on this computer instead of a connection. Never saved in the list. */
  local?: boolean
  /** Which local shell, on Windows: "powershell", "pwsh", "cmd" or "wsl:<distribution>". */
  shell?: string
  /** Start the local shell as administrator, on Windows. */
  admin?: boolean
  /** Set by the main process. The secrets themselves never reach the renderer. */
  hasPassword?: boolean
  hasPassphrase?: boolean
}

/** The distribution of a WSL terminal. It has its own files, so it is treated like a server. */
export const wslDistro = (profile: Profile): string | undefined =>
  profile.local && profile.shell?.startsWith('wsl:') ? profile.shell.slice(4) : undefined

/** Whether the files of a session are those of this computer. */
export const hasLocalFiles = (profile: Profile): boolean => !!profile.local && !wslDistro(profile)

/**
 * Whether two profiles lead to the same account, so that a password for one may be sent to the other.
 * The way matters, too: private addresses mean other computers behind another jump host.
 */
export const sameAccount = (a: Profile, b: Profile): boolean =>
  a.host === b.host && a.port === b.port && a.username === b.username && a.jumpHostId === b.jumpHostId

export interface ProfileSecrets {
  password?: string
  passphrase?: string
}

/** `undefined` keeps the stored secret, `null` removes it, a string replaces it. */
export type SecretsPatch = { [K in keyof ProfileSecrets]?: string | null }

/**
 * - `local`: a port on this computer leads to a target that the server can reach (ssh -L)
 * - `remote`: a port on the server leads to a target that this computer can reach (ssh -R)
 * - `dynamic`: a SOCKS5 proxy on this computer that uses the server's network (ssh -D)
 */
export interface Forward {
  id: string
  kind: 'local' | 'remote' | 'dynamic'
  name: string
  /** Where to listen. Only this machine can connect if it is a loopback address. */
  bindHost: string
  bindPort: number
  /** Not used by `dynamic`, where every client chooses its own target. */
  targetHost: string
  targetPort: number
  /** Runs whenever a session of the connection is open. */
  enabled: boolean
}

export interface ForwardView extends Forward {
  /** `idle` means that it is disabled or that no session is open. */
  state: 'idle' | 'active' | 'failed'
  /** Why it failed or, while active, why the last connection through it did not work. */
  problem?: string
}

/** A host from an OpenSSH configuration that can be imported as a connection. */
export interface ImportHost extends Pick<Profile, 'host' | 'port' | 'username' | 'auth' | 'privateKeyPath'> {
  alias: string
  jump?: string
  forwards: number
  /** It was saved as a connection before. */
  exists: boolean
  warning?: 'proxyCommand' | 'git' | 'forwards'
}

export interface ImportPreview {
  path: string
  found: boolean
  hosts: ImportHost[]
  /** The file contains Match blocks that are left out. */
  unsupportedMatch: boolean
}

export type SessionStatus = 'connecting' | 'connected' | 'closed'

export interface SessionState {
  status: SessionStatus
  /** Why the session closed. Missing after a regular logout. */
  error?: string
}

export interface ServerStats {
  /** 0..100, undefined until two samples have been taken. */
  cpu?: number
  cores: number
  memTotal: number
  memUsed: number
  swapTotal: number
  swapUsed: number
  diskTotal: number
  diskUsed: number
  load: [number, number, number]
  uptime: number
  /** Bytes per second, undefined until two samples have been taken. */
  network?: { received: number; sent: number }
}

export interface ServerInfo {
  hostname: string
  os: string
}

export type FileKind = 'file' | 'dir' | 'other'

export interface FileEntry {
  name: string
  path: string
  /** For symlinks this is the kind of the target. */
  kind: FileKind
  isLink: boolean
  size: number
  /** Seconds since epoch. */
  mtime: number
  mode: number
}

export interface DirListing {
  path: string
  mtime: number
  entries: FileEntry[]
}

export interface TextFile {
  path: string
  content: string
  encoding: 'utf8' | 'latin1'
  mtime: number
  size: number
  /** The file could only be read through sudo. */
  sudo: boolean
}

export interface SaveRequest {
  path: string
  content: string
  encoding: TextFile['encoding']
  sudo: boolean
  /** Refuse to overwrite if the file changed since this version was read. */
  expected?: { mtime: number; size: number }
}

export interface Transfer {
  id: string
  sessionId: string
  direction: 'upload' | 'download'
  label: string
  bytes: number
  total: number
  state: 'running' | 'done' | 'failed' | 'cancelled'
  error?: string
  /** Remote directory that received files, so that the UI can refresh it. */
  remoteDir?: string
}

export type PromptRequest = { id: string; title: string } & (
  | {
      kind: 'hostkey'
      host: string
      keyType: string
      fingerprint: string
      /** Present if a different key was trusted before. */
      previous?: string
    }
  | {
      kind: 'fields'
      fields: { label: string; secret: boolean }[]
      canSave?: boolean
      /** Present if the server wrote the labels and this text, so they must not look like ours. */
      serverText?: string
    }
  | { kind: 'overwrite'; names: string[] }
)

/** `null` means that the user dismissed the prompt. */
export type PromptAnswer = { values: string[]; save?: boolean } | null

/** A newer version of Termside. */
export interface Update {
  version: string
  /** The page to download it from. */
  url: string
  /** Whether the app can install it by itself. */
  canInstall: boolean
}
