import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import type { Ask } from '../src/main/ssh/auth'
import { KnownHosts } from '../src/main/ssh/known-hosts'
import * as remote from '../src/main/ssh/remote-fs'
import { Session, type SessionDeps } from '../src/main/ssh/session'
import { TransferManager } from '../src/main/ssh/transfers'
import { shellQuote } from '../src/shared/shell'
import type { Profile, ServerInfo, ServerStats, SessionState, Transfer } from '../src/shared/types'
import { hasSshd, startSshd, type TestServer } from './sshd'

const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 8000 })

describe.skipIf(!hasSshd)('against a real OpenSSH server', () => {
  let server: TestServer
  let work: string
  const open: Session[] = []

  beforeAll(async () => {
    server = await startSshd()
    work = realpathSync(mkdtempSync(join(server.dir, 'work-')))
  })
  afterAll(() => {
    for (const session of open) session.close()
    server?.stop()
  })

  const profile = (patch: Partial<Profile> = {}): Profile => ({
    id: 'p1',
    name: 'test',
    group: '',
    host: '127.0.0.1',
    port: server.port,
    username: server.username,
    auth: 'key',
    privateKeyPath: server.keyPath,
    color: '',
    ...patch,
  })

  function start(options: { profile?: Profile; ask?: Ask; deps?: Partial<SessionDeps>; dir?: string } = {}) {
    const seen = {
      states: [] as SessionState[],
      output: '',
      cwds: [] as string[],
      stats: [] as ServerStats[],
      info: undefined as ServerInfo | undefined,
    }
    const session: Session = new Session(
      options.profile ?? profile(),
      { cols: 80, rows: 24 },
      {
        knownHosts: new KnownHosts(join(mkdtempSync(join(server.dir, 'kh-')), 'known.json')),
        ask: options.ask ?? (async () => ({ values: [] })),
        findProfile: () => undefined,
        secret: () => undefined,
        remember: () => {},
        ...options.deps,
      },
      {
        state: (s) => seen.states.push(s),
        data: (d) => {
          seen.output += d
          session.ack(d.length)
        },
        cwd: (p) => seen.cwds.push(p),
        stats: (s) => seen.stats.push(s),
        info: (i) => {
          seen.info = i
        },
      },
      options.dir,
    )
    open.push(session)
    void session.connect()
    return { session, seen }
  }

  async function connected(options: Parameters<typeof start>[0] = {}) {
    const started = start(options)
    await until(() => started.seen.states.at(-1)?.status !== 'connecting')
    expect(started.seen.states.at(-1)).toEqual({ status: 'connected' })
    return started
  }

  test('runs a shell, reports system info and stats', async () => {
    const { session, seen } = await connected()
    session.write('echo $((40+2))x\n')
    await until(() => seen.output.includes('42x'))
    await until(() => seen.stats.at(-1)?.cpu !== undefined)
    const stats = seen.stats.at(-1) as ServerStats
    expect(stats.cores).toBeGreaterThan(0)
    expect(stats.memTotal).toBeGreaterThan(stats.memUsed)
    expect(stats.memUsed).toBeGreaterThan(0)
    expect(stats.diskTotal).toBeGreaterThan(0)
    expect(stats.uptime).toBeGreaterThan(0)
    expect(stats.network?.received).toBeGreaterThanOrEqual(0)
    expect(seen.info?.hostname).toBeTruthy()
    expect(seen.info?.os).toBeTruthy()
  })

  test('follows the working directory of the shell', async () => {
    const { session, seen } = await connected()
    await until(() => seen.cwds.length)
    const dir = join(work, 'with space')
    mkdirSync(dir)
    session.write(`cd ${shellQuote(dir)}\n`)
    await until(() => seen.cwds.at(-1) === dir)
  })

  test('starts the shell in the folder of the lost connection', async () => {
    const dir = join(work, `it's a "$HOME" \\ folder`)
    mkdirSync(dir)
    const { session, seen } = await connected({ dir })
    await until(() => seen.cwds.at(-1) === dir)
    session.write('tty && echo "flags-$-"; shopt login_shell\n')
    await until(() => /flags-\w*i/.test(seen.output) && /login_shell\s+on/.test(seen.output))
    expect(seen.output).toContain('/dev/pts/')
    session.write('cd /\n')
    await until(() => seen.cwds.at(-1) === '/')
  })

  test('starts in the home folder if the last folder is gone or unsafe', async () => {
    for (const dir of [join(work, 'gone'), '/tmp\x03']) {
      const { session, seen } = await connected({ dir })
      session.write('[ "$PWD" = "$HOME" ] && echo at-$((1+1))-home\n')
      await until(() => seen.output.includes('at-2-home'))
    }
  })

  test('survives a lot of output without losing any of it', async () => {
    const { session, seen } = await connected()
    session.write("seq 1 400000; echo do''ne\n")
    await until(() => seen.output.includes('done'))
    expect(seen.output).toContain('\n399999\r\n400000\r\n')
  })

  test('reports a clean end when the shell exits', async () => {
    const { session, seen } = await connected()
    session.write('exit\n')
    await until(() => seen.states.at(-1)?.status === 'closed')
    expect(seen.states.at(-1)?.error).toBeUndefined()
  })

  test('asks for unknown host keys and stops if they are declined', async () => {
    const ask = vi.fn<Ask>(async () => null)
    const { seen } = start({ ask })
    await until(() => seen.states.at(-1)?.status === 'closed')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'hostkey', keyType: 'ssh-ed25519' })
    expect(seen.states.at(-1)?.error).toMatch(/host key/)
  })

  test('trusts a host key only until it changes', () => {
    const file = join(work, 'known.json')
    const key = (fill: number) =>
      Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.alloc(36, fill)])
    new KnownHosts(file).trust('h', 22, key(1))
    const hosts = new KnownHosts(file)
    expect(hosts.check('h', 22, key(1)).state).toBe('trusted')
    expect(hosts.check('h', 22, key(2))).toMatchObject({ state: 'changed', previous: expect.any(String) })
    expect(hosts.check('h', 2222, key(1)).state).toBe('unknown')
  })

  test('connects through a jump host', async () => {
    const jump = profile({ id: 'jump' })
    const { session, seen } = await connected({
      profile: profile({ jumpHostId: 'jump' }),
      deps: { findProfile: (id) => (id === 'jump' ? jump : undefined) },
    })
    session.write('echo via-$((1+1))\n')
    await until(() => seen.output.includes('via-2'))
  })

  test('detects jump host loops', async () => {
    const a = profile({ id: 'a', jumpHostId: 'b' })
    const b = profile({ id: 'b', jumpHostId: 'a' })
    const { seen } = start({ profile: a, deps: { findProfile: (id) => (id === 'a' ? a : b) } })
    await until(() => seen.states.at(-1)?.status === 'closed')
    expect(seen.states.at(-1)?.error).toMatch(/loop/)
  })

  test('lists directories including links', async () => {
    const { session } = await connected()
    const dir = join(work, 'list')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'ünï.txt'), 'abc')
    symlinkSync('sub', join(dir, 'link'))
    symlinkSync('nowhere', join(dir, 'dangling'))
    const { entries } = await remote.list(session, dir)
    const by = Object.fromEntries(entries.map((e) => [e.name, e]))
    expect(by['ünï.txt']).toMatchObject({ kind: 'file', size: 3, isLink: false })
    expect(by.sub).toMatchObject({ kind: 'dir' })
    expect(by.link).toMatchObject({ kind: 'dir', isLink: true })
    expect(by.dangling).toMatchObject({ kind: 'other', isLink: true })
  })

  test('edits files in place and detects conflicts', async () => {
    const { session } = await connected()
    const real = join(work, 'real.conf')
    const link = join(work, 'link.conf')
    writeFileSync(real, 'a=1\r\nb=ü\n')
    chmodSync(real, 0o640)
    symlinkSync(real, link)

    const file = await remote.readText(session, link, false)
    expect(file).toMatchObject({ content: 'a=1\r\nb=ü\n', encoding: 'utf8' })
    const save = { path: link, content: 'a=2 longer\n', encoding: file.encoding, sudo: false, expected: file }
    await remote.writeText(session, save)
    expect(readFileSync(real, 'utf8')).toBe('a=2 longer\n')
    expect(statSync(real).mode & 0o777).toBe(0o640)

    await expect(remote.writeText(session, save)).rejects.toMatchObject({ code: 'ECONFLICT' })
    await remote.writeText(session, { ...save, content: 'forced', expected: undefined })
    expect(readFileSync(real, 'utf8')).toBe('forced')
  })

  test('refuses binary files and keeps latin1 bytes', async () => {
    const { session } = await connected()
    const binary = join(work, 'x.bin')
    writeFileSync(binary, Buffer.from([1, 0, 2]))
    await expect(remote.readText(session, binary, false)).rejects.toMatchObject({ code: 'EBINARY' })

    const latin = join(work, 'latin.txt')
    writeFileSync(latin, Buffer.from([0x66, 0xfc, 0x72]))
    const file = await remote.readText(session, latin, false)
    expect(file).toMatchObject({ content: 'für', encoding: 'latin1' })
    await remote.writeText(session, { ...file, content: 'für!', sudo: false })
    expect(readFileSync(latin)).toEqual(Buffer.from([0x66, 0xfc, 0x72, 0x21]))
  })

  test('renames without overwriting and deletes trees without following links', async () => {
    const { session } = await connected()
    const keep = join(work, 'keep')
    const tree = join(work, 'tree')
    mkdirSync(keep)
    writeFileSync(join(keep, 'precious'), 'x')
    mkdirSync(join(tree, 'deep'), { recursive: true })
    writeFileSync(join(tree, 'deep', 'f'), 'x')
    symlinkSync(keep, join(tree, 'link'))

    await expect(remote.rename(session, tree, keep)).rejects.toThrow(/exists/)
    await remote.remove(session, [tree])
    expect(existsSync(tree)).toBe(false)
    expect(existsSync(join(keep, 'precious'))).toBe(true)
  })

  test('uploads and downloads folders', async () => {
    const { session } = await connected()
    const source = join(work, 'src')
    mkdirSync(join(source, 'a', 'empty'), { recursive: true })
    const big = Buffer.alloc(3_000_000, 'termside')
    writeFileSync(join(source, 'a', 'big.bin'), big)
    writeFileSync(join(source, 'zero'), '')
    writeFileSync(join(source, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    const up = join(work, 'up')
    const down = join(work, 'down')
    mkdirSync(up)
    mkdirSync(down)

    const updates: Transfer[] = []
    const confirm = vi.fn(async () => false)
    const transfers = new TransferManager((t) => updates.push(t), confirm)
    await transfers.upload(session, 's', [source], up)
    expect(readFileSync(join(up, 'src', 'a', 'big.bin')).equals(big)).toBe(true)
    expect(statSync(join(up, 'src', 'run.sh')).mode & 0o111).toBeTruthy()
    expect(existsSync(join(up, 'src', 'a', 'empty'))).toBe(true)
    expect(updates.at(-1)).toMatchObject({ state: 'done', bytes: updates.at(-1)?.total, remoteDir: up })

    await transfers.download(session, 's', [join(up, 'src')], down)
    expect(readFileSync(join(down, 'src', 'a', 'big.bin')).equals(big)).toBe(true)
    expect(readFileSync(join(down, 'src', 'zero')).length).toBe(0)

    // Existing targets need a confirmation, which is declined here.
    await expect(transfers.upload(session, 's', [source], up)).rejects.toMatchObject({ code: 'ECANCELLED' })
    expect(confirm).toHaveBeenCalledWith(['src'])
  })

  test('downloads overwrite no other files and give no additional rights', async () => {
    const { session } = await connected()
    const source = join(work, 'rights')
    const target = join(work, 'rights-here')
    mkdirSync(join(source, 'private'), { recursive: true })
    mkdirSync(target)
    chmodSync(join(source, 'private'), 0o700)
    for (const [name, mode] of [
      ['key', 0o600],
      ['tool', 0o777],
      ['locked', 0o444],
    ] as const) {
      writeFileSync(join(source, name), name)
      chmodSync(join(source, name), mode)
    }
    const other = join(work, 'other')
    writeFileSync(other, 'untouched')
    writeFileSync(join(target, 'tool.part'), 'mine')
    symlinkSync(other, join(target, 'key.part'))

    const transfers = new TransferManager(
      () => {},
      async () => false,
    )
    const names = ['key', 'tool', 'locked', 'private']
    const paths = names.map((name) => join(source, name))
    await transfers.download(session, 's', paths, target)
    expect(readFileSync(other, 'utf8')).toBe('untouched')
    expect(readFileSync(join(target, 'tool.part'), 'utf8')).toBe('mine')
    expect(readFileSync(join(target, 'key'), 'utf8')).toBe('key')
    const mode = (name: string) => statSync(join(target, name)).mode & 0o777
    expect(mode('key')).toBe(0o600)
    expect(mode('tool')).toBe(0o777 & ~process.umask())
    expect(mode('locked')).toBe((0o444 & ~process.umask()) | 0o600)
    expect(mode('private')).toBe(0o700)
    expect(readdirSync(target).toSorted()).toEqual([...names, 'key.part', 'tool.part'].toSorted())
  })

  test('cancelling an upload removes the incomplete file', async () => {
    const { session } = await connected()
    const source = join(work, 'huge.bin')
    writeFileSync(source, Buffer.alloc(150_000_000))
    const target = join(work, 'cancel')
    mkdirSync(target)
    const states: string[] = []
    const transfers: TransferManager = new TransferManager(
      (t) => {
        states.push(t.state)
        if (t.bytes > 0) transfers.cancel(t.id)
      },
      async () => true,
    )
    await expect(transfers.upload(session, 's', [source], target)).rejects.toMatchObject({
      code: 'ECANCELLED',
    })
    expect(states.at(-1)).toBe('cancelled')
    expect(existsSync(join(target, 'huge.bin'))).toBe(false)
    // The session itself is still usable.
    expect((await remote.list(session, target)).entries).toEqual([])
  })
})
