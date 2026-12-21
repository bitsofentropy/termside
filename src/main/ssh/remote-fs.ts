import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { DirListing, FileEntry, FileKind, SaveRequest, TextFile } from '../../shared/types'
import { AppError, toAppError } from '../errors'
import type { FileStats, Host, HostFiles } from '../host'
import type { Ask } from './auth'

const MAX_TEXT_SIZE = 10 * 1024 * 1024

type Callback<T> = (error: Error | null | undefined, value: T) => void

/** Runs one callback-style SFTP request. */
export function request<T = void>(run: (callback: Callback<T>) => void): Promise<T> {
  return new Promise((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value))))
}

export const stat = (sftp: HostFiles, path: string) => request<FileStats>((cb) => sftp.stat(path, cb))
export const readdir = (sftp: HostFiles, path: string) =>
  request<{ filename: string; attrs: FileStats }[]>((cb) => sftp.readdir(path, cb))

export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

function kindOf(stats: Pick<FileStats, 'isDirectory' | 'isFile'>): FileKind {
  if (stats.isDirectory()) return 'dir'
  return stats.isFile() ? 'file' : 'other'
}

export async function list(session: Host, path: string): Promise<DirListing> {
  const sftp = await session.sftp()
  // Read the time first: a change during the listing is then noticed by the next check.
  const { mtime } = await stat(sftp, path)
  const raw = await readdir(sftp, path)
  const entries = await Promise.all(
    raw.map(async ({ filename, attrs }): Promise<FileEntry> => {
      const full = posix.join(path, filename)
      const isLink = attrs.isSymbolicLink()
      // A dangling link has no target; show the link itself.
      const target = isLink ? await stat(sftp, full).catch(() => attrs) : attrs
      return {
        name: filename,
        path: full,
        kind: kindOf(target),
        isLink,
        size: target.size,
        mtime: target.mtime,
        mode: target.mode & 0o7777,
      }
    }),
  )
  return { path, mtime, entries }
}

export async function mtimes(session: Host, paths: string[]): Promise<(number | null)[]> {
  const sftp = await session.sftp()
  return Promise.all(
    paths.map((path) =>
      stat(sftp, path).then(
        (s) => s.mtime,
        () => null,
      ),
    ),
  )
}

export async function resolvePath(session: Host, path: string): Promise<string> {
  const sftp = await session.sftp()
  const expanded = path === '~' ? '.' : path.replace(/^~\//, './')
  return request<string>((cb) => sftp.realpath(expanded, cb))
}

export async function mkdir(session: Host, path: string): Promise<void> {
  const sftp = await session.sftp()
  await request((cb) => sftp.mkdir(path, cb))
}

export async function createFile(session: Host, path: string): Promise<void> {
  const sftp = await session.sftp()
  await request((cb) => sftp.writeFile(path, Buffer.alloc(0), { flag: 'wx' }, cb))
}

export async function rename(session: Host, from: string, to: string): Promise<void> {
  const sftp = await session.sftp()
  if (from === to) return
  // The result for an existing target differs between servers, so never rely on it.
  const exists = await request<FileStats>((cb) => sftp.lstat(to, cb)).then(
    () => true,
    () => false,
  )
  if (exists) throw new AppError('EFAIL', `${to} already exists`)
  await request((cb) => sftp.rename(from, to, cb))
}

export async function chmod(session: Host, path: string, mode: number): Promise<void> {
  const sftp = await session.sftp()
  await request((cb) => sftp.chmod(path, mode, cb))
}

export async function remove(session: Host, paths: string[]): Promise<void> {
  const sftp = await session.sftp()
  const removeTree = async (path: string): Promise<void> => {
    // lstat, so that links are deleted and never followed
    const stats = await request<FileStats>((cb) => sftp.lstat(path, cb))
    if (!stats.isDirectory()) return request((cb) => sftp.unlink(path, cb))
    for (const entry of await readdir(sftp, path)) await removeTree(posix.join(path, entry.filename))
    await request((cb) => sftp.rmdir(path, cb))
  }
  for (const path of paths) await removeTree(path)
}

/** Prints time and size of the file $1. The second variant is for BSD and macOS. */
const STAT = '{ stat -L -c "%Y %s" -- "$1" 2>/dev/null || stat -L -f "%m %z" -- "$1"; }'

/** Runs a shell script as root. The script gets `args` as $1, $2, ... */
async function sudo(session: Host, script: string, args: string[]): Promise<Buffer> {
  const command = `sudo -S -p '' -- sh -c ${shellQuote(script)} sh ${args.map(shellQuote).join(' ')}`
  // sudo reads the password from stdin. The script must not, because sudo leaves the
  // password there if it does not need one.
  const { code, stdout, stderr } = await session.exec(command, `${session.sudoPassword ?? ''}\n`)
  if (code === 0) return stdout
  const reason = /No such file/.test(stderr) ? 'ENOENT' : 'EACCES'
  throw new AppError(reason, stderr.trim() || 'sudo failed')
}

/** Makes sure that sudo works, asking for the password at most once per session. */
export async function unlockSudo(session: Host, ask: Ask): Promise<void> {
  if (session.sudoPassword !== undefined) return
  if ((await session.exec('sudo -n true', '')).code === 0) return
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = await ask({
      kind: 'fields',
      title: `sudo · ${session.profile.username}@${session.profile.host}`,
      fields: [{ label: 'Password', secret: true }],
    })
    if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
    const password = answer.values[0] ?? ''
    if ((await session.exec("sudo -S -p '' -v", `${password}\n`)).code === 0) {
      session.sudoPassword = password // kept in memory until the session ends
      return
    }
  }
  throw new AppError('EACCES', 'sudo did not accept the password')
}

export function decodeText(data: Buffer): Pick<TextFile, 'content' | 'encoding'> {
  if (data.subarray(0, 8192).includes(0)) throw new AppError('EBINARY', 'This is not a text file')
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    return { content: decoder.decode(data), encoding: 'utf8' }
  } catch {
    return { content: data.toString('latin1'), encoding: 'latin1' }
  }
}

export async function readText(session: Host, path: string, useSudo: boolean): Promise<TextFile> {
  const sftp = await session.sftp()
  const tooBig = () => new AppError('ETOOBIG', 'The file is too large for the editor')

  if (useSudo) {
    const data = await sudo(session, `${STAT} && head -c ${MAX_TEXT_SIZE + 1} -- "$1"`, [path])
    const end = data.indexOf(10)
    const [mtime = 0, size = 0] = data.subarray(0, end).toString().split(' ').map(Number)
    if (size > MAX_TEXT_SIZE) throw tooBig()
    return { path, mtime, size, sudo: true, ...decodeText(data.subarray(end + 1)) }
  }

  const stats = await stat(sftp, path)
  if (!stats.isFile()) throw new AppError('EBINARY', 'This is not a regular file')
  if (stats.size > MAX_TEXT_SIZE) throw tooBig()
  const data = await request<Buffer>((cb) => sftp.readFile(path, cb))
  return { path, mtime: stats.mtime, size: stats.size, sudo: false, ...decodeText(data) }
}

export async function writeText(
  session: Host,
  { path, content, encoding, sudo: useSudo, expected }: SaveRequest,
): Promise<{ mtime: number; size: number }> {
  const sftp = await session.sftp()
  const data = Buffer.from(content, encoding)
  if (encoding === 'latin1' && data.toString('latin1') !== content) {
    throw new AppError('EFAIL', 'The text contains characters that do not exist in the encoding of the file')
  }

  const version = async () => {
    if (!useSudo) return stat(sftp, path)
    const out = await sudo(session, STAT, [path])
    const [mtime = 0, size = 0] = out.toString().split(' ').map(Number)
    return { mtime, size }
  }

  if (expected) {
    const now = await version().catch((error) => {
      // A deleted file is simply created again.
      if (toAppError(error).code === 'ENOENT') return expected
      throw error
    })
    if (now.mtime !== expected.mtime || now.size !== expected.size) {
      throw new AppError('ECONFLICT', 'The file was changed by somebody else')
    }
  }

  if (useSudo) {
    const temp = `/tmp/.termside-${randomUUID()}`
    await request((cb) => sftp.writeFile(temp, data, { mode: 0o600, flag: 'wx' }, cb))
    try {
      await sudo(session, 'cat -- "$1" > "$2"', [temp, path])
    } finally {
      await request((cb) => sftp.unlink(temp, cb)).catch(() => {})
    }
  } else {
    // Written in place on purpose: this keeps owner, permissions, ACLs and symlinks.
    await request((cb) => sftp.writeFile(path, data, {}, cb))
  }
  const { mtime, size } = await version()
  return { mtime, size }
}
