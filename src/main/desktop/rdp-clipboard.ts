import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import type { RemoteFiles, Transfer } from '../../shared/types'
import { AppError } from '../errors'
import { type ClipboardContent, ClipboardSync, type SystemClipboard } from './clipboard-sync'
import type { ClipboardMessage, FileEntry, ToWorker } from './rdp-protocol'
import { FileDownload, FileSource, listFiles } from './shared-files'

/**
 * Files up to this size are fetched as soon as they are copied, so that they can be pasted at once.
 * Larger ones wait for a click, because most files are copied to be pasted on the server itself.
 */
const AUTOMATIC = { bytes: 50 * 1024 * 1024, files: 500 }
/** The user is told when the files are here, unless it was too fast to notice. */
const NOTICE_AFTER = 1000
const UPDATE_INTERVAL = 150

export interface RdpClipboardOptions {
  clipboard: SystemClipboard
  /** Creates a folder for files that were copied on the server. It has to live as long as the app. */
  createFolder(): string
  transfer(transfer: Omit<Transfer, 'sessionId'>): void
  files(files: RemoteFiles): void
}

/** Shares texts, pictures and files with a server. */
export class RdpClipboard {
  private readonly sync: ClipboardSync
  private readonly source = new FileSource()
  /** The files that were copied last on the server. */
  private remote?: { files: FileEntry[]; lock?: number }
  private readonly downloads = new Map<string, { download: FileDownload; automatic: boolean }>()

  constructor(
    private readonly send: (message: ToWorker) => void,
    private readonly options: RdpClipboardOptions,
  ) {
    this.sync = new ClipboardSync(options.clipboard, (content) => this.offer(content))
  }

  setFocus(focused: boolean): void {
    this.sync.setFocus(focused)
  }

  private async offer({ text, image, files }: ClipboardContent): Promise<void> {
    if (!files) return this.send({ type: 'offer', text, image })
    try {
      const list = await listFiles(files)
      this.source.offer(list)
      this.send({ type: 'offerFiles', files: list.map(({ source: _, ...entry }) => entry) })
    } catch (error) {
      this.options.files({ state: 'failed', label: '', size: 0, error: (error as Error).message })
    }
  }

  receive(message: ClipboardMessage): void {
    switch (message.type) {
      case 'copied':
        this.forget()
        this.sync.receive({ text: message.text, image: message.image })
        break
      case 'copiedFiles':
        this.forget()
        this.remote = { files: message.files, lock: message.lock }
        void this.announce(this.remote)
        break
      case 'lock':
        this.source.lock(message.id)
        break
      case 'unlock':
        this.source.unlock(message.id)
        break
      case 'locksExpired':
        for (const { download } of this.downloads.values()) {
          if (download.lock !== undefined && message.ids.includes(download.lock)) {
            download.abort(new Error('The server no longer provides the files'))
          }
        }
        break
      case 'contentsRequest':
        void this.source
          .read(message.request)
          .then((data) => this.send({ type: 'contents', stream: message.request.stream, data }))
        break
      case 'contents':
        // Each download knows its own requests.
        for (const { download } of this.downloads.values()) download.receive(message.stream, message.data)
    }
  }

  /** Something else was copied on the server, so nobody waits for the previous files any more. */
  private forget(): void {
    this.remote = undefined
    for (const { download, automatic } of this.downloads.values()) {
      if (automatic) download.abort(new AppError('ECANCELLED', 'Cancelled'))
    }
  }

  private async announce(remote: NonNullable<RdpClipboard['remote']>): Promise<void> {
    const size = remote.files.reduce((sum, file) => sum + file.size, 0)
    const write = await this.sync.reserve(false)
    if (!write || this.remote !== remote || !remote.files.length) return
    if (size > AUTOMATIC.bytes || remote.files.length > AUTOMATIC.files) {
      this.options.files({ state: 'offered', label: label(remote.files), size })
    } else await this.fetch(remote, true, write).catch(() => {}) // is reported already
  }

  /** Downloads the files that were copied last, because the user asked for it. */
  async fetchFiles(): Promise<void> {
    const { remote } = this
    const write = await this.sync.reserve(true)
    if (!remote || !write) throw new AppError('ENOENT', 'The files are no longer available')
    await this.fetch(remote, false, write)
  }

  private async fetch(
    { files, lock }: NonNullable<RdpClipboard['remote']>,
    automatic: boolean,
    write: (files: string[]) => Promise<boolean>,
  ): Promise<void> {
    const id = randomUUID()
    const name = label(files)
    const started = Date.now()
    let reported = 0
    const report = (state: Transfer['state'], error?: string) => {
      reported = Date.now()
      const { bytes, total } = download
      this.options.transfer({ id, direction: 'download', label: name, bytes, total, state, error })
    }
    const download = new FileDownload(
      files,
      lock,
      (request) => this.send({ type: 'requestContents', request }),
      () => Date.now() - reported >= UPDATE_INTERVAL && report('running'),
    )
    this.downloads.set(id, { download, automatic })
    const folder = this.options.createFolder()
    try {
      const paths = await download.run(folder)
      report('done')
      const written = await write(paths)
      if (written && (!automatic || Date.now() - started > NOTICE_AFTER)) {
        this.options.files({ state: 'ready', label: name, size: download.total })
      }
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {})
      const cancelled = error instanceof AppError && error.code === 'ECANCELLED'
      const { message } = error as Error
      report(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : message)
      if (!cancelled) this.options.files({ state: 'failed', label: name, size: 0, error: message })
    } finally {
      this.downloads.delete(id)
    }
  }

  cancel(transferId: string): void {
    this.downloads.get(transferId)?.download.abort(new AppError('ECANCELLED', 'Cancelled'))
  }

  close(): void {
    this.remote = undefined
    for (const { download } of this.downloads.values()) {
      download.abort(new Error('The connection was closed'))
    }
  }
}

function label(files: FileEntry[]): string {
  const top = files.filter((file) => !file.path)
  const [first] = top.length ? top : files
  return top.length > 1 ? `${first?.name} +${top.length - 1}` : (first?.name ?? '')
}
