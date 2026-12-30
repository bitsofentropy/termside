import { createSocket } from 'node:dgram'
import { createConnection, isIPv6, type Socket } from 'node:net'
import { AppError } from '../errors'

/** How long the user has to answer the question of macOS. */
const ANSWER_TIME = 30_000
const RETRY_INTERVAL = 1_000
/** macOS refuses blocked connections at once. Looking for a host that is off takes longer. */
const REFUSED_AT_ONCE = 1_000

let waited = false

export interface MacConnectOptions {
  connectTimeout: number
  /** Resolves when the user gives up. */
  cancelled: Promise<void>
  /** The rest is replaced by tests. */
  dial?: (host: string, port: number, timeout: number) => Promise<Socket>
  answerTime?: number
  retryInterval?: number
}

/**
 * Opens a TCP connection on macOS, which asks the user before an app may reach the local network. Until
 * the answer, every attempt fails at once with EHOSTUNREACH, and an app that gives up right away may not
 * even cause the question. So this causes it, and tries again while the user reads it.
 * There is no way to ask macOS for the permission or its state, see Apple's technote TN3179.
 */
export async function connectOnMac(
  host: string,
  port: number,
  { connectTimeout, cancelled, dial = connectTcp, ...times }: MacConnectOptions,
): Promise<Socket> {
  const { answerTime = ANSWER_TIME, retryInterval = RETRY_INTERVAL } = times
  let stopped = false
  void cancelled.then(() => {
    stopped = true
  })
  const attempt = async () => {
    const socket = await dial(host, port, connectTimeout)
    if (!stopped) return socket
    socket.destroy()
    throw new AppError('ECANCELLED', 'Cancelled')
  }

  const start = Date.now()
  let address: string | undefined
  try {
    return await attempt()
  } catch (error) {
    address = unreachableAddress(error)
    if (!address || Date.now() - start > REFUSED_AT_ONCE) throw error
    // The answer was no, or the host is unreachable for another reason. Do not wait each time.
    if (waited) throw blocked(error)
  }

  const endQuestion = causeQuestion(address)
  try {
    const deadline = Date.now() + answerTime
    for (;;) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, retryInterval)), cancelled])
      if (stopped) throw new AppError('ECANCELLED', 'Cancelled')
      try {
        return await attempt()
      } catch (error) {
        if (!unreachableAddress(error)) throw error
        if (Date.now() < deadline) continue
        waited = true
        throw blocked(error)
      }
    }
  } finally {
    endQuestion()
  }
}

const blocked = (error: unknown) => new AppError('ELOCALNETWORK', (error as Error).message)

function connectTcp(host: string, port: number, timeout: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    const timer = setTimeout(() => socket.destroy(new Error('Connection timed out')), timeout)
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.removeAllListeners('error')
      resolve(socket)
    })
  })
}

/** The address that failed with EHOSTUNREACH. Names with several addresses fail with a list of errors. */
function unreachableAddress(error: unknown): string | undefined {
  const { errors = [error] } = error as { errors?: unknown[] }
  const found = (errors as { code?: string; address?: string }[]).find((e) => e.code === 'EHOSTUNREACH')
  return found?.address
}

/** Connecting a UDP socket needs the permission too, but sends nothing. Apple recommends this. */
function causeQuestion(address: string): () => void {
  const socket = createSocket(isIPv6(address) ? 'udp6' : 'udp4')
  socket.on('error', () => {}) // expected, only the attempt counts
  socket.connect(9, address, () => {})
  return () => socket.close()
}
