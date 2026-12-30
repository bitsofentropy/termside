import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { License } from '../shared/types'

export interface LicensePaths {
  /** Folder with the package.json of the app, its build and its modules. */
  app: string
  electron: string
  /** Programs that node-pty brings for Windows. */
  windows?: { winpty: string; conpty: string }
}

interface PackageJson {
  name: string
  version: string
  license?: string
  /** Old form of `license`, which ssh2 still uses. */
  licenses?: { type: string }[]
  dependencies?: Record<string, string>
}

const readText = (path: string) => readFile(path, 'utf8').catch(() => undefined)

/** Modules that are not bundled, but loaded from node_modules. npm installs them all at the top level. */
async function readModules(appPath: string): Promise<License[]> {
  const found = new Map<string, License>()
  const add = async (name: string): Promise<void> => {
    if (found.has(name)) return
    const folder = join(appPath, 'node_modules', name)
    const json = await readText(join(folder, 'package.json'))
    if (!json) return // left out in electron-builder.yml
    const { version, license, licenses, dependencies }: PackageJson = JSON.parse(json)
    const file = (await readdir(folder)).find((entry) => /^(licen[sc]e|copying)/i.test(entry))
    found.set(name, {
      name,
      version,
      license: license ?? licenses?.map((l) => l.type).join(' OR ') ?? '',
      text: file && (await readText(join(folder, file))),
    })
    for (const dependency of Object.keys(dependencies ?? {})) await add(dependency)
  }
  const app: PackageJson = JSON.parse(await readFile(join(appPath, 'package.json'), 'utf8'))
  for (const name of Object.keys(app.dependencies ?? {})) await add(name)
  return [...found.values()]
}

/** Everything of others that is part of the app. */
export async function readLicenses(paths: LicensePaths, electronVersion: string): Promise<License[]> {
  // Vite writes this file, see electron.vite.config.ts. It does not exist during development.
  const bundled: { name: string; version: string; identifier?: string; text?: string }[] = JSON.parse(
    (await readText(join(paths.app, 'out/renderer/licenses.json'))) ?? '[]',
  )
  const all: License[] = [
    ...bundled.map(({ identifier, ...rest }) => ({ ...rest, license: identifier ?? '' })),
    ...(await readModules(paths.app)),
    { name: 'electron', version: electronVersion, license: 'MIT', text: await readText(paths.electron) },
  ]
  for (const [name, path] of Object.entries(paths.windows ?? {})) {
    all.push({ name, license: 'MIT', text: await readText(path) })
  }
  // Names such as @xterm/xterm are sorted by their first letter.
  const key = (license: License) => license.name.replace('@', '')
  return all.sort((a, b) => key(a).localeCompare(key(b), 'en'))
}
