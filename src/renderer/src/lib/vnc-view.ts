import RFB from '@novnc/novnc'
import { call, send } from './api'
import type { DesktopView } from './desktop'

/** Looks like a WebSocket to the viewer, but leads to the main process. */
class Channel {
  binaryType = 'arraybuffer'
  protocol = ''
  readyState = 'open'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
  onclose: ((event: { code?: number }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(private readonly sessionId: string) {}

  send(data: Uint8Array): void {
    // The viewer reuses its buffer.
    send('desktop:write', this.sessionId, new Uint8Array(data))
  }

  receive(data: Uint8Array): void {
    this.onmessage?.({ data: new Uint8Array(data).buffer })
  }

  close(): void {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    queueMicrotask(() => this.onclose?.({})) // never at once, as with a WebSocket
  }
}

/** Keys that stay pressed on the server if they are released while another tab has the focus. */
const MODIFIERS: [number, string][] = [
  [0xffe1, 'ShiftLeft'],
  [0xffe2, 'ShiftRight'],
  [0xffe3, 'ControlLeft'],
  [0xffe4, 'ControlRight'],
  [0xffe9, 'AltLeft'],
  [0xffea, 'AltRight'],
  [0xffeb, 'MetaLeft'],
  [0xffec, 'MetaRight'],
]

export interface VncView extends DesktopView {
  receive(data: Uint8Array): void
  /** Offers a text of this computer to the server. */
  offerClipboard(text: string): void
}

/** The main process has signed in already, so the viewer never asks for a password. */
export function createVncView(
  host: HTMLElement,
  sessionId: string,
  on: { clipboard(text: string): void; ready(): void },
): VncView {
  const channel = new Channel(sessionId)
  const rfb = new RFB(host, channel as unknown as WebSocket)
  rfb.scaleViewport = true
  rfb.background = 'transparent'
  rfb.addEventListener('clipboard', (event) => on.clipboard(event.detail.text))
  rfb.addEventListener('connect', on.ready)
  // The viewer gave up, for example because of invalid data. Do not leave a frozen picture.
  let disposed = false
  rfb.addEventListener('disconnect', () => {
    if (!disposed) void call('session:close', sessionId)
  })
  const release = () => {
    for (const [keysym, code] of MODIFIERS) rfb.sendKey(keysym, code, false)
  }
  host.addEventListener('focusout', release)

  return {
    receive: (data) => channel.receive(data),
    focus: () => rfb.focus(),
    offerClipboard: (text) => rfb.clipboardPasteFrom(text),
    sendCtrlAltDel: () => rfb.sendCtrlAltDel(),
    dispose() {
      disposed = true
      host.removeEventListener('focusout', release)
      rfb.disconnect()
    },
  }
}
