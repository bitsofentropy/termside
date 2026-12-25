import { createHash, generateKeyPairSync, sign } from 'node:crypto'

const TYPE = 'sk-ssh-ed25519@openssh.com'
const APPLICATION = 'ssh:termside'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest()
const string = (data: Buffer | string) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(Buffer.byteLength(data))
  return Buffer.concat([length, Buffer.from(data as string)])
}

/** Signs like `ssh-keygen -Y sign` with a YubiKey, but without the device. */
export class TestKey {
  private readonly pair = generateKeyPairSync('ed25519')
  private readonly publicKey = Buffer.concat([
    string(TYPE),
    string(Buffer.from(this.pair.publicKey.export({ format: 'jwk' }).x as string, 'base64url')),
    string(APPLICATION),
  ])
  /** The content of the `.pub` file. */
  readonly line = `${TYPE} ${this.publicKey.toString('base64')} test`

  sign(text: string, { flags = 5, namespace = 'termside-release' } = {}): string {
    const header = [string(namespace), string(''), string('sha512')]
    const hash = createHash('sha512').update(text).digest()
    const message = Buffer.concat([Buffer.from('SSHSIG'), ...header, string(hash)])
    const device = Buffer.from([flags, 0, 0, 0, 7]) // and a counter
    const data = Buffer.concat([sha256(APPLICATION), device, sha256(message)])
    const signature = Buffer.concat([string(TYPE), string(sign(null, data, this.pair.privateKey)), device])
    const blob = Buffer.concat([
      Buffer.from('SSHSIG\0\0\0\x01'),
      string(this.publicKey),
      ...header,
      string(signature),
    ])
    const lines = blob.toString('base64').replace(/.{70}(?=.)/g, '$&\n')
    return `-----BEGIN SSH SIGNATURE-----\n${lines}\n-----END SSH SIGNATURE-----\n`
  }
}
