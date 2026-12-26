import {
  DockviewReact,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
} from 'dockview-react'
import { Columns2, Plus, Rows2 } from 'lucide-react'
import { useEffect } from 'react'
import { isDesktop } from '../../shared/types'
import { ContextMenu } from './components/ContextMenu'
import { DesktopPanel } from './components/DesktopPanel'
import { Dialogs } from './components/Dialogs'
import { EditorPanel } from './components/EditorPanel'
import { Prompts } from './components/Prompts'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { Tab } from './components/Tab'
import { TerminalPanel } from './components/TerminalPanel'
import { TitleBar } from './components/TitleBar'
import { Toasts } from './components/Toasts'
import { Welcome } from './components/Welcome'
import { attachDock, duplicateActive, type TerminalParams } from './lib/actions'
import { useT } from './lib/i18n'
import { openNewTabMenu } from './lib/shell-menu'
import { shortcutLabel, useShortcuts } from './lib/shortcuts'
import { useStore } from './lib/store'
import { useApplyTheme } from './lib/theme'

const theme: DockviewTheme = { name: 'termside', className: 'dockview-theme-termside', gap: 6 }

function GroupActions({ isGroupActive }: IDockviewHeaderActionsProps) {
  const t = useT()
  if (!isGroupActive) return null
  return (
    <div className="group-actions">
      <button
        type="button"
        className="icon-button small"
        title={`${t('newTab')} (${shortcutLabel('T')})\n${t('newTabMenu')}`}
        onClick={() => duplicateActive()}
        onContextMenu={(event) => void openNewTabMenu(event)}
      >
        <Plus size={15} />
      </button>
      <button
        type="button"
        className="icon-button small"
        title={`${t('splitRight')} (${shortcutLabel('D')})`}
        onClick={() => duplicateActive('right')}
      >
        <Columns2 size={14} />
      </button>
      <button
        type="button"
        className="icon-button small"
        title={`${t('splitDown')} (${shortcutLabel('E')})`}
        onClick={() => duplicateActive('below')}
      >
        <Rows2 size={14} />
      </button>
    </div>
  )
}

/** The tab of a connection. Its profile tells what it shows, so that saved layouts always fit. */
function SessionPanel(props: IDockviewPanelProps<TerminalParams>) {
  const desktop = useStore((s) => {
    const session = s.sessions[props.params.sessionId]
    return !!session && isDesktop(session.profile)
  })
  return desktop ? <DesktopPanel {...props} /> : <TerminalPanel {...props} />
}

const components = { terminal: SessionPanel, editor: EditorPanel }
const onReady = (event: DockviewReadyEvent) => attachDock(event.api)

export function App() {
  useApplyTheme()
  useShortcuts()

  useEffect(() => {
    // A file that misses a drop target must not replace the app.
    const block = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    window.addEventListener('dragover', block)
    window.addEventListener('drop', block)
    return () => {
      window.removeEventListener('dragover', block)
      window.removeEventListener('drop', block)
    }
  }, [])

  return (
    <div className="app">
      <TitleBar />
      <div className="main">
        <Sidebar />
        <main className="workspace">
          <DockviewReact
            theme={theme}
            components={components}
            defaultTabComponent={Tab}
            watermarkComponent={Welcome}
            rightHeaderActionsComponent={GroupActions}
            onReady={onReady}
          />
        </main>
      </div>
      <StatusBar />
      <Dialogs />
      <Prompts />
      <ContextMenu />
      <Toasts />
    </div>
  )
}
