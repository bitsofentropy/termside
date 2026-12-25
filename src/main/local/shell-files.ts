import type { ChildProcess } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { shellQuote as q } from '../../shared/shell'
import { AppError } from '../errors'
import type { FileStats, HostFiles } from '../host'

export interface Output {
  code: number
  stdout: Buffer
  stderr: string
}

/** Waits for the end of a process and collects its output. */
export function collect(child: ChildProcess, input: string | Buffer = ''): Promise<Output> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on('data', (d: Buffer) => out.push(d))
    child.stderr?.on('data', (d: Buffer) => err.push(d))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }),
    )
    child.stdin?.on('error', () => {}) // the command does not have to read its input
    child.stdin?.end(input)
  })
}

function toError(text: string): AppError {
  const message = text.trim() || 'The command failed'
  if (/No such file/.test(message)) return new AppError('ENOENT', message)
  if (/Permission denied|not permitted|Read-only/.test(message)) return new AppError('EACCES', message)
  return new AppError('EFAIL', message)
}

const FORMAT = '-c "%f %s %Y %n"'

function parseStats(line: string): { filename: string; attrs: FileStats } | undefined {
  const match = /^([0-9a-f]+) (\d+) (-?\d+) (.*)$/.exec(line)
  if (!match) return undefined
  const mode = Number.parseInt(match[1] as string, 16)
  const is = (type: number) => (mode & 0o170000) === type
  return {
    filename: (match[4] as string).replace(/^\.\//, ''),
    attrs: {
      mode,
      size: Number(match[2]),
      mtime: Number(match[3]),
      isDirectory: () => is(0o040000),
      isFile: () => is(0o100000),
      isSymbolicLink: () => is(0o120000),
    },
  }
}

/**
 * The files of a WSL distribution with the interface of an SFTP channel. They are managed with
 * commands inside of it, because Windows knows neither their permissions nor their links.
 *
 * Small requests go to one shell that stays open, as it takes a moment to start a process.
 */
export class ShellFiles implements HostFiles {
  private readonly shell: ChildProcess
  private readonly children = new Set<ChildProcess>()
  private readonly waiting: { resolve(output: Buffer): void; reject(error: Error): void }[] = []
  private readonly closeListeners: (() => void)[] = []
  private rest: Buffer = Buffer.alloc(0)
  private closed = false

  /** `start` runs a command where the files are. */
  constructor(private readonly start: (command: string[]) => ChildProcess) {
    this.shell = this.track(start(['/bin/sh']))
    this.shell.stdin?.on('error', () => {}) // is followed by "close"
    this.shell.stdin?.write('export LC_ALL=C; cd\n')
    this.shell.stdout?.on('data', (data: Buffer) => this.receive(data))
    this.shell.stderr?.resume()
    const closed = () => {
      if (this.closed) return
      this.closed = true
      for (const { reject } of this.waiting.splice(0)) reject(new AppError('EFAIL', 'Not connected'))
      for (const listener of this.closeListeners) listener()
    }
    this.shell.on('error', closed)
    this.shell.on('close', closed)
  }

  private track(child: ChildProcess): ChildProcess {
    this.children.add(child)
    child.on('close', () => this.children.delete(child))
    return child
  }

  /** Every answer ends with a zero byte, which no path contains, and the exit code. */
  private receive(data: Buffer): void {
    this.rest = Buffer.concat([this.rest, data])
    for (;;) {
      const zero = this.rest.indexOf(0)
      const end = zero < 0 ? -1 : this.rest.indexOf(10, zero)
      if (end < 0) return
      const output = this.rest.subarray(0, zero)
      const code = Number(this.rest.subarray(zero + 1, end))
      this.rest = this.rest.subarray(end + 1)
      const request = this.waiting.shift()
      if (code === 0) request?.resolve(output)
      else request?.reject(toError(output.toString()))
    }
  }

  private run(script: string): Promise<Buffer> {
    if (this.closed) return Promise.reject(new AppError('EFAIL', 'Not connected'))
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject })
      this.shell.stdin?.write(`{ ${script}; } </dev/null 2>&1; printf "\\\\000%d\\\\n" $?\n`)
    })
  }

  private process(script: string): ChildProcess {
    return this.track(this.start(['/bin/sh', '-c', `LC_ALL=C; export LC_ALL; ${script}`]))
  }

  private async data(script: string, input?: Buffer): Promise<Buffer> {
    const { code, stdout, stderr } = await collect(this.process(script), input)
    if (code !== 0) throw toError(stderr)
    return stdout
  }

  private async readStats(options: string, path: string): Promise<FileStats> {
    const stats = parseStats(
      (await this.run(`stat ${options} ${FORMAT} -- ${q(path)}`)).toString().split('\n')[0] ?? '',
    )
    if (!stats) throw new AppError('EFAIL', `Could not read ${path}`)
    return stats.attrs
  }

  /** `step` gets the number of bytes so far, as with SFTP. */
  private async copy(from: Readable, to: Writable, step: (bytes: number) => void) {
    let bytes = 0
    await pipeline(
      from,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          bytes += chunk.length
          step(bytes)
          yield chunk
        }
      },
      to,
    )
  }

  private async put(local: string, path: string, step: (bytes: number) => void): Promise<void> {
    const child = this.process(`cat > ${q(path)}`)
    const { stdin } = child
    if (!stdin) return
    const ended = new Promise<Output>((resolve, reject) => {
      let stderr = ''
      child.stderr?.on('data', (d) => {
        stderr += d
      })
      child.stdout?.resume()
      child.on('error', reject)
      child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.alloc(0), stderr }))
    })
    const copied = this.copy(createReadStream(local), stdin, step).then(
      () => undefined,
      (error: Error) => {
        child.kill()
        return error
      },
    )
    const [{ code, stderr }, error] = await Promise.all([ended, copied])
    // The message of the command says more than a broken pipe.
    if (stderr) throw toError(stderr)
    if (error) throw error
    if (code !== 0) throw toError('')
  }

  private async get(path: string, local: string, step: (bytes: number) => void): Promise<void> {
    const child = this.process(`cat -- ${q(path)}`)
    const { stdout } = child
    if (!stdout) return
    let stderr = ''
    child.stderr?.on('data', (d) => {
      stderr += d
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end()
    const ended = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    ended.catch(() => {}) // reported below
    try {
      await this.copy(stdout, createWriteStream(local), step)
    } catch (error) {
      child.kill()
      throw error
    }
    if ((await ended) !== 0) throw toError(stderr)
  }

  private settle<T>(work: Promise<T>, callback: (error: Error | null, value: T) => void): void {
    work.then(
      (value) => setImmediate(callback, null, value),
      (error) => setImmediate(callback as (error: Error) => void, error),
    )
  }

  stat: HostFiles['stat'] = (path, callback) => this.settle(this.readStats('-L', path), callback)
  lstat: HostFiles['lstat'] = (path, callback) => this.settle(this.readStats('', path), callback)
  readdir: HostFiles['readdir'] = (path, callback) => {
    const dir = q(path)
    const script =
      `( if cd -- ${dir} 2>/dev/null && [ -r . ]; then ` +
      // Files may disappear in the meantime.
      `find . -mindepth 1 -maxdepth 1 -exec stat ${FORMAT} {} + 2>/dev/null; exit 0; ` +
      `elif [ -d ${dir} ]; then echo "Permission denied"; else echo "No such file or directory"; fi; exit 1 )`
    const read = this.run(script).then((output) =>
      output
        .toString()
        .split('\n')
        .map(parseStats)
        .filter((entry) => entry !== undefined),
    )
    this.settle(read, callback)
  }
  // As with SFTP, relative paths start in the home folder.
  realpath: HostFiles['realpath'] = (path, callback) =>
    this.settle(
      this.run(`readlink -f -- ${q(path)}`).then((output) => output.toString().replace(/\n$/, '')),
      callback,
    )
  mkdir: HostFiles['mkdir'] = (path, callback) => this.simple(`mkdir -- ${q(path)}`, callback)
  rmdir: HostFiles['rmdir'] = (path, callback) => this.simple(`rmdir -- ${q(path)}`, callback)
  unlink: HostFiles['unlink'] = (path, callback) => this.simple(`rm -- ${q(path)}`, callback)
  rename: HostFiles['rename'] = (from, to, callback) => this.simple(`mv -- ${q(from)} ${q(to)}`, callback)
  chmod: HostFiles['chmod'] = (path, mode, callback) =>
    this.simple(`chmod -- ${mode.toString(8)} ${q(path)}`, callback)
  private simple(script: string, callback: (error?: Error | null) => void): void {
    this.settle(this.run(script), callback)
  }
  readFile: HostFiles['readFile'] = (path, callback) => this.settle(this.data(`cat -- ${q(path)}`), callback)
  writeFile: HostFiles['writeFile'] = (path, data, { mode, flag }, callback) => {
    const umask = mode === undefined ? '' : `umask ${(0o777 & ~mode).toString(8)}; `
    const exclusive = flag === 'wx' ? 'set -C; ' : '' // refuses to replace a file
    this.settle(
      this.data(`${umask}${exclusive}cat > ${q(path)}`, data),
      callback as (error: Error | null) => void,
    )
  }
  fastPut: HostFiles['fastPut'] = (local, path, { step }, callback) =>
    this.settle(this.put(local, path, step), callback)
  fastGet: HostFiles['fastGet'] = (path, local, { step }, callback) =>
    this.settle(this.get(path, local, step), callback)

  on(_event: 'close', listener: () => void): void {
    this.closeListeners.push(listener)
  }

  end(): void {
    for (const child of this.children) child.kill()
  }
}
