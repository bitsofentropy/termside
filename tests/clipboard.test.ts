import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ClipboardContent } from '../src/main/desktop/clipboard-sync'
import { RdpClipboard } from '../src/main/desktop/rdp-clipboard'
import type { FileEntry, ToWorker } from '../src/main/desktop/rdp-protocol'
import { FileSource, listFiles } from '../src/main/desktop/shared-files'
import { correctXrdp } from '../src/main/desktop/xrdp'
import type { RemoteFiles, Transfer } from '../src/shared/types'

const root = mkdtempSync(join(tmpdir(), 'termside-clipboard-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 5000 })
const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(root, 'test-'))
})

/** A session whose server provides `contents`, and answers with at most `limit` bytes at once. */
function setup({ contents = [] as Buffer[], limit = Number.POSITIVE_INFINITY, refuse = false } = {}) {
  let system: ClipboardContent = {}
  const sent: ToWorker[] = []
  const notices: RemoteFiles[] = []
  const transfers: Omit<Transfer, 'sessionId'>[] = []
  const held: (() => void)[] = []
  const state = { hold: false }
  const session = new RdpClipboard(
    (message) => {
      sent.push(message)
      if (message.type !== 'requestContents') return
      const { stream, index, flags, position, size } = message.request
      const content = contents[index] ?? Buffer.alloc(0)
      const length = Buffer.alloc(8)
      length.writeBigUInt64LE(BigInt(content.length))
      const data =
        flags === 1 ? length : content.subarray(position, Math.min(position + size, position + limit))
      const answer = () => session.receive({ type: 'contents', stream, data: refuse ? undefined : data })
      if (state.hold) held.push(answer)
      else setImmediate(answer)
    },
    {
      clipboard: {
        read: async () => system,
        write: async (content) => {
          system = content
        },
      },
      createFolder: () => mkdtempSync(join(dir, 'download-')),
      transfer: (transfer) => transfers.push(transfer),
      files: (files) => notices.push(files),
    },
  )
  return {
    session,
    sent,
    notices,
    transfers,
    state,
    release: () => held.splice(0).forEach((answer) => void answer()),
    offers: () => sent.filter((message) => message.type === 'offer' || message.type === 'offerFiles'),
    system: () => system,
    copy: (content: ClipboardContent) => {
      system = content
    },
  }
}

const entry = (name: string, size: number, patch: Partial<FileEntry> = {}): FileEntry => ({
  name,
  size,
  lastModified: 0,
  ...patch,
})

describe('sharing the clipboard with a remote desktop', () => {
  test('offers texts and pictures once, and only with the focus', async () => {
    const { session, copy, offers } = setup()
    const image = new Uint8Array([1, 2, 3])
    copy({ text: 'secret' })
    await pause()
    expect(offers()).toEqual([])
    copy({ text: 'table', image })
    session.setFocus(true)
    await until(() => offers().length)
    session.setFocus(false)
    session.setFocus(true)
    await pause()
    expect(offers()).toEqual([{ type: 'offer', text: 'table', image }])
  })

  test('takes over what is copied on the server, and does not send it back', async () => {
    const { session, system, offers } = setup()
    session.setFocus(true)
    session.receive({ type: 'copied', text: 'there' })
    await until(() => system().text === 'there')
    session.setFocus(false)
    session.setFocus(true)
    await pause()
    expect(offers()).toEqual([])
  })

  test('a server in the background cannot replace the clipboard', async () => {
    const { session, system, copy } = setup()
    copy({ text: 'mine' })
    session.receive({ type: 'copied', text: 'theirs' })
    await pause()
    expect(system().text).toBe('mine')

    session.setFocus(true)
    await pause()
    session.setFocus(false)
    session.receive({ type: 'copied', text: 'copied just before' })
    await until(() => system().text === 'copied just before')
    copy({ text: 'mine again' })
    session.receive({ type: 'copied', text: 'too late' })
    await pause()
    expect(system().text).toBe('mine again')
  })

  test('downloads small files at once', async () => {
    const big = Buffer.from(Array.from({ length: 700_000 }, (_, i) => i % 251))
    const { session, system, transfers, sent } = setup({
      contents: [Buffer.from('a'), Buffer.alloc(0), big, Buffer.from('size unknown'), Buffer.alloc(0)],
      limit: 100_000,
    })
    session.setFocus(true)
    session.receive({
      type: 'copiedFiles',
      lock: 7,
      files: [
        entry('a.txt', 1, { lastModified: 1_600_000_000_000 }),
        entry('folder', 0, { isDirectory: true }),
        entry('big.bin', big.length, { path: 'folder' }),
        entry('b.txt', 0, { path: 'folder\\deep' }),
        entry('empty.txt', 0),
      ],
    })
    await until(() => system().files)
    const files = system().files ?? []
    expect(
      files.map((file) => file.slice(file.lastIndexOf(process.platform === 'win32' ? '\\' : '/') + 1)),
    ).toEqual(['a.txt', 'folder', 'empty.txt'])
    const [a, folder, empty] = files as [string, string, string]
    expect(readFileSync(a, 'utf8')).toBe('a')
    expect(readFileSync(join(folder, 'big.bin')).equals(big)).toBe(true)
    expect(readFileSync(join(folder, 'deep', 'b.txt'), 'utf8')).toBe('size unknown')
    expect(readFileSync(empty, 'utf8')).toBe('')
    const total = 1 + big.length + 'size unknown'.length
    expect(transfers.at(-1)).toMatchObject({ state: 'done', label: 'a.txt +2', bytes: total, total })
    const requests = sent.flatMap((message) => (message.type === 'requestContents' ? [message.request] : []))
    expect(requests.every((request) => request.dataId === 7)).toBe(true)
  })

  test('file names of the server cannot leave the folder', async () => {
    const { session, system } = setup({ contents: [Buffer.from('x'), Buffer.from('y')] })
    session.setFocus(true)
    session.receive({
      type: 'copiedFiles',
      files: [entry('../../evil', 1), entry('evil', 1, { path: '..\\..\\..' })],
    })
    await until(() => system().files)
    expect(system().files?.every((file) => file.startsWith(join(dir, 'download-')))).toBe(true)
    expect(existsSync(join(dir, 'evil'))).toBe(false)
    expect(existsSync(join(root, 'evil'))).toBe(false)
  })

  test('asks before it downloads large files', async () => {
    const size = 60 * 1024 * 1024
    const { session, system, notices, sent } = setup({ contents: [Buffer.alloc(size, 1)] })
    session.setFocus(true)
    session.receive({ type: 'copiedFiles', files: [entry('large.iso', size)] })
    await until(() => notices.length)
    expect(notices).toEqual([{ state: 'offered', label: 'large.iso', size }])
    expect(sent).toEqual([])
    session.setFocus(false) // by the click on the button
    await session.fetchFiles()
    expect(system().files).toHaveLength(1)
    expect(notices.at(-1)).toMatchObject({ state: 'ready', label: 'large.iso' })
  })

  test('files that arrive late do not replace what was copied meanwhile', async () => {
    const { session, system, copy, state, release, transfers } = setup({ contents: [Buffer.from('x')] })
    state.hold = true
    session.setFocus(true)
    session.receive({ type: 'copiedFiles', files: [entry('x', 1)] })
    await until(() => transfers.length)
    await pause()
    copy({ text: 'newer' })
    release()
    await until(() => transfers.at(-1)?.state === 'done')
    await pause()
    expect(system()).toEqual({ text: 'newer' })
  })

  test('stops when something else is copied on the server, or when the user cancels', async () => {
    const { session, system, state, transfers, notices } = setup({ contents: [Buffer.from('x')] })
    state.hold = true
    session.setFocus(true)
    session.receive({ type: 'copiedFiles', files: [entry('x', 1)] })
    await until(() => transfers.length)
    session.receive({ type: 'copied', text: 'next' })
    await until(() => transfers.at(-1)?.state === 'cancelled' && system().text === 'next')

    session.receive({ type: 'copiedFiles', files: [entry('y', 1)] })
    await until(() => transfers.at(-1)?.label === 'y')
    session.cancel(transfers.at(-1)?.id as string)
    await until(() => transfers.at(-1)?.state === 'cancelled')
    expect(notices).toEqual([])
  })

  test('reports files that the server refuses, and removes what is incomplete', async () => {
    const { session, notices, system } = setup({ refuse: true })
    session.setFocus(true)
    session.receive({ type: 'copiedFiles', files: [entry('x', 5)] })
    await until(() => notices.length)
    expect(notices[0]).toMatchObject({ state: 'failed', label: 'x' })
    expect(system()).toEqual({})
  })

  test('offers copied files and folders without their location', async () => {
    const { session, copy, offers, sent, notices } = setup()
    mkdirSync(join(dir, 'docs', 'deep'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'deep', 'ä.txt'), 'hello')
    writeFileSync(join(dir, 'one.txt'), '1')
    copy({ files: [join(dir, 'docs'), join(dir, 'one.txt')] })
    session.setFocus(true)
    await until(() => offers().length)
    expect(offers()).toEqual([
      {
        type: 'offerFiles',
        files: [
          expect.objectContaining({ name: 'docs', path: undefined, size: 0, isDirectory: true }),
          expect.objectContaining({ name: 'deep', path: 'docs', isDirectory: true }),
          expect.objectContaining({ name: 'ä.txt', path: 'docs\\deep', size: 5, isDirectory: false }),
          expect.objectContaining({ name: 'one.txt', path: undefined, size: 1 }),
        ],
      },
    ])
    expect(JSON.stringify(sent)).not.toContain('termside-clipboard-')

    session.receive({
      type: 'contentsRequest',
      request: { stream: 3, index: 2, flags: 2, position: 1, size: 100 },
    })
    await until(() => sent.at(-1)?.type === 'contents')
    expect(sent.at(-1)).toMatchObject({ stream: 3, data: Buffer.from('ello') })

    // The same file with a new content is offered again.
    writeFileSync(join(dir, 'one.txt'), 'changed')
    session.setFocus(false)
    session.setFocus(true)
    await until(() => offers().length === 2)

    copy({ files: [join(dir, 'missing')] })
    session.setFocus(false)
    session.setFocus(true)
    await until(() => notices.length)
    expect(notices[0]?.state).toBe('failed')
  })
})

describe('providing files', () => {
  test('gives access to the offered files only', async () => {
    writeFileSync(join(dir, 'a'), 'first')
    writeFileSync(join(dir, 'b'), 'second')
    const source = new FileSource()
    const request = { stream: 1, index: 0, flags: 2, position: 0, size: 100 }
    expect(await source.read(request)).toBeUndefined()
    source.offer(await listFiles([join(dir, 'a')]))
    source.lock(4)
    source.offer(await listFiles([join(dir, 'b')]))
    expect(String(await source.read(request))).toBe('second')
    expect(String(await source.read({ ...request, dataId: 4 }))).toBe('first')
    source.unlock(4)
    expect(await source.read({ ...request, index: 1 })).toBeUndefined()
    expect(await source.read({ ...request, size: 2 ** 32 - 1 })).toBeUndefined()
    expect(await source.read({ ...request, position: 50 })).toHaveLength(0)
    const size = Buffer.from((await source.read({ ...request, flags: 1, size: 8 })) ?? [])
    expect(size.readBigUInt64LE()).toBe(6n)
  })

  test.skipIf(process.platform === 'win32')(
    'avoids links to folders and names that Windows forbids',
    async () => {
      mkdirSync(join(dir, 'x'))
      writeFileSync(join(dir, 'x', 'a:b?'), '')
      symlinkSync(dir, join(dir, 'x', 'loop'))
      expect((await listFiles([join(dir, 'x')])).map((file) => file.name)).toEqual(['x', 'a_b_'])
    },
  )

  test('refuses paths that are too long', async () => {
    const long = join(dir, 'a'.repeat(140), 'b'.repeat(140))
    mkdirSync(long, { recursive: true })
    await expect(listFiles([join(dir, 'a'.repeat(140))])).rejects.toThrow('too long')
  })
})

describe('corrections for xrdp', () => {
  const words = (...values: number[]) => {
    const data = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => void data.writeUInt32LE(value, i * 4))
    return data
  }
  const noise = Buffer.from('noise')

  test('removes the lock of requests for files', () => {
    const request = (flags: number, asked: number, lock: number, length = 28) =>
      Buffer.concat([noise, words(40, 3, 8, length, 9, 1, flags, 0, 0, asked, lock, 0), noise])
    expect(correctXrdp(request(2, 512, 0))).toEqual(request(2, 512, 0, 24))
    expect(correctXrdp(request(1, 0, 0))).toEqual(request(1, 8, 0, 24))
    expect(correctXrdp(request(2, 512, 5))).toEqual(request(2, 512, 5))
    // Windows sends 36 bytes, and its locks are real.
    const windows = Buffer.concat([words(36, 3, 8, 28, 9, 1, 2, 0, 0, 512, 0), noise])
    expect(correctXrdp(Buffer.from(windows))).toEqual(windows)
  })

  test('removes a format for pictures that it does not provide', () => {
    const list = (last: number) =>
      Buffer.concat([
        noise,
        words(2, 44, 0xc004),
        Buffer.from('Native\0', 'utf16le'),
        Buffer.from([3, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, last, 0, 0, 0, 0, 0]),
      ])
    expect(correctXrdp(list(17))).toEqual(list(2))
    const cut = list(17).subarray(0, -4)
    expect(correctXrdp(Buffer.from(cut))).toEqual(cut)
  })
})
