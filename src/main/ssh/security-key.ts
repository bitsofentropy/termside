import { spawn } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import bcrypt from 'bcrypt-pbkdf'
import ssh2, { type Client, type IdentityCallback, type ParsedKey, type SignCallback } from 'ssh2'
import protocolUtils from 'ssh2/lib/protocol/utils.js'
import { AppError } from '../errors'

/**
 * FIDO2 security keys such as a YubiKey ("sk" keys of OpenSSH). ssh2 does not know them. The file of
 * such a key only holds a handle, and the device signs. OpenSSH brings a small program that talks to
 * the device on every system, so that Termside needs neither drivers nor administrator rights.
 */

const MAGIC = Buffer.from('openssh-key-v1\0')
const TYPES = ['sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']
/** A wrong PIN counts on the device, which locks itself after three in a row. */
const MAX_PIN_PROMPTS = 2
/** Do not show the notice if the device answers by itself, for example because it wants a PIN. */
const NOTICE_DELAY = 400

const HELPER_VERSION = 5 // the same since security keys exist in OpenSSH
const HELPER_ERROR = 0
const HELPER_SIGN = 1
const HELPER_LOG_ERRORS = 2
const ERR_WRONG_PIN = 43
const ERR_UNSUPPORTED = 59
const ERR_NO_DEVICE = 60

const AGENT_REQUEST_IDENTITIES = 11
const AGENT_IDENTITIES = 12
const AGENT_SIGN = 13
const AGENT_SIGNATURE = 14
const MAX_AGENT_REPLY = 1024 * 1024

export interface SecurityKey {
  /** Public key in the format of the SSH protocol. */
  blob: Buffer
  /** Private part as OpenSSH passes it between its programs. */
  serialized: Buffer
}

export interface SecurityKeyPrompts {
  /** Resolves with `null` if the user cancels. */
  pin(): Promise<string | null>
  /** Tells the user to touch the key until `done` is aborted. Resolves early if the user cancels. */
  touch(done: AbortSignal): Promise<unknown>
}

const uint32 = (value: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

const string = (value: Buffer | string) => {
  const data = Buffer.from(value as string)
  return Buffer.concat([uint32(data.length), data])
}

/** Reads the data types of the SSH protocol. Throws a RangeError at the end of the data. */
class Reader {
  position = 0
  constructor(readonly data: Buffer) {}

  bytes(length: number): Buffer {
    const end = this.position + length
    if (end > this.data.length) throw new RangeError('Unexpected end of data')
    const bytes = this.data.subarray(this.position, end)
    this.position = end
    return bytes
  }
  uint32 = () => this.bytes(4).readUInt32BE()
  string = () => this.bytes(this.uint32())
}

const typeOf = (blob: Buffer) => new Reader(blob).string().toString()

// --- Key files ----------------------------------------------------------------------------

function openContainer(file: Buffer) {
  const text = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END/.exec(file.toString('latin1'))?.[1]
  const reader = new Reader(Buffer.from(text ?? '', 'base64'))
  if (!reader.bytes(MAGIC.length).equals(MAGIC)) throw new Error('Unknown format')
  const cipher = reader.string().toString()
  const kdf = reader.string().toString()
  const kdfOptions = reader.string()
  if (reader.uint32() !== 1) throw new Error('Unknown format')
  const blob = reader.string()
  return { cipher, kdf, kdfOptions, blob, secret: reader.string() }
}

/** Whether a private key file belongs to a security key. Works without its passphrase. */
export function isSecurityKeyFile(file: Buffer): boolean {
  try {
    return TYPES.includes(typeOf(openContainer(file).blob))
  } catch {
    return false
  }
}

/** Like `parseKey` of ssh2, this returns errors. */
export function parseSecurityKey(file: Buffer, passphrase?: string): SecurityKey | Error {
  try {
    const { cipher, kdf, kdfOptions, blob, secret } = openContainer(file)
    let plain = secret
    if (cipher !== 'none') {
      const [, bits, mode] = /^aes(128|192|256)-(ctr|cbc)$/.exec(cipher) ?? []
      if (!bits || kdf !== 'bcrypt') return new Error(`Unsupported cipher ${cipher}`)
      if (!passphrase) return new Error('The key is encrypted, but there is no passphrase')
      const options = new Reader(kdfOptions)
      const salt = options.string()
      const rounds = options.uint32()
      const size = Number(bits) / 8
      const derived = Buffer.alloc(size + 16)
      const pass = Buffer.from(passphrase)
      if (bcrypt.pbkdf(pass, pass.length, salt, salt.length, derived, derived.length, rounds) !== 0) {
        return new Error('Malformed key')
      }
      const decipher = createDecipheriv(
        `aes-${bits}-${mode}`,
        derived.subarray(0, size),
        derived.subarray(size),
      ).setAutoPadding(false)
      plain = Buffer.concat([decipher.update(secret), decipher.final()])
    }

    const reader = new Reader(plain)
    const check = reader.uint32()
    if (reader.uint32() !== check) return new Error('Wrong passphrase')
    const start = reader.position
    const type = reader.string().toString()
    if (type !== typeOf(blob)) return new Error('Malformed key')
    if (type.startsWith('sk-ecdsa')) reader.string() // curve
    reader.string() // public key
    reader.string() // application
    reader.bytes(1) // flags
    reader.string() // handle
    reader.string() // reserved
    return { blob, serialized: plain.subarray(start, reader.position) }
  } catch {
    return new Error('Malformed key')
  }
}

// --- Signing with the device ----------------------------------------------------------------

function findHelper(): string | undefined {
  const { env } = process
  if (env.SSH_SK_HELPER) return env.SSH_SK_HELPER
  let folders: string[]
  if (process.platform === 'win32') {
    const programs = env.ProgramFiles ?? 'C:\\Program Files'
    folders = [
      join(programs, 'OpenSSH'),
      join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH'),
      join(programs, 'Git', 'usr', 'lib', 'ssh'),
      join(env.LOCALAPPDATA ?? programs, 'Programs', 'Git', 'usr', 'lib', 'ssh'),
    ]
  } else if (process.platform === 'darwin') {
    // The one of macOS comes last, because Apple builds it without support for USB devices.
    folders = [
      '/opt/homebrew/opt/openssh/libexec',
      '/usr/local/opt/openssh/libexec',
      '/opt/local/libexec',
      '/usr/libexec',
    ]
  } else {
    folders = [
      '/usr/lib/openssh',
      '/usr/libexec/openssh',
      '/usr/lib/ssh',
      '/usr/libexec/ssh',
      '/usr/libexec',
      '/usr/lib/misc',
      '/usr/local/libexec',
    ]
  }
  const name = process.platform === 'win32' ? 'ssh-sk-helper.exe' : 'ssh-sk-helper'
  return folders.map((folder) => join(folder, name)).find((path) => existsSync(path))
}

function missingSupport(): AppError {
  const hint =
    process.platform === 'darwin'
      ? 'The OpenSSH of macOS cannot use them. Install another one with "brew install openssh"'
      : process.platform === 'win32'
        ? 'Install OpenSSH 8.9 or newer, for example with "winget install Microsoft.OpenSSH.Preview"'
        : 'Install the OpenSSH client, version 8.2 or newer'
  return new AppError('EFAIL', `Security keys need a program of OpenSSH. ${hint}`)
}

/** Asks the helper of OpenSSH for a signature. Returns the positive number of an OpenSSH error. */
function runHelper(
  key: SecurityKey,
  data: Buffer,
  pin: string,
  cancel: AbortSignal,
): Promise<{ signature: Buffer } | { error: number; details: string }> {
  const helper = findHelper()
  if (!helper) throw missingSupport()
  const request = Buffer.concat([
    Buffer.from([HELPER_VERSION]),
    uint32(HELPER_SIGN),
    Buffer.from([1]), // log to stderr
    uint32(HELPER_LOG_ERRORS),
    string(key.serialized),
    string(process.env.SSH_SK_PROVIDER || 'internal'),
    string(data),
    string(''), // algorithm: the default one
    uint32(0), // no workarounds for old servers
    string(pin),
  ])

  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    if (helper.includes('\\Git\\usr\\')) {
      // The one of Git for Windows finds its libraries through the path.
      const name = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
      env[name] = `${join(dirname(helper), '..', '..', 'bin')};${env[name] ?? ''}`
    }
    const child = spawn(helper, [], { env, windowsHide: true })
    const stop = () => child.kill()
    cancel.addEventListener('abort', stop, { once: true })
    if (cancel.aborted) stop()
    const out: Buffer[] = []
    let log = ''
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      log = (log + text).slice(-2000)
    })
    child.stdin.on('error', () => {}) // it ended early, which "close" reports
    child.on('error', reject)
    child.on('close', () => {
      cancel.removeEventListener('abort', stop)
      const details = log.trim().split(/\r?\n/).at(-1) ?? ''
      try {
        const reply = new Reader(new Reader(Buffer.concat(out)).string())
        if (reply.bytes(1)[0] !== HELPER_VERSION) throw new Error('Unknown version')
        const type = reply.uint32()
        if (type === HELPER_ERROR) resolve({ error: reply.uint32(), details })
        else if (type === HELPER_SIGN) resolve({ signature: reply.string() })
        else throw new Error('Unknown reply')
      } catch {
        reject(new AppError('EFAIL', `The security key could not be used: ${details || 'no reply'}`))
      }
    })
    child.stdin.end(string(request))
  })
}

/** Shows the notice while `work` waits for the device. */
async function whileTouching<T>(
  prompts: SecurityKeyPrompts,
  work: (cancel: AbortSignal) => Promise<T>,
): Promise<T> {
  const done = new AbortController()
  const cancel = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      prompts.touch(done.signal).then(() => {
        if (done.signal.aborted) return
        cancel.abort()
        reject(new AppError('ECANCELLED', 'Cancelled'))
      }, reject)
    }, NOTICE_DELAY)
  })
  try {
    return await Promise.race([work(cancel.signal), cancelled])
  } finally {
    clearTimeout(timer)
    done.abort()
  }
}

async function signWithDevice(key: SecurityKey, data: Buffer, prompts: SecurityKeyPrompts): Promise<Buffer> {
  let pin = ''
  for (let asked = 0; ; asked++) {
    const result = await whileTouching(prompts, (cancel) => runHelper(key, data, pin, cancel))
    if ('signature' in result) return result.signature
    if (result.error === ERR_UNSUPPORTED) throw missingSupport()
    if (result.error === ERR_NO_DEVICE) {
      throw new AppError('EFAIL', 'The security key was not found. Is the right one plugged in?')
    }
    if (result.error !== ERR_WRONG_PIN) {
      const details = result.details || `error ${result.error}`
      throw new AppError('EFAIL', `The security key did not sign: ${details}`)
    }
    if (asked >= MAX_PIN_PROMPTS) throw new AppError('EACCES', 'The PIN of the security key is wrong')
    const answer = await prompts.pin()
    if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
    pin = answer
  }
}

// --- Connection to ssh2 -----------------------------------------------------------------------

/** ssh2 only accepts keys that it parsed, so this borrows the identity of one that it knows. */
const template = ssh2.utils.parseKey(
  `ssh-ed25519 ${Buffer.concat([string('ssh-ed25519'), string(Buffer.alloc(32, 1))]).toString('base64')}`,
) as ParsedKey

const publicKey = (blob: Buffer): ParsedKey =>
  Object.create(template, {
    type: { value: typeOf(blob) },
    getPublicSSH: { value: () => blob },
  })

const isSecurityKey = (key: unknown) => TYPES.includes((key as ParsedKey).type)

/** Offers the key of a file to ssh2, which cannot sign with it by itself. */
export class SecurityKeyFileAgent extends ssh2.BaseAgent<ParsedKey> {
  constructor(
    private readonly key: SecurityKey,
    private readonly prompts: SecurityKeyPrompts,
  ) {
    super()
  }

  getIdentities(callback: IdentityCallback<ParsedKey>): void {
    callback(undefined, [publicKey(this.key.blob)])
  }

  sign(_key: ParsedKey, data: Buffer, options: unknown, callback?: SignCallback): void {
    const done = (callback ?? options) as SignCallback
    signWithDevice(this.key, data, this.prompts).then(
      (signature) => done(undefined, signature),
      (error) => done(error),
    )
  }
}

/** The SSH agent of the system, including the security keys that it holds. */
export class SystemAgent extends ssh2.BaseAgent<ParsedKey> {
  private readonly agent: ssh2.BaseAgent

  constructor(
    socket: string,
    private readonly prompts: SecurityKeyPrompts,
  ) {
    super()
    this.agent = ssh2.createAgent(socket)
  }

  private request(message: Buffer, expected: number): Promise<Reader> {
    return new Promise((resolve, reject) => {
      this.agent.getStream?.((error, stream) => {
        if (error || !stream) return reject(error ?? new Error('Failed to connect to agent'))
        let received = Buffer.alloc(0)
        const finish = (reply?: Reader) => {
          stream.destroy()
          if (reply?.bytes(1)[0] === expected) resolve(reply)
          else reject(new Error('The SSH agent refused the request'))
        }
        stream.on('data', (chunk: Buffer) => {
          received = Buffer.concat([received, chunk])
          if (received.length < 5) return
          const length = received.readUInt32BE()
          if (length === 0 || length > MAX_AGENT_REPLY) finish()
          else if (received.length >= 4 + length) finish(new Reader(received.subarray(4, 4 + length)))
        })
        stream.on('error', reject)
        stream.on('close', () => reject(new Error('The SSH agent closed the connection')))
        stream.write(string(message))
      })
    })
  }

  private async identities(): Promise<ParsedKey[]> {
    const reply = await this.request(Buffer.from([AGENT_REQUEST_IDENTITIES]), AGENT_IDENTITIES)
    const keys: ParsedKey[] = []
    for (let left = reply.uint32(); left > 0; left--) {
      const blob = reply.string()
      reply.string() // comment
      if (TYPES.includes(typeOf(blob))) keys.push(publicKey(blob))
      else {
        const key = ssh2.utils.parseKey(blob)
        if (!(key instanceof Error)) keys.push(key)
      }
    }
    return keys
  }

  getIdentities(callback: IdentityCallback<ParsedKey>): void {
    this.identities().then(
      (keys) => callback(undefined, keys),
      (error) => callback(error),
    )
  }

  sign(key: ParsedKey, data: Buffer, options: unknown, callback?: SignCallback): void {
    const done = (callback ?? options) as SignCallback
    if (!isSecurityKey(key)) {
      this.agent.sign(key, data, callback ? (options as object) : {}, done)
      return
    }
    const message = Buffer.concat([
      Buffer.from([AGENT_SIGN]),
      string(key.getPublicSSH()),
      string(data),
      uint32(0),
    ])
    whileTouching(this.prompts, () => this.request(message, AGENT_SIGNATURE)).then(
      (reply) => done(undefined, reply.string()),
      (error) => done(error),
    )
  }
}

interface Protocol {
  authPK(
    username: string,
    key: ParsedKey,
    algorithm: string | undefined,
    sign?: (data: Buffer, callback: (signature: Buffer) => void) => void,
  ): void
  _authsQueue: string[]
  _packetRW: { write: { allocStart: number; alloc(size: number): Buffer; finalize(packet: Buffer): Buffer } }
}

/**
 * Lets a client log in with security keys. Their signatures carry a counter and flags of the device,
 * for which ssh2 leaves no room. Call it right after `connect()`.
 */
export function supportSecurityKeys(client: Client): void {
  const protocol = (client as unknown as { _protocol: Protocol })._protocol
  const { authPK } = protocol
  protocol.authPK = (username, key, algorithm, sign) => {
    if (!sign || !isSecurityKey(key)) return authPK.call(protocol, username, key, algorithm, sign)
    authPK.call(protocol, username, key, algorithm, (data) => {
      sign(data, (signature) => {
        // What gets signed is the id of the session, followed by the request without its signature.
        const reader = new Reader(data)
        reader.string()
        const request = Buffer.concat([data.subarray(reader.position), string(signature)])
        const { write } = protocol._packetRW
        const packet = write.alloc(request.length)
        packet.set(request, write.allocStart)
        protocol._authsQueue.push('publickey')
        protocolUtils.sendPacket(protocol, write.finalize(packet))
      })
    })
  }
}
