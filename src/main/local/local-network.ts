import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ServerStats } from '../../shared/types'
import { type Counters, NetworkRate, parseCounters } from '../ssh/probe'

const now = () => performance.now() / 1000

/** The same choice of adapters as in the probe for servers. */
function linuxCounters(): Counters {
  const base = '/sys/class/net'
  const counters: Counters = new Map()
  for (const name of readdirSync(base)) {
    const file = (path: string) => join(base, name, path)
    if (!existsSync(file('device')) || existsSync(file('master/device'))) continue
    const read = (path: string) => Number(readFileSync(file(path), 'utf8'))
    counters.set(name, [read('statistics/rx_bytes'), read('statistics/tx_bytes')])
  }
  if (counters.size > 0) return counters
  const lines = readFileSync('/proc/net/dev', 'utf8').split('\n')
  return parseCounters(
    lines.filter((line) => !/^ *(lo:|docker|veth|br-|virbr|tun|tap|wg|ifb|dummy)/.test(line)),
  )
}

/** Reads the output of `netstat -ibn` on macOS. Adapters are called en0, en1 and so on. */
export function parseNetstat(text: string): Counters {
  const counters: Counters = new Map()
  for (const line of text.split('\n')) {
    if (!/^en\d+\s.*<Link#/.test(line)) continue
    // Counted from the end, because the address may be missing: received, ..., sent, collisions
    const values = line.trim().split(/\s+/)
    counters.set(values[0] as string, [Number(values.at(-5)), Number(values.at(-2))])
  }
  return counters
}

/**
 * Windows only tells programs about its counters, not commands, so one PowerShell keeps running and
 * answers every line with the counters. Adapters without a gateway are virtual or not connected.
 * The script must not contain double quotes, because it is passed on the command line.
 */
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  'while ($null -ne [Console]::In.ReadLine()) { try {',
  'foreach ($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {',
  "if ($n.OperationalStatus -ne 'Up' -or $n.NetworkInterfaceType -in 'Loopback', 'Tunnel') { continue }",
  '$g = @($n.GetIPProperties().GatewayAddresses |',
  "Where-Object { $_.Address.ToString() -notin '0.0.0.0', '::' });",
  'if ($g.Count -eq 0) { continue }',
  '$s = $n.GetIPStatistics();',
  "[Console]::WriteLine('N ' + $n.Id + ' ' + $s.BytesReceived + ' ' + $s.BytesSent)",
  "} } catch {}; [Console]::WriteLine('E') }",
].join(' ')

const IDLE = 10_000

/** Shared by all local terminals, and stopped when none of them asks any more. */
class WindowsNetwork {
  private process?: ChildProcess
  private failed = false
  private asked = 0
  private waiting = false
  private idle?: NodeJS.Timeout
  private rate = new NetworkRate()
  private latest: ServerStats['network']

  /** Does not wait for the answer, because PowerShell may need seconds to start. */
  sample(): ServerStats['network'] {
    if (this.failed) return undefined
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.stop(), IDLE).unref()
    // Several terminals ask at different times. Too short intervals would give random values.
    if (!this.process || (!this.waiting && now() - this.asked > 0.9)) {
      this.asked = now()
      this.waiting = true
      this.process ??= this.start()
      this.process.stdin?.write('\n')
    }
    return this.latest
  }

  private start(): ChildProcess {
    const file = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
    const child = spawn(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
      windowsHide: true,
    })
    this.rate = new NetworkRate()
    let rest = ''
    let lines: string[] = []
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      const parts = (rest + text).split(/\r?\n/)
      rest = parts.pop() ?? ''
      for (const line of parts) {
        if (line !== 'E') lines.push(line)
        else {
          this.latest = this.rate.next(parseCounters(lines), now())
          lines = []
          this.waiting = false
        }
      }
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    const ended = () => {
      // It was not stopped by us: company policies may forbid the script, so do not try again.
      if (this.process === child) this.failed = true
      this.latest = undefined
    }
    child.on('error', ended)
    child.on('exit', ended)
    return child
  }

  private stop(): void {
    const child = this.process
    this.process = undefined
    child?.kill()
  }
}

const windows = new WindowsNetwork()

export class LocalNetwork {
  private readonly rate = new NetworkRate()

  async sample(): Promise<ServerStats['network']> {
    try {
      if (process.platform === 'win32') return windows.sample()
      const counters =
        process.platform === 'darwin'
          ? parseNetstat((await promisify(execFile)('/usr/sbin/netstat', ['-ibn'])).stdout)
          : linuxCounters()
      return this.rate.next(counters, now())
    } catch {
      return undefined // the other values are still useful
    }
  }
}
