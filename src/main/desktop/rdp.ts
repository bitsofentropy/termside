import type { Duplex } from 'node:stream'
import type { Worker } from 'node:worker_threads'
import type { DesktopInput, DesktopSize, Profile } from '../../shared/types'
import { AppError } from '../errors'
import type { SessionDeps } from '../ssh/clients'
import { Denied, Desktop, type DesktopEvents } from './desktop'
import { RdpClipboard, type RdpClipboardOptions } from './rdp-clipboard'
import type { FromWorker, ToWorker } from './rdp-protocol'
import { read } from './read'
import { correctXrdp } from './xrdp'

/** How long the server may take to end the session properly. */
const GOODBYE_TIME = 500

/** The reasons of a server to refuse a connection, see [MS-RDPBCGR] 2.2.1.2.2. */
const REFUSALS: Record<number, string> = {
  1: 'The server requires TLS',
  2: 'The server does not support TLS',
  3: 'The server has no certificate for TLS',
  5: 'The server requires Network Level Authentication',
}

export interface RdpOptions extends RdpClipboardOptions {
  createWorker(): Worker
  /** A Windows input locale identifier. */
  keyboardLayout: number
}

/** Splits "DOMAIN\user". Names such as "user@domain" are sent as they are. */
export function splitUser(name: string): { username: string; domain?: string } {
  const [, domain, username] = /^([^\\]*)\\(.*)$/.exec(name) ?? []
  // A dot stands for the computer itself, as in the login of Windows.
  return username === undefined ? { username: name } : { username, domain: domain === '.' ? '' : domain }
}

/** A Windows desktop, or a Linux one with xrdp. */
export class RdpSession extends Desktop {
  private worker?: Worker
  private stream?: Duplex
  private connected = false
  readonly clipboard: RdpClipboard
  /** Ends the waiting for a proper goodbye. */
  private finish?: () => void

  constructor(
    profile: Profile,
    private size: DesktopSize,
    deps: SessionDeps,
    on: DesktopEvents,
    private readonly options: RdpOptions,
  ) {
    super(profile, deps, on)
    this.clipboard = new RdpClipboard((message) => this.send(message), options)
  }

  private send(message: ToWorker): void {
    this.worker?.postMessage(message)
  }

  protected async open(): Promise<void> {
    const { username, password } = await this.credentials(true)
    const worker = this.options.createWorker()
    this.worker = worker
    this.stream = undefined
    this.arm()
    try {
      await new Promise<void>((resolve, reject) => {
        worker.on('error', reject)
        worker.on('message', (message: FromWorker) => {
          switch (message.type) {
            case 'secure':
              this.start(message.request).catch(reject)
              break
            case 'data':
              if (this.stream?.writable) this.stream.write(message.data)
              break
            case 'connected':
              resolve()
              break
            case 'closed':
              reject(message.denied ? new Denied() : new Error(message.error)) // while connecting
              if (this.worker === worker) this.ended(message.error)
              break
            case 'frame':
              this.on.frame(message.frame)
              break
            case 'cursor':
              this.on.cursor(message.cursor)
              break
            default:
              this.clipboard.receive(message)
          }
        })
        this.send({
          type: 'start',
          host: this.profile.host,
          credentials: { ...splitUser(username), password },
          size: this.size,
          keyboardLayout: this.options.keyboardLayout,
        })
      })
    } catch (error) {
      if (this.worker === worker) this.worker = undefined
      void worker.terminate()
      throw error
    }
    worker.on('error', (error) => this.close(error.message))
    this.connected = true
  }

  /** The client ended, either because of the server or because it said goodbye. */
  private ended(error?: string): void {
    this.finish?.()
    if (this.connected) this.close(error)
  }

  /** Negotiates the encryption, which the client leaves to us. */
  private async start(request: Uint8Array): Promise<void> {
    const stream = await this.openStream()
    stream.write(request)
    const header = await read(stream, 4)
    const length = header.readUInt16BE(2)
    if (header[0] !== 3 || length < 11) throw new AppError('EFAIL', 'This is not an RDP server')
    const response = Buffer.concat([header, await read(stream, length - 4)])
    const [kind, code] = length >= 19 ? [response[11], response.readUInt32LE(15)] : [0, 0]
    if (kind === 3) throw new AppError('EFAIL', REFUSALS[code] ?? 'The server refused the connection')
    if (kind !== 2 || code === 0) throw new AppError('EFAIL', 'The server does not support TLS')

    const socket = await this.secure(stream)
    this.stream = socket
    this.send({ type: 'secured', response, certificates: [socket.getPeerCertificate().raw] })
    socket.on('data', (data) => this.send({ type: 'data', data: correctXrdp(data) }))
    // The client knows best why the server ended the session.
    socket.on('close', () => {
      this.send({ type: 'end' })
      setTimeout(() => this.stream === socket && this.close('The connection was closed'), GOODBYE_TIME)
    })
  }

  input(inputs: DesktopInput[]): void {
    this.send({ type: 'input', inputs })
  }

  resize(size: DesktopSize): void {
    this.size = size
    this.send({ type: 'resize', size })
  }

  drawn(): void {
    this.send({ type: 'drawn' })
  }

  protected shutdown(release: () => void): void {
    const { worker } = this
    this.clipboard.close()
    const finish = () => {
      clearTimeout(timer)
      this.finish = undefined
      this.worker = undefined
      release()
      void worker?.terminate()
    }
    const timer = setTimeout(finish, worker ? GOODBYE_TIME : 0)
    this.finish = finish
    this.send({ type: 'close' })
  }
}
