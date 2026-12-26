import { FolderTree, Monitor, Server } from 'lucide-react'
import { isDesktop } from '../../../shared/types'
import { useT } from '../lib/i18n'
import { set, updateSettings, useStore } from '../lib/store'
import { ConnectionList } from './ConnectionList'
import { FileTree } from './FileTree'

export function Sidebar() {
  const t = useT()
  const view = useStore((s) => s.sidebarView)
  const active = useStore((s) => s.activeSession)
  const desktop = useStore((s) => {
    const session = s.sessions[active ?? '']
    return !!session && isDesktop(session.profile)
  })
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
      ) : desktop ? (
        <div className="empty">
          <Monitor size={26} />
          <strong>{t('remoteDesktop')}</strong>
          <p>{t('remoteDesktopHint')}</p>
        </div>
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
