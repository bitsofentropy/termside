import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import type { Desktop, DesktopEvents } from '../src/main/desktop/desktop'
import { RdpSession, splitUser } from '../src/main/desktop/rdp'
import { VncSession } from '../src/main/desktop/vnc'
import { vncResponse } from '../src/main/desktop/vnc-crypto'
import type { SessionDeps } from '../src/main/ssh/clients'
import { KnownHosts } from '../src/main/ssh/known-hosts'
import { SCANCODES } from '../src/renderer/src/lib/scancodes'
import { keyboardLayout } from '../src/shared/keyboards'
import type { DesktopFrame, Profile, PromptAnswer, SessionState } from '../src/shared/types'
import { hasRdpServer, type RdpServer, startRdp } from './rdp-server'
import { hasSshd, startSshd } from './sshd'
import { startVnc, type VncOptions, type VncServer } from './vnc-server'

const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 10_000 })

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'termside-desktop-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const profile = (protocol: 'rdp' | 'vnc', port: number, patch: Partial<Profile> = {}): Profile => ({
  id: 'p1',
  protocol,
  name: '',
  group: '',
  host: '127.0.0.1',
  port,
  username: '',
  auth: 'password',
  color: '',
  ...patch,
})

type Request = Parameters<SessionDeps['ask']>[0]

/** Collects everything that a session reports, and answers its questions. */
function observe(answers: PromptAnswer[] = [], overrides: Partial<SessionDeps> = {}) {
  const states: SessionState[] = []
  const requests: Request[] = []
  const data: Uint8Array[] = []
  const frames: DesktopFrame[] = []
  const remember = vi.fn()
  const deps: SessionDeps = {
    knownHosts: new KnownHosts(join(dir, `known-${Math.random()}.json`)),
    ask: async (request) => {
      requests.push(request)
      return answers.shift() ?? null
    },
    findProfile: () => undefined,
    secret: () => undefined,
    remember,
    ...overrides,
  }
  const events: DesktopEvents = {
    state: (state) => states.push(state),
    data: (chunk) => data.push(chunk),
    frame: (frame) => frames.push(frame),
    cursor: () => {},
  }
  return {
    deps,
    events,
    states,
    requests,
    frames,
    remember,
    received: () => Buffer.concat(data).toString('latin1'),
    status: () => states.at(-1)?.status,
  }
}

const run = <T extends Desktop>(session: T): T => {
  cleanups.push(() => session.close())
  void session.connect()
  return session
}

describe('VNC', () => {
  const start = async (options?: VncOptions): Promise<VncServer> => {
    const server = await startVnc(options)
    cleanups.push(server.stop)
    return server
  }
  /** Does what the viewer in the renderer does. */
  const shakeHands = async (session: VncSession, seen: ReturnType<typeof observe>) => {
    await until(() => seen.received() === 'RFB 003.008\n')
    session.write(Buffer.from('RFB 003.0')) // may arrive in parts
    session.write(Buffer.from('08\n'))
    expect(seen.received()).toBe('RFB 003.008\n\x01\x01')
    session.write(Buffer.from([1, 1]))
    await until(() => seen.received().endsWith('test'))
    expect(seen.received().slice(14, 18)).toBe('\0\0\0\0')
  }

  test('encrypts the challenge like other viewers', () => {
    const challenge = Buffer.from(Array.from({ length: 16 }, (_, i) => i))
    expect(vncResponse(challenge, 'secret12, and the rest is ignored').toString('hex')).toBe(
      'adcd997f8e16fee575e973f93c2b62b4',
    )
  })

  test('connects without a password', async () => {
    const server = await start()
    const seen = observe()
    const session = run(new VncSession(profile('vnc', server.port), seen.deps, seen.events))
    await shakeHands(session, seen)
    session.write(Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]))
    await until(() => server.events.includes('key 97 1'))
    expect(seen.requests).toEqual([])
  })

  test('uses the saved password, and asks again if it is wrong', async () => {
    const server = await start({ password: 'right' })
    const seen = observe([{ values: ['wrong'] }, { values: ['right'], save: true }], { secret: () => 'old' })
    const session = run(new VncSession(profile('vnc', server.port), seen.deps, seen.events))
    await shakeHands(session, seen)
    expect(seen.requests).toHaveLength(2)
    expect(seen.remember).toHaveBeenCalledExactlyOnceWith(session.profile, 'password', 'right')
    // The renderer must not learn it.
    expect(seen.received()).not.toContain('right')
  })

  test('gives up after three wrong passwords', async () => {
    const server = await start({ password: 'right' })
    const seen = observe(Array.from({ length: 9 }, () => ({ values: ['wrong'] })))
    run(new VncSession(profile('vnc', server.port), seen.deps, seen.events))
    await until(() => seen.status() === 'closed')
    expect(seen.requests).toHaveLength(3)
    expect(seen.states.at(-1)?.error).toBe('Wrong password')
  })

  test('signs in to a Mac with a user', async () => {
    const server = await start({ methods: [30, 33, 2], username: 'me', password: 'a long password' })
    const seen = observe([], { secret: () => 'a long password' })
    const mac = profile('vnc', server.port, { username: 'me' })
    await shakeHands(run(new VncSession(mac, seen.deps, seen.events)), seen)
    expect(server.logins).toEqual([30])
  })

  test('asks for the user if a login needs one', async () => {
    const server = await start({ methods: [30], username: 'me', password: 'pw' })
    const seen = observe([{ values: ['me', 'pw'] }])
    await shakeHands(run(new VncSession(profile('vnc', server.port), seen.deps, seen.events)), seen)
    expect(seen.requests).toMatchObject([
      { fields: [{ label: 'User' }, { label: 'Password', secret: true }] },
    ])
  })

  describe('with encryption', () => {
    let certificate: { key: string; cert: string }
    beforeAll(() => {
      const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
      const subject = ['-subj', '/CN=test', '-days', '2']
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, ...subject],
        { stdio: 'ignore' },
      )
      certificate = { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') }
    })

    test('checks the certificate before it sends the password', async () => {
      const server = await start({ methods: [2, 19], password: 'pw', certificate })
      const refused = observe([null], { secret: () => 'pw' })
      run(new VncSession(profile('vnc', server.port), refused.deps, refused.events))
      await until(() => refused.status() === 'closed')
      expect(refused.states.at(-1)?.error).toMatch(/certificate/)

      const seen = observe([{ values: [] }], { secret: () => 'pw' })
      await shakeHands(run(new VncSession(profile('vnc', server.port), seen.deps, seen.events)), seen)
      expect(seen.requests).toMatchObject([{ kind: 'hostkey', keyType: 'X.509' }])
      expect(seen.requests[0]).toHaveProperty(
        'fingerprint',
        expect.stringMatching(/^SHA-256 ([0-9A-F]{2}:){31}/),
      )
      expect(server.logins).toEqual([19, 19])

      // The certificate is known now.
      const again = observe([], { secret: () => 'pw', knownHosts: seen.deps.knownHosts })
      await shakeHands(run(new VncSession(profile('vnc', server.port), again.deps, again.events)), again)
    })
  })

  test('falls back to a password if the encryption is not supported', async () => {
    const server = await start({ methods: [2, 19], variants: [258], password: 'pw' })
    const seen = observe([{ values: ['pw'] }])
    await shakeHands(run(new VncSession(profile('vnc', server.port), seen.deps, seen.events)), seen)
    expect(server.logins).toEqual([19, 2])
    expect(seen.requests).toHaveLength(1)
  })

  test('explains why it cannot connect', async () => {
    const server = await start({ methods: [5, 6] })
    const seen = observe()
    run(new VncSession(profile('vnc', server.port), seen.deps, seen.events))
    await until(() => seen.status() === 'closed')
    expect(seen.states.at(-1)?.error).toMatch(/unsupported login \(5, 6\)/)
  })

  test('notices that the server is gone', async () => {
    const server = await start()
    const seen = observe()
    await shakeHands(run(new VncSession(profile('vnc', server.port), seen.deps, seen.events)), seen)
    server.drop()
    await until(() => seen.status() === 'closed')
    expect(seen.states.at(-1)?.error).toBe('The connection was closed')
  })

  test.skipIf(!hasSshd)('connects through a jump host, and signs in there only once', async () => {
    const [ssh, server] = [await startSshd(), await start({ password: 'pw' })]
    cleanups.push(ssh.stop)
    const jump: Profile = {
      ...profile('vnc', ssh.port),
      id: 'jump',
      protocol: undefined,
      username: ssh.username,
      auth: 'key',
      privateKeyPath: ssh.keyPath,
    }
    const seen = observe([{ values: [] }, { values: ['wrong'] }, { values: ['pw'] }], {
      findProfile: (id) => (id === 'jump' ? jump : undefined),
    })
    const target = profile('vnc', server.port, { jumpHostId: 'jump' })
    await shakeHands(run(new VncSession(target, seen.deps, seen.events)), seen)
    expect(seen.requests.map((r) => r.kind)).toEqual(['hostkey', 'fields', 'fields'])
  })
})

describe('RDP', () => {
  const createWorker = () =>
    new Worker(new URL('../src/main/desktop/rdp-worker.ts', import.meta.url), { execArgv: [] })
  const create = (target: Profile, seen: ReturnType<typeof observe>) =>
    run(
      new RdpSession(target, { width: 1024, height: 768, scale: 1 }, seen.deps, seen.events, {
        createWorker,
        clipboard: { read: async () => ({}), write: async () => {} },
        createFolder: () => mkdtempSync(join(dir, 'files-')),
        transfer: () => {},
        files: () => {},
        keyboardLayout: 0x409,
      }),
    )

  test('splits the domain from the user', () => {
    expect(splitUser('me')).toEqual({ username: 'me' })
    expect(splitUser('CORP\\me')).toEqual({ username: 'me', domain: 'CORP' })
    expect(splitUser('.\\me')).toEqual({ username: 'me', domain: '' })
    expect(splitUser('me@corp.example')).toEqual({ username: 'me@corp.example' })
  })

  test('chooses a keyboard for a language', () => {
    expect(keyboardLayout('de-CH')).toBe(0x807)
    expect(keyboardLayout('de')).toBe(0x407)
    expect(keyboardLayout('pt')).toBe(0x816)
    expect(keyboardLayout('sv')).toBe(0x41d)
    expect(keyboardLayout('en')).toBe(0x409)
    expect(keyboardLayout('en-AU')).toBe(0x409)
    expect(keyboardLayout('')).toBe(0x409)
  })

  test('knows the scancodes of the keys', () => {
    expect(SCANCODES).toMatchObject({ Digit0: 0xb, KeyA: 0x1e, KeyM: 0x32, Space: 0x39, F10: 0x44 })
    expect(SCANCODES).toMatchObject({ Tab: 0xf, NumLock: 0x45, Numpad7: 0x47, NumpadDecimal: 0x53 })
  })

  test('explains that something else is listening', async () => {
    const server = await startVnc()
    cleanups.push(server.stop)
    const seen = observe([{ values: ['me', 'pw'] }])
    create(profile('rdp', server.port), seen)
    await until(() => seen.status() === 'closed')
    expect(seen.states.at(-1)?.error).toBe('This is not an RDP server')
  })

  describe.skipIf(!hasRdpServer)('against FreeRDP', () => {
    let server: RdpServer
    beforeAll(async () => {
      server = await startRdp()
    }, 25_000)
    afterAll(() => server?.stop())

    test('signs in, draws the screen, and sends the keyboard and the mouse', async () => {
      const answers = [{ values: [] }, { values: [server.password], save: true }]
      const seen = observe(answers, { secret: () => 'wrong' })
      const session = create(profile('rdp', server.port, { username: server.username }), seen)
      await until(() => seen.status() === 'connected')
      expect(seen.requests.map((r) => r.kind)).toEqual(['hostkey', 'fields'])
      expect(seen.remember).toHaveBeenCalledExactlyOnceWith(session.profile, 'password', server.password)

      await until(() => seen.frames.length)
      const [first] = seen.frames
      expect(first?.screen).toEqual({ width: 1024, height: 768 })
      expect(first?.data.length).toBe((first?.width ?? 0) * (first?.height ?? 0) * 4)
      // Nothing more until the renderer has drawn it.
      session.input([{ type: 'move', x: 100, y: 100 }])
      const press = (key: string) => {
        const scancode = SCANCODES[key] as number
        session.input([
          { type: 'key', scancode, down: true },
          { type: 'key', scancode, down: false },
        ])
      }
      for (const key of ['KeyI', 'KeyD', 'Space']) press(key)
      session.input([{ type: 'key', scancode: SCANCODES.ShiftLeft as number, down: true }])
      press('Period')
      session.input([{ type: 'key', scancode: SCANCODES.ShiftLeft as number, down: false }])
      for (const key of ['KeyO', 'KeyU', 'KeyT', 'Enter']) press(key)
      await until(() => existsSync(join(server.dir, 'out')))
      expect(seen.frames).toHaveLength(1)
      session.drawn()
      await until(() => seen.frames.length === 2)

      session.close()
      expect(seen.states.at(-1)).toEqual({ status: 'closed', error: undefined })
    }, 25_000)

    test('gives up after three wrong passwords', async () => {
      const seen = observe([{ values: [] }, ...Array.from({ length: 9 }, () => ({ values: ['wrong'] }))])
      // The first question is about the password, as the certificate comes later.
      seen.deps.ask = async (request) => {
        seen.requests.push(request)
        return { values: ['wrong'] }
      }
      create(profile('rdp', server.port, { username: server.username }), seen)
      await until(() => seen.status() === 'closed')
      expect(seen.requests.filter((r) => r.kind === 'fields')).toHaveLength(3)
      expect(seen.states.at(-1)?.error).toBe('Authentication failed')
    }, 25_000)
  })
})
