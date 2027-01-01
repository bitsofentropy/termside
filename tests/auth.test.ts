/**
 * Logs in with every method that needs no OpenSSH, so this runs on every platform. It notices when an
 * update of ssh2 breaks one of them. Keys, security keys and agents are also tested with a real server
 * in session.test.ts and security-key.test.ts.
 */
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2, { type AuthContext, type ParsedKey } from 'ssh2'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Ask } from '../src/main/ssh/auth'
import { KnownHosts } from '../src/main/ssh/known-hosts'
import { Session } from '../src/main/ssh/session'
import type { ProfileSecrets, PromptAnswer, SessionState } from '../src/shared/types'

const { generateKeyPairSync, parseKey } = ssh2.utils
const hostKey = generateKeyPairSync('ed25519').private

let dir: string
let cleanup: (() => void)[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'termside-auth-'))
  cleanup = []
})
afterEach(() => {
  for (const run of cleanup) run()
  rmSync(dir, { recursive: true, force: true })
})

/** Starts a server that leaves the decision to `decide`, and logs in to it. */
async function login(options: {
  decide(auth: AuthContext): void
  answers?: PromptAnswer[]
  secrets?: ProfileSecrets
  privateKeyPath?: string
}) {
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', options.decide)
    client.on('session', (accept) => {
      const session = accept()
      session.on('pty', (acceptPty) => acceptPty?.())
      session.on('shell', (acceptShell) => acceptShell())
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const states: SessionState[] = []
  const asked: string[] = []
  const answers = [...(options.answers ?? [])]
  const ask: Ask = async (request) => {
    if (request.kind === 'hostkey') return { values: [] }
    if (request.kind === 'fields') asked.push(...request.fields.map((field) => field.label))
    return answers.shift() ?? null
  }
  const remember = vi.fn()
  const session = new Session(
    {
      id: 'p1',
      name: '',
      group: '',
      host: '127.0.0.1',
      port: (server.address() as { port: number }).port,
      username: 'somebody',
      auth: options.privateKeyPath ? 'key' : 'password',
      privateKeyPath: options.privateKeyPath,
      color: '',
    },
    { cols: 80, rows: 24 },
    {
      knownHosts: new KnownHosts(join(dir, 'known.json')),
      ask,
      findProfile: () => undefined,
      secret: (_id, key) => options.secrets?.[key],
      remember: (_profile, key, value) => remember(key, value),
    },
    { state: (s) => states.push(s), data: () => {}, cwd: () => {}, stats: () => {}, info: () => {} },
  )
  cleanup.push(() => {
    session.close()
    server.close()
  })
  await session.connect()
  return { state: states.at(-1), asked, remember }
}

const acceptPassword = (auth: AuthContext) => {
  if (auth.method === 'password' && auth.password === 'correct') auth.accept()
  else auth.reject(['password'])
}

/** Whether the client proved that it has the key. It first asks if the server knows the key. */
const provesKey = (auth: AuthContext, key: ParsedKey): boolean => {
  if (auth.method !== 'publickey' || !auth.key.data.equals(key.getPublicSSH())) return false
  if (!auth.signature || !auth.blob) {
    auth.accept()
    return false
  }
  return key.verify(auth.blob, auth.signature, auth.hashAlgo) === true
}

test('asks for a password until it is right, and only then saves it', async () => {
  const { state, asked, remember } = await login({
    decide: acceptPassword,
    answers: [
      { values: ['wrong'], save: true },
      { values: ['correct'], save: true },
    ],
  })
  expect(state).toEqual({ status: 'connected' })
  expect(asked).toEqual(['Password', 'Password'])
  expect(remember.mock.calls).toEqual([['password', 'correct']])
})

test('uses a saved password without asking', async () => {
  const { state, asked } = await login({ decide: acceptPassword, secrets: { password: 'correct' } })
  expect(state).toEqual({ status: 'connected' })
  expect(asked).toEqual([])
})

test('gives up after too many wrong passwords', async () => {
  const { state, asked } = await login({
    decide: acceptPassword,
    answers: Array.from({ length: 9 }, () => ({ values: ['wrong'] })),
  })
  expect(state).toEqual({ status: 'closed', error: 'Authentication failed' })
  expect(asked).toHaveLength(3)
})

test.each(['ed25519', 'rsa'] as const)('asks for the passphrase of an encrypted %s key', async (type) => {
  const encryption = { cipher: 'aes256-ctr', passphrase: 'phrase', rounds: 4 }
  const pair =
    type === 'rsa'
      ? generateKeyPairSync('rsa', { bits: 2048, ...encryption })
      : generateKeyPairSync(type, encryption)
  const privateKeyPath = join(dir, 'key')
  writeFileSync(privateKeyPath, pair.private)
  const key = parseKey(pair.public) as ParsedKey
  const { state, asked } = await login({
    privateKeyPath,
    decide: (auth) => {
      if (provesKey(auth, key)) auth.accept()
      else if (auth.method !== 'publickey') auth.reject(['publickey'])
    },
    answers: [{ values: ['wrong'] }, { values: ['phrase'] }],
  })
  expect(state).toEqual({ status: 'connected' })
  expect(asked).toEqual(['Passphrase', 'Passphrase'])
})

test('answers a two-factor prompt after the key', async () => {
  const pair = generateKeyPairSync('ed25519')
  const privateKeyPath = join(dir, 'key')
  writeFileSync(privateKeyPath, pair.private)
  const key = parseKey(pair.public) as ParsedKey
  let keyProved = false
  const { state, asked } = await login({
    privateKeyPath,
    decide: (auth) => {
      if (auth.method === 'keyboard-interactive' && keyProved) {
        auth.prompt([{ prompt: 'Verification code: ', echo: false }], (values) => {
          if (values[0] === '123456') auth.accept()
          else auth.reject()
        })
      } else if (provesKey(auth, key)) {
        keyProved = true
        auth.reject(['keyboard-interactive'], true)
      } else if (auth.method !== 'publickey') auth.reject(['publickey'])
    },
    answers: [{ values: ['123456'] }],
  })
  expect(state).toEqual({ status: 'connected' })
  expect(asked).toEqual(['Verification code'])
})
