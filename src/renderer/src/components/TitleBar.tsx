import { ArrowRight, PanelLeft, Plus, Settings, Terminal } from 'lucide-react'
import { useState } from 'react'
import { editProfile, quickConnect } from '../lib/actions'
import { useT } from '../lib/i18n'
import { shortcutLabel } from '../lib/shortcuts'
import { set, updateSettings, useStore } from '../lib/store'

export function TitleBar() {
  const t = useT()
  const platform = useStore((s) => s.platform)
  const sidebarOpen = useStore((s) => s.settings.sidebarOpen)
  const [target, setTarget] = useState('')
  const [invalid, setInvalid] = useState(false)

  return (
    <header className={`titlebar ${platform}`}>
      <div className="titlebar-side">
        <button
          type="button"
          className="icon-button"
          title={`${t('toggleSidebar')} (${shortcutLabel('B')})`}
          aria-pressed={sidebarOpen}
          onClick={() => updateSettings({ sidebarOpen: !sidebarOpen })}
        >
          <PanelLeft size={16} />
        </button>
        <span className="brand">Termside</span>
      </div>
      <form
        className={`quick-connect ${invalid ? 'invalid' : ''}`}
        onSubmit={(event) => {
          event.preventDefault()
          if (quickConnect(target)) setTarget('')
          else setInvalid(true)
        }}
      >
        <Terminal size={14} />
        <input
          value={target}
          placeholder={`${t('quickConnectHint')}: ${t('quickConnect')}`}
          aria-label={t('quickConnectHint')}
          spellCheck={false}
          onChange={(event) => {
            setTarget(event.target.value)
            setInvalid(false)
          }}
        />
        {target && (
          <button type="submit" className="icon-button small" title={t('connect')}>
            <ArrowRight size={14} />
          </button>
        )}
      </form>
      <div className="titlebar-side end">
        <button
          type="button"
          className="icon-button"
          title={`${t('newConnection')} (${shortcutLabel('N')})`}
          onClick={() => editProfile()}
        >
          <Plus size={17} />
        </button>
        <button
          type="button"
          className="icon-button"
          title={t('settings')}
          onClick={() => set({ dialog: { kind: 'settings' } })}
        >
          <Settings size={16} />
        </button>
      </div>
    </header>
  )
}
