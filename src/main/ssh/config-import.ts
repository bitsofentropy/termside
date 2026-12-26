import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { COLORS } from '../../shared/colors'
import { type Forward, type ImportHost, type Profile, protocolOf } from '../../shared/types'
import type { ConfigEnv, ResolvedHost, SshConfig } from './ssh-config'

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

export interface ImportEnv extends ConfigEnv {
  hasAgent: boolean
}

export interface ImportResult {
  profiles: Profile[]
  forwards: Map<string, Forward[]>
}

type Target = Pick<Profile, 'host' | 'port' | 'username'>

/** Parses "user@host:port" as used by ProxyJump. The host may be an alias. */
function parseJump(text: string): { alias: string; username?: string; port?: number } {
  const match = /^(?:ssh:\/\/)?(?:(.+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?\/?$/.exec(text)
  return {
    alias: (match?.[2] ?? text).replace(/^\[|\]$/g, ''),
    username: match?.[1],
    port: match?.[3] ? Number(match[3]) : undefined,
  }
}

function resolveJump(config: SshConfig, text: string): ResolvedHost {
  const { alias, username, port } = parseJump(text)
  const resolved = config.resolve(alias)
  return { ...resolved, username: username ?? resolved.username, port: port ?? resolved.port }
}

const sameTarget = (a: Target, b: Target) =>
  a.host === b.host && a.port === b.port && a.username === b.username

/** A jump host that points to itself, usually through "Host *", is reached directly. */
function jumpsOf(config: SshConfig, host: ResolvedHost): string[] {
  const last = host.proxyJump.at(-1)
  return last && sameTarget(resolveJump(config, last), host) ? [] : host.proxyJump
}

function findExisting(profiles: Profile[], name: string, host: ResolvedHost, jumps: string[]) {
  // Private addresses can exist behind several jump hosts, so then the name has to match, too.
  return profiles.find(
    (p) =>
      protocolOf(p) === 'ssh' &&
      sameTarget(p, host) &&
      (p.name === name || (!p.jumpHostId && jumps.length === 0)),
  )
}

function authOf(host: ResolvedHost, env: ImportEnv): Pick<Profile, 'auth' | 'privateKeyPath'> {
  // A public key in IdentityFile selects a key that is held by an agent.
  const key = host.identityFiles.find((path) => !path.endsWith('.pub') && existsSync(path))
  if (key) return { auth: 'key', privateKeyPath: key }
  if (host.identityFiles.length && env.hasAgent) return { auth: 'agent' }
  const standard = DEFAULT_KEYS.map((name) => join(env.home, '.ssh', name)).find((path) => existsSync(path))
  if (standard) return { auth: 'key', privateKeyPath: standard }
  return { auth: env.hasAgent ? 'agent' : 'password' }
}

/** Parses "port", "host:port" and "[host]:port". Unix sockets are not supported. */
function parseAddress(text: string | undefined): { host?: string; port: number } | null {
  const match = /^(?:(\[[^\]]+\]|[^:/[\]]*)[:/])?(\d+)$/.exec(text ?? '')
  const port = Number(match?.[2])
  if (!match || port < 1 || port > 65535) return null
  return { host: match[1]?.replace(/^\[|\]$/g, ''), port }
}

function forwardsOf(host: ResolvedHost): { forwards: Forward[]; skipped: boolean } {
  const all: { kind: Forward['kind']; listen?: string; target?: string }[] = [
    ...host.localForwards.map(([listen, target]) => ({ kind: 'local' as const, listen, target })),
    // Without a target, RemoteForward is a SOCKS proxy on the server, which we do not offer.
    ...host.remoteForwards.map(([listen, target]) => ({ kind: 'remote' as const, listen, target })),
    ...host.dynamicForwards.map((listen) => ({ kind: 'dynamic' as const, listen })),
  ]
  const forwards: Forward[] = []
  for (const { kind, listen, target } of all) {
    const from = parseAddress(listen)
    const to = kind === 'dynamic' ? { host: '', port: 0 } : parseAddress(target)
    if (!from || !to || to.host === undefined) continue
    forwards.push({
      id: randomUUID(),
      kind,
      name: '',
      // OpenSSH: no address means loopback, an empty one or "*" means all interfaces.
      bindHost: from.host === undefined ? '127.0.0.1' : from.host.replace(/^\*?$/, '0.0.0.0'),
      bindPort: from.port,
      targetHost: to.host,
      targetPort: to.port,
      enabled: true,
    })
  }
  return { forwards, skipped: forwards.length < all.length }
}

/** Describes what an import would do, without changing anything. */
export function previewImport(config: SshConfig, existing: Profile[], env: ImportEnv): ImportHost[] {
  return config.aliases().map((alias) => {
    const host = config.resolve(alias)
    const jumps = jumpsOf(config, host)
    const { forwards, skipped } = forwardsOf(host)
    return {
      alias,
      host: host.host,
      port: host.port,
      username: host.username,
      ...authOf(host, env),
      jump: jumps.join(' → ') || undefined,
      forwards: forwards.length,
      exists: !!findExisting(existing, alias, host, jumps),
      warning: host.proxyCommand
        ? 'proxyCommand'
        : host.username === 'git'
          ? 'git'
          : skipped
            ? 'forwards'
            : undefined,
    }
  })
}

/** Creates connections for the chosen hosts and for all jump hosts that they need. */
export function importHosts(
  config: SshConfig,
  aliases: string[],
  group: string,
  existing: Profile[],
  env: ImportEnv,
): ImportResult {
  const profiles: Profile[] = []
  const forwards = new Map<string, Forward[]>()
  const ids = new Map<string, string>()

  /** The last entry is the host itself, the ones before are the way to it. */
  const ensure = (chain: string[]): string => {
    const own = chain.at(-1) ?? ''
    const host = resolveJump(config, own)
    const ownJumps = jumpsOf(config, host)
    // "ProxyJump a,b" replaces the configured way to b, unless it is the same one.
    const jumps = chain.length > 1 ? chain.slice(0, -1) : ownJumps
    const name = jumps.join() === ownJumps.join() ? own : chain.join(' → ')
    const known = ids.get(name) ?? findExisting(existing, name, host, jumps)?.id
    if (known) return known

    const id = randomUUID()
    ids.set(name, id) // before the jump hosts, so that a loop ends here
    const profile: Profile = {
      id,
      name,
      group,
      host: host.host,
      port: host.port,
      username: host.username,
      ...authOf(host, env),
      color: COLORS[(existing.length + profiles.length) % COLORS.length] as string,
    }
    profiles.push(profile)
    if (jumps.length) profile.jumpHostId = ensure(jumps)
    return id
  }

  const available = new Set(config.aliases())
  for (const alias of aliases) {
    if (!available.has(alias)) continue
    const id = ensure([alias])
    const found = forwardsOf(config.resolve(alias)).forwards
    if (found.length && profiles.some((p) => p.id === id)) forwards.set(id, found)
  }
  return { profiles, forwards }
}
