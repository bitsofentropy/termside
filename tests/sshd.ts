import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find(existsSync)
const isRoot = process.getuid?.() === 0
// Only root can prepare pseudo terminals on every system, so use sudo if it needs no password.
const canSudo = !isRoot && spawnSync('sudo', ['-n', 'true']).status === 0
const asRoot = (command: string[]) => (isRoot ? command : ['sudo', '-n', ...command]) as [string, ...string[]]
export const hasSshd = !!SSHD && process.platform === 'linux' && (isRoot || canSudo)
// Otherwise the pipeline would stay green without having tested any login.
if (process.env.REQUIRE_SSHD && !hasSshd) throw new Error('These tests need sshd and root or sudo')

export interface TestServer {
  port: number
  username: string
  keyPath: string
  dir: string
  stop(): void
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const reachable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })

/** Starts a throwaway OpenSSH server that accepts one generated key for the current user. */
export async function startSshd(extraConfig = ''): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'termside-test-'))
  chmodSync(dir, 0o755)
  const keyPath = join(dir, 'client_key')
  for (const name of ['host_key', 'client_key']) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
  }
  execFileSync('cp', [`${keyPath}.pub`, join(dir, 'authorized_keys')])
  const run = ([command, ...args]: [string, ...string[]]) => execFileSync(command, args)
  run(asRoot(['mkdir', '-p', '/run/sshd']))

  const port = await freePort()
  writeFileSync(
    join(dir, 'sshd_config'),
    `Port ${port}
ListenAddress 127.0.0.1
HostKey ${dir}/host_key
AuthorizedKeysFile ${dir}/authorized_keys
PidFile ${dir}/sshd.pid
StrictModes no
PermitRootLogin yes
UsePAM yes
Subsystem sftp internal-sftp
${extraConfig}
`,
  )
  const [command, ...args] = asRoot([SSHD as string, '-D', '-e', '-f', join(dir, 'sshd_config')])
  spawn(command, args, { stdio: ['ignore', 'ignore', process.env.DEBUG ? 'inherit' : 'ignore'] })
  for (let i = 0; i < 100 && !(await reachable(port)); i++) await new Promise((r) => setTimeout(r, 50))

  return {
    port,
    username: userInfo().username,
    keyPath,
    dir,
    stop() {
      run(asRoot(['kill', readFileSync(join(dir, 'sshd.pid'), 'utf8').trim()]))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
