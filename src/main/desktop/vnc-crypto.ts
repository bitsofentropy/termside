import { createCipheriv, createHash, randomBytes } from 'node:crypto'

const reverseBits = (byte: number) => {
  let result = 0
  for (let bit = 0; bit < 8; bit++) if (byte & (1 << bit)) result |= 128 >> bit
  return result
}

/** Encrypts the challenge of the server with the first 8 characters of the password. */
export function vncResponse(challenge: Buffer, password: string): Buffer {
  const key = Buffer.alloc(8)
  Buffer.from(password, 'latin1').copy(key)
  const reversed = key.map(reverseBits)
  // OpenSSL has no plain DES anymore, but triple DES with equal keys is the same.
  const cipher = createCipheriv('des-ede3', Buffer.concat([reversed, reversed, reversed]), null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(challenge), cipher.final()])
}

const toNumber = (data: Buffer) => BigInt(`0x${data.toString('hex') || '0'}`)
const toBuffer = (value: bigint, length: number) =>
  Buffer.from(value.toString(16).padStart(length * 2, '0'), 'hex')

function power(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let factor = base % modulus
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) result = (result * factor) % modulus
    factor = (factor * factor) % modulus
  }
  return result
}

/** The login of macOS with a user: the credentials are encrypted with a key from Diffie-Hellman. */
export function appleResponse(
  generator: number,
  prime: Buffer,
  serverKey: Buffer,
  username: string,
  password: string,
): Buffer {
  const { length } = prime
  const modulus = toNumber(prime)
  if (modulus < 3n) throw new Error('The server sent an invalid key')
  const secret = toNumber(randomBytes(length))
  const shared = toBuffer(power(toNumber(serverKey), secret, modulus), length)
  // Two fields of 64 bytes, each ending with a zero. The rest is random.
  const credentials = randomBytes(128)
  for (const [i, text] of [username, password].entries()) {
    const data = Buffer.from(text).subarray(0, 63)
    data.copy(credentials, i * 64)
    credentials[i * 64 + data.length] = 0
  }
  const cipher = createCipheriv('aes-128-ecb', createHash('md5').update(shared).digest(), null)
  cipher.setAutoPadding(false)
  return Buffer.concat([
    cipher.update(credentials),
    cipher.final(),
    toBuffer(power(BigInt(generator), secret, modulus), length),
  ])
}
