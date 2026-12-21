import type { Socket } from 'node:net'

export interface SocksRequest {
  host: string
  port: number
  succeed(): void
  fail(): void
}

const VERSION = 5
const NO_AUTH = 0
const NO_ACCEPTABLE_METHOD = 0xff
const CONNECT = 1
const REPLY = { ok: 0, unreachable: 4, commandNotSupported: 7, addressNotSupported: 8 }
const HANDSHAKE_TIMEOUT = 10_000

const reply = (code: number) => Buffer.from([VERSION, code, 0, 1, 0, 0, 0, 0, 0, 0])

/**
 * Server side of the SOCKS5 handshake (RFC 1928) without authentication, CONNECT only.
 * Returns null after refusing the client. Host names are not resolved here, so that the
 * SSH server does it in its own network.
 */
export async function acceptSocks(socket: Socket): Promise<SocksRequest | null> {
  let buffer = Buffer.alloc(0)
  let ended = false
  let wake = () => {}
  const onData = (data: Buffer) => {
    buffer = Buffer.concat([buffer, data])
    wake()
  }
  const onEnd = () => {
    ended = true
    wake()
  }
  const timer = setTimeout(onEnd, HANDSHAKE_TIMEOUT)
  socket.on('data', onData).on('end', onEnd).on('close', onEnd)

  const read = async (length: number): Promise<Buffer> => {
    while (buffer.length < length) {
      if (ended) throw new Error('Incomplete SOCKS request')
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
    const result = buffer.subarray(0, length)
    buffer = buffer.subarray(length)
    return result
  }
  const refuse = (answer?: Buffer) => {
    if (answer) socket.end(answer)
    else socket.destroy()
    return null
  }

  try {
    const [version, methodCount = 0] = await read(2)
    if (version !== VERSION) return refuse()
    const methods = await read(methodCount)
    if (!methods.includes(NO_AUTH)) return refuse(Buffer.from([VERSION, NO_ACCEPTABLE_METHOD]))
    socket.write(Buffer.from([VERSION, NO_AUTH]))

    const [, command, , addressType] = await read(4)
    if (command !== CONNECT) return refuse(reply(REPLY.commandNotSupported))
    let host: string
    if (addressType === 1) host = [...(await read(4))].join('.')
    else if (addressType === 3) host = (await read((await read(1))[0] ?? 0)).toString('latin1')
    else if (addressType === 4) {
      const hex = (await read(16)).toString('hex')
      host = (hex.match(/.{4}/g) ?? []).join(':')
    } else return refuse(reply(REPLY.addressNotSupported))
    const port = (await read(2)).readUInt16BE()

    return {
      host,
      port,
      succeed: () => socket.write(reply(REPLY.ok)),
      fail: () => socket.end(reply(REPLY.unreachable)),
    }
  } catch {
    return refuse()
  } finally {
    clearTimeout(timer)
    socket.off('data', onData).off('end', onEnd).off('close', onEnd)
    socket.pause()
    // Data that a client sent ahead belongs to the connection.
    if (buffer.length) socket.unshift(buffer)
  }
}
