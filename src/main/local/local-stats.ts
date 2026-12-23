import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readlink, statfs } from 'node:fs/promises'
import * as os from 'node:os'
import { promisify } from 'node:util'
import type { ServerInfo, ServerStats } from '../../shared/types'
import { cpuPercent } from '../ssh/probe'
import { LocalNetwork } from './local-network'

const run = promisify(execFile)

export function localInfo(): ServerInfo {
  const names: Partial<Record<NodeJS.Platform, () => string | undefined>> = {
    linux: () => /^PRETTY_NAME="?([^"\n]*)/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1],
    darwin: () => 'macOS',
    win32: () => os.version(),
  }
  let name: string | undefined
  try {
    name = names[process.platform]?.()
  } catch {
    // unusual distribution
  }
  return { hostname: os.hostname(), os: name || `${os.type()} ${os.release()}` }
}

/** Used memory as the Activity Monitor shows it. The free memory of macOS is always close to 0. */
export function parseVmStat(text: string): number {
  const pageSize = Number(/page size of (\d+)/.exec(text)?.[1] ?? 4096)
  const pages = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0)
  return (
    (pages('Anonymous pages') -
      pages('Pages purgeable') +
      pages('Pages wired down') +
      pages('Pages occupied by compressor')) *
    pageSize
  )
}

async function usedMemory(): Promise<number> {
  if (process.platform === 'darwin') return parseVmStat((await run('vm_stat')).stdout)
  return os.totalmem() - os.freemem() // on Linux without caches
}

export class LocalStats {
  private last?: { busy: number; total: number }
  private readonly network = new LocalNetwork()

  async sample(): Promise<ServerStats> {
    const cpus = os.cpus()
    const sum = { busy: 0, total: 0 }
    for (const { times } of cpus) {
      const busy = times.user + times.nice + times.sys + times.irq
      sum.busy += busy
      sum.total += busy + times.idle
    }
    const cpu = this.last && cpuPercent(this.last, sum)
    this.last = sum

    const disk = await statfs(process.platform === 'linux' ? '/' : os.homedir()).catch(() => null)
    const diskUsed = disk ? (disk.blocks - disk.bfree) * disk.bsize : 0
    const [l1 = 0, l5 = 0, l15 = 0] = os.loadavg()
    return {
      cpu,
      cores: cpus.length || 1,
      memTotal: os.totalmem(),
      memUsed: await usedMemory(),
      swapTotal: 0, // not available on all systems
      swapUsed: 0,
      diskTotal: disk ? diskUsed + disk.bavail * disk.bsize : 0,
      diskUsed,
      load: [l1, l5, l15],
      uptime: os.uptime(),
      network: await this.network.sample(),
    }
  }
}

/** The working directory of a process. Windows has no way to ask for it. */
export async function processCwd(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const path = await readlink(`/proc/${pid}/cwd`)
      return path.endsWith(' (deleted)') ? undefined : path
    }
    if (process.platform === 'darwin') {
      const { stdout } = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])
      return /^n(\/.*)$/m.exec(stdout)?.[1]
    }
  } catch {
    // The shell has just ended.
  }
  return undefined
}
