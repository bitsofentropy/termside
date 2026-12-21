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
  /** Set by the main process. The secrets themselves never reach the renderer. */
  hasPassword?: boolean
  hasPassphrase?: boolean
}

export interface ProfileSecrets {
  password?: string
  passphrase?: string
}

/** `undefined` keeps the stored secret, `null` removes it, a string replaces it. */
export type SecretsPatch = { [K in keyof ProfileSecrets]?: string | null }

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
  | { kind: 'fields'; text?: string; fields: { label: string; secret: boolean }[]; canSave?: boolean }
  | { kind: 'overwrite'; names: string[] }
)

/** `null` means that the user dismissed the prompt. */
export type PromptAnswer = { values: string[]; save?: boolean } | null
