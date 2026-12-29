import type { Credentials } from '@devolutions/iron-remote-desktop-rdp'
import type { DesktopFrame, DesktopInput, DesktopSize } from '../../shared/types'

/** A file or a folder that was copied, see [MS-RDPECLIP] 2.2.5.2.3.1. */
export interface FileEntry {
  name: string
  /** The folder in what was copied, with backslashes. Missing at the top. */
  path?: string
  /** 0 if it is unknown. */
  size: number
  /** In milliseconds since 1970, or 0 */
  lastModified: number
  isDirectory?: boolean
}

export const FileFlags = { size: 1, range: 2 }

/** Asks the other side for the size of a file or for a part of it. */
export interface ContentsRequest {
  /** Identifies the answer. */
  stream: number
  index: number
  flags: number
  position: number
  size: number
  /** The lock that keeps the files available. */
  dataId?: number
}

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
  /** Something was copied on this computer. */
  | { type: 'offer'; text?: string; image?: Uint8Array }
  | { type: 'offerFiles'; files: FileEntry[] }
  | { type: 'requestContents'; request: ContentsRequest }
  /** The answer to a request of the server. Without data, it is refused. */
  | { type: 'contents'; stream: number; data?: Uint8Array }
  | { type: 'close' }

/** What happens to the clipboard of the server. */
export type ClipboardMessage =
  | { type: 'copied'; text?: string; image?: Uint8Array }
  | { type: 'copiedFiles'; files: FileEntry[]; lock?: number }
  /** The server wants to read the offered files, even if something else is copied here. */
  | { type: 'lock'; id: number }
  | { type: 'unlock'; id: number }
  /** The server may have forgotten the files that we wanted to read. */
  | { type: 'locksExpired'; ids: number[] }
  | { type: 'contentsRequest'; request: ContentsRequest }
  | { type: 'contents'; stream: number; data?: Uint8Array }

export type FromWorker =
  | ClipboardMessage
  /** The first message for the server, which is not encrypted yet. */
  | { type: 'secure'; request: Uint8Array }
  | { type: 'data'; data: Uint8Array }
  | { type: 'connected' }
  | { type: 'frame'; frame: DesktopFrame }
  | { type: 'cursor'; cursor: string }
  | { type: 'closed'; error?: string; denied?: boolean }
