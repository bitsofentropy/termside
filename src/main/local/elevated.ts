/**
 * Shells with administrator rights. Windows does not let a program without these rights control one
 * that has them. So Termside starts itself a second time through the question of the user account
 * control. That process has no window. It runs one shell and connects it to the app by a named pipe.
 *
 *   app (listens)  <--- named pipe --->  helper with administrator rights  <--->  shell
 *
 * The name of the pipe is random, and only the first connection is accepted. The helper only starts
 * shells that `shellCommand` knows, and ends with the connection.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppError } from '../errors'
import { type Pty, type Size, shellCommand, spawnShell } from './shells'

const FLAG = '--elevated-shell='
const CONNECT_TIMEOUT = 30_000

/** Starts this app with the given arguments as administrator. Rejects if the user says no. */
export type Elevate = (args: string[]) => Promise<void>

/** Every message has a type, the length of its content and the content. */
type MessageType = 'start' | 'input' | 'resize' | 'output' | 'error'
const TYPES: MessageType[] = ['start', 'input', 'resize', 'output', 'error']

function sendMessage(socket: Socket, type: MessageType, content: string | Buffer): boolean {
  const body = Buffer.from(content as string)
  const header = Buffer.alloc(5)
  header.writeUInt8(TYPES.indexOf(type))
  header.writeUInt32LE(body.length, 1)
  return socket.write(Buffer.concat([header, body]))
}

function onMessage(socket: Socket, listener: (type: MessageType | undefined, body: Buffer) => void): void {
  let rest: Buffer = Buffer.alloc(0)
  socket.on('data', (data: Buffer) => {
    rest = rest.length ? Buffer.concat([rest, data]) : data
    while (rest.length >= 5) {
      const end = 5 + rest.readUInt32LE(1)
      if (rest.length < end) break
      const body = rest.subarray(5, end)
      const type = TYPES[rest.readUInt8()]
      rest = rest.subarray(end)
      listener(type, body)
    }
  })
}

const pipePath = (name: string) =>
  process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)

/** The name of the pipe if this process was started as a helper. */
export const elevatedPipe = (argv: string[]): string | undefined =>
  argv
    .find((arg) => arg.startsWith(FLAG))
    ?.slice(FLAG.length)
    .match(/^termside-[0-9a-f-]{36}$/)?.[0]

/** The work of the helper. Resolves when the shell or the app has ended. */
export async function runElevatedShell(name: string): Promise<void> {
  const socket = connect(pipePath(name))
  await once(socket, 'connect')
  let pty: Pty | undefined
  const start = async (options: Size & { shell: string }) => {
    try {
      pty = await spawnShell(shellCommand(options.shell), options)
    } catch (error) {
      sendMessage(socket, 'error', error instanceof Error ? error.message : String(error))
      socket.end()
      return
    }
    if (socket.destroyed) return pty.kill()
    pty.onData((data) => {
      // The app stops reading while its terminal is behind.
      if (!sendMessage(socket, 'output', data as string)) pty?.pause()
    })
    socket.on('drain', () => pty?.resume())
    pty.onExit(() => {
      pty = undefined
      socket.end()
    })
  }
  const handle = async (type: MessageType | undefined, body: Buffer) => {
    if (type === 'start') await start(JSON.parse(body.toString()))
    else if (type === 'input') pty?.write(body.toString())
    else if (type === 'resize') {
      const { cols, rows } = JSON.parse(body.toString()) as Size
      pty?.resize(cols, rows)
    }
  }
  // One after the other: input may arrive while the shell is still starting.
  let last = Promise.resolve()
  onMessage(socket, (type, body) => {
    last = last.then(() => handle(type, body)).catch(() => void socket.destroy())
  })
  socket.on('error', () => {}) // is followed by "close"
  await new Promise((resolve) => socket.once('close', resolve))
  pty?.kill()
}

/** Opens a shell with administrator rights. */
export async function openElevated(shell: string, size: Size, elevate: Elevate): Promise<Pty> {
  const name = `termside-${randomUUID()}`
  const server = createServer()
  server.listen(pipePath(name))
  await once(server, 'listening')
  let timer: NodeJS.Timeout | undefined
  try {
    const connection = new Promise<Socket>((resolve) => {
      server.once('connection', (socket) => {
        server.on('connection', (other) => other.destroy())
        resolve(socket)
      })
    })
    await elevate([`${FLAG}${name}`])
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AppError('EFAIL', 'The shell did not start')), CONNECT_TIMEOUT)
    })
    const socket = await Promise.race([connection, timeout])
    let output: (data: Buffer | string) => void = () => {}
    socket.on('error', () => {}) // is followed by "close"
    onMessage(socket, (type, body) => {
      if (type === 'output') output(body)
      else if (type === 'error') output(`${body.toString()}\r\n`)
    })
    sendMessage(socket, 'start', JSON.stringify({ shell, ...size }))
    return {
      write: (data) => void sendMessage(socket, 'input', data),
      resize: (cols, rows) => void sendMessage(socket, 'resize', JSON.stringify({ cols, rows })),
      pause: () => void socket.pause(),
      resume: () => void socket.resume(),
      kill: () => void socket.destroy(),
      onData: (listener) => {
        output = listener
      },
      onExit: (listener) => socket.once('close', () => listener()),
    }
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

/** Shows the question of the user account control and starts the program. */
export async function runAsAdministrator(file: string, args: string[]): Promise<void> {
  const script =
    'try { Start-Process -FilePath $env:TERMSIDE_FILE -ArgumentList $env:TERMSIDE_ARGS -Verb RunAs ' +
    '-ErrorAction Stop } catch { exit 1 }'
  const { file: powershell } = shellCommand('powershell')
  await new Promise<void>((resolve, reject) => {
    execFile(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        // Passed as variables, so that no path has to be quoted for PowerShell.
        env: { ...process.env, TERMSIDE_FILE: file, TERMSIDE_ARGS: args.map((a) => `"${a}"`).join(' ') },
      },
      (error) =>
        error ? reject(new AppError('ECANCELLED', 'Administrator rights were not granted')) : resolve(),
    )
  })
}
