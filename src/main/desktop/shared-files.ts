import { type FileHandle, mkdir, open, readdir, stat, utimes } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { AppError } from '../errors'
import { safeLocalName } from '../ssh/transfers'
import { type ContentsRequest, type FileEntry, FileFlags } from './rdp-protocol'

/** A server gets the list of all files at once, so it must not become endless. */
const MAX_ENTRIES = 5000
/** The protocol has no room for longer paths. */
const MAX_PATH = 259
/** More than any server asks for at once. */
const MAX_REQUEST = 64 * 1024 * 1024
const CHUNK = 256 * 1024
/** Parts that are requested at the same time, so that slow answers matter less. */
const PARALLEL = 4
const ANSWER_TIMEOUT = 60_000

export interface SharedFile extends FileEntry {
  /** Where the file is on this computer. */
  source: string
}

/** Lists copied files, and everything in copied folders, as Windows expects it. */
export async function listFiles(paths: string[]): Promise<SharedFile[]> {
  const files: SharedFile[] = []
  const walk = async (source: string, folder: string | undefined): Promise<void> => {
    const info = await stat(source)
    if (!info.isDirectory() && !info.isFile()) return
    const name = safeLocalName(basename(source), 'win32')
    const path = folder === undefined ? name : `${folder}\\${name}`
    if (path.length > MAX_PATH) throw new AppError('EFAIL', `The path is too long: ${path}`)
    if (files.length >= MAX_ENTRIES) throw new AppError('ETOOBIG', `More than ${MAX_ENTRIES} files`)
    const isDirectory = info.isDirectory()
    const size = isDirectory ? 0 : info.size
    files.push({ source, name, path: folder, size, lastModified: Math.floor(info.mtimeMs), isDirectory })
    if (!isDirectory) return
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const child = join(source, entry.name)
      // Links to folders could lead anywhere, even into a loop.
      if (entry.isSymbolicLink() && !(await stat(child).catch(() => null))?.isFile()) continue
      await walk(child, path)
    }
  }
  for (const path of paths) await walk(path, undefined)
  return files
}

/** Gives the server the content of the files that the user copied, and of no others. */
export class FileSource {
  private files: SharedFile[] = []
  /** The server is still reading these, although the user copied something else meanwhile. */
  private readonly locked = new Map<number, SharedFile[]>()

  offer(files: SharedFile[]): void {
    this.files = files
  }

  lock(id: number): void {
    this.locked.set(id, this.files)
  }

  unlock(id: number): void {
    this.locked.delete(id)
  }

  /** Returns nothing if the content is not available. */
  async read({ index, flags, position, size, dataId }: ContentsRequest): Promise<Uint8Array | undefined> {
    const files = (dataId !== undefined && this.locked.get(dataId)) || this.files
    const file = files[index]
    if (!file || file.isDirectory) return undefined
    let handle: FileHandle | undefined
    try {
      handle = await open(file.source)
      const total = (await handle.stat()).size
      if (flags & FileFlags.size) {
        const answer = Buffer.alloc(8)
        answer.writeBigUInt64LE(BigInt(total))
        return answer
      }
      if (size > MAX_REQUEST) return undefined
      const data = Buffer.alloc(Math.max(0, Math.min(size, total - position)))
      let length = 0
      while (length < data.length) {
        const { bytesRead } = await handle.read(data, length, data.length - length, position + length)
        if (!bytesRead) break
        length += bytesRead
      }
      return data.subarray(0, length)
    } catch {
      return undefined // deleted meanwhile, or not readable
    } finally {
      await handle?.close()
    }
  }
}

interface Target {
  index: number
  entry: FileEntry
  path: string
  size: number
  /** Bytes that are still missing */
  missing: number
  handle?: Promise<FileHandle>
}

/** Different for all downloads, because the answers are only told apart by it. */
let nextStream = 1

/** Fetches files that were copied on the server. */
export class FileDownload {
  bytes = 0
  total: number
  private error?: Error
  private readonly waiting = new Map<
    number,
    { resolve(data: Uint8Array): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >()

  constructor(
    private readonly files: FileEntry[],
    /** Keeps the files available on the server if something else is copied there. */
    readonly lock: number | undefined,
    private readonly request: (request: ContentsRequest) => void,
    private readonly progress: () => void,
  ) {
    this.total = files.reduce((sum, file) => sum + (file.isDirectory ? 0 : file.size), 0)
  }

  /** The answer to a request, or nothing if the server refused it. */
  receive(stream: number, data: Uint8Array | undefined): void {
    const waiting = this.waiting.get(stream)
    if (!waiting) return
    clearTimeout(waiting.timer)
    this.waiting.delete(stream)
    if (data) waiting.resolve(data)
    else waiting.reject(new Error('The server did not provide the file'))
  }

  abort(error: Error): void {
    this.error ??= error
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.waiting.clear()
  }

  private ask(index: number, flags: number, position: number, size: number): Promise<Uint8Array> {
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => {
      const stream = nextStream++
      const timer = setTimeout(() => this.abort(new Error('The server does not answer')), ANSWER_TIMEOUT)
      this.waiting.set(stream, { resolve, reject, timer })
      this.request({ stream, index, flags, position, size, dataId: this.lock })
    })
  }

  /** Loads everything into an empty folder and returns the files and folders in it. */
  async run(folder: string): Promise<string[]> {
    const created = new Set<string>()
    const targets: Target[] = []
    for (const [index, entry] of this.files.entries()) {
      // The names come from the server and must not lead out of the folder.
      const parts = [...(entry.path?.split(/[\\/]/).filter(Boolean) ?? []), entry.name]
      const names = parts.map((part) => safeLocalName(part))
      const path = join(folder, ...names)
      created.add(join(folder, names[0] as string))
      await mkdir(entry.isDirectory ? path : dirname(path), { recursive: true })
      if (!entry.isDirectory) targets.push({ index, entry, path, size: entry.size, missing: entry.size })
    }
    try {
      await Promise.all(
        targets
          .filter((target) => !target.size) // empty, or the server did not tell
          .map(async (target) => {
            const answer = Buffer.from(await this.ask(target.index, FileFlags.size, 0, 8))
            target.size = target.missing = answer.length >= 8 ? Number(answer.readBigUInt64LE()) : 0
            this.total += target.size
          }),
      )
      this.progress()
      const parts = this.parts(targets)
      await Promise.all(
        Array.from({ length: PARALLEL }, async () => {
          for (const part of parts) await this.fetch(part)
        }),
      )
    } catch (error) {
      this.abort(error as Error)
      throw this.error
    } finally {
      for (const { handle } of targets) await handle?.then((file) => file.close()).catch(() => {})
    }
    return [...created]
  }

  private *parts(targets: Target[]) {
    for (const target of targets) {
      let position = 0
      do {
        yield { target, position, size: Math.min(CHUNK, target.size - position) }
        position += CHUNK
      } while (position < target.size)
    }
  }

  private async fetch({ target, position, size }: { target: Target; position: number; size: number }) {
    target.handle ??= open(target.path, 'w')
    const file = await target.handle
    for (let done = 0; done < size; ) {
      const data = await this.ask(target.index, FileFlags.range, position + done, size - done)
      if (!data.length || data.length > size - done) throw new Error('The file has changed on the server')
      await file.write(data, 0, data.length, position + done)
      done += data.length
      target.missing -= data.length
      this.bytes += data.length
      this.progress()
    }
    if (target.missing > 0) return
    target.handle = undefined
    await file.close()
    const { lastModified } = target.entry
    if (lastModified > 0) await utimes(target.path, new Date(), new Date(lastModified)).catch(() => {})
  }
}
