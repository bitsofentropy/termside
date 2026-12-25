/**
 * Checks signatures of `ssh-keygen -Y sign` made with a FIDO2 security key such as a YubiKey. The private
 * key cannot leave the device, so that someone who takes over the GitHub account cannot sign releases.
 * Formats: PROTOCOL.sshsig and PROTOCOL.u2f of OpenSSH.
 */
import { createHash, createPublicKey, verify } from 'node:crypto'

export const SIGNATURE_NAMESPACE = 'termside-release'

const KEY_TYPE = 'sk-ssh-ed25519@openssh.com'
/** The user touched the device, and entered its PIN (or used a fingerprint). */
const TOUCHED_AND_VERIFIED = 0x01 | 0x04

const sha = (algorithm: 'sha256' | 'sha512', data: Buffer | string) =>
  createHash(algorithm).update(data).digest()

/** A string as SSH writes it: the length, followed by the content. */
export const sshString = (data: Buffer | string): Buffer => {
  const content = Buffer.from(data as string)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(content.length)
  return Buffer.concat([length, content])
}

/** Reads the parts of a message. Everything throws if the message is too short. */
class Reader {
  private position = 0
  private readonly data: Buffer

  constructor(data: Buffer) {
    this.data = data
  }

  bytes(length: number): Buffer {
    const end = this.position + length
    if (end > this.data.length) throw new Error('The signature is incomplete')
    const part = this.data.subarray(this.position, end)
    this.position = end
    return part
  }

  string(): Buffer {
    return this.bytes(this.bytes(4).readUInt32BE())
  }

  end(): void {
    if (this.position !== this.data.length) throw new Error('The signature has unexpected data')
  }
}

/** What the device signs, apart from its own additions. */
export const signedMessage = (hash: 'sha256' | 'sha512', data: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from('SSHSIG'),
    sshString(SIGNATURE_NAMESPACE),
    sshString(''),
    sshString(hash),
    sshString(sha(hash, data)),
  ])

/**
 * Throws unless one of the keys signed exactly this data for releases of Termside.
 * @param keys lines like those in the `.pub` files of OpenSSH
 */
export function verifySignature(data: Buffer, signature: string, keys: readonly string[]): void {
  const armored = /^-----BEGIN SSH SIGNATURE-----([\sA-Za-z0-9+/=]+)-----END SSH SIGNATURE-----\s*$/.exec(
    signature,
  )
  if (!armored?.[1]) throw new Error('This is not a signature')
  const reader = new Reader(Buffer.from(armored[1], 'base64'))
  if (reader.bytes(6).toString() !== 'SSHSIG' || reader.bytes(4).readUInt32BE() !== 1) {
    throw new Error('This is not a signature')
  }
  const publicKey = reader.string()
  const namespace = reader.string().toString()
  reader.string() // reserved
  const hash = reader.string().toString()
  const blob = new Reader(reader.string())
  reader.end()

  if (!keys.some((line) => line.split(' ')[1] === publicKey.toString('base64'))) {
    throw new Error('The signature was made with an unknown key')
  }
  if (namespace !== SIGNATURE_NAMESPACE) throw new Error('The signature was made for something else')
  if (hash !== 'sha256' && hash !== 'sha512') throw new Error('The signature uses an unknown hash')

  const key = new Reader(publicKey)
  const keyType = key.string().toString()
  if (keyType !== KEY_TYPE) throw new Error('The key is not on a security key')
  const x = key.string().toString('base64url')
  const application = key.string()
  key.end()

  if (blob.string().toString() !== KEY_TYPE) throw new Error('The signature does not fit the key')
  const bytes = blob.string()
  const flags = blob.bytes(1)
  const counter = blob.bytes(4)
  blob.end()
  if (((flags[0] ?? 0) & TOUCHED_AND_VERIFIED) !== TOUCHED_AND_VERIFIED) {
    throw new Error('The signature was made without touch and PIN')
  }

  const signed = Buffer.concat([
    sha('sha256', application),
    flags,
    counter,
    sha('sha256', signedMessage(hash, data)),
  ])
  const ed25519 = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
  if (!verify(null, signed, ed25519, bytes)) throw new Error('The signature is wrong')
}

/** The files and checksums of `sha256sum`. */
export function parseChecksums(text: string): Map<string, string> {
  const lines = text.matchAll(/^([0-9a-f]{64}) [ *](\S.*)$/gm)
  return new Map(Array.from(lines, ([, sum, name]) => [name as string, sum as string]))
}
