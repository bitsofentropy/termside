#!/usr/bin/env node
/**
 * Stands in for `ssh-sk-helper` of OpenSSH together with a security key. The "handle" of its keys is
 * the private key. Set FAKE_SK to "pin", "absent" or "untouched" for other behavior.
 */
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { readSync } from 'node:fs'

const uint32 = (value: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}
const string = (data: Buffer | string) => {
  const buffer = Buffer.from(data as string)
  return Buffer.concat([uint32(buffer.length), buffer])
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()
const mpint = (data: Buffer) => {
  let start = 0
  while (data[start] === 0) start++
  const digits = data.subarray(start)
  return string((digits[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.alloc(1), digits]) : digits)
}

function readFrom(data: Buffer) {
  let position = 0
  const bytes = (length: number) => {
    position += length
    if (position > data.length) throw new Error('Request is too short')
    return data.subarray(position - length, position)
  }
  const number = () => bytes(4).readUInt32BE()
  return { bytes, number, string: () => bytes(number()), atEnd: () => position === data.length }
}

const reply = (...parts: Buffer[]) =>
  process.stdout.write(string(Buffer.concat([Buffer.from([5]), ...parts])))

/** `ssh-agent` does not close the input, so read only as much as was announced. */
function readInput(length: number): Buffer {
  const buffer = Buffer.alloc(length)
  for (let position = 0; position < length; ) {
    const count = readSync(0, buffer, position, length - position, null)
    if (count === 0) throw new Error('Unexpected end of input')
    position += count
  }
  return buffer
}

const request = readFrom(readInput(readInput(4).readUInt32BE()))
if (request.bytes(1)[0] !== 5 || request.number() !== 1) throw new Error('Unknown request')
request.bytes(5) // logging
const key = readFrom(request.string())
if (request.string().toString() !== 'internal') throw new Error('Unknown provider')
const message = request.string()
request.string() // algorithm
request.number() // compatibility
const pin = request.string().toString()
if (!request.atEnd()) throw new Error('Request is too long')

const type = key.string().toString()
const isEcdsa = type.startsWith('sk-ecdsa')
if (isEcdsa) key.string()
key.string() // public key
const application = key.string()
key.bytes(1) // flags
const privateKey = createPrivateKey({ key: key.string(), format: 'der', type: 'pkcs8' })
key.string() // reserved
if (!key.atEnd()) throw new Error('Key is too long')

const mode = process.env.FAKE_SK
if (mode === 'absent') reply(uint32(0), uint32(60))
else if (mode === 'pin' && pin !== '1234') reply(uint32(0), uint32(43))
else if (mode === 'untouched') setTimeout(() => {}, 60_000)
else {
  const state = Buffer.concat([Buffer.from([1]), uint32(7)]) // it was touched, counter
  const data = Buffer.concat([sha256(application), state, sha256(message)])
  let signature = sign(isEcdsa ? 'sha256' : null, data, { key: privateKey, dsaEncoding: 'ieee-p1363' })
  if (isEcdsa) {
    signature = Buffer.concat([mpint(signature.subarray(0, 32)), mpint(signature.subarray(32))])
  }
  reply(uint32(1), string(Buffer.concat([string(type), string(signature), state])))
}
