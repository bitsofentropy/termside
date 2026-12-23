import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { parseNetstat } from '../src/main/local/local-network'
import { NetworkRate, ProbeParser, parseCounters } from '../src/main/ssh/probe'
import { shellQuote } from '../src/main/ssh/remote-fs'
import { safeLocalName } from '../src/main/ssh/transfers'
import { ProfileStore } from '../src/main/store'
import { findUpdate, isNewer } from '../src/main/updates'
import { cdCommand, parseCwd, parseDrivePath } from '../src/renderer/src/lib/format'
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
import type { Profile, ServerStats } from '../src/shared/types'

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
})

test('changes the directory in every shell', () => {
  expect(cdCommand("/a b/it's", 'posix')).toBe(` cd '/a b/it'\\''s'`)
  expect(cdCommand("C:/it's [1]", 'powershell')).toBe("Set-Location -LiteralPath 'C:\\it''s [1]'")
  expect(cdCommand('D:', 'cmd')).toBe('cd /d "D:\\"')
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
      findUpdate('0.1.0', 'https://example.org', async () => Response.json(body, { status }))
    expect(await find({ tag_name: 'v0.2.0', html_url: 'https://evil.example' })).toEqual({
      version: '0.2.0',
      url: 'https://github.com/bitsofentropy/termside/releases/tag/v0.2.0',
    })
    expect(await find({ tag_name: 'v0.1.0' })).toBeNull()
    expect(await find({ tag_name: 'v0.2.0/../../other' })).toBeNull()
    expect(await find({})).toBeNull()
    await expect(find({}, 403)).rejects.toThrow('403')
  })
})
