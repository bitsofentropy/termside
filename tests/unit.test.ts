import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { readLicenses } from '../src/main/licenses'
import { parseNetstat } from '../src/main/local/local-network'
import { NetworkRate, ProbeParser, parseCounters } from '../src/main/ssh/probe'
import { safeLocalName } from '../src/main/ssh/transfers'
import { ProfileStore } from '../src/main/store'
import { createTempFolder, removeTempFolders } from '../src/main/temp'
import {
  downloadFile,
  findRelease,
  isNewer,
  LATEST_RELEASE,
  replaceFolder,
  Updater,
} from '../src/main/updates'
import { cdCommand, cleanPaste, parseCwd, parseDrivePath, wordJump } from '../src/renderer/src/lib/format'
import {
  ANSI_COLORS,
  APP_COLORS,
  cleanFont,
  contrast,
  exportSkin,
  isDark,
  isDarkColor,
  mix,
  parseSkin,
  type Skin,
  skinVariables,
  TERMINAL_COLORS,
} from '../src/renderer/src/lib/skins'
import { shellQuote } from '../src/shared/shell'
import type { Profile, ServerStats } from '../src/shared/types'

test('lists the licenses of bundled and other modules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'termside-licenses-'))
  const write = (path: string, content: unknown) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  write('package.json', { dependencies: { ssh2: '1', missing: '1' } })
  write('out/renderer/licenses.json', [{ name: '@xterm/xterm', version: '6', identifier: 'MIT', text: 'X' }])
  write('node_modules/ssh2/package.json', {
    version: '2',
    licenses: [{ type: 'MIT' }],
    dependencies: { asn1: '1' },
    optionalDependencies: { 'cpu-features': '1' },
  })
  write('node_modules/ssh2/LICENSE.md', 'S')
  // Refers back, which must not run forever
  write('node_modules/asn1/package.json', { version: '3', license: 'ISC', dependencies: { ssh2: '1' } })
  write('LICENSE.electron.txt', 'E')
  const paths = { app: dir, electron: join(dir, 'LICENSE.electron.txt') }
  expect(await readLicenses(paths, '45')).toEqual([
    { name: 'asn1', version: '3', license: 'ISC', text: undefined },
    { name: 'electron', version: '45', license: 'MIT', text: 'E' },
    { name: 'ssh2', version: '2', license: 'MIT', text: 'S' },
    { name: '@xterm/xterm', version: '6', license: 'MIT', text: 'X' },
  ])
  const windows = await readLicenses(
    { ...paths, windows: { winpty: paths.electron, conpty: paths.electron } },
    '45',
  )
  expect(windows.map((l) => l.name)).toEqual(expect.arrayContaining(['winpty', 'conpty']))
})

describe('probe parser', () => {
  const block = (cpu: string) =>
    `S 4\ncpu  ${cpu}\nMemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 600 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n` +
    'L 0.10 0.20 0.30 1/2 3\nU 1234.5 99\nD /dev/sda1 2000 500 1500 25% /\nE\n'

  test('computes values from samples that arrive in arbitrary chunks', () => {
    const stats: ServerStats[] = []
    const parser = new ProbeParser({ info: vi.fn(), cwd: vi.fn(), stats: (s) => stats.push(s) })
    for (const char of block('100 0 100 800 0 0 0 0 0 0')) parser.push(char)
    parser.push(block('125 0 125 850 0 0 0 0 0 0'))
    expect(stats[0]?.cpu).toBeUndefined()
    expect(stats[1]).toMatchObject({
      cpu: 50,
      cores: 4,
      memTotal: 1000 * 1024,
      memUsed: 400 * 1024,
      diskUsed: 500 * 1024,
      load: [0.1, 0.2, 0.3],
      uptime: 1234.5,
    })
  })

  test('reports directories and ignores deleted ones', () => {
    const cwd = vi.fn()
    const parser = new ProbeParser({ info: vi.fn(), cwd, stats: vi.fn() })
    parser.push('C /var/log\nC /gone (deleted)\nC \n')
    expect(cwd.mock.calls).toEqual([['/var/log']])
  })
})

test('computes the network speed of each adapter', () => {
  const rate = new NetworkRate()
  const read = (...lines: string[]) => parseCounters(['MemTotal:  1000 kB', ...lines])
  expect(rate.next(read('N eth0 1000 500', 'N eth1 9000 9000'), 10)).toBeUndefined()
  // One was reset, and a new one must not count with everything that it ever transferred.
  expect(rate.next(read('N eth0 5000 1500', 'N eth1 10 10', 'N eth2 7000 7000'), 12)).toEqual({
    received: 2000,
    sent: 500,
  })
  expect(rate.next(read(), 14)).toBeUndefined()
  // Inside of containers, the lines come from /proc/net/dev.
  expect([...read('  eth0: 26322     953    0    0    0     0  0  0  12675  925 0 0 0 0 0 0')]).toEqual([
    ['eth0', [26322, 12675]],
  ])
})

test('reads the network counters of macOS', () => {
  const output = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                          1190     0     170000     1190     0     170000     0
en0        1500  <Link#6>    a4:83:e7:00:00:01  2000000     0 2900000000   900000     0  120000000     0
en0        1500  192.168.1     192.168.1.20     2000000     - 2900000000   900000     -  120000000     -
en5        1500  <Link#9>                             1     0        100        2     0        200     0
utun0      1380  <Link#15>                            0     0          0       10     0        900     0`
  expect([...parseNetstat(output)]).toEqual([
    ['en0', [2900000000, 120000000]],
    ['en5', [100, 200]],
  ])
})

test('shellQuote handles quotes', () => {
  expect(shellQuote("it's; rm -rf $HOME")).toBe(`'it'\\''s; rm -rf $HOME'`)
})

for (const shell of ['sh', 'bash', 'zsh', 'fish', 'tcsh']) {
  const missing = spawnSync(shell, ['-c', 'exit 0']).status !== 0
  test.skipIf(missing || process.platform === 'win32')(`${shell} reads quoted texts literally`, () => {
    for (const text of ["it's", 'a\\', "a\\'; echo injected; echo \\'", '$HOME `id` "x" \\\\ \\n']) {
      expect(execFileSync(shell, ['-c', `printf %s ${shellQuote(text)}`], { encoding: 'utf8' })).toBe(text)
    }
  })
}

test('temporary folders are private, random and removed', () => {
  const folders = [createTempFolder(), createTempFolder()]
  expect(new Set(folders).size).toBe(2)
  for (const folder of folders) {
    expect(folder).not.toBe(join(tmpdir(), `termside-${process.pid}`))
    if (process.platform !== 'win32') expect(statSync(folder).mode & 0o777).toBe(0o700)
  }
  removeTempFolders()
  expect(folders.some((folder) => existsSync(folder))).toBe(false)
})

test('safeLocalName cannot leave the target folder', () => {
  expect(safeLocalName('..', 'linux')).toBe('_')
  expect(safeLocalName('..\\..\\evil.exe', 'win32')).toBe('.._.._evil.exe')
  expect(safeLocalName('con.txt', 'win32')).toBe('_con.txt')
  expect(safeLocalName('a:b?.', 'win32')).toBe('a_b__')
  expect(safeLocalName('normal file.txt', 'win32')).toBe('normal file.txt')
})

describe('profile store', () => {
  const profile = { id: '1', name: 'n', host: 'h', port: 22, username: 'u', auth: 'password' } as Profile
  const vault = (available: boolean) => ({
    available: () => available,
    encrypt: (t: string) => Buffer.from(t).toString('hex'),
    decrypt: (t: string) => Buffer.from(t, 'hex').toString(),
  })

  test('keeps secrets out of profiles and survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'termside-store-'))
    new ProfileStore(dir, vault(true)).save(profile, { password: 'hunter2' })
    const store = new ProfileStore(dir, vault(true))
    expect(store.list()[0]).toMatchObject({ id: '1', hasPassword: true, hasPassphrase: false })
    expect(store.secret('1', 'password')).toBe('hunter2')
    for (const file of ['connections.json', 'secrets.json']) {
      expect(readFileSync(join(dir, file), 'utf8')).not.toContain('hunter2')
    }
    store.save(profile, {})
    expect(store.secret('1', 'password')).toBe('hunter2')
    store.save(profile, { password: null })
    expect(store.secret('1', 'password')).toBeUndefined()
  })

  test('never stores plain text without a key storage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'termside-store-'))
    const store = new ProfileStore(dir, vault(false))
    store.save(profile, { password: 'hunter2' })
    expect(store.list()[0]?.hasPassword).toBe(false)
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain('hunter2')
  })

  test('keeps a damaged file instead of overwriting it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'termside-store-'))
    writeFileSync(join(dir, 'connections.json'), '{oops')
    expect(new ProfileStore(dir, vault(true)).list()).toEqual([])
  })
})

test('reads the directory that a shell reports', () => {
  expect(parseCwd('file://host/home/a%20b', false)).toBe('/home/a b')
  expect(parseCwd('file:///%E0%A4%A', false)).toBeUndefined()
  expect(parseCwd('nonsense', false)).toBeUndefined()
  expect(parseCwd('file:///C%3A%2FUsers%2FJ%C3%B6rg', true)).toBe('C:/Users/Jörg')
  expect(parseCwd('file:///C:/', true)).toBe('C:')
  // Would make Windows sign in to that computer
  expect(parseCwd('file:////evil/share', true)).toBeUndefined()
  expect(parseCwd('file:///%5C%5Cevil%5Cshare', true)).toBeUndefined()
  expect(parseCwd('file:///home/me', true)).toBeUndefined()
  // Could run commands when the app types the path
  for (const char of ['%03', '%0D', '%0A', '%1B', '%7F', '%C2%9B']) {
    expect(parseCwd(`file://host/tmp/${char}id`, false)).toBeUndefined()
    expect(parseCwd(`file:///C:/${char}id`, true)).toBeUndefined()
  }
  expect(parseCwd('file:///C:/%22%26calc%26%22', true)).toBeUndefined()
  expect(parseDrivePath('C:\\"&calc&"')).toBeUndefined()
  expect(parseDrivePath('C:\\\x03calc')).toBeUndefined()
})

test('pasted text cannot end the paste by itself', () => {
  expect(cleanPaste('echo\x1b[201~; id\r\x03\x9b')).toBe('echo[201~; id\r')
  expect(cleanPaste('a\tb\r\nc\n – ü 😀')).toBe('a\tb\r\nc\n – ü 😀')
})

test('jumps by words with Ctrl or Alt and an arrow key', () => {
  const press = (key: string, ...modifiers: string[]) =>
    wordJump({
      key,
      ctrlKey: modifiers.includes('ctrl'),
      altKey: modifiers.includes('alt'),
      shiftKey: modifiers.includes('shift'),
      metaKey: modifiers.includes('meta'),
    })
  for (const modifier of ['ctrl', 'alt']) {
    expect(press('ArrowLeft', modifier)).toBe('\x1bb')
    expect(press('ArrowRight', modifier)).toBe('\x1bf')
    expect(press('ArrowUp', modifier)).toBeUndefined()
    expect(press('ArrowLeft', modifier, 'shift')).toBeUndefined()
  }
  expect(press('ArrowLeft')).toBeUndefined()
  expect(press('ArrowLeft', 'meta')).toBeUndefined()
  expect(press('ArrowLeft', 'ctrl', 'alt')).toBeUndefined()
})

test('changes the directory in every shell', () => {
  expect(cdCommand("/a b/it's", 'posix')).toBe(` cd '/a b/it'\\''s'`)
  expect(cdCommand("C:/it's [1]", 'powershell')).toBe("Set-Location -LiteralPath 'C:\\it''s [1]'")
  expect(cdCommand('D:', 'cmd')).toBe('cd /d "D:\\"')
  for (const shell of ['posix', 'powershell', 'cmd'] as const) {
    for (const char of ['\x03', '\r', '\n', '\x1b', '\x7f', '\x9b']) {
      expect(cdCommand(`/tmp/${char}id`, shell)).toBeUndefined()
    }
  }
  expect(cdCommand('C:/"&calc&"', 'cmd')).toBeUndefined()
  expect(parseDrivePath('C:\\')).toBe('C:')
  expect(parseDrivePath('C:\\Users\\me')).toBe('C:/Users/me')
  expect(parseDrivePath('\\\\evil\\share')).toBeUndefined()
})

test('derives the colors of a skin', () => {
  expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080')
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21)
  const colors = Object.fromEntries(
    [...APP_COLORS, ...TERMINAL_COLORS, ...ANSI_COLORS].map((key) => [key, '#202020']),
  ) as Skin['colors']
  const skin: Skin = { id: '1', name: 'Test', uiFont: '', monoFont: cleanFont('My "Font'), colors }
  expect(isDark(skin)).toBe(true)
  expect(isDark({ ...skin, colors: { ...colors, panel: '#f0e8d0' } })).toBe(false)
  expect(parseSkin(exportSkin(skin))).toEqual({ ...skin, id: expect.any(String) })
  expect(parseSkin('{}')).toBeUndefined()
  expect(parseSkin('null')).toBeUndefined()
  expect(parseSkin('no json')).toBeUndefined()
  const bad = { ...skin, colors: { ...colors, red: 'url(https://example.org)' } }
  expect(parseSkin(exportSkin(bad))).toBeUndefined()
  expect(skinVariables(skin)['--mono']).toMatch(/^"My Font", /)
  expect(skinVariables(skin)).not.toHaveProperty('--font')
  expect(isDarkColor('#171717')).toBe(true)
  expect(skinVariables(skin)['--accent-text']).toBe('#ffffff')
  expect(skinVariables({ ...skin, colors: { ...colors, accent: '#ffe000' } })['--accent-text']).toBe(
    '#000000',
  )
})

describe('updates', () => {
  test('compares versions by number', () => {
    expect(isNewer('v0.10.0', '0.9.9')).toBe(true)
    expect(isNewer('v1.0.0', '0.9.9')).toBe(true)
    expect(isNewer('v0.1.0', '0.1.0')).toBe(false)
    expect(isNewer('v0.9.9', '1.0.0')).toBe(false)
    expect(isNewer('nightly', '0.1.0')).toBe(false)
  })

  test('finds newer releases and ignores unexpected answers', async () => {
    const find = (body: unknown, status = 200) =>
      findRelease(
        '0.1.0',
        LATEST_RELEASE,
        async () => Response.json(body, { status }),
        (v) => `app-${v}.zip`,
      )
    expect(await find({ tag_name: 'v0.2.0', html_url: 'https://evil.example' })).toEqual({
      version: '0.2.0',
      page: 'https://github.com/bitsofentropy/termside/releases/tag/v0.2.0',
    })
    expect(await find({ tag_name: 'v0.1.0' })).toBeNull()
    expect(await find({ tag_name: 'v0.2.0/../../other' })).toBeNull()
    expect(await find({})).toBeNull()
    await expect(find({}, 403)).rejects.toThrow('403')

    const digest = `sha256:${'a'.repeat(64)}`
    const asset = { name: 'app-0.2.0.zip', size: 5, digest, browser_download_url: 'https://evil.example' }
    expect((await find({ tag_name: 'v0.2.0', assets: [asset] }))?.file).toEqual({
      url: 'https://github.com/bitsofentropy/termside/releases/download/v0.2.0/app-0.2.0.zip',
      size: 5,
      sha256: 'a'.repeat(64),
    })
    // Nothing is installed that cannot be checked.
    const unchecked = { tag_name: 'v0.2.0', assets: [{ ...asset, digest: null }] }
    expect((await find(unchecked))?.file).toBeUndefined()
  })

  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

  test('only accepts downloads with the right checksum', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'termside-')), 'file')
    const progress = vi.fn()
    const download = (expected: string) =>
      downloadFile(
        { url: 'https://example.org', size: 5, sha256: sha256(expected) },
        path,
        async () => new Response('hello'),
        new AbortController().signal,
        progress,
      )
    await download('hello')
    expect(readFileSync(path, 'utf8')).toBe('hello')
    expect(progress).toHaveBeenLastCalledWith(100)
    await expect(download('other')).rejects.toThrow('checksum')
  })

  test('prepares, cancels and installs', async () => {
    const directory = join(mkdtempSync(join(tmpdir(), 'termside-')), 'update')
    const apply = vi.fn(async () => {})
    let stuck = true
    const updater = new Updater({
      version: '0.1.0',
      url: 'https://example.org/latest',
      directory,
      onProgress: vi.fn(),
      installation: { fileName: () => 'app.zip', prepare: async () => ({ apply, discard: vi.fn() }) },
      request: async (url, { signal }) => {
        if (url.endsWith('/latest')) {
          const asset = { name: 'app.zip', size: 5, digest: `sha256:${sha256('hello')}` }
          return Response.json({ tag_name: 'v0.2.0', assets: [asset] })
        }
        if (!stuck) return new Response('hello')
        signal?.throwIfAborted() // like fetch, if it was cancelled before the request started
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason))
        })
      },
    })
    await expect(updater.prepare()).rejects.toThrow('nothing to install')
    expect(await updater.find()).toMatchObject({ version: '0.2.0', canInstall: true })
    const cancelled = expect(updater.prepare()).rejects.toMatchObject({ code: 'ECANCELLED' })
    setTimeout(() => updater.cancel(), 20)
    await cancelled
    expect(existsSync(directory)).toBe(false)
    await expect(updater.install()).rejects.toThrow('nothing to install')
    stuck = false
    await updater.prepare()
    await updater.install()
    expect(apply).toHaveBeenCalledOnce()
  })

  test('keeps the old app if it cannot be replaced', () => {
    const dir = mkdtempSync(join(tmpdir(), 'termside-'))
    const [app, next, old] = ['app', 'next', 'old'].map((name) => join(dir, name)) as [string, string, string]
    mkdirSync(app)
    writeFileSync(join(app, 'version'), '1')
    expect(() => replaceFolder(app, next, old)).toThrow('ENOENT')
    expect(readFileSync(join(app, 'version'), 'utf8')).toBe('1')
    mkdirSync(next)
    writeFileSync(join(next, 'version'), '2')
    replaceFolder(app, next, old)
    expect(readFileSync(join(app, 'version'), 'utf8')).toBe('2')
    expect(existsSync(old)).toBe(true)
  })
})
