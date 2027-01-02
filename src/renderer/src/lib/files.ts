import { create } from 'zustand'
import { hasControls } from '../../../shared/shell'
import { type DirListing, type FileEntry, hasLocalFiles } from '../../../shared/types'
import { call } from './api'
import { completeName, joinPath } from './format'
import { t } from './i18n'
import { get as getApp, toast } from './store'

/** The state of the file tree of one session. */
export interface Tree {
  root?: string
  /** Follow the working directory of the terminal. */
  follow: boolean
  expanded: string[]
  selected: string[]
  listings: Record<string, DirListing>
  error?: string
  loading: boolean
}

export interface Row {
  entry: FileEntry
  depth: number
  expanded: boolean
}

const emptyTree: Tree = { follow: true, expanded: [], selected: [], listings: {}, loading: false }

export const useFiles = create<{ trees: Record<string, Tree> }>(() => ({ trees: {} }))

export const getTree = (id: string): Tree => useFiles.getState().trees[id] ?? emptyTree
export const useTree = (id: string): Tree => useFiles((s) => s.trees[id] ?? emptyTree)

export function patchTree(id: string, patch: Partial<Tree>): void {
  useFiles.setState((s) => ({ trees: { ...s.trees, [id]: { ...(s.trees[id] ?? emptyTree), ...patch } } }))
}

export function dropTree(id: string): void {
  useFiles.setState((s) => {
    const { [id]: _gone, ...trees } = s.trees
    return { trees }
  })
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
export const report = (error: unknown) => {
  if ((error as { code?: string }).code !== 'ECANCELLED') toast(messageOf(error), 'error')
}

/**
 * SFTP times have a resolution of one second, so a change can leave the time as it was. Folders that
 * were just opened or have changed are therefore read once more.
 */
const recheck = new Set<string>()
const latest = new Map<string, string>()

export async function navigate(id: string, path: string): Promise<void> {
  latest.set(id, path)
  patchTree(id, { loading: true })
  try {
    const listing = await call('fs:list', id, path)
    if (latest.get(id) !== path) return // the user already moved on
    recheck.add(`${id}:${path}`)
    const inside = (p: string) => p.startsWith(path === '/' ? '/' : `${path}/`)
    const { expanded, listings, root } = getTree(id)
    patchTree(id, {
      root: path,
      loading: false,
      error: undefined,
      expanded: expanded.filter(inside),
      selected: root === path ? getTree(id).selected : [],
      listings: {
        ...Object.fromEntries(Object.entries(listings).filter(([p]) => inside(p))),
        [path]: listing,
      },
    })
  } catch (error) {
    if (latest.get(id) !== path) return
    patchTree(id, {
      root: path,
      loading: false,
      error: messageOf(error),
      listings: {},
      expanded: [],
      selected: [],
    })
  }
}

const onWindows = (id: string) => isLocal(id) && getApp().platform === 'win32'

/** Accepts what users type: relative paths, "~" and "..". */
function resolveInput(id: string, input: string): Promise<string> {
  const { root } = getTree(id)
  const drive = onWindows(id) && /^[a-z]:/i.test(input)
  return call('fs:resolve', id, drive || /^[/~]/.test(input) || !root ? input : joinPath(root, input))
}

export async function navigateTo(id: string, input: string): Promise<void> {
  try {
    await navigate(id, await resolveInput(id, input))
  } catch (error) {
    report(error)
  }
}

export interface Completion {
  /** The input, completed as far as it is unambiguous. */
  text: string
  /** The folder of the matches as it was typed, with a slash at the end. */
  dir: string
  /** The names of the folders to choose from. Empty if there is no choice. */
  names: string[]
}

/** Completes the path of a folder that was typed in part. */
export async function completePath(id: string, input: string): Promise<Completion> {
  const typed = onWindows(id) ? input.replaceAll('\\', '/') : input
  if (typed === '~' || /(^|\/)\.\.$/.test(typed) || (onWindows(id) && /^[a-z]:$/i.test(typed))) {
    return { text: `${typed}/`, dir: `${typed}/`, names: [] }
  }
  const dir = typed.slice(0, typed.lastIndexOf('/') + 1)
  const start = typed.slice(dir.length)
  const { entries } = await call('fs:list', id, await resolveInput(id, dir || '.'))
  const hidden = getApp().settings.showHidden || start.startsWith('.')
  const { text, matches } = completeName(
    start,
    entries
      // A text field cannot hold line breaks, so such a path would lead somewhere else.
      .filter((e) => e.kind === 'dir' && (hidden || !e.name.startsWith('.')) && !hasControls(e.name))
      .map((e) => e.name),
  )
  if (matches.length === 1) return { text: `${dir}${text}/`, dir, names: [] }
  return { text: dir + text, dir, names: matches }
}

export async function reload(id: string, path: string): Promise<void> {
  try {
    const listing = await call('fs:list', id, path)
    const { listings, root, expanded } = getTree(id)
    if (path !== root && !expanded.includes(path)) return
    patchTree(id, { listings: { ...listings, [path]: listing }, ...(path === root && { error: undefined }) })
  } catch {
    // Deleted in the meantime. The parent folder removes the row on its next check.
  }
}

export async function refresh(id: string): Promise<void> {
  const { root, expanded } = getTree(id)
  if (root) await Promise.all([navigate(id, root), ...expanded.map((path) => reload(id, path))])
}

export async function toggleFolder(id: string, path: string): Promise<void> {
  const { expanded } = getTree(id)
  if (expanded.includes(path)) {
    patchTree(id, { expanded: expanded.filter((p) => p !== path && !p.startsWith(`${path}/`)) })
    return
  }
  try {
    const listing = await call('fs:list', id, path)
    recheck.add(`${id}:${path}`)
    const tree = getTree(id)
    patchTree(id, { expanded: [...tree.expanded, path], listings: { ...tree.listings, [path]: listing } })
  } catch (error) {
    report(error)
  }
}

/** Reloads the visible folders that changed on the server. */
export async function pollChanges(id: string): Promise<void> {
  const { root, expanded, listings, error } = getTree(id)
  if (!root || error) return
  const paths = [root, ...expanded]
  const times = await call('fs:mtimes', id, paths)
  await Promise.all(
    paths.map(async (path, i) => {
      const key = `${id}:${path}`
      const listing = listings[path]
      const changed = times[i] !== null && listing && times[i] !== listing.mtime
      if (!changed && !recheck.delete(key)) return
      if (changed) recheck.add(key)
      await reload(id, path)
    }),
  )
}

export function visibleRows(tree: Tree, showHidden: boolean): Row[] {
  const rows: Row[] = []
  const add = (path: string, depth: number) => {
    const entries = (tree.listings[path]?.entries ?? [])
      .filter((e) => showHidden || !e.name.startsWith('.'))
      .toSorted(
        (a, b) =>
          Number(b.kind === 'dir') - Number(a.kind === 'dir') ||
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      )
    for (const entry of entries) {
      const expanded = entry.kind === 'dir' && tree.expanded.includes(entry.path)
      rows.push({ entry, depth, expanded })
      if (expanded) add(entry.path, depth + 1)
    }
  }
  if (tree.root) add(tree.root, 0)
  return rows
}

export async function upload(id: string, files: FileList, dir: string): Promise<void> {
  const paths = [...files].map((file) => window.termside.pathForFile(file)).filter(Boolean)
  if (!paths.length) return
  try {
    await call('transfer:upload', id, paths, dir)
    await refresh(id)
  } catch (error) {
    report(error)
  }
}

// --- Dragging out of the window -----------------------------------------------------------

const PREPARED_FOR = 5 * 60_000
const prepared = new Map<string, { time: number; files: Promise<string[]> }>()

/**
 * The operating system needs real files when a drag starts, so they are downloaded first.
 * Small files are ready while the button is still held down. For larger ones the user is
 * told when they can drag again, which then starts immediately.
 */
export async function dragOut(id: string, entries: FileEntry[]): Promise<void> {
  let held = true
  const release = () => {
    held = false
  }
  window.addEventListener('mouseup', release, { once: true, capture: true })
  document.body.classList.add('preparing-drag')

  const key = JSON.stringify([id, ...entries.map((e) => [e.path, e.mtime, e.size])])
  try {
    let item = prepared.get(key)
    if (!item || Date.now() - item.time > PREPARED_FOR) {
      item = {
        time: Date.now(),
        files: call(
          'transfer:prepareDrag',
          id,
          entries.map((e) => e.path),
        ),
      }
      prepared.set(key, item)
    }
    const files = await item.files
    if (held) window.termside.send('transfer:startDrag', files)
    else toast(t('dragReady', entries.length === 1 ? (entries[0]?.name ?? '') : t('items', entries.length)))
  } catch (error) {
    prepared.delete(key)
    report(error)
  } finally {
    window.removeEventListener('mouseup', release, { capture: true })
    document.body.classList.remove('preparing-drag')
  }
}

export const isLocal = (id: string) => {
  const profile = getApp().sessions[id]?.profile
  return !!profile && hasLocalFiles(profile)
}
/** Windows has no sudo that works like the one of other systems. */
export const hasSudo = (id: string) => !isLocal(id) || getApp().platform !== 'win32'

export const isConnected = (id: string) => getApp().sessions[id]?.status === 'connected'
