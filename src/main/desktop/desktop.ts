import { connect as connectTcp } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as connectTls, type TLSSocket } from 'node:tls'
import type { Client as ClientType } from 'ssh2'
import type { DesktopFrame, Profile, PromptAnswer, SessionState } from '../../shared/types'
import { AppError } from '../errors'
import type { Connection } from '../host'
import { CONNECT_TIMEOUT, type SessionDeps, SshClients, tunnel, verifyHost } from '../ssh/clients'

const MAX_PASSWORD_PROMPTS = 3

export interface DesktopEvents {
  state(state: SessionState): void
  data(data: Uint8Array): void
  frame(frame: DesktopFrame): void
  cursor(cursor: string): void
  clipboard(text: string): void
}

export interface Login {
  username: string
  password: string
}

/** The server did not accept the user name or the password. */
export class Denied extends Error {}

/** The connection has to be started again, in another way. */
class Restart extends Error {}

/** What RDP and VNC have in common: the way to the server, its certificate and the login. */
export abstract class Desktop implements Connection {
  private readonly clients: SshClients
  private readonly streams = new Set<Duplex>()
  /** Stays open when the connection to the server is started again. */
  private jumpHost?: ClientType
  private timer?: NodeJS.Timeout
  private storedPassword?: string
  private username: string
  private prompts = 0
  private login?: Login
  private toRemember?: string
  private rsaOnly = false
  protected closed = false

  constructor(
    readonly profile: Profile,
    private readonly deps: SessionDeps,
    protected readonly on: DesktopEvents,
  ) {
    this.clients = new SshClients(deps, (error) => this.close(error))
    this.username = profile.username
  }

  /** Connects once. Throws `Denied` if the login was wrong. */
  protected abstract open(): Promise<void>
  /** Called after the session was reported as connected. */
  protected opened(): void {}
  /** Says goodbye to the server and releases everything, then calls `finish`. */
  protected abstract shutdown(finish: () => void): void

  async connect(): Promise<void> {
    this.on.state({ status: 'connecting' })
    this.storedPassword = this.deps.secret(this.profile.id, 'password')
    try {
      while (!this.closed) {
        try {
          await this.open()
          break
        } catch (error) {
          this.closeStreams()
          if (error instanceof Denied) {
            // Do not lock the account by offering a wrong password again and again.
            if (!this.login || this.prompts >= MAX_PASSWORD_PROMPTS) {
              throw new AppError('EACCES', error.message || 'Authentication failed')
            }
            this.login = undefined
          } else if (!(error instanceof Restart)) throw error
        }
      }
      this.disarm()
      if (this.closed) return
      if (this.toRemember) this.deps.remember(this.profile, 'password', this.toRemember)
      this.on.state({ status: 'connected' })
      this.opened()
    } catch (error) {
      this.close(error instanceof Error ? error.message : String(error))
    }
  }

  /** The timeout covers the network only, not the time the user needs to answer a prompt. */
  protected arm(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close('Connection timed out'), CONNECT_TIMEOUT)
  }

  protected disarm(): void {
    clearTimeout(this.timer)
  }

  private async ask(...args: Parameters<SessionDeps['ask']>): Promise<PromptAnswer> {
    this.disarm()
    const answer = await this.deps.ask(...args)
    if (this.closed) throw new AppError('ECANCELLED', 'Cancelled')
    this.arm()
    return answer
  }

  /** Opens a connection to the server, through the jump hosts if there are some. */
  protected async openStream(): Promise<Duplex> {
    const { host, port, jumpHostId } = this.profile
    if (jumpHostId) {
      this.disarm() // SSH has its own timeout, and may ask for a password
      this.jumpHost ??= await this.clients.openJumpHost(jumpHostId)
      const stream = await tunnel(this.jumpHost, host, port)
      this.track(stream)
      this.arm()
      return stream
    }
    this.arm()
    const socket = connectTcp({ host, port, noDelay: true, keepAlive: true, keepAliveInitialDelay: 15_000 })
    this.track(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
      socket.once('close', () => reject(new Error('The connection was closed')))
    })
    return socket
  }

  private track(stream: Duplex): void {
    this.streams.add(stream)
    stream.on('error', () => {}) // reported by whoever uses the stream
    if (this.closed) stream.destroy()
  }

  private closeStreams(): void {
    // Node.js can crash if the socket below an encrypted connection is destroyed first.
    for (const stream of [...this.streams].reverse()) stream.destroy()
    this.streams.clear()
  }

  /** Forwards everything from now on, and closes the session together with the stream. */
  protected attach(stream: Duplex, onData: (data: Buffer) => void): void {
    stream.on('error', (error) => this.close(error.message))
    stream.on('close', () => this.close('The connection was closed'))
    stream.on('data', onData)
  }

  /** Encrypts a connection and checks who is at the other end. */
  protected async secure(stream: Duplex): Promise<TLSSocket> {
    const { host } = this.profile
    const socket = connectTls({
      socket: stream,
      host,
      rejectUnauthorized: false, // checked below, because nearly all of these servers sign themselves
      ...(this.rsaOnly && { maxVersion: 'TLSv1.2', ciphers: 'AES256-GCM-SHA384:AES128-GCM-SHA256' }),
    })
    this.track(socket)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('secureConnect', resolve)
        socket.once('error', reject)
        socket.once('close', () => reject(new Error('The connection was closed')))
      })
    } catch (error) {
      // Windows creates certificates that may only encrypt, but not sign keys. Electron, unlike
      // Node.js, insists on that. The key exchange of older ciphers is what they are made for.
      if (this.rsaOnly || !/KEY_USAGE_BIT_INCORRECT/.test((error as Error).message)) throw error
      this.rsaOnly = true
      throw new Restart()
    }
    if (!socket.authorized) {
      const certificate = socket.getPeerCertificate().raw
      if (!certificate) throw new AppError('EFAIL', 'The server has no certificate')
      const ask: SessionDeps['ask'] = (request) => this.ask(request)
      if (!(await verifyHost(this.deps.knownHosts, this.profile, certificate, ask, true))) {
        throw new AppError('ECANCELLED', 'The certificate was not accepted')
      }
    }
    return socket
  }

  /** Starts again because the server does not support the chosen way. */
  protected restart(): never {
    throw new Restart()
  }

  /** The user name and the password: first the saved one, then what the user enters. */
  protected async credentials(needsUser: boolean): Promise<Login> {
    if (this.login) return this.login
    const askUser = needsUser && !this.username
    if (this.storedPassword !== undefined && !askUser) {
      this.login = { username: this.username, password: this.storedPassword }
      this.storedPassword = undefined // offer it only once
      return this.login
    }
    this.prompts++
    const { host } = this.profile
    const answer = await this.ask({
      kind: 'fields',
      title: this.username ? `${this.username}@${host}` : host,
      fields: [...(askUser ? [{ label: 'User', secret: false }] : []), { label: 'Password', secret: true }],
      canSave: true,
    })
    if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
    const password = answer.values.at(-1) ?? ''
    this.toRemember = answer.save ? password : undefined
    this.login = { username: askUser ? (answer.values[0] ?? '') : this.username, password }
    return this.login
  }

  close(error?: string): void {
    if (this.closed) return
    this.closed = true
    this.disarm()
    this.shutdown(() => {
      this.closeStreams()
      this.clients.close()
    })
    this.on.state({ status: 'closed', error })
  }
}
