/**
 * Finds new versions on GitHub, and installs them on Windows and macOS. The system of Electron needs
 * paid certificates on macOS, so this does it by itself: it downloads the same file that users get
 * from the release page, compares it with the signed checksums of the release, and then runs the
 * installer (Windows) or replaces the app (macOS). On Linux, and for apps that cannot replace
 * themselves, such as the portable one, there is only a link. Releases without a valid signature are
 * ignored everywhere, so that a stolen GitHub account is not enough to spread another program.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  accessSync,
  constants,
  createWriteStream,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { Update } from '../shared/types'
import { AppError } from './errors'
import { parseChecksums, verifySignature } from './signature'

const REPOSITORY = 'bitsofentropy/termside'

/** Drafts and pre-releases are never the "latest" release. */
export const LATEST_RELEASE = `https://api.github.com/repos/${REPOSITORY}/releases/latest`

type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** The installed app that an update replaces. */
export interface Installation {
  /** The file of a release that updates it. */
  fileName(version: string): string
  /** Does everything that is possible while the app runs. The result starts the new version. */
  prepare(file: string): Promise<{ apply(): Promise<void>; discard(): void }>
}

export interface UpdateFile {
  url: string
  size: number
  sha256: string
}

const parse = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)

export function isNewer(version: string, current: string): boolean {
  const a = parse(version)
  const b = parse(current)
  if (!a || !b) return false
  const i = a.findIndex((part, index) => part !== b[index])
  return i >= 0 && (a[i] ?? 0) > (b[i] ?? 0)
}

/**
 * Asks GitHub for the latest release. Returns null if it is not newer than this version, and throws if
 * it is not signed with one of the keys.
 */
export async function findRelease(
  current: string,
  url: string,
  request: Fetch,
  keys: readonly string[],
  fileName?: Installation['fileName'],
): Promise<{ version: string; page: string; file?: UpdateFile } | null> {
  const get = async (address: string, headers = {}) => {
    const signal = AbortSignal.timeout(10_000)
    const response = await request(address, { headers, credentials: 'omit', signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response
  }
  const response = await get(url, { accept: 'application/vnd.github+json' })
  const { tag_name: tag, assets } = (await response.json()) as {
    tag_name?: unknown
    assets?: { name: string; size: number }[]
  }
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) || !isNewer(tag, current)) return null
  const version = tag.slice(1)
  // Built here, so that the answer cannot make the app open or run anything else.
  const release = { version, page: `https://github.com/${REPOSITORY}/releases/tag/${tag}` }
  const base =
    url === LATEST_RELEASE ? `https://github.com/${REPOSITORY}/releases/download/${tag}` : new URL(url).origin

  const sums = Buffer.from(await (await get(`${base}/SHA256SUMS.txt`)).arrayBuffer())
  verifySignature(sums, await (await get(`${base}/SHA256SUMS.txt.sig`)).text(), keys)
  const checksums = parseChecksums(sums.toString())
  // The names contain the version. Otherwise an old release could be offered again as a new one.
  if (![...checksums.keys()].some((x) => x.startsWith(`Termside-${version}-`))) {
    throw new Error('The signature belongs to another version')
  }

  const name = fileName?.(version)
  const asset = name && Array.isArray(assets) ? assets.find((x) => x.name === name) : undefined
  const sha256 = name && checksums.get(name)
  if (!asset || !sha256) return release
  return { ...release, file: { url: `${base}/${name}`, size: asset.size, sha256 } }
}

/** Saves the file and rejects if it is not exactly the expected one. */
export async function downloadFile(
  file: UpdateFile,
  path: string,
  request: Fetch,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<void> {
  const response = await request(file.url, { credentials: 'omit', signal })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const hash = createHash('sha256')
  let received = 0
  let percent = 0
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk)
      received += chunk.length
      const now = Math.min(100, Math.floor((received / file.size) * 100))
      if (now !== percent) onProgress(now)
      percent = now
      done(null, chunk)
    },
  })
  const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
  await pipeline(body, check, createWriteStream(path), { signal })
  if (hash.digest('hex') !== file.sha256) throw new Error('The checksum of the download is wrong')
}

function windowsInstallation(executable: string): Installation | undefined {
  // The portable app and builds that were only unpacked have none.
  if (!existsSync(join(dirname(executable), 'Uninstall Termside.exe'))) return
  return {
    fileName: (version) => `Termside-${version}-win-setup.exe`,
    prepare: async (file) => ({
      async apply() {
        // It waits until this app has ended, asks for administrator rights if the app was installed
        // for all users, and starts the new version.
        const installer = spawn(file, ['/S', '--updated', '--force-run'], {
          cwd: dirname(file),
          detached: true,
          stdio: 'ignore',
        })
        await once(installer, 'spawn')
        installer.unref()
      },
      discard() {},
    }),
  }
}

/** Swaps two folders on the same volume. If that fails, the old one stays. */
export function replaceFolder(target: string, replacement: string, backup: string): void {
  renameSync(target, backup)
  try {
    renameSync(replacement, target)
  } catch (error) {
    renameSync(backup, target)
    throw error
  }
}

function macInstallation(executable: string, arch: string): Installation | undefined {
  const bundle = resolve(executable, '../../..')
  if (!bundle.endsWith('.app')) return
  try {
    // Not the case in a disk image, or if macOS runs a copy because the app was never moved.
    accessSync(dirname(bundle), constants.W_OK)
    accessSync(bundle, constants.W_OK)
  } catch {
    return
  }
  const run = promisify(execFile)
  return {
    fileName: (version) => `Termside-${version}-mac-${arch}.zip`,
    async prepare(file) {
      // Next to the app, because folders can only be moved at once inside of a volume.
      const staging = mkdtempSync(join(dirname(bundle), '.termside-update-'))
      const discard = () => rmSync(staging, { recursive: true, force: true })
      const unpacked = join(staging, 'Termside.app')
      try {
        await run('/usr/bin/ditto', ['-x', '-k', file, staging])
        await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', unpacked])
      } catch (error) {
        discard()
        throw error
      }
      return {
        async apply() {
          // While the app still runs, so that it can tell if macOS does not allow this.
          replaceFolder(bundle, unpacked, join(staging, 'old.app'))
          const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; open "$2"; rm -rf "$3"'
          spawn('/bin/sh', ['-c', script, 'sh', String(process.pid), bundle, staging], {
            cwd: '/',
            detached: true,
            stdio: 'ignore',
          }).unref()
        },
        discard,
      }
    },
  }
}

export function findInstallation(executable: string, arch: string): Installation | undefined {
  if (process.platform === 'win32') return windowsInstallation(executable)
  if (process.platform === 'darwin') return macInstallation(executable, arch)
}

interface UpdaterOptions {
  version: string
  /** Where to ask. Nothing is asked if it is empty. */
  url: string
  request: Fetch
  /** Who may sign releases. */
  keys: readonly string[]
  installation?: Installation
  /** For downloads. It is emptied at every start. */
  directory: string
  onProgress(percent: number): void
}

export class Updater {
  private file?: UpdateFile
  private download?: AbortController
  private prepared?: Awaited<ReturnType<Installation['prepare']>>
  private readonly cleaned: Promise<void>

  constructor(private readonly options: UpdaterOptions) {
    // Fails while the installer that started this version is still open. The next start does it then.
    this.cleaned = rm(options.directory, { recursive: true, force: true }).catch(() => {})
  }

  async find(): Promise<Update | null> {
    const { version, url, request, keys, installation } = this.options
    const release = url ? await findRelease(version, url, request, keys, installation?.fileName) : null
    this.file = release?.file
    return release && { version: release.version, url: release.page, canInstall: !!release.file }
  }

  /** Downloads the update and prepares everything for `install`. */
  async prepare(): Promise<void> {
    const { installation, directory, request, onProgress } = this.options
    if (this.prepared) return
    if (!this.file || !installation || this.download) throw new Error('There is nothing to install')
    const download = new AbortController()
    this.download = download
    try {
      await this.cleaned
      await mkdir(directory, { recursive: true })
      const path = join(directory, basename(new URL(this.file.url).pathname))
      await downloadFile(this.file, path, request, download.signal, onProgress)
      const prepared = await installation.prepare(path)
      if (download.signal.aborted) prepared.discard()
      else this.prepared = prepared
      download.signal.throwIfAborted()
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      if (download.signal.aborted) throw new AppError('ECANCELLED', 'Cancelled')
      throw error
    } finally {
      this.download = undefined
    }
  }

  cancel(): void {
    this.download?.abort()
  }

  /** The app has to quit after this. */
  async install(): Promise<void> {
    if (!this.prepared) throw new Error('There is nothing to install')
    await this.prepared.apply()
    this.prepared = undefined // its files are in use now
  }

  close(): void {
    this.cancel()
    this.prepared?.discard()
    this.prepared = undefined
  }
}
