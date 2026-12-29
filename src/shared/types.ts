/** Types shared between the main process, the preload bridge and the renderer. */

export type AuthMethod = 'password' | 'key' | 'agent'

export const PROTOCOLS = ['ssh', 'rdp', 'vnc'] as const
export type Protocol = (typeof PROTOCOLS)[number]
export const DEFAULT_PORTS: Record<Protocol, number> = { ssh: 22, rdp: 3389, vnc: 5900 }

export interface Profile {
  id: string
  /** Missing means SSH, as in connections of older versions. */
  protocol?: Protocol
  name: string
  group: string
  host: string
  port: number
  /** May be empty for RDP, which asks for it then, and for VNC, where most servers have no users. */
  username: string
  auth: AuthMethod
  privateKeyPath?: string
  /** The keyboard of this computer for RDP, see `KEYBOARDS`. Missing means that it is guessed. */
  keyboard?: string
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

export const protocolOf = (profile: Profile): Protocol => profile.protocol ?? 'ssh'

/** Whether a connection shows a remote desktop. It has no terminal and no files. */
export const isDesktop = (profile: Profile): boolean => protocolOf(profile) !== 'ssh'

/** The distribution of a WSL terminal. It has its own files, so it is treated like a server. */
export const wslDistro = (profile: Profile): string | undefined =>
  profile.local && profile.shell?.startsWith('wsl:') ? profile.shell.slice(4) : undefined

/** Whether the files of a session are those of this computer. */
export const hasLocalFiles = (profile: Profile): boolean => !!profile.local && !wslDistro(profile)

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

/** The place for a remote desktop, in pixels of the screen. */
export interface DesktopSize {
  width: number
  height: number
  /** How much larger than usual the system shows everything, such as 2 on a high-density screen. */
  scale: number
}

/** A part of a remote desktop that changed. */
export interface DesktopFrame {
  screen: { width: number; height: number }
  x: number
  y: number
  width: number
  height: number
  /** RGBA */
  data: Uint8Array
}

/** What the user does on a remote desktop. Only used by RDP. */
export type DesktopInput =
  | { type: 'key'; scancode: number; down: boolean }
  | { type: 'move'; x: number; y: number }
  /** Numbered as in the DOM. */
  | { type: 'button'; button: number; down: boolean }
  | { type: 'wheel'; vertical: boolean; amount: number }
  | { type: 'locks'; scroll: boolean; num: boolean; caps: boolean }
  /** Lets go of everything that is held down. */
  | { type: 'release' }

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

/** Files that were copied on a remote desktop. */
export interface RemoteFiles {
  /** Offered files are too large to download them unasked. Ready ones can be pasted on this computer. */
  state: 'offered' | 'ready' | 'failed'
  label: string
  size: number
  error?: string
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

/** A newer version of Termside. */
export interface Update {
  version: string
  /** The page to download it from. */
  url: string
  /** Whether the app can install it by itself. */
  canInstall: boolean
}
