import type { Duplex } from 'node:stream'
import ssh2, {
  type AcceptConnection,
  type ClientChannel,
  type Client as ClientType,
  type RejectConnection,
  type SFTPWrapper,
  type TcpConnectionDetails,
} from 'ssh2'
import type { Profile, ProfileSecrets, ServerInfo, ServerStats, SessionState } from '../../shared/types'
import { AppError } from '../errors'
import type { TerminalHost } from '../host'
import { type Ask, agentSocket, createAuthHandler } from './auth'
import type { KnownHosts } from './known-hosts'
import { PROBE_COMMAND, ProbeParser } from './probe'
import { shellInCommand } from './shell-in'

const CONNECT_TIMEOUT = 20_000
export const STATS_INTERVAL = 2_000
/** Reading from the server pauses while the terminal is this far behind. */
export const HIGH_WATER = 1024 * 1024
export const LOW_WATER = 256 * 1024

export interface SessionDeps {
  knownHosts: KnownHosts
  ask: Ask
  findProfile(id: string): Profile | undefined
  secret(profileId: string, key: keyof ProfileSecrets): string | undefined
  remember(profile: Profile, key: keyof ProfileSecrets, value: string): void
}

export interface SessionEvents {
  state(state: SessionState): void
  data(data: Buffer): void
  cwd(path: string): void
  stats(stats: ServerStats): void
  info(info: ServerInfo): void
}

/** One SSH connection with an interactive shell, SFTP access and server monitoring. */
export class Session implements TerminalHost {
  private clients: ClientType[] = []
  private shell?: ClientChannel
  private probe?: ClientChannel
  private statsTimer?: NodeJS.Timeout
  private cwdTimers: NodeJS.Timeout[] = []
  private sftpPromise?: Promise<SFTPWrapper>
  private unacked = 0
  private closed = false
  private lastCwd?: string
  private size: { cols: number; rows: number }
  sudoPassword?: string
  private readonly listeners = new Map<string, (channel: ClientChannel) => void>()
  private resolveClosed = () => {}
  /** Resolves when the session ends, for work that would otherwise wait forever. */
  readonly whenClosed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve
  })

  constructor(
    readonly profile: Profile,
    size: { cols: number; rows: number },
    private readonly deps: SessionDeps,
    private readonly on: SessionEvents,
    /** Where the shell starts. Only for folders that a probe has reported, so the server has a POSIX shell. */
    private readonly startDir?: string,
  ) {
    this.size = size
  }

  async connect(): Promise<void> {
    this.on.state({ status: 'connecting' })
    try {
      const client = await this.openClient(this.profile, new Set())
      if (this.closed) return
      client.on('tcp connection', this.onTcpConnection)
      await this.openShell(client)
      if (this.closed) return
      this.on.state({ status: 'connected' })
      this.openProbe(client)
    } catch (error) {
      this.close(error instanceof Error ? error.message : String(error))
    }
  }

  private async openClient(profile: Profile, visited: Set<string>): Promise<ClientType> {
    if (visited.has(profile.id)) throw new AppError('EFAIL', 'The jump hosts form a loop')
    visited.add(profile.id)

    let sock: Duplex | undefined
    if (profile.jumpHostId) {
      const jump = this.deps.findProfile(profile.jumpHostId)
      if (!jump) throw new AppError('EFAIL', 'The jump host does not exist anymore')
      const via = await this.openClient(jump, visited)
      sock = await new Promise<Duplex>((resolve, reject) => {
        via.forwardOut('127.0.0.1', 0, profile.host, profile.port, (error, channel) =>
          error ? reject(error) : resolve(channel),
        )
      })
    }
    if (this.closed) throw new AppError('ECANCELLED', 'Cancelled')

    const client = new ssh2.Client()
    this.clients.push(client)

    return new Promise<ClientType>((resolve, reject) => {
      let failure: unknown
      let timer: NodeJS.Timeout | undefined
      const fail = (error: unknown) => {
        clearTimeout(timer)
        failure ??= error
        reject(failure)
        client.end()
      }
      // The timeout covers the network only, not the time the user needs to answer a prompt.
      const armTimeout = () => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new Error('Connection timed out')), CONNECT_TIMEOUT)
      }
      const ask: Ask = async (request) => {
        clearTimeout(timer)
        const answer = await this.deps.ask(request)
        armTimeout()
        return answer
      }
      const auth = createAuthHandler(
        {
          profile,
          ask,
          secret: (key) => this.deps.secret(profile.id, key),
          remember: (key, value) => this.deps.remember(profile, key, value),
        },
        fail,
      )

      client.on('ready', () => {
        clearTimeout(timer)
        auth.succeeded()
        resolve(client)
      })
      client.on('error', (error) => {
        fail(error)
        this.close((failure as Error).message) // the first error is the real cause
      })
      client.on('close', () => {
        fail(new Error('The connection was closed'))
        this.close((failure as Error).message)
      })

      armTimeout()
      client.connect({
        host: profile.host,
        port: profile.port,
        username: profile.username,
        sock,
        agent: profile.auth === 'agent' ? agentSocket() : undefined,
        readyTimeout: 0,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        authHandler: auth.handler,
        hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
          this.verifyHost(profile, key, ask).then((ok) => {
            if (!ok) fail(new AppError('ECANCELLED', 'The host key was not accepted'))
            verify(ok)
          }, fail)
        },
      })
    })
  }

  private async verifyHost(profile: Profile, key: Buffer, ask: Ask): Promise<boolean> {
    const { knownHosts } = this.deps
    const check = knownHosts.check(profile.host, profile.port, key)
    if (check.state === 'trusted') return true
    const answer = await ask({
      kind: 'hostkey',
      title: `${profile.host}:${profile.port}`,
      host: profile.host,
      keyType: check.type,
      fingerprint: check.fingerprint,
      previous: check.previous,
    })
    if (answer) knownHosts.trust(profile.host, profile.port, key)
    return !!answer
  }

  private openShell(client: ClientType): Promise<void> {
    return new Promise((resolve, reject) => {
      const pty = { term: 'xterm-256color', ...this.size }
      const command = this.startDir && shellInCommand(this.startDir)
      const opened = (error: Error | undefined, channel: ClientChannel) => {
        if (error) return reject(error)
        this.shell = channel
        // The window may have been resized while the connection was being set up.
        channel.setWindow(this.size.rows, this.size.cols, 0, 0)
        const forward = (data: Buffer) => {
          this.unacked += data.length
          if (this.unacked > HIGH_WATER) channel.pause()
          this.on.data(data)
        }
        channel.on('data', forward)
        channel.stderr.on('data', forward)
        channel.on('close', () => this.close())
        resolve()
      }
      if (command) client.exec(command, { pty }, opened)
      else client.shell(pty, opened)
    })
  }

  /** Monitoring is optional: servers that refuse a second channel still work. */
  private openProbe(client: ClientType): void {
    client.exec(PROBE_COMMAND, (error, channel) => {
      if (error || this.closed) return
      this.probe = channel
      const parser = new ProbeParser({
        info: this.on.info,
        stats: this.on.stats,
        cwd: (path) => {
          if (path === this.lastCwd) return
          this.lastCwd = path
          this.on.cwd(path)
        },
      })
      channel.setEncoding('utf8')
      channel.on('data', (text: string) => parser.push(text))
      channel.stderr.resume()
      channel.on('close', () => {
        this.probe = undefined
        clearInterval(this.statsTimer)
      })
      channel.write('c\ns\n')
      // The second sample follows quickly because CPU usage needs a difference.
      setTimeout(() => this.probe?.write('s\n'), 500)
      this.statsTimer = setInterval(() => this.probe?.write('c\ns\n'), STATS_INTERVAL)
    })
  }

  write(data: string): void {
    this.shell?.write(data)
    if (/[\r\n]/.test(data)) {
      // A command was submitted: look for a new directory soon instead of on the next tick.
      for (const timer of this.cwdTimers) clearTimeout(timer)
      this.cwdTimers = [80, 400].map((ms) => setTimeout(() => this.probe?.write('c\n'), ms))
    }
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows }
    this.shell?.setWindow(rows, cols, 0, 0)
  }

  ack(bytes: number): void {
    this.unacked = Math.max(0, this.unacked - bytes)
    if (this.unacked < LOW_WATER && this.shell?.isPaused()) this.shell.resume()
  }

  private client(): ClientType {
    const client = this.clients.at(-1)
    if (this.closed || !this.shell || !client) throw new AppError('EFAIL', 'Not connected')
    return client
  }

  /** Opens an additional SFTP channel. The caller has to end it. */
  openSftp(): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      this.client().sftp((error, sftp) => (error ? reject(error) : resolve(sftp)))
    })
  }

  /** The shared SFTP channel for browsing and editing. */
  sftp(): Promise<SFTPWrapper> {
    if (!this.sftpPromise) {
      const promise = this.openSftp()
      this.sftpPromise = promise
      const reset = () => {
        if (this.sftpPromise === promise) this.sftpPromise = undefined
      }
      promise.then((sftp) => sftp.on('close', reset), reset)
    }
    return this.sftpPromise
  }

  private onTcpConnection = (
    details: TcpConnectionDetails,
    accept: AcceptConnection<ClientChannel>,
    reject: RejectConnection,
  ): void => {
    const listener = this.listeners.get(`${details.destIP}:${details.destPort}`)
    if (listener) listener(accept())
    else reject()
  }

  /** Opens a connection from the server to a target in its network. */
  connectFromServer(host: string, port: number): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      this.client().forwardOut('127.0.0.1', 0, host, port, (error, channel) =>
        error ? reject(error) : resolve(channel),
      )
    })
  }

  /** Listens on a port of the server. Returns a function that stops listening. */
  async listenOnServer(
    host: string,
    port: number,
    listener: (channel: ClientChannel) => void,
  ): Promise<() => Promise<void>> {
    const client = this.client()
    const key = `${host}:${port}`
    if (this.listeners.has(key)) throw new AppError('EFAIL', `Port ${port} is already forwarded`)
    this.listeners.set(key, listener)
    try {
      await new Promise<void>((resolve, reject) => {
        client.forwardIn(host, port, (error) => (error ? reject(error) : resolve()))
      })
    } catch (error) {
      this.listeners.delete(key)
      throw error
    }
    return async () => {
      this.listeners.delete(key)
      if (this.closed) return
      await new Promise<void>((resolve) => client.unforwardIn(host, port, () => resolve()))
    }
  }

  exec(command: string, input: string): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      this.client().exec(command, (error, channel) => {
        if (error) return reject(error)
        const out: Buffer[] = []
        const err: Buffer[] = []
        let code = -1
        channel.on('data', (d: Buffer) => out.push(d))
        channel.stderr.on('data', (d: Buffer) => err.push(d))
        channel.on('exit', (c: number | null) => {
          code = c ?? -1
        })
        channel.on('close', () =>
          resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }),
        )
        channel.end(input)
      })
    })
  }

  close(error?: string): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.statsTimer)
    for (const timer of this.cwdTimers) clearTimeout(timer)
    // The target connection runs through the jump hosts, so close it first.
    for (const client of this.clients.reverse()) client.end()
    this.resolveClosed()
    this.on.state({ status: 'closed', error })
  }
}
