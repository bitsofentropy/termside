import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import type { Ask } from '../src/main/ssh/auth'
import { KnownHosts } from '../src/main/ssh/known-hosts'
import { isSecurityKeyFile, parseSecurityKey } from '../src/main/ssh/security-key'
import { Session } from '../src/main/ssh/session'
import type { Profile, PromptAnswer, SessionState } from '../src/shared/types'
import { hasSshd, startSshd, type TestServer } from './sshd'

const string = (data: Buffer | string) => {
  const buffer = Buffer.from(data as string)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(buffer.length)
  return Buffer.concat([length, buffer])
}

/** A key as `ssh-keygen -t ed25519-sk` creates it, for the device in `sk-helper.ts`. */
function createKey(kind: 'ed25519' | 'ecdsa') {
  const pair =
    kind === 'ed25519'
      ? generateKeyPairSync('ed25519')
      : generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const type = kind === 'ed25519' ? 'sk-ssh-ed25519@openssh.com' : 'sk-ecdsa-sha2-nistp256@openssh.com'
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' })
  const point =
    kind === 'ed25519' ? string(spki.subarray(-32)) : [string('nistp256'), string(spki.subarray(-65))]
  const blob = Buffer.concat([string(type), ...[point].flat(), string('ssh:')])
  const serialized = Buffer.concat([
    blob,
    Buffer.from([1]),
    string(pair.privateKey.export({ format: 'der', type: 'pkcs8' })),
    string(''),
  ])
  let secret = Buffer.concat([Buffer.alloc(8, 9), serialized, string('comment')])
  for (let i = 1; secret.length % 8; i++) secret = Buffer.concat([secret, Buffer.from([i])])
  const file = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    string('none'),
    string('none'),
    string(''),
    Buffer.from([0, 0, 0, 1]),
    string(blob),
    string(secret),
  ])
  const lines = file.toString('base64').replace(/.{70}/g, '$&\n')
  return {
    blob,
    serialized,
    file: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`,
    authorized: `${type} ${blob.toString('base64')}\n`,
  }
}

test('recognizes the files of security keys', () => {
  const { file, blob, serialized } = createKey('ed25519')
  expect(isSecurityKeyFile(Buffer.from(file))).toBe(true)
  expect(isSecurityKeyFile(Buffer.from('something else'))).toBe(false)
  expect(parseSecurityKey(Buffer.from(file))).toEqual({ blob, serialized })
  expect(parseSecurityKey(Buffer.from(file.slice(0, 200)))).toBeInstanceOf(Error)
})

describe.skipIf(!hasSshd)('security keys with a real OpenSSH server', () => {
  let server: TestServer
  let agentPid: string | undefined
  const open: Session[] = []

  beforeAll(async () => {
    // Without passwords, so that a rejected key ends the connection.
    server = await startSshd('PasswordAuthentication no\nKbdInteractiveAuthentication no')
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(() => {
    for (const session of open) session.close()
    if (agentPid) process.kill(Number(agentPid))
    server?.stop()
  })

  function addKey(kind: 'ed25519' | 'ecdsa' = 'ed25519', authorize = true): string {
    const key = createKey(kind)
    const path = join(mkdtempSync(join(server.dir, 'sk-')), 'key')
    writeFileSync(path, key.file, { mode: 0o600 })
    if (authorize) appendFileSync(join(server.dir, 'authorized_keys'), key.authorized)
    return path
  }

  /** Connects and returns the last state. `answers` are given to the prompts with fields. */
  async function login(patch: Partial<Profile>, answers: string[] = [], onTouch?: () => PromptAnswer) {
    vi.stubEnv('SSH_SK_HELPER', join(import.meta.dirname, 'sk-helper.ts'))
    const states: SessionState[] = []
    const prompts: string[] = []
    let withdrawn = 0
    const ask: Ask = async (request, obsolete) => {
      if (request.kind === 'hostkey') return { values: [] }
      if (request.kind === 'fields') {
        prompts.push(request.fields[0]?.label ?? '')
        const answer = answers.shift()
        return answer === undefined ? null : { values: [answer] }
      }
      prompts.push(request.kind)
      if (onTouch) return onTouch()
      return new Promise((resolve) => {
        obsolete?.addEventListener('abort', () => {
          withdrawn++
          resolve(null)
        })
      })
    }
    const session = new Session(
      {
        id: 'p1',
        name: '',
        group: '',
        host: '127.0.0.1',
        port: server.port,
        username: server.username,
        auth: 'key',
        color: '',
        ...patch,
      },
      { cols: 80, rows: 24 },
      {
        knownHosts: new KnownHosts(join(mkdtempSync(join(server.dir, 'kh-')), 'known.json')),
        ask,
        findProfile: () => undefined,
        secret: () => undefined,
        remember: () => {},
      },
      { state: (s) => states.push(s), data: () => {}, cwd: () => {}, stats: () => {}, info: () => {} },
    )
    open.push(session)
    await session.connect()
    // The notice depends on how fast the helper starts, so it is only checked where it must appear.
    return { state: states.at(-1), prompts, asked: prompts.filter((p) => p !== 'touch'), withdrawn }
  }

  test.each(['ed25519', 'ecdsa'] as const)('logs in with an %s key', async (kind) => {
    const { state } = await login({ privateKeyPath: addKey(kind) })
    expect(state).toEqual({ status: 'connected' })
  })

  test('asks for the passphrase of the file and the PIN of the key', async () => {
    const path = addKey()
    execFileSync('ssh-keygen', ['-q', '-p', '-P', '', '-N', 'phrase', '-f', path])
    expect(isSecurityKeyFile(readFileSync(path))).toBe(true)
    vi.stubEnv('FAKE_SK', 'pin')
    const { state, asked } = await login({ privateKeyPath: path }, ['wrong', 'phrase', '0000', '1234'])
    expect(state).toEqual({ status: 'connected' })
    expect(asked).toEqual(['Passphrase', 'Passphrase', 'PIN', 'PIN'])
  })

  test('stops before wrong PINs lock the key', async () => {
    vi.stubEnv('FAKE_SK', 'pin')
    const { state, asked } = await login({ privateKeyPath: addKey() }, ['1', '2', '3', '4'])
    expect(state?.error).toMatch(/PIN/)
    expect(asked).toEqual(['PIN', 'PIN'])
  })

  test('shows a notice until the key is touched, which can be cancelled', async () => {
    vi.stubEnv('FAKE_SK', 'untouched')
    const { state, prompts } = await login({ privateKeyPath: addKey() }, [], () => null)
    expect(prompts).toEqual(['touch'])
    expect(state).toEqual({ status: 'closed', error: 'Cancelled' })
  })

  test('explains that the key is missing', async () => {
    const privateKeyPath = addKey()
    vi.stubEnv('FAKE_SK', 'absent')
    expect((await login({ privateKeyPath })).state?.error).toMatch(/not found/)
  })

  test('does not bother the user with keys that the server rejects', async () => {
    vi.stubEnv('FAKE_SK', 'untouched')
    const { state, prompts } = await login({ privateKeyPath: addKey('ed25519', false) })
    expect(state?.status).toBe('closed')
    expect(prompts).toEqual([])
  })

  test('uses security keys and other keys of an SSH agent', async () => {
    const socket = join(server.dir, 'agent.sock')
    const env = { ...process.env, SSH_AUTH_SOCK: socket }
    const output = execFileSync('ssh-agent', ['-s', '-a', socket], {
      stdio: ['ignore', 'pipe', 'ignore'], // it keeps stderr open in the background
      env: { ...env, SSH_SK_HELPER: join(import.meta.dirname, 'sk-helper.ts') },
    }).toString()
    agentPid = /SSH_AGENT_PID=(\d+)/.exec(output)?.[1]
    vi.stubEnv('SSH_AUTH_SOCK', socket)

    execFileSync('ssh-add', ['-q', addKey('ed25519', false)], { env, stdio: 'ignore' })
    execFileSync('ssh-add', ['-q', addKey()], { env, stdio: 'ignore' })
    expect((await login({ auth: 'agent' })).state).toEqual({ status: 'connected' })

    execFileSync('ssh-add', ['-q', '-D'], { env, stdio: 'ignore' })
    execFileSync('ssh-add', ['-q', server.keyPath], { env, stdio: 'ignore' })
    expect((await login({ auth: 'agent' })).state).toEqual({ status: 'connected' })
  })
})
