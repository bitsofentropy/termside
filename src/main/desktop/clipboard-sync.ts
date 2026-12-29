import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'

/** What was copied. Files stand alone, but a text can come with a picture of it, as in Office. */
export interface ClipboardContent {
  text?: string
  /** As PNG */
  image?: Uint8Array
  /** Absolute paths of files and folders on this computer */
  files?: string[]
}

/** The clipboard of this computer. */
export interface SystemClipboard {
  read(): Promise<ClipboardContent>
  write(content: ClipboardContent): Promise<void>
}

/** How long something that was copied on the server may still arrive after the user has left the desktop. */
const GRACE_TIME = 5000

/** Tells whether the content has changed, also if the same files have a new content. */
async function fingerprint({ text, image, files = [] }: ClipboardContent): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify([text, image?.length]))
  if (image) hash.update(image)
  for (const path of files) {
    const info = await stat(path).catch(() => undefined)
    hash.update(JSON.stringify([path, info?.size, info?.mtimeMs]))
  }
  return hash.digest('hex')
}

/**
 * Keeps the clipboards of this computer and of a server equal, as long as the desktop has the focus.
 * A server in the background must not read or replace what the user copies elsewhere.
 */
export class ClipboardSync {
  private focused = false
  private leftAt = Number.NEGATIVE_INFINITY
  /** What both sides know already. */
  private last?: string
  /** Reading and writing take time, and must not overtake each other. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly clipboard: SystemClipboard,
    private readonly offer: (content: ClipboardContent) => Promise<void>,
  ) {}

  private run<T>(work: () => Promise<T>): Promise<T | undefined> {
    // Other programs can lock the clipboard. The next change is another chance.
    const result = this.queue.then(work).catch(() => undefined)
    this.queue = result
    return result
  }

  setFocus(focused: boolean): void {
    if (focused === this.focused) return
    this.focused = focused
    if (!focused) {
      this.leftAt = Date.now()
      return
    }
    void this.run(async () => {
      if (!this.focused) return
      const content = await this.clipboard.read()
      const current = await fingerprint(content)
      if (current === this.last) return
      this.last = current
      if (content.text || content.image || content.files?.length) await this.offer(content)
    })
  }

  /** Whether the server may replace the clipboard now. */
  private async mayWrite(): Promise<boolean> {
    if (this.focused) return true
    if (Date.now() - this.leftAt > GRACE_TIME) return false
    return (await fingerprint(await this.clipboard.read())) === this.last
  }

  private async write(content: ClipboardContent): Promise<void> {
    await this.clipboard.write(content)
    // The system may return it in another form, for example a picture that was compressed again.
    this.last = await fingerprint(await this.clipboard.read())
  }

  /** Takes over what was copied on the server. */
  receive(content: ClipboardContent): void {
    void this.run(async () => {
      if (await this.mayWrite()) await this.write(content)
    })
  }

  /**
   * Reserves the clipboard for files that have to be downloaded first. Returns nothing if the server may
   * not write now, or else a function that writes them. It does nothing if the user copied something else
   * meanwhile. Files that the user asked for are always written.
   */
  async reserve(requested: boolean): Promise<((files: string[]) => Promise<boolean>) | undefined> {
    const before = await this.run(async () =>
      requested || (await this.mayWrite()) ? fingerprint(await this.clipboard.read()) : undefined,
    )
    if (before === undefined) return undefined
    return async (files) =>
      !!(await this.run(async () => {
        if (!requested && (await fingerprint(await this.clipboard.read())) !== before) return false
        await this.write({ files })
        return true
      }))
  }
}
