import type { Credentials } from '@devolutions/iron-remote-desktop-rdp'
import type { DesktopFrame, DesktopInput, DesktopSize } from '../../shared/types'

/** What the main process tells the worker that runs the RDP client. */
export type ToWorker =
  | {
      type: 'start'
      host: string
      credentials: Credentials
      size: DesktopSize
      /** A Windows input locale identifier, such as 0x407 for German. */
      keyboardLayout: number
    }
  /** The connection is encrypted now. Contains the answer of the server and its certificates. */
  | { type: 'secured'; response: Uint8Array; certificates: Uint8Array[] }
  | { type: 'data'; data: Uint8Array }
  | { type: 'end' }
  | { type: 'input'; inputs: DesktopInput[] }
  | { type: 'resize'; size: DesktopSize }
  /** The last frame is on the screen, so the next one may follow. */
  | { type: 'drawn' }
  | { type: 'clipboard'; text: string }
  | { type: 'close' }

export type FromWorker =
  /** The first message for the server, which is not encrypted yet. */
  | { type: 'secure'; request: Uint8Array }
  | { type: 'data'; data: Uint8Array }
  | { type: 'connected' }
  | { type: 'frame'; frame: DesktopFrame }
  | { type: 'cursor'; cursor: string }
  | { type: 'clipboard'; text: string }
  | { type: 'closed'; error?: string; denied?: boolean }
