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
export const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * Reads the directory that a shell reports with OSC 7, such as "file://host/home/me".
 *
 * Any program can print this. On Windows, only paths on a drive are accepted: opening "//host/share"
 * would sign in to a foreign computer.
 */
export function parseCwd(data: string, windows: boolean): string | undefined {
  try {
    const path = decodeURIComponent(/^file:\/\/[^/]*(\/.*)$/.exec(data)?.[1] ?? '')
    if (!windows) return path || undefined
    return /^\/([a-z]:(\/.+)?)\/?$/i.exec(path)?.[1]
  } catch {
    return undefined // malformed escape sequence
  }
}

/** Parses "user@host:port", "host" and "user@[::1]:port". */
export function parseTarget(text: string): { username: string; host: string; port: number } | null {
  const match = /^(?:ssh\s+)?(?:([^@\s]+)@)?(\[[^\]\s]+\]|[^:\s@]+)(?::(\d{1,5}))?$/.exec(text.trim())
  if (!match?.[2]) return null
  const port = Number(match[3] ?? 22)
  if (port < 1 || port > 65535) return null
  return { username: match[1] ?? 'root', host: match[2].replace(/^\[|\]$/g, ''), port }
}
