import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { FileText, X } from 'lucide-react'
import { closePanel, type EditorParams } from '../lib/actions'
import { useT } from '../lib/i18n'
import { useStore } from '../lib/store'

export function Tab({ api, params }: IDockviewPanelHeaderProps<EditorParams>) {
  const t = useT()
  const session = useStore((s) => s.sessions[params.sessionId])
  const dirty = useStore((s) => s.dirtyPanels.includes(api.id))
  const close = () => void closePanel(api.id)
  const target = session && `${session.profile.username}@${session.profile.host}`
  return (
    <div
      className="tab"
      title={params.path ? `${target}:${params.path}` : target}
      onAuxClick={(event) => {
        if (event.button === 1) close()
      }}
    >
      {params.path ? (
        <FileText size={13} style={{ color: session?.profile.color }} />
      ) : (
        <span
          className={`dot ${session?.status ?? 'closed'}`}
          style={{ '--dot': session?.profile.color } as React.CSSProperties}
        />
      )}
      <span className="tab-title">{api.title}</span>
      <button
        type="button"
        className={`tab-close ${dirty ? 'dirty' : ''}`}
        title={t('closeTab')}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          close()
        }}
      >
        <X size={12} />
      </button>
    </div>
  )
}
