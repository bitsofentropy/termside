import type { Duplex } from 'node:stream'
import { AppError } from '../errors'
import { Denied, Desktop } from './desktop'
import { read } from './read'
import { appleResponse, vncResponse } from './vnc-crypto'

const NONE = 1
const PASSWORD = 2
const VENCRYPT = 19
const APPLE = 30

/** Variants of VeNCrypt that use a certificate, and the login inside of them. */
const ENCRYPTED: Record<number, 'none' | 'password' | 'plain'> = {
  262: 'plain',
  261: 'password',
  260: 'none',
}

const VERSION = Buffer.from('RFB 003.008\n')
/** The answers of the viewer to our own handshake: its version and the kind of login. */
const VIEWER_HANDSHAKE = VERSION.length + 1
const MAX_TEXT = 4096

const uint32 = (value: number) => {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(value)
  return data
}

async function readText(stream: Duplex): Promise<string> {
  const length = (await read(stream, 4)).readUInt32BE()
  return (await read(stream, Math.min(length, MAX_TEXT))).toString('utf8').trim()
}

/**
 * Signs in to a VNC server. The viewer in the renderer takes over afterwards. It believes to talk to a
 * server without a password, so that it never learns the actual one.
 */
export class VncSession extends Desktop {
  private stream?: Duplex
  private withoutVencrypt = false
  private handshake = 0

  protected async open(): Promise<void> {
    this.stream = await this.signIn(await this.openStream())
  }

  protected opened(): void {
    this.on.data(VERSION)
  }

  /** Returns the stream to use from now on, which may be encrypted. */
  private async signIn(stream: Duplex): Promise<Duplex> {
    const greeting = /^RFB (\d{3})\.(\d{3})\n$/.exec((await read(stream, 12)).toString('latin1'))
    if (!greeting) throw new AppError('EFAIL', 'This is not a VNC server')
    const [major, minor] = [Number(greeting[1]), Number(greeting[2])]
    // Everything else, such as 3.5 or 3.889, is an old or a new version with an unusual number.
    const version = major > 3 || minor >= 8 ? 8 : minor === 7 ? 7 : 3
    stream.write(`RFB 003.00${version}\n`)

    let method: number
    if (version === 3) {
      method = (await read(stream, 4)).readUInt32BE()
      if (method === 0) throw new AppError('EFAIL', await readText(stream))
    } else {
      const count = (await read(stream, 1))[0] as number
      if (count === 0) throw new AppError('EFAIL', await readText(stream))
      const offered = [...(await read(stream, count))]
      method = this.choose(offered)
      stream.write(Buffer.from([method]))
    }

    let secured = stream
    let login: 'none' | 'password' | 'plain' | 'apple'
    if (method === NONE) login = 'none'
    else if (method === PASSWORD) login = 'password'
    else if (method === APPLE) login = 'apple'
    else if (method === VENCRYPT) [secured, login] = await this.startVencrypt(stream)
    else throw new AppError('EFAIL', `The server requires an unsupported login (${method})`)

    if (login === 'password') {
      const challenge = await read(secured, 16)
      const { password } = await this.credentials(false)
      secured.write(vncResponse(challenge, password))
    } else if (login === 'plain') {
      const { username, password } = await this.credentials(true)
      const [user, secret] = [Buffer.from(username), Buffer.from(password)]
      secured.write(Buffer.concat([uint32(user.length), uint32(secret.length), user, secret]))
    } else if (login === 'apple') {
      const header = await read(secured, 4)
      const length = header.readUInt16BE(2)
      const [prime, serverKey] = [await read(secured, length), await read(secured, length)]
      const { username, password } = await this.credentials(true)
      secured.write(appleResponse(header.readUInt16BE(0), prime, serverKey, username, password))
    }
    if (login === 'none' && version < 8 && secured === stream) return secured // there is no result then
    if ((await read(secured, 4)).readUInt32BE() !== 0) {
      throw new Denied(version === 8 ? await readText(secured).catch(() => '') : '')
    }
    return secured
  }

  private choose(offered: number[]): number {
    const order = [
      ...(this.withoutVencrypt ? [] : [VENCRYPT]),
      NONE,
      // Macs offer both if a password for VNC viewers is set. Only this one is for a user.
      ...(this.profile.username ? [APPLE, PASSWORD] : [PASSWORD, APPLE]),
    ]
    const method = order.find((x) => offered.includes(x))
    if (method === undefined) {
      throw new AppError('EFAIL', `The server requires an unsupported login (${offered.join(', ')})`)
    }
    return method
  }

  private async startVencrypt(stream: Duplex): Promise<[Duplex, 'none' | 'password' | 'plain']> {
    await read(stream, 2) // the highest version of the server
    stream.write(Buffer.from([0, 2]))
    if ((await read(stream, 1))[0] !== 0) throw new AppError('EFAIL', 'The server refused the encryption')
    const count = (await read(stream, 1))[0] as number
    const data = await read(stream, count * 4)
    const offered = Array.from({ length: count }, (_, i) => data.readUInt32BE(i * 4))
    const variant = [262, 261, 260].find((x) => offered.includes(x))
    if (!variant) {
      // Encryption without a certificate protects from nobody who can change the traffic, and
      // Electron does not support it. Nearly all of these servers offer a password as well.
      this.withoutVencrypt = true
      this.restart()
    }
    stream.write(uint32(variant))
    if ((await read(stream, 1))[0] !== 1) throw new AppError('EFAIL', 'The server refused the encryption')
    return [await this.secure(stream), ENCRYPTED[variant] as 'none' | 'password' | 'plain']
  }

  /** A message of the viewer. The first ones answer our own handshake. */
  write(data: Uint8Array): void {
    const { stream } = this
    if (!stream || this.closed) return
    let rest = data
    if (this.handshake < VIEWER_HANDSHAKE) {
      const before = this.handshake
      const used = Math.min(data.length, VIEWER_HANDSHAKE - before)
      this.handshake += used
      rest = data.subarray(used)
      if (before < VERSION.length && this.handshake >= VERSION.length) {
        this.on.data(Buffer.from([1, NONE])) // one kind of login: none
      }
      if (this.handshake < VIEWER_HANDSHAKE) return
      this.on.data(uint32(0)) // signed in
      this.attach(stream, (chunk) => this.on.data(chunk))
    }
    if (rest.length) stream.write(rest)
  }

  protected shutdown(finish: () => void): void {
    finish()
  }
}
