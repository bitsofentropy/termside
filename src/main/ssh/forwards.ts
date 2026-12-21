import { connect, createServer, type Socket } from 'node:net'
import type { ClientChannel } from 'ssh2'
import type { Forward, ForwardView } from '../../shared/types'
import { AppError } from '../errors'
import { JsonFile } from '../store'
import type { Session } from './session'
import { acceptSocks } from './socks'

interface Running {
  profileId: string
  session: Session
  /** Used to notice that a forward was edited and has to be restarted. */
  config: string
  problem?: string
  stop(): Promise<void>
}

/** Connects both ends. Each side may finish sending before the other one does. */
function join(socket: Socket, channel: ClientChannel): void {
  socket.setNoDelay(true)
  socket.pipe(channel)
  channel.pipe(socket)
  socket.on('error', () => socket.destroy())
  channel.on('error', () => socket.destroy())
  socket.on('close', () => channel.destroy())
  channel.on('close', () => socket.destroySoon()) // still delivers what has arrived
}

/** Opens a port on this computer. Every connection runs through `open`. */
async function listenHere(
  { bindHost, bindPort }: Forward,
  open: (socket: Socket) => Promise<void>,
  onResult: (error?: Error) => void,
): Promise<() => Promise<void>> {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    open(socket).then(
      () => onResult(),
      (error) => {
        onResult(error)
        socket.destroySoon()
      },
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(bindPort, bindHost, resolve)
  })
  server.on('error', onResult)
  return () =>
    new Promise((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
}

function start(
  forward: Forward,
  session: Session,
  onResult: (error?: Error) => void,
): Promise<() => Promise<void>> {
  const { kind, bindHost, bindPort, targetHost, targetPort } = forward
  if (kind === 'local') {
    return listenHere(
      forward,
      async (socket) => join(socket, await session.connectFromServer(targetHost, targetPort)),
      onResult,
    )
  }
  if (kind === 'dynamic') {
    return listenHere(
      forward,
      async (socket) => {
        const request = await acceptSocks(socket)
        if (!request) return // not a valid client, already answered
        try {
          const channel = await session.connectFromServer(request.host, request.port)
          request.succeed()
          join(socket, channel)
        } catch {
          // Unreachable websites are normal for a proxy and no problem of the forward.
          request.fail()
        }
      },
      onResult,
    )
  }
  const sockets = new Set<Socket>()
  return session
    .listenOnServer(bindHost, bindPort, (channel) => {
      const socket = connect({ host: targetHost, port: targetPort, allowHalfOpen: true })
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('connect', () => onResult())
      socket.on('error', onResult)
      join(socket, channel)
    })
    .then((stop) => async () => {
      for (const socket of sockets) socket.destroy()
      await stop()
    })
}

/**
 * A port can still be taken for a while, for example by the previous connection that the
 * server has not given up yet. So failed forwards are tried again after these seconds.
 */
const RETRY_AFTER = [1, 2, 4, 8, 15, 30, 60, 60]

/**
 * Keeps the enabled forwards of each connection running while at least one of its sessions
 * is open. With several sessions, the oldest one holds the ports, and the next one takes
 * over when it ends.
 */
export class ForwardManager {
  private readonly file: JsonFile<Record<string, Forward[]>>
  /** Forwards of connections that are not saved. They live until the app is closed. */
  private readonly temporary = new Map<string, Forward[]>()
  private readonly sessions = new Set<Session>()
  private readonly running = new Map<string, Running>()
  private readonly failures = new Map<string, string>()
  private readonly retries = new Map<string, { count: number; timer: NodeJS.Timeout }>()
  private readonly queues = new Map<string, Promise<void>>()

  constructor(
    path: string,
    private readonly isSaved: (profileId: string) => boolean,
    private readonly notify: (profileId: string, forwards: ForwardView[]) => void,
  ) {
    this.file = new JsonFile(path, {})
  }

  private list(profileId: string): Forward[] {
    return this.temporary.get(profileId) ?? this.file.value[profileId] ?? []
  }

  views(profileId: string): ForwardView[] {
    return this.list(profileId).map((forward) => {
      const running = this.running.get(forward.id)
      if (running) return { ...forward, state: 'active', problem: running.problem }
      const problem = this.failures.get(forward.id)
      return { ...forward, state: problem ? 'failed' : 'idle', problem }
    })
  }

  set(profileId: string, forwards: Forward[]): Promise<void> {
    const clean = forwards.map(
      ({ id, kind, name, bindHost, bindPort, targetHost, targetPort, enabled }): Forward => {
        for (const port of kind === 'dynamic' ? [bindPort] : [bindPort, targetPort]) {
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new AppError('EFAIL', `Invalid port: ${port}`)
          }
        }
        return { id, kind, name, bindHost, bindPort, targetHost, targetPort, enabled }
      },
    )
    if (this.isSaved(profileId)) {
      this.temporary.delete(profileId)
      this.file.value[profileId] = clean
      this.file.save()
    } else this.temporary.set(profileId, clean)
    return this.sync(profileId)
  }

  /** The connection was deleted. Open sessions keep running, but without forwards. */
  forget(profileId: string): Promise<void> {
    this.temporary.delete(profileId)
    if (this.file.value[profileId]) {
      delete this.file.value[profileId]
      this.file.save()
    }
    return this.sync(profileId)
  }

  attach(session: Session): Promise<void> {
    this.sessions.add(session)
    return this.sync(session.profile.id)
  }

  detach(session: Session): Promise<void> {
    this.sessions.delete(session)
    return this.sync(session.profile.id)
  }

  /** One change after the other, so that a port is free again before it is reused. */
  private sync(profileId: string, isRetry = false): Promise<void> {
    if (!isRetry) this.stopRetrying(profileId)
    const next = (this.queues.get(profileId) ?? Promise.resolve()).then(() => this.reconcile(profileId))
    this.queues.set(profileId, next)
    return next
  }

  private stopRetrying(profileId: string): void {
    clearTimeout(this.retries.get(profileId)?.timer)
    this.retries.delete(profileId)
  }

  private scheduleRetry(profileId: string): void {
    const count = this.retries.get(profileId)?.count ?? 0
    this.stopRetrying(profileId)
    const seconds = RETRY_AFTER[count]
    if (seconds === undefined) return
    const timer = setTimeout(() => void this.sync(profileId, true), seconds * 1000)
    this.retries.set(profileId, { count: count + 1, timer })
  }

  private async reconcile(profileId: string): Promise<void> {
    const session = [...this.sessions].find((s) => s.profile.id === profileId)
    const wanted = session ? this.list(profileId).filter((f) => f.enabled) : []

    for (const [id, running] of this.running) {
      if (running.profileId !== profileId) continue
      const forward = wanted.find((f) => f.id === id)
      if (forward && running.session === session && running.config === configOf(forward)) continue
      this.running.delete(id)
      await Promise.race([running.stop(), running.session.whenClosed])
    }
    for (const forward of this.list(profileId)) this.failures.delete(forward.id)

    for (const forward of wanted) {
      if (!session || this.running.has(forward.id)) continue
      const onResult = (error?: Error) => {
        const running = this.running.get(forward.id)
        if (!running || running.problem === error?.message) return
        running.problem = error?.message
        this.notify(profileId, this.views(profileId))
      }
      try {
        const starting = start(forward, session, onResult)
        const stop = await Promise.race([starting, session.whenClosed])
        if (!stop) {
          // The session ended meanwhile. The port must not stay open without it.
          starting.then((late) => late()).catch(() => {})
          break
        }
        this.running.set(forward.id, { profileId, session, config: configOf(forward), stop })
      } catch (error) {
        this.failures.set(forward.id, (error as Error).message)
      }
    }
    if (wanted.some((f) => this.failures.has(f.id))) this.scheduleRetry(profileId)
    else this.stopRetrying(profileId)
    this.notify(profileId, this.views(profileId))
  }
}

const configOf = ({ kind, bindHost, bindPort, targetHost, targetPort }: Forward) =>
  JSON.stringify([kind, bindHost, bindPort, targetHost, targetPort])
