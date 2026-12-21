import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, test } from 'vitest'
import { importHosts, previewImport } from '../src/main/ssh/config-import'
import { SshConfig } from '../src/main/ssh/ssh-config'
import type { Profile } from '../src/shared/types'

const home = mkdtempSync(join(tmpdir(), 'termside-home-'))
const ssh = join(home, '.ssh')
const { username } = userInfo()
const env = { home, username, hasAgent: false }
const parse = (text: string) => SshConfig.parse(text, env)

beforeAll(() => {
  mkdirSync(join(ssh, 'conf.d'), { recursive: true })
  for (const key of ['work_key', 'id_ed25519']) writeFileSync(join(ssh, key), 'key')
  writeFileSync(
    join(ssh, 'conf.d', 'a.conf'),
    'Host included\n  HostName included.example.org\n  User inc\nHost *\n  Port 2200\n',
  )
})

const SAMPLE = `
# My servers
Host web web2 !never
  HostName %h.example.org
  User deploy
  IdentityFile ${join(ssh, 'work_key')}
  IdentityFile ${join(ssh, 'second')}

Host=db
	Hostname = "10.0.0.5"
	proxyjump web

HOST deep
  HostName 10.9.9.9
  ProxyJump admin@bastion:2222,db
  Port 2022 # the unusual one

Host web*
  User ignored-because-later
  Port 8022

Match host 10.0.*,!10.0.0.6
  User postgres

Match originalhost db user nobody
  Port 1

Host nojump
  ProxyJump none
  ProxyCommand none

Host tab?
  Port 7

Host ta tab1
  User tabby

Include ${join(ssh, 'conf.d')}/*.conf

Host *
  User fallback
  ProxyJump late
`

describe('SshConfig', () => {
  test('lists hosts that have a name', () => {
    expect(parse(SAMPLE).aliases()).toEqual(['web', 'web2', 'db', 'deep', 'nojump', 'ta', 'tab1', 'included'])
  })

  // OpenSSH itself is the best specification.
  test.skipIf(spawnSync('ssh', ['-V']).status !== 0)('agrees with "ssh -G"', () => {
    const path = join(home, 'sample')
    // "Match user" is not supported here, so it must not change the comparison.
    writeFileSync(path, SAMPLE, { mode: 0o600 })
    const config = SshConfig.read(path, env)
    for (const alias of [...config.aliases(), 'other', 'never']) {
      const output = execFileSync('ssh', ['-G', '-F', path, alias], { encoding: 'utf8' })
      const option = (key: string) =>
        output
          .split(/\r?\n/)
          .filter((line) => line.startsWith(`${key} `))
          .map((line) => line.slice(key.length + 1))
      const ours = config.resolve(alias)
      expect({ alias, host: ours.host, port: String(ours.port), user: ours.username }).toEqual({
        alias,
        host: option('hostname')[0],
        port: option('port')[0],
        user: option('user')[0],
      })
      expect({ alias, jump: ours.proxyJump.join() }).toEqual({
        alias,
        jump: (option('proxyjump')[0] ?? '').replace(/^none$/, ''),
      })
      if (ours.identityFiles.length) expect(ours.identityFiles).toEqual(option('identityfile'))
    }
  })

  test('understands the old way to use a jump host', () => {
    const config = parse(`
Host a
  ProxyCommand ssh -W %h:%p bastion
Host b
  ProxyCommand /usr/bin/ssh -q bastion -W %h:%p
Host c
  ProxyCommand nc -X 5 -x proxy:1080 %h %p
`)
    expect(config.resolve('a')).toMatchObject({ proxyJump: ['bastion'], proxyCommand: undefined })
    expect(config.resolve('b').proxyJump).toEqual(['bastion'])
    expect(config.resolve('c')).toMatchObject({ proxyJump: [], proxyCommand: expect.stringMatching(/^nc/) })
  })

  test('notices conditions that it cannot evaluate', () => {
    expect(parse('Match host x\n Port 1').hasUnsupportedMatch()).toBe(false)
    const config = parse('Match exec "true"\n Port 1\nHost x\n User y')
    expect(config.hasUnsupportedMatch()).toBe(true)
    expect(config.resolve('x')).toMatchObject({ port: 22, username: 'y' })
  })

  test('survives an Include that contains itself', () => {
    writeFileSync(join(ssh, 'loop'), 'Include loop\nHost looped\n Port 5\n')
    expect(SshConfig.read(join(ssh, 'loop'), env).resolve('looped').port).toBe(5)
  })
})

describe('import', () => {
  const byName = (profiles: Profile[]) => Object.fromEntries(profiles.map((p) => [p.name, p]))

  test('creates connections together with their jump hosts', () => {
    const { profiles } = importHosts(parse(SAMPLE), ['deep', 'db'], 'Work', [], env)
    const all = byName(profiles)
    expect(Object.keys(all).toSorted()).toEqual(
      ['db', 'deep', 'web', 'late', 'admin@bastion:2222', 'admin@bastion:2222 → db'].toSorted(),
    )
    expect(all.db).toMatchObject({ host: '10.0.0.5', username: 'postgres', group: 'Work' })
    expect(all.db?.jumpHostId).toBe(all.web?.id)
    expect(all.web).toMatchObject({ auth: 'key', privateKeyPath: join(ssh, 'work_key'), port: 8022 })
    const last = all['admin@bastion:2222 → db']
    expect(all.deep).toMatchObject({
      jumpHostId: last?.id,
      port: 2022,
      privateKeyPath: join(ssh, 'id_ed25519'),
    })
    expect(last).toMatchObject({ host: '10.0.0.5', jumpHostId: all['admin@bastion:2222']?.id })
    expect(all['admin@bastion:2222']).toMatchObject({ host: 'bastion', username: 'admin', port: 2222 })
  })

  test('a jump host for all hosts does not jump through itself', () => {
    const config = parse('Host bastion\n HostName b.example.org\nHost app\nHost *\n ProxyJump bastion\n')
    const all = byName(importHosts(config, ['app', 'bastion'], '', [], env).profiles)
    expect(all.bastion?.jumpHostId).toBeUndefined()
    expect(all.app?.jumpHostId).toBe(all.bastion?.id)
  })

  test('does not import twice and reuses saved jump hosts', () => {
    const config = parse(SAMPLE)
    const first = importHosts(config, ['db'], '', [], env).profiles
    expect(previewImport(config, first, env).find((h) => h.alias === 'db')?.exists).toBe(true)
    expect(importHosts(config, ['db'], '', first, env).profiles).toEqual([])

    const web = first.filter((p) => p.name === 'web' || p.name === 'late')
    const again = importHosts(config, ['db'], '', web, env).profiles
    expect(again.map((p) => p.name)).toEqual(['db'])
    expect(again[0]?.jumpHostId).toBe(byName(web).web?.id)
  })

  test('takes over port forwards', () => {
    const config = parse(`
Host fw
  LocalForward 5432 db.internal:5432
  LocalForward *:8080 [::1]:80
  LocalForward /tmp/a.sock /tmp/b.sock
  RemoteForward 127.0.0.1:9000 localhost:3000
  RemoteForward 9999
  DynamicForward localhost:1080
`)
    const { profiles, forwards } = importHosts(config, ['fw'], '', [], env)
    const list = forwards
      .get(profiles[0]?.id ?? '')
      ?.map((f) => [f.kind, f.bindHost, f.bindPort, f.targetHost, f.targetPort])
    expect(list).toEqual([
      ['local', '127.0.0.1', 5432, 'db.internal', 5432],
      ['local', '0.0.0.0', 8080, '::1', 80],
      ['remote', '127.0.0.1', 9000, 'localhost', 3000],
      ['dynamic', 'localhost', 1080, '', 0],
    ])
    expect(previewImport(config, [], env)[0]).toMatchObject({ forwards: 4, warning: 'forwards' })
  })

  test('chooses the authentication', () => {
    const config = parse(`
Host pub
  IdentityFile ~/.ssh/work_key.pub
Host gone
  IdentityFile ~/.ssh/does-not-exist
Host tilde
  IdentityFile ~/.ssh/work_key
Host github.com
  User git
`)
    const auth = (hasAgent: boolean) =>
      Object.fromEntries(previewImport(config, [], { ...env, hasAgent }).map((h) => [h.alias, h.auth]))
    expect(auth(true)).toMatchObject({ pub: 'agent', gone: 'agent', tilde: 'key' })
    expect(auth(false)).toMatchObject({ pub: 'key', gone: 'key', tilde: 'key' })
    expect(previewImport(config, [], env).at(-1)?.warning).toBe('git')
  })
})
