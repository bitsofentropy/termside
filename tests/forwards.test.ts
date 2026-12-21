import { once } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { ForwardManager } from '../src/main/ssh/forwards'
import { KnownHosts } from '../src/main/ssh/known-hosts'
import { Session } from '../src/main/ssh/session'
import type { Forward, ForwardView, Profile } from '../src/shared/types'
import { freePort, hasSshd, startSshd, type TestServer } from './sshd'

/** Sends everything, then waits for the other side to finish. */
async function exchange(port: number, ...messages: (string | Buffer)[]): Promise<Buffer> {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  const chunks: Buffer[] = []
  socket.on('data', (d) => chunks.push(d))
  socket.on('error', () => {})
  const done = once(socket, 'close')
  for (const message of messages) socket.write(message)
  socket.end()
  await done
  return Buffer.concat(chunks)
}

const refused = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.on('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.on('error', () => resolve(true))
  })

describe.skipIf(!hasSshd)('port forwarding', () => {
  let server: TestServer
  let strict: TestServer
  let echo: Server
  let echoPort: number
  const cleanup: (() => void)[] = []

  beforeAll(async () => {
    ;[server, strict] = await Promise.all([startSshd(), startSshd('AllowTcpForwarding no')])
    // Answers only after the client has finished, which needs working half-open connections.
    echo = createServer({ allowHalfOpen: true }, (socket: Socket) => {
      const chunks: Buffer[] = []
      socket.on('data', (d) => chunks.push(d))
      socket.on('error', () => {})
      socket.on('end', () => socket.end(Buffer.concat([Buffer.from('echo:'), ...chunks])))
    })
    echo.listen(0, '127.0.0.1')
    await once(echo, 'listening')
    echoPort = (echo.address() as { port: number }).port
  })
  afterAll(() => {
    for (const run of cleanup) run()
    echo.close()
    server.stop()
    strict.stop()
  })

  async function openSession(target = server): Promise<Session> {
    const profile: Profile = {
      id: 'p',
      name: '',
      group: '',
      host: '127.0.0.1',
      port: target.port,
      username: target.username,
      auth: 'key',
      privateKeyPath: target.keyPath,
      color: '',
    }
    const states: string[] = []
    const session: Session = new Session(
      profile,
      { cols: 80, rows: 24 },
      {
        knownHosts: new KnownHosts(join(mkdtempSync(join(target.dir, 'kh-')), 'known.json')),
        ask: async () => ({ values: [] }),
        findProfile: () => undefined,
        secret: () => undefined,
        remember: () => {},
      },
      {
        state: (s) => states.push(s.status),
        data: (d) => session.ack(d.length),
        cwd: () => {},
        stats: () => {},
        info: () => {},
      },
    )
    cleanup.push(() => session.close())
    void session.connect()
    await vi.waitFor(() => expect(states.at(-1)).toBe('connected'), { timeout: 8000 })
    return session
  }

  function createManager(saved = true) {
    const file = join(mkdtempSync(join(server.dir, 'fw-')), 'forwards.json')
    const updates: ForwardView[][] = []
    const manager = new ForwardManager(
      file,
      () => saved,
      (_id, views) => updates.push(views),
    )
    return { manager, file, updates, view: () => manager.views('p')[0] as ForwardView }
  }

  const forward = async (patch: Partial<Forward> = {}): Promise<Forward> => ({
    id: 'f',
    kind: 'local',
    name: '',
    bindHost: '127.0.0.1',
    bindPort: await freePort(),
    targetHost: '127.0.0.1',
    targetPort: echoPort,
    enabled: true,
    ...patch,
  })

  test('local: carries data, can be switched off and on again', async () => {
    const { manager, view } = createManager()
    const config = await forward()
    await manager.set('p', [config])
    expect(view().state).toBe('idle')
    await manager.attach(await openSession())
    expect(view().state).toBe('active')

    const big = Buffer.alloc(2_000_000, 'termside')
    const answer = await exchange(config.bindPort, big)
    expect(answer.equals(Buffer.concat([Buffer.from('echo:'), big]))).toBe(true)

    await manager.set('p', [{ ...config, enabled: false }])
    expect(view().state).toBe('idle')
    expect(await refused(config.bindPort)).toBe(true)
    await manager.set('p', [config])
    expect((await exchange(config.bindPort, 'x')).toString()).toBe('echo:x')
  })

  test('remote: a port on the server leads here and is released again', async () => {
    const { manager, view } = createManager()
    const config = await forward({ kind: 'remote' })
    await manager.set('p', [config])
    await manager.attach(await openSession())
    expect(view()).toMatchObject({ state: 'active' })
    expect((await exchange(config.bindPort, 'hi')).toString()).toBe('echo:hi')
    await manager.set('p', [])
    expect(await refused(config.bindPort)).toBe(true)
  })

  test('dynamic: works as a SOCKS5 proxy', async () => {
    const { manager } = createManager()
    const config = await forward({ kind: 'dynamic', targetHost: '', targetPort: 0 })
    await manager.set('p', [config])
    await manager.attach(await openSession())
    const port = Buffer.from([echoPort >> 8, echoPort & 255])
    const hello = Buffer.from([5, 1, 0])
    const name = Buffer.from('localhost')

    // Everything in one packet, including the data for the target
    const byName = await exchange(
      config.bindPort,
      Buffer.concat([hello, Buffer.from([5, 1, 0, 3, name.length]), name, port, Buffer.from('early')]),
    )
    expect([...byName.subarray(0, 4)]).toEqual([5, 0, 5, 0])
    expect(byName.subarray(12).toString()).toBe('echo:early')

    // One byte at a time
    const request = Buffer.concat([hello, Buffer.from([5, 1, 0, 1, 127, 0, 0, 1]), port, Buffer.from('slow')])
    const socket = connect({ port: config.bindPort, host: '127.0.0.1', allowHalfOpen: true, noDelay: true })
    const chunks: Buffer[] = []
    socket.on('data', (d) => chunks.push(d))
    for (const byte of request) {
      socket.write(Buffer.from([byte]))
      await new Promise((r) => setTimeout(r, 2))
    }
    socket.end()
    await once(socket, 'close')
    expect(Buffer.concat(chunks).subarray(12).toString()).toBe('echo:slow')

    const closedPort = await freePort()
    const unreachable = await exchange(
      config.bindPort,
      Buffer.concat([hello, Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, closedPort >> 8, closedPort & 255])]),
    )
    expect(unreachable[3]).toBe(4)
    expect([...(await exchange(config.bindPort, Buffer.from([5, 1, 2])))]).toEqual([5, 0xff])
    expect((await exchange(config.bindPort, 'GET / HTTP/1.1\r\n\r\n')).length).toBe(0)
    // None of this may break the proxy.
    expect(manager.views('p')[0]).toMatchObject({ state: 'active', problem: undefined })
  })

  test('hands the ports to another session of the same connection', async () => {
    const { manager, view } = createManager()
    const local = await forward()
    const remote = await forward({ id: 'r', kind: 'remote' })
    await manager.set('p', [local, remote])
    const [first, second] = await Promise.all([openSession(), openSession()])
    await manager.attach(first)
    await manager.attach(second)

    first.close()
    await manager.detach(first)
    // The server may need a moment to release the port of the old connection.
    expect(view().state).toBe('active')
    expect((await exchange(local.bindPort, '2')).toString()).toBe('echo:2')
    await vi.waitFor(() => expect(manager.views('p')[1]?.state).toBe('active'), { timeout: 5000 })
    expect((await exchange(remote.bindPort, '3')).toString()).toBe('echo:3')

    second.close()
    await manager.detach(second)
    expect(view().state).toBe('idle')
    expect(await refused(local.bindPort)).toBe(true)
  }, 15_000)

  test('explains what went wrong', async () => {
    const { manager, view } = createManager()
    await manager.attach(await openSession())
    await manager.set('p', [await forward({ bindPort: echoPort })])
    expect(view()).toMatchObject({ state: 'failed', problem: expect.stringMatching(/EADDRINUSE/) })

    await manager.set('p', [await forward({ kind: 'remote', bindPort: echoPort })])
    expect(view()).toMatchObject({ state: 'failed', problem: expect.stringMatching(/Unable to bind/) })

    // The port works, but nobody answers at the target.
    const config = await forward({ targetPort: await freePort() })
    await manager.set('p', [config])
    await exchange(config.bindPort, 'x')
    expect(view()).toMatchObject({ state: 'active', problem: expect.stringMatching(/refused/i) })
    await expect(async () => manager.set('p', [{ ...config, targetPort: 0 }])).rejects.toThrow(/Invalid port/)
  })

  test('reports servers that forbid forwarding', async () => {
    const { manager, view } = createManager()
    await manager.attach(await openSession(strict))
    const config = await forward()
    await manager.set('p', [config])
    await exchange(config.bindPort, 'x')
    expect(view().problem).toMatch(/prohibited|failed/i)
    await manager.set('p', [await forward({ kind: 'remote' })])
    expect(view().state).toBe('failed')
  })

  test('stores forwards of saved connections only', async () => {
    const saved = createManager()
    await saved.manager.set('p', [await forward()])
    expect(JSON.parse(readFileSync(saved.file, 'utf8')).p).toHaveLength(1)
    await saved.manager.forget('p')
    expect(JSON.parse(readFileSync(saved.file, 'utf8'))).toEqual({})

    const temporary = createManager(false)
    await temporary.manager.set('p', [await forward()])
    expect(temporary.manager.views('p')).toHaveLength(1)
    expect(() => readFileSync(temporary.file)).toThrow()
  })
})
