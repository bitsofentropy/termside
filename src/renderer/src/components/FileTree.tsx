import {
  ChevronRight,
  Clipboard,
  CornerLeftUp,
  Download,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode,
  FileCog,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  House,
  KeyRound,
  LocateFixed,
  Pencil,
  RefreshCw,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  Upload,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FileEntry } from '../../../shared/types'
import { changeDirectory, openEditor } from '../lib/actions'
import { call } from '../lib/api'
import {
  dragOut,
  hasSudo,
  isLocal,
  navigate,
  navigateTo,
  patchTree,
  pollChanges,
  type Row,
  refresh,
  reload,
  report,
  toggleFolder,
  upload,
  useTree,
  visibleRows,
} from '../lib/files'
import { basename, dirname, formatBytes, formatMode, joinPath } from '../lib/format'
import { useT } from '../lib/i18n'
import { confirm, input, type MenuItem, set, updateSettings, useStore } from '../lib/store'

const ROW_HEIGHT = 26
const OVERSCAN = 10
const POLL_INTERVAL = 2500

function EntryIcon({ entry, expanded }: { entry: FileEntry; expanded: boolean }) {
  if (entry.kind === 'dir') {
    return expanded ? <FolderOpen className="folder" size={15} /> : <Folder className="folder" size={15} />
  }
  const name = entry.name.toLowerCase()
  if (/\.(png|jpe?g|gif|svg|webp|ico|bmp)$/.test(name)) return <FileImage size={15} />
  if (/\.(zip|gz|tgz|xz|bz2|zst|tar|7z|rar|deb|rpm)$/.test(name)) return <FileArchive size={15} />
  if (/\.(pem|key|crt|cer|pub)$|^id_/.test(name)) return <KeyRound size={15} />
  if (/\.(conf|cfg|cnf|ini|ya?ml|toml|json|env|service|properties)$|rc$/.test(name))
    return <FileCog size={15} />
  if (/\.(sh|py|[cm]?[jt]sx?|php|rb|go|rs|c|h|cpp|java|css|html?|sql|lua|pl)$/.test(name)) {
    return <FileCode size={15} />
  }
  return /\.(txt|md|log)$/.test(name) ? <FileText size={15} /> : <File size={15} />
}

export function FileTree({ sessionId: id }: { sessionId: string }) {
  const t = useT()
  const tree = useTree(id)
  const { root, selected } = tree
  const connected = useStore((s) => s.sessions[id]?.status === 'connected')
  const cwd = useStore((s) => s.sessions[id]?.cwd)
  const local = useStore(() => isLocal(id))
  const showHidden = useStore((s) => s.settings.showHidden)
  const [editingPath, setEditingPath] = useState<string>()
  const [dropDir, setDropDir] = useState<string>()
  const [viewport, setViewport] = useState({ top: 0, height: 600 })
  const list = useRef<HTMLDivElement>(null)
  const anchor = useRef<string>(undefined)

  const rows = visibleRows(tree, showHidden)

  useEffect(() => {
    if (!connected) return
    const timer = setInterval(() => void pollChanges(id).catch(() => {}), POLL_INTERVAL)
    return () => clearInterval(timer)
  }, [id, connected])

  useEffect(() => {
    const element = list.current
    if (!element) return
    const observer = new ResizeObserver(() => setViewport((v) => ({ ...v, height: element.clientHeight })))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [root])

  const entryOf = (path: string) => rows.find((r) => r.entry.path === path)?.entry
  const run = (work: Promise<unknown>, ...changed: string[]) =>
    void work.then(() => Promise.all(changed.map((path) => reload(id, path)))).catch(report)

  /** Whoever goes to a folder by hand wants to stay there, whatever happens in the terminal. */
  const goTo = (path: string, typed = false) => {
    patchTree(id, { follow: false })
    void (typed ? navigateTo : navigate)(id, path)
  }

  const open = (entry: FileEntry) => {
    if (entry.kind === 'dir') goTo(entry.path)
    else openEditor(id, entry.path)
  }

  const setFollow = (follow: boolean) => {
    patchTree(id, { follow })
    if (follow && cwd) void navigate(id, cwd)
  }

  const create = async (kind: 'file' | 'dir', dir: string) => {
    const name = await input({
      title: t(kind === 'dir' ? 'newFolder' : 'newFile'),
      value: '',
      action: t('ok'),
    })
    if (!name) return
    const path = joinPath(dir, name)
    run(call(kind === 'dir' ? 'fs:mkdir' : 'fs:createFile', id, path), dir)
  }

  const rename = async (entry: FileEntry) => {
    const name = await input({ title: t('rename'), value: entry.name, action: t('rename') })
    if (!name || name === entry.name) return
    const dir = dirname(entry.path)
    run(call('fs:rename', id, entry.path, joinPath(dir, name)), dir)
  }

  const chmod = async (entry: FileEntry) => {
    const value = await input({
      title: `${t('permissions')}: ${entry.name} (${formatMode(entry.mode)})`,
      value: entry.mode.toString(8).padStart(3, '0'),
      action: t('save'),
    })
    if (value && /^[0-7]{3,4}$/.test(value)) {
      run(call('fs:chmod', id, entry.path, Number.parseInt(value, 8)), dirname(entry.path))
    }
  }

  const remove = async (paths: string[]) => {
    const ok = await confirm({
      title: t(
        'deleteFiles',
        paths.length === 1 ? `“${basename(paths[0] ?? '')}”` : t('items', paths.length),
      ),
      text: `${paths.slice(0, 5).join('\n')}${paths.length > 5 ? '\n…' : ''}\n\n${t('deleteFilesText')}`,
      action: t('delete'),
      danger: true,
    })
    if (!ok) return
    patchTree(id, { selected: [] })
    run(call('fs:remove', id, paths).finally(() => refresh(id)))
  }

  const select = (event: React.MouseEvent, path: string) => {
    if (event.shiftKey && anchor.current) {
      const paths = rows.map((r) => r.entry.path)
      const [from = 0, to = 0] = [paths.indexOf(anchor.current), paths.indexOf(path)].toSorted(
        (a, b) => a - b,
      )
      if (from >= 0) return patchTree(id, { selected: paths.slice(from, to + 1) })
    }
    anchor.current = path
    if (event.ctrlKey || event.metaKey) {
      patchTree(id, {
        selected: selected.includes(path) ? selected.filter((p) => p !== path) : [...selected, path],
      })
    } else patchTree(id, { selected: [path] })
  }

  const openMenu = (event: React.MouseEvent, entry?: FileEntry) => {
    event.preventDefault()
    event.stopPropagation()
    if (!root || !connected) return
    const paths = entry && selected.includes(entry.path) ? selected : entry ? [entry.path] : []
    if (entry) patchTree(id, { selected: paths })
    const dir = entry?.kind === 'dir' ? entry.path : entry ? dirname(entry.path) : root
    const single = paths.length === 1 ? entry : undefined

    const items: (MenuItem | 'separator')[] = []
    if (single) items.push({ label: t('open'), icon: <FileText />, run: () => open(single) })
    if (single?.kind === 'file' && hasSudo(id)) {
      items.push({
        label: t('openWithSudo'),
        icon: <ShieldCheck />,
        run: () => openEditor(id, single.path, true),
      })
    }
    if (!entry || single?.kind === 'dir') {
      items.push({
        label: t('openInTerminal'),
        icon: <SquareTerminal />,
        run: () => changeDirectory(id, dir),
      })
    }
    if (paths.length && !local) {
      items.push({
        label: t('download'),
        icon: <Download />,
        run: () => run(call('transfer:download', id, paths)),
      })
    }
    if (!local) {
      items.push({
        label: t('upload'),
        icon: <Upload />,
        run: () => run(call('transfer:pickAndUpload', id, dir), dir),
      })
    }
    if (items.length) items.push('separator')
    items.push(
      { label: t('newFile'), icon: <FilePlus />, run: () => void create('file', dir) },
      { label: t('newFolder'), icon: <FolderPlus />, run: () => void create('dir', dir) },
    )
    if (paths.length) {
      items.push('separator')
      items.push({
        label: t('copyPath'),
        icon: <Clipboard />,
        run: () => void call('app:clipboardWrite', paths.join('\n')),
      })
      if (single) {
        items.push(
          { label: t('rename'), icon: <Pencil />, shortcut: 'F2', run: () => void rename(single) },
          { label: t('permissions'), icon: <KeyRound />, run: () => void chmod(single) },
        )
      }
      items.push({
        label: t('delete'),
        icon: <Trash2 />,
        shortcut: 'Del',
        danger: true,
        run: () => void remove(paths),
      })
    }
    set({ menu: { x: event.clientX, y: event.clientY, items } })
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    const index = rows.findIndex((r) => r.entry.path === selected.at(-1))
    const row = rows[index]
    const moveTo = (next: number) => {
      const target = rows[Math.max(0, Math.min(rows.length - 1, next))]
      if (!target || !list.current) return
      anchor.current = target.entry.path
      patchTree(id, { selected: [target.entry.path] })
      const y = rows.indexOf(target) * ROW_HEIGHT
      const { scrollTop, clientHeight } = list.current
      if (y < scrollTop) list.current.scrollTop = y
      else if (y + ROW_HEIGHT > scrollTop + clientHeight)
        list.current.scrollTop = y + ROW_HEIGHT - clientHeight
    }
    const actions: Record<string, () => void> = {
      ArrowDown: () => moveTo(index + 1),
      ArrowUp: () => moveTo(index - 1),
      ArrowRight: () => row?.entry.kind === 'dir' && !row.expanded && void toggleFolder(id, row.entry.path),
      ArrowLeft: () => row?.expanded && void toggleFolder(id, row.entry.path),
      Enter: () => row && open(row.entry),
      Backspace: () => root && goTo(dirname(root)),
      F2: () => row && void rename(row.entry),
      F5: () => void refresh(id),
      Delete: () => selected.length > 0 && void remove(selected),
    }
    const action = actions[event.key]
    if (!action || !connected) return
    event.preventDefault()
    action()
  }

  const onDragOver = (event: React.DragEvent, dir?: string) => {
    if (!dir || !connected || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    if (dir !== dropDir) setDropDir(dir)
  }

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (dropDir) void upload(id, event.dataTransfer.files, dropDir)
    setDropDir(undefined)
  }

  const first = Math.max(0, Math.floor(viewport.top / ROW_HEIGHT) - OVERSCAN)
  const visible = rows.slice(first, first + Math.ceil(viewport.height / ROW_HEIGHT) + 2 * OVERSCAN)

  const renderRow = ({ entry, depth, expanded }: Row, index: number) => {
    const dir = entry.kind === 'dir' ? entry.path : dirname(entry.path)
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keyboard
      <div
        key={entry.path}
        role="treeitem"
        tabIndex={-1}
        aria-selected={selected.includes(entry.path)}
        aria-expanded={entry.kind === 'dir' ? expanded : undefined}
        className={`row ${entry.name.startsWith('.') ? 'hidden-file' : ''} ${
          dropDir === entry.path ? 'drop' : ''
        }`}
        style={{ top: (first + index) * ROW_HEIGHT, paddingLeft: 6 + depth * 14 }}
        title={`${entry.path}\n${formatMode(entry.mode)}  ${formatBytes(entry.size)}\n${new Date(entry.mtime * 1000).toLocaleString()}`}
        draggable={connected && entry.kind !== 'other'}
        onDragStart={(event) => {
          event.preventDefault()
          const paths = selected.includes(entry.path) ? selected : [entry.path]
          void dragOut(
            id,
            paths.map(entryOf).filter((e) => e !== undefined),
          )
        }}
        onDragOver={(event) => onDragOver(event, dir)}
        onDrop={onDrop}
        onClick={(event) => select(event, entry.path)}
        onDoubleClick={() => open(entry)}
        onContextMenu={(event) => openMenu(event, entry)}
      >
        {entry.kind === 'dir' ? (
          <button
            type="button"
            tabIndex={-1}
            className={`chevron ${expanded ? 'open' : ''}`}
            onClick={(event) => {
              event.stopPropagation()
              void toggleFolder(id, entry.path)
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <ChevronRight size={13} />
          </button>
        ) : (
          <span className="chevron" />
        )}
        <EntryIcon entry={entry} expanded={expanded} />
        <span className={`row-name ${entry.isLink ? 'link' : ''}`}>{entry.name}</span>
        {entry.kind === 'file' && <span className="row-size">{formatBytes(entry.size)}</span>}
      </div>
    )
  }

  return (
    <div className={`files ${connected ? '' : 'offline'}`}>
      <div className="files-toolbar">
        <button
          type="button"
          className="icon-button small"
          title={t('up')}
          disabled={!root || root === '/'}
          onClick={() => root && goTo(dirname(root))}
        >
          <CornerLeftUp size={14} />
        </button>
        <button type="button" className="icon-button small" title={t('home')} onClick={() => goTo('~', true)}>
          <House size={14} />
        </button>
        <button
          type="button"
          className={`icon-button small ${tree.loading ? 'spinning' : ''}`}
          title={t('refresh')}
          onClick={() => refresh(id)}
        >
          <RefreshCw size={13} />
        </button>
        <span className="spacer" />
        {!local && (
          <button
            type="button"
            className="icon-button small"
            title={t('upload')}
            disabled={!root}
            onClick={() => root && run(call('transfer:pickAndUpload', id, root), root)}
          >
            <Upload size={14} />
          </button>
        )}
        <button
          type="button"
          className="icon-button small"
          title={t('newFolder')}
          disabled={!root}
          onClick={() => root && create('dir', root)}
        >
          <FolderPlus size={14} />
        </button>
        <button
          type="button"
          className="icon-button small"
          title={t('showHidden')}
          aria-pressed={showHidden}
          onClick={() => updateSettings({ showHidden: !showHidden })}
        >
          {showHidden ? <Eye size={14} /> : <EyeOff size={14} />}
        </button>
        <button
          type="button"
          className="icon-button small"
          title={t('follow')}
          aria-pressed={tree.follow}
          onClick={() => setFollow(!tree.follow)}
        >
          <LocateFixed size={14} />
        </button>
      </div>
      <form
        className="path-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (editingPath && editingPath !== root) goTo(editingPath, true)
          setEditingPath(undefined)
          list.current?.focus()
        }}
      >
        <input
          className="path-input"
          spellCheck={false}
          value={editingPath ?? root ?? ''}
          title={root}
          onFocus={(event) => {
            setEditingPath(root ?? '')
            event.target.select()
          }}
          onBlur={() => setEditingPath(undefined)}
          onChange={(event) => setEditingPath(event.target.value)}
          onKeyDown={(event) => event.key === 'Escape' && event.currentTarget.blur()}
        />
      </form>
      <div
        ref={list}
        role="tree"
        tabIndex={0}
        className={`tree scroll ${dropDir && dropDir === root ? 'drop' : ''}`}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop
          setViewport((v) => ({ ...v, top }))
        }}
        onKeyDown={onKeyDown}
        onClick={(event) => event.target === event.currentTarget && patchTree(id, { selected: [] })}
        onContextMenu={(event) => openMenu(event)}
        onDragOver={(event) => onDragOver(event, root)}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropDir(undefined)
        }}
        onDrop={onDrop}
      >
        {tree.error ? (
          <div className="empty">{tree.error}</div>
        ) : rows.length === 0 && root && !tree.loading ? (
          <div className="empty">{t('emptyFolder')}</div>
        ) : (
          <div className="rows" style={{ height: rows.length * ROW_HEIGHT }}>
            {visible.map(renderRow)}
          </div>
        )}
      </div>
      {dropDir && <div className="drop-hint">{t(local ? 'copyHere' : 'dropHere', dropDir)}</div>}
    </div>
  )
}
