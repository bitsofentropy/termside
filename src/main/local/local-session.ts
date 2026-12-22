import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir, hostname, userInfo } from 'node:os'
import { type Profile, wslDistro } from '../../shared/types'
import { AppError } from '../errors'
import type { HostFiles, TerminalHost } from '../host'
import { ProbeParser, wslProbeScript } from '../ssh/probe'
import { HIGH_WATER, LOW_WATER, type SessionEvents, STATS_INTERVAL } from '../ssh/session'
import { type Elevate, openElevated } from './elevated'
import { localFiles } from './local-files'
import { LocalStats, localInfo, processCwd } from './local-stats'
import { collect, ShellFiles } from './shell-files'
import { type Pty, type Size, shellCommand, spawnShell, wslCommand } from './shells'

/** What a local session needs from the system. Tests replace it. */
export interface LocalSystem {
  elevate: Elevate
  wslCommand: typeof wslCommand
}

/** A shell on this computer that behaves like a connection to a server. */
export class LocalSession implements TerminalHost {
  readonly profile: Profile
  sudoPassword?: string
  private pty?: Pty
  private closed = false
  private paused = false
  private unacked = 0
  private lastCwd?: string
  private readonly distro?: string
  private readonly stats = new LocalStats()
  private probe?: ChildProcess
  private files?: ShellFiles
  private readonly openFiles = new Set<ShellFiles>()
  private timers: NodeJS.Timeout[] = []
  private cwdTimers: NodeJS.Timeout[] = []
  private readonly system: LocalSystem

  constructor(
    profile: Profile,
    private size: Size,
    private readonly on: SessionEvents,
    system: Pick<LocalSystem, 'elevate'> & Partial<LocalSystem>,
  ) {
    this.profile = { ...profile, username: userInfo().username, host: hostname() }
    this.distro = wslDistro(profile)
    this.system = { wslCommand, ...system }
  }

  async connect(): Promise<void> {
    this.on.state({ status: 'connecting' })
    const marker = `TERMSIDE_TAB=${randomUUID()}`
    try {
      const pty = await this.open(marker)
      // The tab may have been closed during the question for administrator rights.
      if (this.closed) return pty.kill()
      this.pty = pty
      pty.onData((data) => {
        const bytes = Buffer.from(data as string)
        this.unacked += bytes.length
        if (this.unacked > HIGH_WATER && !this.paused) {
          this.paused = true
          pty.pause()
        }
        this.on.data(bytes)
      })
      pty.onExit(() => {
        this.pty = undefined
        this.close()
      })
    } catch (error) {
      this.close(error instanceof Error ? error.message : String(error))
      return
    }
    this.on.state({ status: 'connected' })
    if (this.distro) this.startProbe(marker)
    else this.on.info(localInfo())
    const sample = () => void this.reportStats()
    sample()
    // The second sample follows quickly because CPU usage needs a difference.
    this.timers = [
      setTimeout(sample, 500),
      setInterval(sample, STATS_INTERVAL),
      setInterval(() => void this.reportCwd(), STATS_INTERVAL),
    ]
    void this.reportCwd()
  }

  private open(marker: string): Promise<Pty> {
    const { shell, admin } = this.profile
    if (this.distro) {
      const [name = '', value = ''] = marker.split('=')
      const command = this.system.wslCommand(this.distro)
      // WSLENV lists the variables that WSL passes on.
      const names = [process.env.WSLENV, name, 'COLORTERM', 'TERM_PROGRAM'].filter(Boolean).join(':')
      return spawnShell({ ...command, env: { [name]: value, WSLENV: names } }, this.size)
    }
    if (admin) return openElevated(shell ?? 'powershell', this.size, this.system.elevate)
    return spawnShell(shellCommand(shell), this.size)
  }

  /** Starts a command in the distribution. */
  private readonly startInWsl = (command: string[]): ChildProcess => {
    const { file, args } = this.system.wslCommand(this.distro as string, command)
    return spawn(file, args, { windowsHide: true })
  }

  /** The same probe as on servers. It reports the usage of the virtual machine. */
  private startProbe(marker: string): void {
    const probe = this.startInWsl(['/bin/sh', '-c', wslProbeScript(marker)])
    this.probe = probe
    const parser = new ProbeParser({
      info: this.on.info,
      stats: this.on.stats,
      cwd: (path) => this.setCwd(path),
    })
    probe.stdout?.setEncoding('utf8').on('data', (text: string) => {
      if (!this.closed) parser.push(text)
    })
    probe.stderr?.resume()
    probe.stdin?.on('error', () => {})
    const ended = () => {
      this.probe = undefined
    }
    probe.on('error', ended)
    probe.on('close', ended)
  }

  private setCwd(path: string): void {
    if (this.closed || path === this.lastCwd) return
    this.lastCwd = path
    this.on.cwd(path)
  }

  private async reportStats(): Promise<void> {
    if (this.distro) {
      this.probe?.stdin?.write('s\n')
      return
    }
    const stats = await this.stats.sample().catch(() => null)
    if (stats && !this.closed) this.on.stats(stats)
  }

  private async reportCwd(): Promise<void> {
    if (this.distro) {
      this.probe?.stdin?.write('c\n')
      return
    }
    const path = this.pty?.pid && (await processCwd(this.pty.pid))
    if (path) this.setCwd(path)
  }

  write(data: string): void {
    this.pty?.write(data)
    if (/[\r\n]/.test(data)) {
      // A command was submitted: look for a new directory soon instead of on the next tick.
      for (const timer of this.cwdTimers) clearTimeout(timer)
      this.cwdTimers = [80, 400].map((ms) => setTimeout(() => void this.reportCwd(), ms))
    }
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows }
    this.pty?.resize(cols, rows)
  }

  ack(bytes: number): void {
    this.unacked = Math.max(0, this.unacked - bytes)
    if (this.paused && this.unacked < LOW_WATER) {
      this.paused = false
      this.pty?.resume()
    }
  }

  async openSftp(): Promise<HostFiles> {
    if (this.closed) throw new AppError('EFAIL', 'Not connected')
    if (!this.distro) return localFiles
    const files = new ShellFiles(this.startInWsl)
    this.openFiles.add(files)
    files.on('close', () => {
      this.openFiles.delete(files)
      if (this.files === files) this.files = undefined
    })
    return files
  }

  async sftp(): Promise<HostFiles> {
    if (this.files) return this.files
    const files = await this.openSftp()
    if (files instanceof ShellFiles) this.files = files
    return files
  }

  async exec(command: string, input: string): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    const args = ['/bin/sh', '-c', command]
    return collect(
      this.distro ? this.startInWsl(args) : spawn('/bin/sh', args.slice(1), { cwd: homedir() }),
      input,
    )
  }

  close(error?: string): void {
    if (this.closed) return
    this.closed = true
    for (const timer of [...this.timers, ...this.cwdTimers]) clearTimeout(timer)
    this.probe?.kill()
    for (const files of this.openFiles) files.end()
    this.pty?.kill()
    this.on.state({ status: 'closed', error })
  }
}
