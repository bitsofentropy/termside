import { FolderTree, Server } from 'lucide-react'
import { useT } from '../lib/i18n'
import { set, updateSettings, useStore } from '../lib/store'
import { ConnectionList } from './ConnectionList'
import { FileTree } from './FileTree'

export function Sidebar() {
  const t = useT()
  const view = useStore((s) => s.sidebarView)
  const active = useStore((s) => s.activeSession)
  const { sidebarOpen, sidebarWidth } = useStore((s) => s.settings)
  if (!sidebarOpen) return null

  const resize = (event: React.PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget
    const offset = event.clientX - sidebarWidth
    handle.setPointerCapture(event.pointerId)
    const move = (e: PointerEvent) =>
      updateSettings({ sidebarWidth: Math.min(640, Math.max(220, e.clientX - offset)) })
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', () => handle.removeEventListener('pointermove', move), {
      once: true,
    })
  }

  return (
    <aside className="sidebar" style={{ width: sidebarWidth }}>
      <div className="segmented" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'connections'}
          onClick={() => set({ sidebarView: 'connections' })}
        >
          <Server size={14} /> {t('connections')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'files'}
          onClick={() => set({ sidebarView: 'files' })}
        >
          <FolderTree size={14} /> {t('files')}
        </button>
      </div>
      {view === 'connections' ? (
        <ConnectionList />
      ) : active ? (
        <FileTree key={active} sessionId={active} />
      ) : (
        <div className="empty">
          <FolderTree size={26} />
          <strong>{t('noSession')}</strong>
          <p>{t('noSessionHint')}</p>
        </div>
      )}
      <div className="sidebar-resize" onPointerDown={resize} />
    </aside>
  )
}
