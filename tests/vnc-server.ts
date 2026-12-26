import { createDecipheriv, createDiffieHellman, createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { createSecureContext, TLSSocket } from 'node:tls'
import { read } from '../src/main/desktop/read.ts'
import { vncResponse } from '../src/main/desktop/vnc-crypto.ts'

export interface VncServer {
  port: number
  /** What the viewer sent after the login, such as "key 97 1" and "text hello". */
  events: string[]
  /** The kinds of logins that were chosen. */
  logins: number[]
  sendText(text: string): void
  /** Ends all connections. */
  drop(): void
  stop(): void
}

export interface VncOptions {
  password?: string
  /** Only for the login of macOS. */
  username?: string
  /** The kinds of logins to offer. */
  methods?: number[]
  /** The variants of VeNCrypt to offer. */
  variants?: number[]
  certificate?: { key: string; cert: string }
}

const SIZE = { width: 320, height: 200 }

const uint16 = (...values: number[]) => {
  const data = Buffer.alloc(values.length * 2)
  values.forEach((value, i) => {
    data.writeUInt16BE(value, i * 2)
  })
  return data
}
const uint32 = (value: number) => {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(value)
  return data
}

/** A small VNC server with an orange screen. */
export async function startVnc(options: VncOptions = {}): Promise<VncServer> {
  const { password, username, certificate } = options
  const methods = options.methods ?? [password === undefined ? 1 : 2]
  const events: string[] = []
  const logins: number[] = []
  const clients = new Set<Duplex>()
  const sockets = new Set<Socket>()

  const checkPassword = async (stream: Duplex) => {
    const challenge = randomBytes(16)
    stream.write(challenge)
    return (await read(stream, 16)).equals(vncResponse(challenge, password ?? ''))
  }

  const checkApple = async (stream: Duplex) => {
    const dh = createDiffieHellman(512)
    const key = dh.generateKeys()
    const length = dh.getPrime().length
    const pad = (data: Buffer) => Buffer.concat([Buffer.alloc(length - data.length), data])
    stream.write(Buffer.concat([uint16(dh.getGenerator()[0] as number, length), dh.getPrime(), pad(key)]))
    const encrypted = await read(stream, 128)
    const shared = pad(dh.computeSecret(await read(stream, length)))
    const decipher = createDecipheriv('aes-128-ecb', createHash('md5').update(shared).digest(), null)
    decipher.setAutoPadding(false)
    const data = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('latin1')
    const text = (at: number) => data.slice(at, data.indexOf('\0', at))
    return text(0) === username && text(64) === password
  }

  const serve = async (socket: Socket) => {
    let stream: Duplex = socket
    stream.write('RFB 003.008\n')
    await read(stream, 12)
    stream.write(Buffer.from([methods.length, ...methods]))
    const method = (await read(stream, 1))[0] as number
    logins.push(method)
    let ok = true
    if (method === 2) ok = await checkPassword(stream)
    else if (method === 30) ok = await checkApple(stream)
    else if (method === 19) {
      const variants = options.variants ?? [261]
      stream.write(Buffer.from([0, 2]))
      await read(stream, 2)
      stream.write(Buffer.concat([Buffer.from([0, variants.length]), ...variants.map(uint32)]))
      await read(stream, 4)
      stream.write(Buffer.from([1]))
      stream = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(certificate) })
      stream.on('error', () => {})
      ok = await checkPassword(stream)
    }
    stream.write(uint32(ok ? 0 : 1))
    if (!ok) {
      const reason = Buffer.from('Wrong password')
      stream.end(Buffer.concat([uint32(reason.length), reason]))
      return
    }

    await read(stream, 1)
    const name = Buffer.from('test')
    // 32 bits per pixel, little endian, with red at bit 16, green at 8 and blue at 0
    const format = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0])
    stream.write(Buffer.concat([uint16(SIZE.width, SIZE.height), format, uint32(name.length), name]))
    clients.add(stream)
    let pixel = [0, 128, 255, 0]
    let painted = false
    for (;;) {
      const type = (await read(stream, 1))[0]
      if (type === 0) {
        const wanted = (await read(stream, 19)).subarray(3)
        const color = (at: number, value: number) => ({ index: (wanted[at] as number) >> 3, value })
        pixel = [0, 0, 0, 0]
        for (const { index, value } of [color(10, 255), color(11, 128), color(12, 0)]) pixel[index] = value
      } else if (type === 2) {
        const count = (await read(stream, 3)).readUInt16BE(1)
        await read(stream, count * 4)
      } else if (type === 3) {
        await read(stream, 9)
        if (painted) continue // nothing ever changes
        painted = true
        const header = Buffer.concat([
          Buffer.from([0, 0]),
          uint16(1, 0, 0, SIZE.width, SIZE.height),
          uint32(0),
        ])
        stream.write(Buffer.concat([header, Buffer.alloc(SIZE.width * SIZE.height * 4, Buffer.from(pixel))]))
      } else if (type === 4) {
        const data = await read(stream, 7)
        events.push(`key ${data.readUInt32BE(3)} ${data[0]}`)
      } else if (type === 5) {
        const data = await read(stream, 5)
        events.push(`mouse ${data.readUInt16BE(1)} ${data.readUInt16BE(3)} ${data[0]}`)
      } else if (type === 6) {
        const length = (await read(stream, 7)).readUInt32BE(3)
        events.push(`text ${(await read(stream, length)).toString('latin1')}`)
      } else throw new Error(`Unexpected message ${type}`)
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    serve(socket).catch(() => socket.destroy()) // the viewer is gone
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const drop = () => {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    clients.clear()
  }
  return {
    port: (server.address() as { port: number }).port,
    events,
    logins,
    sendText(text) {
      const data = Buffer.from(text, 'latin1')
      for (const client of clients) {
        client.write(Buffer.concat([Buffer.from([3, 0, 0, 0]), uint32(data.length), data]))
      }
    },
    drop,
    stop() {
      drop()
      server.close()
    },
  }
}
