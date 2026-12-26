import ssh2, { type ClientChannel, type Client as ClientType } from 'ssh2'
import { type Profile, type ProfileSecrets, protocolOf } from '../../shared/types'
import { AppError } from '../errors'
import { type Ask, agentSocket, createAuthHandler } from './auth'
import type { KnownHosts } from './known-hosts'

export const CONNECT_TIMEOUT = 20_000

export interface SessionDeps {
  knownHosts: KnownHosts
  ask: Ask
  findProfile(id: string): Profile | undefined
  secret(profileId: string, key: keyof ProfileSecrets): string | undefined
  remember(profile: Profile, key: keyof ProfileSecrets, value: string): void
}

/** The SSH connections of one tab: the jump hosts and, for terminals, the server itself. */
export class SshClients {
  private readonly clients: ClientType[] = []
  private closed = false

  constructor(
    private readonly deps: SessionDeps,
    /** One of the connections ended, so the tab cannot go on. */
    private readonly onLost: (error: string) => void,
  ) {}

  async open(profile: Profile, visited = new Set<string>()): Promise<ClientType> {
    if (visited.has(profile.id)) throw new AppError('EFAIL', 'The jump hosts form a loop')
    visited.add(profile.id)

    const sock = profile.jumpHostId
      ? await tunnel(await this.openJumpHost(profile.jumpHostId, visited), profile.host, profile.port)
      : undefined
    if (this.closed) throw new AppError('ECANCELLED', 'Cancelled')

    const client = new ssh2.Client()
    this.clients.push(client)

    return new Promise<ClientType>((resolve, reject) => {
      let failure: unknown
      let timer: NodeJS.Timeout | undefined
      const fail = (error: unknown) => {
        clearTimeout(timer)
        failure ??= error
        reject(failure)
        client.end()
      }
      // The timeout covers the network only, not the time the user needs to answer a prompt.
      const armTimeout = () => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new Error('Connection timed out')), CONNECT_TIMEOUT)
      }
      const ask: Ask = async (request) => {
        clearTimeout(timer)
        const answer = await this.deps.ask(request)
        armTimeout()
        return answer
      }
      const auth = createAuthHandler(
        {
          profile,
          ask,
          secret: (key) => this.deps.secret(profile.id, key),
          remember: (key, value) => this.deps.remember(profile, key, value),
        },
        fail,
      )

      client.on('ready', () => {
        clearTimeout(timer)
        auth.succeeded()
        resolve(client)
      })
      client.on('error', (error) => {
        fail(error)
        this.onLost((failure as Error).message) // the first error is the real cause
      })
      client.on('close', () => {
        fail(new Error('The connection was closed'))
        this.onLost((failure as Error).message)
      })

      armTimeout()
      client.connect({
        host: profile.host,
        port: profile.port,
        username: profile.username,
        sock,
        agent: profile.auth === 'agent' ? agentSocket() : undefined,
        readyTimeout: 0,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        authHandler: auth.handler,
        hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
          verifyHost(this.deps.knownHosts, profile, key, ask).then((ok) => {
            if (!ok) fail(new AppError('ECANCELLED', 'The host key was not accepted'))
            verify(ok)
          }, fail)
        },
      })
    })
  }

  async openJumpHost(id: string, visited?: Set<string>): Promise<ClientType> {
    const jump = this.deps.findProfile(id)
    if (!jump) throw new AppError('EFAIL', 'The jump host does not exist anymore')
    if (protocolOf(jump) !== 'ssh') throw new AppError('EFAIL', 'The jump host has to be an SSH connection')
    return this.open(jump, visited)
  }

  close(): void {
    this.closed = true
    // The target connection runs through the jump hosts, so close it first.
    for (const client of this.clients.splice(0).reverse()) client.end()
  }
}

/** Opens a connection to a target that a server can reach. */
export function tunnel(via: ClientType, host: string, port: number): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    via.forwardOut('127.0.0.1', 0, host, port, (error, channel) => (error ? reject(error) : resolve(channel)))
  })
}

/**
 * Asks the user whether to trust a host that is not known yet or that has another key.
 * `certificate` is set for connections that identify the host by a certificate instead of an SSH key.
 */
export async function verifyHost(
  knownHosts: KnownHosts,
  { host, port }: Pick<Profile, 'host' | 'port'>,
  key: Buffer,
  ask: Ask,
  certificate = false,
): Promise<boolean> {
  const check = knownHosts.check(host, port, key, certificate)
  if (check.state === 'trusted') return true
  const answer = await ask({
    kind: 'hostkey',
    title: `${host}:${port}`,
    host,
    keyType: check.type,
    fingerprint: check.fingerprint,
    previous: check.previous,
  })
  if (answer) knownHosts.trust(host, port, key, certificate)
  return !!answer
}
