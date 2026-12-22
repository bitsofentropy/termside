import { spawn } from 'node:child_process'
import { homedir, hostname, userInfo } from 'node:os'
import type { IPty } from 'node-pty'
import type { Profile } from '../../shared/types'
import { AppError } from '../errors'
import type { HostFiles, TerminalHost } from '../host'
import { HIGH_WATER, LOW_WATER, type SessionEvents, STATS_INTERVAL } from '../ssh/session'
import { localFiles } from './local-files'
import { LocalStats, localInfo, processCwd } from './local-stats'
import { powershellArgs } from './powershell'

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: powershellArgs }
  const file = process.env.SHELL || userInfo().shell || '/bin/sh'
  // Apps on macOS do not inherit PATH from a shell, so terminals start login shells there.
  return { file, args: process.platform === 'darwin' ? ['-l'] : [] }
}

function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Settings for this app must not change the programs that are started in its terminals.
    if (value !== undefined && !/^(ELECTRON_|TERMSIDE_|CHROME_DESKTOP$|NODE_ENV$)/.test(key)) env[key] = value
  }
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'Termside'
  // Without a language, shells on macOS cannot show umlauts.
  if (process.platform === 'darwin') env.LANG ??= 'en_US.UTF-8'
  return env
}

/** A shell on this computer that behaves like a connection to a server. */
export class LocalSession implements TerminalHost {
  readonly profile: Profile
  sudoPassword?: string
  private pty?: IPty
  private closed = false
  private paused = false
  private unacked = 0
  private lastCwd?: string
  private readonly stats = new LocalStats()
  private timers: NodeJS.Timeout[] = []
  private cwdTimers: NodeJS.Timeout[] = []

  constructor(
    profile: Profile,
    private size: { cols: number; rows: number },
    private readonly on: SessionEvents,
  ) {
    this.profile = { ...profile, username: userInfo().username, host: hostname() }
  }

  async connect(): Promise<void> {
    this.on.state({ status: 'connecting' })
    try {
      // Loaded on demand: SSH has to work even if the native module does not.
      const { spawn: spawnPty } = await import('node-pty')
      if (this.closed) return
      const { file, args } = defaultShell()
      const pty = spawnPty(file, args, {
        name: 'xterm-256color',
        ...this.size,
        cwd: homedir(),
        env: shellEnv(),
        encoding: process.platform === 'win32' ? undefined : null, // raw bytes, as with SSH
      })
      this.pty = pty
      pty.onData((data: string | Buffer) => {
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
    this.on.info(localInfo())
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

  private async reportStats(): Promise<void> {
    const stats = await this.stats.sample().catch(() => null)
    if (stats && !this.closed) this.on.stats(stats)
  }

  private async reportCwd(): Promise<void> {
    const path = this.pty && (await processCwd(this.pty.pid))
    if (!path || this.closed || path === this.lastCwd) return
    this.lastCwd = path
    this.on.cwd(path)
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
    return localFiles
  }

  sftp = () => this.openSftp()

  exec(command: string, input: string): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', command], { cwd: homedir() })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (d: Buffer) => out.push(d))
      child.stderr.on('data', (d: Buffer) => err.push(d))
      child.on('error', reject)
      child.on('close', (code) =>
        resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }),
      )
      child.stdin.on('error', () => {}) // the command does not have to read its input
      child.stdin.end(input)
    })
  }

  close(error?: string): void {
    if (this.closed) return
    this.closed = true
    for (const timer of [...this.timers, ...this.cwdTimers]) clearTimeout(timer)
    this.pty?.kill()
    this.on.state({ status: 'closed', error })
  }
}
