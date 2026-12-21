import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FileStats, HostFiles } from '../host'

const isWindows = process.platform === 'win32'

/**
 * The app works with "/" as separator everywhere. On Windows that gives paths such as
 * "C:/Users/me", and "C:" for the root of a drive, which means something else to Windows.
 */
export const toNative = (path: string) =>
  isWindows ? path.replace(/^([a-z]:)$/i, '$1/').replaceAll('/', '\\') : path
export const fromNative = (path: string) =>
  isWindows ? path.replaceAll('\\', '/').replace(/^([a-z]:)\/$/i, '$1') : path

const convert = (stats: fs.Stats): FileStats => ({
  mode: stats.mode,
  size: stats.size,
  mtime: Math.floor(stats.mtimeMs / 1000), // like SFTP
  isDirectory: () => stats.isDirectory(),
  isFile: () => stats.isFile(),
  isSymbolicLink: () => stats.isSymbolicLink(),
})

/** Connects a promise with a callback. Errors that the callback throws are not caught here. */
function settle<T>(work: Promise<T>, callback: (error: Error | null, value: T) => void): void {
  work.then(
    (value) => setImmediate(callback, null, value),
    (error) => setImmediate(callback as (error: Error) => void, error),
  )
}

const copy = async (from: string, to: string, step: (bytes: number) => void) => {
  await fs.promises.copyFile(from, to)
  step((await fs.promises.stat(to)).size)
}

/** The files of this computer with the interface of an SFTP channel. */
export const localFiles: HostFiles = {
  stat: (path, callback) => settle(fs.promises.stat(toNative(path)).then(convert), callback),
  lstat: (path, callback) => settle(fs.promises.lstat(toNative(path)).then(convert), callback),
  readdir: (path, callback) => {
    const read = async () => {
      const dir = toNative(path)
      const found = await Promise.all(
        (await fs.promises.readdir(dir)).map(async (filename) => {
          // Files may disappear in the meantime, and Windows locks some of its own.
          const stats = await fs.promises.lstat(join(dir, filename)).catch(() => null)
          return stats && { filename, attrs: convert(stats) }
        }),
      )
      return found.filter((entry) => entry !== null)
    }
    settle(read(), callback)
  },
  // As with SFTP, relative paths start in the home folder.
  realpath: (path, callback) =>
    settle(fs.promises.realpath(resolve(homedir(), toNative(path))).then(fromNative), callback),
  mkdir: (path, callback) => settle(fs.promises.mkdir(toNative(path)), callback),
  rmdir: (path, callback) => settle(fs.promises.rmdir(toNative(path)), callback),
  unlink: (path, callback) => settle(fs.promises.unlink(toNative(path)), callback),
  rename: (from, to, callback) => settle(fs.promises.rename(toNative(from), toNative(to)), callback),
  chmod: (path, mode, callback) => settle(fs.promises.chmod(toNative(path), mode), callback),
  readFile: (path, callback) => settle(fs.promises.readFile(toNative(path)), callback),
  writeFile: (path, data, options, callback) =>
    settle(fs.promises.writeFile(toNative(path), data, options), callback),
  fastPut: (source, target, { step }, callback) => settle(copy(source, toNative(target), step), callback),
  fastGet: (source, target, { step }, callback) => settle(copy(toNative(source), target, step), callback),
  on: () => {},
  end: () => {},
}
