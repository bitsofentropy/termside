import type { ServerInfo, ServerStats } from '../../shared/types'

/**
 * A tiny POSIX shell loop that runs in a second channel of the SSH connection. It answers
 * one-letter requests, so nothing has to be installed on the server and the interactive
 * shell is left alone.
 *
 * The working directory is found without shell integration: the probe and the interactive
 * shell are children of the same sshd process, so the sibling that owns a pseudo terminal
 * is the shell, and /proc tells where it currently is.
 *
 * Rules for this script: no single quotes and no newlines, so that it can be passed as one
 * quoted argument through any login shell (bash, zsh, fish, csh, ...).
 */
const SIBLING = [
  's=',
  'for c in $(cat /proc/$PPID/task/$PPID/children 2>/dev/null || pgrep -P $PPID 2>/dev/null)',
  'do case $(readlink /proc/$c/fd/0 2>/dev/null) in /dev/pts/*|/dev/tty*) s=$c',
  'return',
  'esac',
  'done',
].join('; ')

/** Commands that write the process id of the shell into $s. */
const script = (findShell: string) =>
  [
    'export LC_ALL=C',
    's=',
    `find_shell() { ${findShell}; }`,
    'echo "I $(hostname 2>/dev/null || cat /proc/sys/kernel/hostname)|$( (. /etc/os-release && echo "$PRETTY_NAME") 2>/dev/null || uname -sr)"',
    '[ -r /proc/stat ] || exit 0',
    'n=$(grep -c "^processor" /proc/cpuinfo)',
    'while read -r q',
    'do case $q in ' +
      'c) [ -n "$s" ] && [ -d /proc/$s ] || find_shell; ' +
      '[ -n "$s" ] && echo "C $(readlink /proc/$s/cwd 2>/dev/null)";; ' +
      's) echo "S $n"; read -r l </proc/stat; echo "$l"; ' +
      'grep -E "^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):" /proc/meminfo; ' +
      'read -r l </proc/loadavg; echo "L $l"; read -r l </proc/uptime; echo "U $l"; ' +
      'echo "D $(df -Pk / 2>/dev/null | tail -n 1)"; echo E;; ' +
      'esac',
    'done',
  ].join('; ')

export const PROBE_COMMAND = `exec /bin/sh -c '${script(SIBLING)}'`

/**
 * WSL starts every command on its own, so the shell is no sibling. It is the first process with a
 * variable that only this terminal has.
 */
export const wslProbeScript = (marker: string) =>
  script(`s=$(grep -l ${marker} /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 | sort -n | head -n 1)`)

interface CpuTimes {
  busy: number
  total: number
}

export function parseCpu(line: string): CpuTimes {
  // user nice system idle iowait irq softirq steal (guest time is part of user time)
  const t = line.trim().split(/\s+/).slice(1, 9).map(Number)
  const total = t.reduce((a, b) => a + b, 0)
  return { busy: total - (t[3] ?? 0) - (t[4] ?? 0), total }
}

export function cpuPercent(previous: CpuTimes, current: CpuTimes): number | undefined {
  const total = current.total - previous.total
  if (total <= 0) return undefined
  return Math.min(100, Math.max(0, ((current.busy - previous.busy) / total) * 100))
}

/** Turns the line-based output of the probe into events. */
export class ProbeParser {
  private rest = ''
  private block: string[] | null = null
  private lastCpu?: CpuTimes

  constructor(
    private readonly on: {
      info(info: ServerInfo): void
      cwd(path: string): void
      stats(stats: ServerStats): void
    },
  ) {}

  push(text: string): void {
    const lines = (this.rest + text).split('\n')
    this.rest = lines.pop() ?? ''
    for (const line of lines) this.line(line)
  }

  private line(line: string): void {
    if (this.block) {
      if (line !== 'E') this.block.push(line)
      else {
        this.on.stats(this.parseStats(this.block))
        this.block = null
      }
    } else if (line.startsWith('S ')) {
      this.block = [line]
    } else if (line.startsWith('C /') && !line.endsWith(' (deleted)')) {
      this.on.cwd(line.slice(2))
    } else if (line.startsWith('I ')) {
      const split = line.indexOf('|')
      this.on.info({ hostname: line.slice(2, split), os: line.slice(split + 1) })
    }
  }

  private parseStats(lines: string[]): ServerStats {
    const find = (prefix: string) => lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? ''
    const kb = (key: string) => (Number.parseInt(find(`${key}:`), 10) || 0) * 1024
    const numbers = (text: string) => text.trim().split(/\s+/).map(Number)

    const cpuNow = parseCpu(find('cpu') && `cpu${find('cpu')}`)
    const cpu = this.lastCpu && cpuPercent(this.lastCpu, cpuNow)
    this.lastCpu = cpuNow

    const memTotal = kb('MemTotal')
    // MemAvailable is missing on kernels before 3.14.
    const available = kb('MemAvailable') || kb('MemFree') + kb('Buffers') + kb('Cached')
    const swapTotal = kb('SwapTotal')
    // df columns: filesystem, size, used, available, capacity, mount point
    const disk = find('D ').trim().split(/\s+/)
    const [l1 = 0, l5 = 0, l15 = 0] = numbers(find('L ')).slice(0, 3)
    return {
      cpu,
      cores: Number(find('S ')) || 1,
      memTotal,
      memUsed: memTotal - available,
      swapTotal,
      swapUsed: swapTotal - kb('SwapFree'),
      // Like df, count only the space that users can fill (some of it is reserved for root).
      diskTotal: ((Number(disk[2]) || 0) + (Number(disk[3]) || 0)) * 1024,
      diskUsed: (Number(disk[2]) || 0) * 1024,
      load: [l1, l5, l15],
      uptime: numbers(find('U '))[0] || 0,
    }
  }
}
