import { hasControls, shellQuote } from '../../../shared/shell'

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
 * Completes the start of a name as shells do: as far as all names that fit agree. If none fits exactly,
 * upper and lower case do not matter.
 */
export function completeName(start: string, names: string[]): { text: string; matches: string[] } {
  const lower = start.toLowerCase()
  const exact = names.filter((name) => name.startsWith(start))
  const matches = (
    exact.length ? exact : names.filter((name) => name.toLowerCase().startsWith(lower))
  ).toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  // Whole characters, so that no emoji is cut in half
  const [first = [], ...others] = matches.map((name) => [...name])
  const end = first.findIndex((char, i) => others.some((other) => other[i] !== char))
  const common = (end < 0 ? first : first.slice(0, end)).join('')
  return { text: common.length < start.length ? start : common, matches }
}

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

/**
 * What Ctrl or Alt with an arrow key sends on macOS to jump by words: Esc b and Esc f, as in other
 * terminals there. zsh, the default shell of macOS, does not know the sequences of xterm (such as
 * "\e[1;5D") and would insert their end as text.
 */
export function wordJump(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>,
): string | undefined {
  if (event.ctrlKey === event.altKey || event.shiftKey || event.metaKey) return
  return event.key === 'ArrowLeft' ? '\x1bb' : event.key === 'ArrowRight' ? '\x1bf' : undefined
}

/** Parses "user@host:port", "host" and "user@[::1]:port". */
export function parseTarget(text: string): { username: string; host: string; port: number } | null {
  const match = /^(?:ssh\s+)?(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:\s@]+)(?::(\d{1,5}))?$/.exec(text.trim())
  if (!match?.[2]) return null
  const port = Number(match[3] ?? 22)
  if (port < 1 || port > 65535) return null
  return { username: match[1] ?? 'root', host: match[2].replace(/^\[|\]$/g, ''), port }
}
