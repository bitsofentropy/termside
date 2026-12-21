import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir as readLocalDir, rename, rm, stat as statLocal } from 'node:fs/promises'
import { basename, join, posix } from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { Transfer } from '../../shared/types'
import { AppError } from '../errors'
import { readdir, request, stat } from './remote-fs'
import type { Session } from './session'

interface Job {
  source: string
  target: string
  size: number
  mode: number
}

interface Plan {
  dirs: string[]
  files: Job[]
}

const UPDATE_INTERVAL = 150

/**
 * File names come from the server and must not be able to leave the target folder.
 * Characters that Windows does not allow are replaced.
 */
export function safeLocalName(name: string, platform: string = process.platform): string {
  let safe = name.replace(/[/\0]/g, '_')
  if (platform === 'win32') {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Windows forbids them in file names
    safe = safe.replace(/[\\:*?"<>|\x01-\x1f]/g, '_').replace(/[. ]+$/, '_')
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe)) safe = `_${safe}`
  }
  return safe === '' || safe === '.' || safe === '..' ? '_' : safe
}

async function planUpload(paths: string[], remoteDir: string): Promise<Plan> {
  const plan: Plan = { dirs: [], files: [] }
  const walk = async (source: string, target: string): Promise<void> => {
    const info = await statLocal(source)
    if (info.isDirectory()) {
      plan.dirs.push(target)
      for (const entry of await readLocalDir(source, { withFileTypes: true })) {
        const child = join(source, entry.name)
        // Links to folders could lead anywhere, even into a loop.
        if (entry.isSymbolicLink() && !(await statLocal(child).catch(() => null))?.isFile()) continue
        await walk(child, posix.join(target, entry.name))
      }
    } else if (info.isFile()) {
      plan.files.push({ source, target, size: info.size, mode: info.mode })
    }
  }
  for (const path of paths) await walk(path, posix.join(remoteDir, basename(path)))
  return plan
}

async function planDownload(sftp: SFTPWrapper, paths: string[], localDir: string): Promise<Plan> {
  const plan: Plan = { dirs: [], files: [] }
  const walk = async (source: string, target: string, info: Stats): Promise<void> => {
    if (info.isDirectory()) {
      plan.dirs.push(target)
      for (const { filename, attrs } of await readdir(sftp, source)) {
        const child = posix.join(source, filename)
        const isLink = attrs.isSymbolicLink()
        const childInfo = isLink ? await stat(sftp, child).catch(() => null) : attrs
        if (!childInfo || (isLink && childInfo.isDirectory())) continue
        await walk(child, join(target, safeLocalName(filename)), childInfo as Stats)
      }
    } else if (info.isFile()) {
      plan.files.push({ source, target, size: info.size, mode: info.mode })
    }
  }
  for (const path of paths) {
    await walk(path, join(localDir, safeLocalName(posix.basename(path))), await stat(sftp, path))
  }
  return plan
}

export class TransferManager {
  private readonly cancels = new Map<string, () => void>()

  constructor(
    private readonly notify: (transfer: Transfer) => void,
    private readonly confirmOverwrite: (names: string[]) => Promise<boolean>,
  ) {}

  cancel(id: string): void {
    this.cancels.get(id)?.()
  }

  upload(session: Session, sessionId: string, localPaths: string[], remoteDir: string): Promise<void> {
    return this.run(
      session,
      sessionId,
      'upload',
      localPaths.map((p) => basename(p)),
      remoteDir,
      async (t) => {
        const existing: string[] = []
        for (const path of localPaths) {
          const name = basename(path)
          if (await stat(t.sftp, posix.join(remoteDir, name)).catch(() => null)) existing.push(name)
        }
        if (existing.length && !(await this.confirmOverwrite(existing))) throw new AppError('ECANCELLED', '')

        const plan = await planUpload(localPaths, remoteDir)
        t.start(plan)
        for (const dir of plan.dirs) {
          const info = await stat(t.sftp, dir).catch(() => null)
          if (!info) await request((cb) => t.sftp.mkdir(dir, cb))
        }
        for (const file of plan.files) {
          const isNew = !(await stat(t.sftp, file.target).catch(() => null))
          t.onAbort = async (fresh) => {
            // Do not leave half a file behind, but never delete one that was there before.
            if (isNew) await request((cb) => fresh.unlink(file.target, cb))
          }
          await t.guard(request((cb) => t.sftp.fastPut(file.source, file.target, { step: t.step }, cb)))
          t.onAbort = undefined
          if (isNew && process.platform !== 'win32' && file.mode & 0o100) {
            await request((cb) => t.sftp.chmod(file.target, file.mode & 0o777, cb))
          }
          t.fileDone(file)
        }
      },
    )
  }

  /** Returns the created top-level paths. */
  async download(
    session: Session,
    sessionId: string,
    remotePaths: string[],
    localDir: string,
  ): Promise<string[]> {
    const names = remotePaths.map((p) => posix.basename(p))
    const targets = names.map((name) => join(localDir, safeLocalName(name)))
    await this.run(session, sessionId, 'download', names, undefined, async (t) => {
      const existing: string[] = []
      for (const target of targets) {
        if (await lstat(target).catch(() => null)) existing.push(basename(target))
      }
      if (existing.length && !(await this.confirmOverwrite(existing))) throw new AppError('ECANCELLED', '')

      const plan = await planDownload(t.sftp, remotePaths, localDir)
      t.start(plan)
      for (const dir of plan.dirs) await mkdir(dir, { recursive: true })
      for (const file of plan.files) {
        const part = `${file.target}.part`
        t.onAbort = () => rm(part, { force: true })
        await t.guard(request((cb) => t.sftp.fastGet(file.source, part, { step: t.step }, cb)))
        await rename(part, file.target)
        t.onAbort = undefined
        if (process.platform !== 'win32' && file.mode & 0o100) await chmod(file.target, file.mode & 0o777)
        t.fileDone(file)
      }
    })
    return targets
  }

  private async run(
    session: Session,
    sessionId: string,
    direction: Transfer['direction'],
    names: string[],
    remoteDir: string | undefined,
    work: (task: Task) => Promise<void>,
  ): Promise<void> {
    const label = names.length === 1 ? (names[0] ?? '') : `${names[0]} +${names.length - 1}`
    const state: Transfer = {
      id: randomUUID(),
      sessionId,
      direction,
      label,
      bytes: 0,
      total: 0,
      state: 'running',
      remoteDir,
    }
    // Every transfer uses its own channel, so browsing stays responsive.
    const sftp = await session.openSftp()
    const task = new Task(sftp, () => this.notify({ ...state, bytes: task.bytes, total: task.total }))
    this.cancels.set(state.id, () => task.abort(new AppError('ECANCELLED', 'Cancelled')))
    sftp.on('close', () => task.abort(new AppError('EFAIL', 'The connection was closed')))

    try {
      await work(task)
      state.state = 'done'
    } catch (error) {
      const cancelled = error instanceof AppError && error.code === 'ECANCELLED'
      state.state = cancelled ? 'cancelled' : 'failed'
      state.error = cancelled ? undefined : (error as Error).message
      sftp.end()
      const cleanup = task.onAbort
      if (cleanup)
        await session
          .sftp()
          .then(cleanup)
          .catch(() => {})
      throw error
    } finally {
      this.cancels.delete(state.id)
      sftp.end()
      // Nothing to show if the user declined to overwrite before anything started.
      if (task.started || state.state === 'failed') task.report()
    }
  }
}

class Task {
  total = 0
  started = false
  /** Removes the incomplete file. Gets a working channel because its own one is closed. */
  onAbort?: (sftp: SFTPWrapper) => Promise<unknown>
  private finished = 0
  private current = 0
  private lastReport = 0
  private rejectAbort: (error: Error) => void = () => {}
  private readonly aborted: Promise<never>

  constructor(
    readonly sftp: SFTPWrapper,
    readonly report: () => void,
  ) {
    this.aborted = new Promise((_resolve, reject) => {
      this.rejectAbort = reject
    })
    this.aborted.catch(() => {})
  }

  get bytes(): number {
    return this.finished + this.current
  }

  start(plan: Plan): void {
    this.started = true
    this.total = plan.files.reduce((sum, f) => sum + f.size, 0)
    this.report()
  }

  step = (transferred: number): void => {
    this.current = transferred
    if (Date.now() - this.lastReport < UPDATE_INTERVAL) return
    this.lastReport = Date.now()
    this.report()
  }

  fileDone(file: Job): void {
    this.finished += file.size
    this.current = 0
  }

  abort(error: Error): void {
    this.rejectAbort(error)
  }

  guard<T>(work: Promise<T>): Promise<T> {
    work.catch(() => {}) // may also fail after the race is over
    return Promise.race([work, this.aborted])
  }
}
