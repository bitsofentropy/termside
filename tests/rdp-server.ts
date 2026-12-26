import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort } from './sshd.ts'

const has = (program: string) => spawnSync('which', [program]).status === 0
/** Needs the packages freerdp3-shadow-x11, winpr3-utils, xvfb and xterm. */
export const hasRdpServer =
  process.platform === 'linux' && ['freerdp-shadow-cli3', 'winpr-hash3', 'Xvfb', 'xterm'].every(has)

export interface RdpServer {
  port: number
  username: string
  password: string
  /** Everything that was typed into the terminal on the screen. */
  dir: string
  stop(): void
}

/**
 * Creates a certificate like the ones of Windows. It may only be used to encrypt keys, which needs
 * special care in Electron.
 */
function createCertificate(folder: string): void {
  mkdirSync(folder, { recursive: true })
  const files = ['-keyout', join(folder, 'shadow.key'), '-out', join(folder, 'shadow.crt')]
  const usage = ['-addext', 'keyUsage=keyEncipherment,dataEncipherment']
  const options = ['-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=WIN-TEST', '-days', '2', ...usage]
  execFileSync('openssl', ['req', '-x509', ...options, ...files], { stdio: 'ignore' })
}

const waitFor = async (check: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out: ${what}`)
}

const reachable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })

/** Shares a virtual screen with a terminal, which runs in the folder `dir`. Requires a login (NLA). */
export async function startRdp(): Promise<RdpServer> {
  const dir = mkdtempSync(join(tmpdir(), 'termside-rdp-'))
  const [username, password] = ['tester', 'secret']
  const sam = join(dir, 'sam')
  writeFileSync(sam, execFileSync('winpr-hash3', ['-u', username, '-p', password, '-f', 'sam']))
  createCertificate(join(dir, '.config', 'freerdp', 'server'))
  const running: ChildProcess[] = []
  const run = (command: string, args: string[], env = {}) => {
    const child = spawn(command, args, {
      cwd: dir,
      env: { ...process.env, HOME: dir, ...env },
      stdio: 'ignore',
    })
    running.push(child)
  }
  // A number that is not in use by another screen
  const used = new Set(readdirSync(tmpdir()).map((name) => Number(/^\.X(\d+)-lock$/.exec(name)?.[1])))
  let number = 200 + (process.pid % 500)
  while (used.has(number)) number++
  const display = `:${number}`
  run('Xvfb', [display, '-screen', '0', '1024x768x24', '-nolisten', 'tcp'])
  await waitFor(() => readdirSync('/tmp/.X11-unix').includes(`X${number}`), 'the virtual screen')
  // No window manager: the terminal gets the keyboard when the mouse is above it.
  run('xterm', ['-geometry', '100x40+0+0', '-e', 'sh'], { DISPLAY: display })
  const port = await freePort()
  run('freerdp-shadow-cli3', [`/port:${port}`, '/bind-address:127.0.0.1', '/sec:nla', `/sam-file:${sam}`], {
    DISPLAY: display,
  })
  await waitFor(() => reachable(port), 'the RDP server')
  return {
    port,
    username,
    password,
    dir,
    stop() {
      for (const child of running.reverse()) child.kill()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}
