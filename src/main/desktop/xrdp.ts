/**
 * xrdp breaks the rules for the clipboard in ways that Windows clients tolerate, but not IronRDP. Its
 * messages always look the same, so they can be found and corrected without following the protocol.
 * Newer versions of IronRDP ignore the invalid lock themselves.
 */

/** The start of the only list of formats that it offers for pictures: "Native" and CF_METAFILEPICT. */
const PICTURE_FORMATS = Buffer.concat([
  Buffer.from([0x04, 0xc0, 0, 0]),
  Buffer.from('Native\0', 'utf16le'),
  Buffer.from([3, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0]),
])
const CF_BITMAP = 2
const CF_DIBV5 = 17

/** A request for the content of a file, with room for a lock. */
const FILE_REQUEST = Buffer.from([8, 0, 0, 0, 28, 0, 0, 0])
/** Unlike others, xrdp adds four bytes to its messages. */
const FILE_REQUEST_SIZE = FILE_REQUEST.length + 28 + 4
/** The message is in one piece, and may be marked as visible. */
const WHOLE = 0x03
const VISIBLE = 0x10

function* find(data: Buffer, pattern: Buffer) {
  for (let at = data.indexOf(pattern); at >= 0; at = data.indexOf(pattern, at + 1)) yield at
}

/** Corrects the messages of xrdp in place. Those of other servers stay as they are. */
export function correctXrdp(data: Buffer): Buffer {
  for (const at of find(data, PICTURE_FORMATS)) {
    // It offers the newer format, too, but refuses to send it. So replace that by one that nobody reads.
    const format = at + PICTURE_FORMATS.length
    if (data.length >= format + 4 && data.readUInt32LE(format) === CF_DIBV5) {
      data.writeUInt32LE(CF_BITMAP, format)
    }
  }
  for (const at of find(data, FILE_REQUEST)) {
    if (at < 8 || data.length < at + FILE_REQUEST_SIZE) continue
    if (data.readUInt32LE(at - 8) !== FILE_REQUEST_SIZE) continue
    if ((data.readUInt32LE(at - 4) & ~VISIBLE) !== WHOLE) continue
    // It names a lock although it never locks anything. The shorter length says that there is none.
    if (data.readUInt32LE(at + 32) === 0) data.writeUInt32LE(24, at + 4)
    // The size of a file always has 8 bytes, but it asks for none.
    if (data.readUInt32LE(at + 16) === 1) data.writeUInt32LE(8, at + 28)
  }
  return data
}
