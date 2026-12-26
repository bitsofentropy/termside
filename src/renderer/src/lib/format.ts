import { hasControls, shellQuote } from '../../../shared/shell'
import { DEFAULT_PORTS, type Profile, type Protocol } from '../../../shared/types'

export function formatBytes(bytes: number, digits = 1): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(digits)} ${units[unit]}`
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days) return `${days}d ${hours}h`
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`
}

export function formatMode(mode: number): string {
  return [6, 3, 0]
    .map((shift) => {
      const bits = (mode >> shift) & 7
      return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`
    })
    .join('')
}

export const dirname = (path: string) => path.replace(/\/[^/]*$/, '') || '/'
export const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1) || '/'
export const joinPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`)

/**
 * Accepts paths such as "C:\Users" and returns them as the app writes them. Characters that Windows
 * does not allow in names are refused, because the path may be used in a command later.
 */
export const parseDrivePath = (path: string): string | undefined =>
  /^([a-z]:(\/[^"<>|*?\p{Cc}]+?)?)\/?$/iu.exec(path.replaceAll('\\', '/'))?.[1]

/**
 * Reads the directory that a shell reports with OSC 7, such as "file://host/home/me".
 *
 * Any program can print this. On Windows, only paths on a drive are accepted: opening "//host/share"
 * would sign in to a foreign computer. Paths with control characters are always refused.
 */
export function parseCwd(data: string, windows: boolean): string | undefined {
  try {
    const path = decodeURIComponent(/^file:\/\/[^/]*(\/.*)$/.exec(data)?.[1] ?? '')
    if (hasControls(path)) return undefined
    if (!windows) return path || undefined
    return parseDrivePath(path.slice(1))
  } catch {
    return undefined // malformed escape sequence
  }
}

/**
 * The command that changes the directory in the shell of a session. Returns undefined for names that
 * cannot be typed safely. They may come from other users of a server.
 */
export function cdCommand(path: string, shell: 'posix' | 'powershell' | 'cmd'): string | undefined {
  if (hasControls(path) || (shell === 'cmd' && path.includes('"'))) return undefined
  // The leading space keeps the command out of the history of most shells.
  if (shell === 'posix') return ` cd ${shellQuote(path)}`
  const native = path.replace(/^([a-z]:)$/i, '$1/').replaceAll('/', '\\')
  return shell === 'cmd'
    ? `cd /d "${native}"`
    : `Set-Location -LiteralPath '${native.replace(/['\u2018-\u201b]/g, '$&$&')}'`
}

/**
 * Removes control characters except tabs and line breaks from a text before it is pasted. Otherwise it
 * could contain the sequence that ends a paste, and the shell would run the rest at once.
 */
export const cleanPaste = (text: string): string => text.replace(/[^\P{Cc}\t\r\n]/gu, '')

type Target = Required<Pick<Profile, 'protocol' | 'username' | 'host' | 'port'>>

/** Parses "user@host:port", "host", "user@[::1]:port" and addresses such as "rdp://host". */
export function parseTarget(text: string): Target | null {
  const match =
    /^(?:(ssh|rdp|vnc):\/\/|ssh\s+)?(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:\s@/]+)(?::(\d{1,5}))?\/?$/i.exec(
      text.trim(),
    )
  if (!match?.[3]) return null
  const protocol = (match[1]?.toLowerCase() ?? 'ssh') as Protocol
  const port = Number(match[4] ?? DEFAULT_PORTS[protocol])
  if (port < 1 || port > 65535) return null
  const username = match[2] ?? (protocol === 'ssh' ? 'root' : '')
  return { protocol, username, host: match[3].replace(/^\[|\]$/g, ''), port }
}
