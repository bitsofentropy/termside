import { fileURLToPath, pathToFileURL } from 'node:url'
import { ClipboardItem, clipboard } from 'electron'
import type { SystemClipboard } from './desktop/clipboard-sync'

/** Electron turns it into what the file manager of the system understands. */
const FILES = 'text/uri-list'
/** Some file managers of Linux only know this. */
const GNOME_FILES = 'electron application/osclipboard;format="x-special/gnome-copied-files"'

function toPaths(list: string): string[] {
  return list.split(/\r?\n/).flatMap((line) => {
    try {
      return line.startsWith('file:') ? [fileURLToPath(line)] : []
    } catch {
      return [] // not a path of this system
    }
  })
}

export const systemClipboard: SystemClipboard = {
  async read() {
    const [item] = await clipboard.read()
    if (!item) return {}
    if (item.types.includes(FILES)) {
      const files = toPaths(await (await item.getType(FILES)).text())
      // Together with files, there are only their names and icons.
      if (files.length) return { files }
    }
    const image = item.types.includes('image/png')
      ? new Uint8Array(await (await item.getType('image/png')).arrayBuffer())
      : undefined
    return { text: (await clipboard.readText()) || undefined, image: image?.length ? image : undefined }
  },

  async write({ text, image, files }) {
    const items: Record<string, string | Blob> = {}
    if (files) {
      const urls = files.map((path) => pathToFileURL(path).href)
      items[FILES] = new Blob([urls.join('\r\n')])
      if (process.platform === 'linux') items[GNOME_FILES] = new Blob([['copy', ...urls].join('\n')])
    }
    if (text) items['text/plain'] = text
    if (image) items['image/png'] = new Blob([new Uint8Array(image)], { type: 'image/png' })
    if (Object.keys(items).length) await clipboard.write([new ClipboardItem(items)])
  },
}
