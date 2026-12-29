/**
 * Runs the RDP client, which is WebAssembly made for browsers, in a thread of the main process. So
 * passwords never reach the renderer, and drawing never blocks the app.
 *
 * The client gets just enough of a browser to work: a WebSocket that leads to the main process, and a
 * canvas that sends what is drawn to the renderer. Node.js can run this file directly, for the tests.
 */
import { parentPort } from 'node:worker_threads'
import type { FromWorker, ToWorker } from './rdp-protocol'

const send = (message: FromWorker, transfer: ArrayBuffer[] = []) => parentPort?.postMessage(message, transfer)

// --- RDCleanPath: the client leaves TLS to a gateway, which is the main process here --------------

/** Encodes a value of ASN.1. */
function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(parts)
  const size: number[] = []
  for (let rest = body.length; rest > 0; rest >>= 8) size.unshift(rest & 0xff)
  return Buffer.concat([
    Buffer.from(body.length < 128 ? [tag, body.length] : [tag, 0x80 | size.length, ...size]),
    body,
  ])
}

/** The parts of an ASN.1 sequence by their tag. */
function parseDer(data: Uint8Array): Map<number, Uint8Array> {
  const parts = new Map<number, Uint8Array>()
  for (let at = 0; at + 1 < data.length; ) {
    const tag = data[at++] as number
    let length = data[at++] as number
    if (length & 0x80) {
      let count = length & 0x7f
      for (length = 0; count > 0; count--) length = length * 256 + (data[at++] ?? 0)
    }
    parts.set(tag, data.subarray(at, at + length))
    at += length
  }
  return parts
}

const SEQUENCE = 0x30
const OCTETS = 0x04
const field = (index: number) => 0xa0 + index

/** Takes the first message for the server out of the request. */
function readRequest(data: Uint8Array): Uint8Array {
  const fields = parseDer(parseDer(data).get(SEQUENCE) ?? new Uint8Array())
  return parseDer(fields.get(field(6)) ?? new Uint8Array()).get(OCTETS) ?? new Uint8Array()
}

function buildResponse(host: string, response: Uint8Array, certificates: Uint8Array[]): Uint8Array {
  return der(
    SEQUENCE,
    der(field(0), der(0x02, Buffer.from([0x0d, 0x3e]))), // version 3390
    der(field(6), der(OCTETS, response)),
    der(field(7), der(SEQUENCE, ...certificates.map((certificate) => der(OCTETS, certificate)))),
    der(field(9), der(0x0c, Buffer.from(host))),
  )
}

// --- The parts of a browser that the client needs ---------------------------------------------------

let host = ''
let socket: Socket | undefined

class Socket extends EventTarget {
  binaryType = 'arraybuffer'
  protocol = ''
  readyState = 0
  private secured = false

  constructor() {
    super()
    socket = this
    queueMicrotask(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }

  send({ bytes }: Message): void {
    if (this.secured) send({ type: 'data', data: bytes }, [bytes.buffer])
    else {
      this.secured = true
      send({ type: 'secure', request: readRequest(bytes) })
    }
  }

  receive(data: Uint8Array): void {
    // The client expects a buffer that contains nothing else.
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(data).buffer }))
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(new CloseEventShim('close', { code: 1000, reason: '', wasClean: true }))
  }
}

/** The client wraps what it sends into a Blob, but the content of a real one cannot be read at once. */
class Message {
  readonly bytes: Uint8Array<ArrayBuffer>
  constructor(parts: Uint8Array[]) {
    this.bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let at = 0
    for (const part of parts) {
      this.bytes.set(part, at)
      at += part.length
    }
  }
}

class CloseEventShim extends Event {
  readonly code: number
  readonly reason: string
  readonly wasClean: boolean
  constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
    super(type)
    this.code = init.code ?? 1000
    this.reason = init.reason ?? ''
    this.wasClean = init.wasClean ?? true
  }
}

class Image {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data
    this.width = width
    this.height = height
  }
}

/**
 * Collects what the client draws. Only the area that changed since the last frame is sent, and only
 * when the renderer is ready for it. So a slow window skips frames instead of falling behind.
 */
class Screen {
  private size = { width: 0, height: 0 }
  private pixels = new Uint8Array()
  private dirty?: { left: number; top: number; right: number; bottom: number }
  private waiting = false
  private scheduled = false

  get width(): number {
    return this.size.width
  }
  set width(width: number) {
    this.setSize(width, this.size.height)
  }
  get height(): number {
    return this.size.height
  }
  set height(height: number) {
    this.setSize(this.size.width, height)
  }

  private setSize(width: number, height: number): void {
    this.size = { width, height }
    this.pixels = new Uint8Array(width * height * 4)
    this.dirty = undefined
  }

  getContext(): Context {
    return new Context(this)
  }

  draw(image: Image, x: number, y: number): void {
    const { width, height } = this.size
    const left = Math.max(0, x)
    const top = Math.max(0, y)
    const right = Math.min(width, x + image.width)
    const bottom = Math.min(height, y + image.height)
    if (left >= right || top >= bottom) return
    for (let row = top; row < bottom; row++) {
      const from = ((row - y) * image.width + left - x) * 4
      this.pixels.set(image.data.subarray(from, from + (right - left) * 4), (row * width + left) * 4)
    }
    const d = this.dirty
    this.dirty = d
      ? {
          left: Math.min(d.left, left),
          top: Math.min(d.top, top),
          right: Math.max(d.right, right),
          bottom: Math.max(d.bottom, bottom),
        }
      : { left, top, right, bottom }
    this.schedule()
  }

  drawn(): void {
    this.waiting = false
    this.schedule()
  }

  private schedule(): void {
    if (this.waiting || this.scheduled || !this.dirty) return
    this.scheduled = true
    // The client draws many small areas in a row, which belong into one frame.
    setImmediate(() => {
      this.scheduled = false
      this.flush()
    })
  }

  private flush(): void {
    if (!this.dirty) return
    const { left, top, right, bottom } = this.dirty
    this.dirty = undefined
    this.waiting = true
    const width = right - left
    const data = new Uint8Array(width * (bottom - top) * 4)
    for (let row = top; row < bottom; row++) {
      const from = (row * this.size.width + left) * 4
      data.set(this.pixels.subarray(from, from + width * 4), (row - top) * width * 4)
    }
    const frame = { screen: this.size, x: left, y: top, width, height: bottom - top, data }
    send({ type: 'frame', frame }, [data.buffer])
  }
}

class Context {
  private readonly screen: Screen
  constructor(screen: Screen) {
    this.screen = screen
  }
  putImageData(image: Image, x: number, y: number): void {
    this.screen.draw(image, x, y)
  }
}

Object.assign(globalThis, {
  WebSocket: Socket,
  Blob: Message,
  CloseEvent: CloseEventShim,
  ImageData: Image,
  CanvasRenderingContext2D: Context,
})

// --- The client -------------------------------------------------------------------------------------

const TEXT = 'text/plain'
const IMAGE = 'image/png'
/** The kinds of errors that mean that the user name or the password is wrong. */
const DENIED = [1, 2]

const rdp = await import('@devolutions/iron-remote-desktop-rdp')
await rdp.init('error')
const { Backend } = rdp
const screen = new Screen()
let session: Awaited<ReturnType<InstanceType<typeof Backend.SessionBuilder>['connect']>> | undefined
/** What was copied last on this computer. */
let offered: Extract<ToWorker, { type: 'offer' | 'offerFiles' }> | undefined
let size = { width: 0, height: 0, scale: 1 }

function describe(error: unknown): FromWorker {
  const { kind, backtrace } = error as { kind?: () => number; backtrace?: () => string }
  if (!kind || !backtrace) return { type: 'closed', error: String(error) }
  // The first line says what happened, the others where.
  const text = backtrace.call(error).split('\n')[0]?.trim() || 'The connection failed'
  return { type: 'closed', error: text, denied: DENIED.includes(kind.call(error)) }
}

type Extension = Parameters<NonNullable<typeof session>['invokeExtension']>[0]

function invoke(extension: Extension): void {
  try {
    session?.invokeExtension(extension)
  } catch {
    // The session is ending, or the server does not share files.
  }
}

function sendClipboard(): void {
  if (offered?.type === 'offerFiles') {
    invoke(rdp.initiateFileCopy(offered.files))
    return
  }
  const data = new Backend.ClipboardData()
  if (offered?.text) data.addText(TEXT, offered.text)
  if (offered?.image) data.addBinary(IMAGE, offered.image)
  void session?.onClipboardPaste(data).catch(() => {}) // the session is ending
}

function receiveClipboard(data: InstanceType<typeof Backend.ClipboardData>): void {
  const items = new Map(data.items().map((item) => [item.mimeType(), item.value()]))
  const text = items.get(TEXT)
  const image = items.get(IMAGE)
  if (!text && !image) return
  send({
    type: 'copied',
    text: text ? String(text) : undefined,
    image: image instanceof Uint8Array ? new Uint8Array(image) : undefined,
  })
}

async function start(message: Extract<ToWorker, { type: 'start' }>): Promise<void> {
  host = message.host
  size = message.size
  const builder = new Backend.SessionBuilder()
    .destination(host)
    .proxyAddress('ws://localhost/')
    .authToken('-')
    .desktopSize(new Backend.DesktopSize(size.width, size.height))
    .renderCanvas(screen as unknown as HTMLCanvasElement)
    .setCursorStyleCallbackContext(null)
    .setCursorStyleCallback((style: string, url?: string, x?: number, y?: number) => {
      const cursor = style === 'url' ? `url(${url}) ${x ?? 0} ${y ?? 0}, default` : style
      send({ type: 'cursor', cursor })
    })
    .canvasResizedCallback(() => {})
    .remoteClipboardChangedCallback(receiveClipboard)
    .forceClipboardUpdateCallback(sendClipboard)
    .extension(rdp.filesAvailableCallback((files, lock) => send({ type: 'copiedFiles', files, lock })))
    .extension(rdp.lockCallback((id) => send({ type: 'lock', id })))
    .extension(rdp.unlockCallback((id) => send({ type: 'unlock', id })))
    .extension(rdp.locksExpiredCallback((ids) => send({ type: 'locksExpired', ids: [...ids] })))
    .extension(
      rdp.fileContentsRequestCallback(({ streamId: stream, index, flags, position, size, dataId }) =>
        send({ type: 'contentsRequest', request: { stream, index, flags, position, size, dataId } }),
      ),
    )
    .extension(
      rdp.fileContentsResponseCallback(({ streamId: stream, isError, data }) =>
        send({ type: 'contents', stream, data: isError ? undefined : new Uint8Array(data) }),
      ),
    )
    .extension(rdp.credentialsCallback(() => message.credentials))
    .extension(rdp.displayControl(true))
    .extension(rdp.colorDepth(32))
    .extension(rdp.clientName('Termside'))
    .extension(rdp.keyboardLayout(message.keyboardLayout))
    .extension(rdp.desktopScaleFactor(Math.round(size.scale * 100)))
  try {
    session = await builder.connect()
    const actual = session.desktopSize()
    if (screen.width !== actual.width || screen.height !== actual.height) {
      screen.width = actual.width
      screen.height = actual.height
    }
    send({ type: 'connected' })
    if (offered) sendClipboard()
    const end = await session.run()
    send({ type: 'closed', error: end.reason() })
  } catch (error) {
    send(describe(error))
  }
}

parentPort?.on('message', (message: ToWorker) => {
  switch (message.type) {
    case 'start':
      void start(message)
      break
    case 'secured':
      socket?.receive(buildResponse(host, message.response, message.certificates))
      break
    case 'data':
      socket?.receive(message.data)
      break
    case 'end':
      socket?.close()
      break
    case 'drawn':
      screen.drawn()
      break
    case 'offer':
    case 'offerFiles':
      offered = message
      sendClipboard()
      break
    case 'requestContents': {
      const { stream, index, flags, position, size, dataId } = message.request
      const request = { stream_id: stream, file_index: index, flags, position, size, clip_data_id: dataId }
      invoke(rdp.requestFileContents(request))
      break
    }
    case 'contents': {
      const { stream, data } = message
      invoke(rdp.submitFileContents({ stream_id: stream, is_error: !data, data: data ?? new Uint8Array() }))
      break
    }
    case 'resize':
      size = message.size
      session?.resize(size.width, size.height, Math.round(size.scale * 100))
      break
    case 'close':
      session?.shutdown()
      break
    case 'input': {
      if (!session) break
      const { DeviceEvent } = Backend
      const transaction = new Backend.InputTransaction()
      let any = false
      const add = (event: ReturnType<typeof DeviceEvent.mouseMove>) => {
        transaction.addEvent(event)
        any = true
      }
      for (const input of message.inputs) {
        if (input.type === 'release') session.releaseAllInputs()
        else if (input.type === 'locks') {
          session.synchronizeLockKeys(input.scroll, input.num, input.caps, false)
        } else if (input.type === 'move') add(DeviceEvent.mouseMove(input.x, input.y))
        else if (input.type === 'wheel') add(DeviceEvent.wheelRotations(input.vertical, input.amount, 0))
        else if (input.type === 'button') {
          add(
            input.down
              ? DeviceEvent.mouseButtonPressed(input.button)
              : DeviceEvent.mouseButtonReleased(input.button),
          )
        } else {
          add(input.down ? DeviceEvent.keyPressed(input.scancode) : DeviceEvent.keyReleased(input.scancode))
        }
      }
      if (any) session.applyInputs(transaction)
      break
    }
  }
})
