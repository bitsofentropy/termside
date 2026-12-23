import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { elevatedPipe, runElevatedShell } from '../src/main/local/elevated'
import { fromNative } from '../src/main/local/local-files'
import { LocalSession } from '../src/main/local/local-session'
import { parseVmStat } from '../src/main/local/local-stats'
import { parseDistros } from '../src/main/local/shells'
import * as remote from '../src/main/ssh/remote-fs'
import { TransferManager } from '../src/main/ssh/transfers'
import { cdCommand, parseCwd, parseDrivePath } from '../src/renderer/src/lib/format'
import type { Profile, ServerInfo, ServerStats, SessionState, Transfer } from '../src/shared/types'

const isWindows = process.platform === 'win32'
const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 8000 })
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'termside-local-')))
const dir = fromNative(work)
const open: LocalSession[] = []
afterAll(() => {
  for (const session of open) session.close()
})

async function start(
  shell: Partial<Profile> = {},
  system: ConstructorParameters<typeof LocalSession>[3] = { elevate: () => Promise.reject(new Error('no')) },
) {
  const seen = {
    states: [] as SessionState[],
    output: '',
    bytes: 0,
    cwds: [] as string[],
    stats: [] as ServerStats[],
    info: undefined as ServerInfo | undefined,
  }
  const profile: Profile = {
    id: 'local',
    name: '',
    group: '',
    host: '',
    port: 0,
    username: '',
    auth: 'agent',
    color: '',
    local: true,
    ...shell,
  }
  const session = new LocalSession(
    profile,
    { cols: 100, rows: 30 },
    {
      state: (state) => seen.states.push(state),
      data: (data) => {
        seen.output += data.toString()
        seen.bytes += data.length
      },
      cwd: (path) => seen.cwds.push(path),
      stats: (stats) => seen.stats.push(stats),
      info: (info) => {
        seen.info = info
      },
    },
    system,
  )
  open.push(session)
  await session.connect()
  expect(seen.states.at(-1)).toEqual({ status: 'connected' })
  return { session, seen }
}

test('runs a shell and reports the computer', async () => {
  const { session, seen } = await start()
  // The output differs from the input, which the terminal shows as well.
  session.write(isWindows ? 'echo ("a"+"bc")\r' : 'echo "a"b"ü"\r')
  // The first PowerShell on a fresh Windows takes several times as long as later ones.
  await vi.waitFor(() => expect(seen.output).toContain(isWindows ? 'abc' : 'abü'), { timeout: 30_000 })
  await until(() => seen.stats.length >= 2)
  const stats = seen.stats.at(-1) as ServerStats
  expect(seen.info?.hostname).toBeTruthy()
  expect(stats.cpu).toBeGreaterThanOrEqual(0)
  expect(stats.memUsed).toBeGreaterThan(0)
  expect(stats.memUsed).toBeLessThan(stats.memTotal)
  expect(stats.diskUsed).toBeLessThanOrEqual(stats.diskTotal)
  // On Windows it comes from another PowerShell, which has to start first.
  await vi.waitFor(() => expect(seen.stats.at(-1)?.network?.received).toBeGreaterThanOrEqual(0), 30_000)
  session.write('exit\r')
  await until(() => seen.states.at(-1)?.status === 'closed')
  expect(seen.states.at(-1)?.error).toBeUndefined()
}, 80_000)

test.skipIf(isWindows)('follows the shell and passes on the size', async () => {
  const { session, seen } = await start()
  await until(() => seen.cwds.at(-1) === realpathSync(homedir()))
  session.write(`cd '${work}'\r`)
  await until(() => seen.cwds.at(-1) === work)
  session.resize(77, 22)
  session.write('stty size\r')
  await until(() => seen.output.includes('22 77'))
})

test.runIf(isWindows)(
  'makes PowerShell report its directory',
  async () => {
    const { session, seen } = await start()
    const cwds = () =>
      seen.output
        .split('\x1b]7;')
        .slice(1)
        .map((text) => parseCwd(text.slice(0, text.indexOf('\x07')), true))
    await until(() => cwds().at(-1) === fromNative(homedir()))
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'termside-cd-')))
    mkdirSync(join(base, "Käse & 100% [it's]"))
    session.write(`cd -LiteralPath '${join(base, "Käse & 100% [it''s]")}'\r`)
    await until(() => cwds().at(-1) === `${fromNative(base)}/Käse & 100% [it's]`)
    session.write('cd HKCU:\\\r') // not a folder: stays at the last one
    await until(() => seen.output.includes('PS HKCU:'))
    session.write('cd C:\\\r')
    await until(() => cwds().at(-1) === 'C:')
  },
  30_000,
)

test.skipIf(isWindows)(
  'stops reading while the terminal is behind',
  async () => {
    const { session, seen } = await start()
    session.write('head -c 8000000 /dev/zero | tr "\\0" x; echo do""ne\r')
    await until(() => seen.bytes > 1024 * 1024)
    await new Promise((r) => setTimeout(r, 300))
    const before = seen.bytes
    expect(before).toBeLessThan(4_000_000)
    await new Promise((r) => setTimeout(r, 300))
    expect(seen.bytes).toBe(before)
    let acked = 0
    await until(() => {
      session.ack(seen.bytes - acked)
      acked = seen.bytes
      return seen.output.includes('done')
    })
    expect(seen.bytes).toBeGreaterThan(8_000_000)
  },
  20_000,
)

test.skipIf(isWindows)('ends the shell when the tab is closed', async () => {
  const { session, seen } = await start()
  session.write('echo pid=$$\r')
  await until(() => /^pid=\d+/m.test(seen.output))
  const pid = Number(/^pid=(\d+)/m.exec(seen.output)?.[1])
  session.close()
  await until(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  })
  await expect(remote.list(session, dir)).rejects.toThrow('Not connected')
})

test('manages files', async () => {
  const { session } = await start()
  const path = (name: string) => `${dir}/${name}`
  expect(await remote.resolvePath(session, '~')).toBe(fromNative(realpathSync.native(homedir())))
  await remote.mkdir(session, path('sub'))
  await remote.createFile(session, path('new.txt'))
  await expect(remote.createFile(session, path('new.txt'))).rejects.toThrow()
  await remote.rename(session, path('new.txt'), path('sub/moved.txt'))
  mkdirSync(join(work, 'keep'))
  writeFileSync(join(work, 'keep', 'important'), 'x')
  if (!isWindows) symlinkSync(join(work, 'keep'), join(work, 'sub', 'link'))

  const listing = await remote.list(session, dir)
  expect(listing.entries.map((e) => [e.name, e.kind]).toSorted()).toEqual([
    ['keep', 'dir'],
    ['sub', 'dir'],
  ])
  expect(await remote.mtimes(session, [dir, path('missing')])).toEqual([listing.mtime, null])

  await remote.remove(session, [path('sub')])
  expect(readFileSync(join(work, 'keep', 'important'), 'utf8')).toBe('x') // links are not followed
})

test('edits files and notices changes by others', async () => {
  const { session } = await start()
  writeFileSync(join(work, 'app.conf'), 'a=1\n')
  const file = await remote.readText(session, `${dir}/app.conf`, false)
  expect(file.content).toBe('a=1\n')
  const save = { path: file.path, content: 'a=2\n', encoding: file.encoding, sudo: false, expected: file }
  const version = await remote.writeText(session, save)
  expect(readFileSync(join(work, 'app.conf'), 'utf8')).toBe('a=2\n')
  writeFileSync(join(work, 'app.conf'), 'somebody else\n')
  await expect(remote.writeText(session, { ...save, expected: version })).rejects.toMatchObject({
    code: 'ECONFLICT',
  })
})

test('copies dropped files', async () => {
  const { session } = await start()
  const transfers: Transfer[] = []
  const manager = new TransferManager(
    (transfer) => transfers.push(transfer),
    async () => true,
  )
  mkdirSync(join(work, 'from', 'deep'), { recursive: true })
  mkdirSync(join(work, 'to'))
  writeFileSync(join(work, 'from', 'deep', 'file'), 'content')
  await manager.upload(session, 'id', [join(work, 'from')], `${dir}/to`)
  expect(readFileSync(join(work, 'to', 'from', 'deep', 'file'), 'utf8')).toBe('content')
  expect(transfers.at(-1)).toMatchObject({ state: 'done', bytes: 7, total: 7 })
  // A file that is dropped where it already is must survive.
  await manager.upload(session, 'id', [join(work, 'from', 'deep', 'file')], `${dir}/from/deep`)
  expect(readFileSync(join(work, 'from', 'deep', 'file'), 'utf8')).toBe('content')
})

test('reads the memory usage of macOS', () => {
  const text = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                5000.
Pages wired down:                         1000.
Pages purgeable:                            50.
Anonymous pages:                          2000.
Pages stored in compressor:              99999.
Pages occupied by compressor:              300.
`
  expect(parseVmStat(text)).toBe(3250 * 16384)
})

test('runs a shell through the helper for administrators', async () => {
  // Tests cannot answer the question for administrator rights, so the helper runs in this process.
  let helper: Promise<void> | undefined
  const elevate = async (args: string[]) => {
    helper = runElevatedShell(elevatedPipe(['termside', ...args]) as string)
  }
  const { session, seen } = await start({ shell: isWindows ? 'cmd' : undefined, admin: true }, { elevate })
  session.resize(77, 22)
  session.write(isWindows ? 'set /a 41+1\r' : 'echo "a"b"ü"; stty size\r')
  await until(() => seen.output.includes(isWindows ? '42' : 'abü'))
  if (!isWindows) await until(() => seen.output.includes('22 77'))
  session.write('exit\r')
  await until(() => seen.states.at(-1)?.status === 'closed')
  await helper
}, 20_000)

test('reports that administrator rights were refused', async () => {
  await expect(start({ admin: true })).rejects.toThrow() // is not connected
  expect(elevatedPipe(['termside', '--elevated-shell=../other'])).toBeUndefined()
})

test.runIf(isWindows)(
  'follows cmd.exe',
  async () => {
    const { session, seen } = await start({ shell: 'cmd' })
    const last = () =>
      parseDrivePath(seen.output.split('\x1b]9;9;').at(-1)?.split('\x07')[0]?.split('\x1b')[0] ?? '')
    await until(() => last() === fromNative(homedir()))
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'termside-cmd-')))
    mkdirSync(join(base, 'Käse & 100%'))
    session.write(`${cdCommand(`${fromNative(base)}/Käse & 100%`, 'cmd')}\r`)
    await until(() => last() === `${fromNative(base)}/Käse & 100%`)
  },
  20_000,
)

test('finds the distributions of WSL', () => {
  const key = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{1}'
  const line = (name: string) => `${key}\r\n    DistributionName    REG_SZ    ${name}\r\n\r\n`
  expect(parseDistros(line('Ubuntu-24.04') + line('docker-desktop') + line('Debian'))).toEqual([
    'Debian',
    'Ubuntu-24.04',
  ])
})

// On Windows, WSL_DISTRO names a real distribution. On Linux, this computer takes its place.
const distro = isWindows ? process.env.WSL_DISTRO : 'Test'
describe.skipIf(!distro || process.platform === 'darwin')('WSL', () => {
  const connect = () =>
    start(
      { shell: `wsl:${distro}` },
      {
        elevate: () => Promise.reject(new Error('no')),
        ...(!isWindows && {
          wslCommand: (_distro: string, command: string[] = ['/bin/sh']) => ({
            file: command[0] as string,
            args: command.slice(1),
          }),
        }),
      },
    )

  test('follows the shell and reports the distribution', async () => {
    const { session, seen } = await connect()
    await until(() => seen.info?.os && seen.stats.length >= 2)
    await until(() => seen.cwds.length)
    session.write('mkdir -p "/tmp/termside ü" && cd "/tmp/termside ü"\r')
    await until(() => seen.cwds.at(-1) === '/tmp/termside ü')
    session.write('exit\r')
    await until(() => seen.states.at(-1)?.status === 'closed')
  }, 40_000)

  test('manages files, permissions and links', async () => {
    const { session } = await connect()
    const run = async (command: string) => (await session.exec(command, '')).stdout.toString().trim()
    const root = await run('mktemp -d')
    const name = `it's "a" \\b $HOME ü.txt`
    const path = `${root}/${name}`
    await remote.createFile(session, path)
    await expect(remote.createFile(session, path)).rejects.toThrow()
    await remote.chmod(session, path, 0o640)
    const text = await remote.readText(session, path, false)
    const saved = await remote.writeText(session, {
      path,
      content: 'Grüße\n',
      encoding: 'utf8',
      sudo: false,
      expected: { mtime: text.mtime, size: text.size },
    })
    expect(saved.size).toBe(8)
    expect((await remote.readText(session, path, false)).content).toBe('Grüße\n')
    await run(`ln -s nowhere ${root}/dangling; mkdir ${root}/dir; ln -s dir ${root}/link`)
    const { entries } = await remote.list(session, root)
    const find = (wanted: string) => entries.find((entry) => entry.name === wanted)
    expect(entries).toHaveLength(4)
    expect(find(name)).toMatchObject({ kind: 'file', mode: 0o640, size: 8 })
    expect(find('link')).toMatchObject({ kind: 'dir', isLink: true })
    expect(find('dangling')).toMatchObject({ kind: 'other', isLink: true })
    await expect(remote.list(session, `${root}/missing`)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await remote.resolvePath(session, '~')).toBe(await run('cd; pwd -P'))
    await remote.rename(session, path, `${root}/dir/moved`)
    await remote.remove(session, [`${root}/dir`, `${root}/link`, `${root}/dangling`])
    expect((await remote.list(session, root)).entries).toEqual([])
  }, 40_000)

  test('copies files in both directions', async () => {
    const { session } = await connect()
    const root = (await session.exec('mktemp -d', '')).stdout.toString().trim()
    const base = mkdtempSync(join(tmpdir(), 'termside-copy-'))
    const data = Buffer.alloc(3_000_000, Buffer.from([0, 10, 13, 26, 255, 7]))
    writeFileSync(join(base, 'data.bin'), data)
    mkdirSync(join(base, 'back'))
    const updates: Transfer[] = []
    const manager = new TransferManager(
      (t) => updates.push({ ...t }),
      async () => true,
    )
    await manager.upload(session, 's', [join(base, 'data.bin')], root)
    await manager.download(session, 's', [`${root}/data.bin`], join(base, 'back'))
    expect(readFileSync(join(base, 'back', 'data.bin')).equals(data)).toBe(true)
    expect(updates.at(-1)).toMatchObject({ state: 'done', bytes: data.length, total: data.length })
    await expect(manager.upload(session, 's', [join(base, 'data.bin')], '/proc/no')).rejects.toThrow()
  }, 40_000)
})
