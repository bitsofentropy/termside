import type { Duplex } from 'node:stream'

/** Reads exactly this many bytes. The stream must not be in use by anything else. */
export function read(stream: Duplex, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = () => {
      stream.off('readable', check)
      stream.off('end', failed)
      stream.off('close', failed)
      stream.off('error', failed)
    }
    const failed = (error?: Error) => {
      done()
      reject(error instanceof Error ? error : new Error('The connection was closed'))
    }
    const check = () => {
      const data: Buffer | null = size ? stream.read(size) : Buffer.alloc(0)
      if (!data) return
      if (data.length < size) return failed()
      done()
      resolve(data)
    }
    stream.on('readable', check)
    stream.on('end', failed)
    stream.on('close', failed)
    stream.on('error', failed)
    if (stream.destroyed) failed()
    else check()
  })
}
