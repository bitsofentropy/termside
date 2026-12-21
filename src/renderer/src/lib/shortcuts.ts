import { useEffect } from 'react'
import { closePanel, duplicateActive, editProfile, nextPanel, openLocal } from './actions'
import { get, updateSettings, useStore } from './store'

const isMac = () => get().platform === 'darwin'

/** Plain Ctrl shortcuts belong to the shell, so the app uses Ctrl+Shift (or Cmd on macOS). */
export const shortcutLabel = (key: string) => (isMac() ? `⌘${key}` : `Ctrl+Shift+${key}`)

export const matches = (event: KeyboardEvent, key: string) =>
  event.key.toLowerCase() === key &&
  !event.altKey &&
  (isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && event.shiftKey)

const shortcuts: Record<string, () => void> = {
  t: () => duplicateActive(),
  d: () => duplicateActive('right'),
  e: () => duplicateActive('below'),
  n: () => editProfile(),
  l: openLocal,
  w: () => void closePanel(get().activePanel),
  b: () => updateSettings({ sidebarOpen: !get().settings.sidebarOpen }),
}

export function useShortcuts(): void {
  useStore((s) => s.platform) // labels depend on it
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (get().dialog || get().prompts.length) return
      if (event.ctrlKey && event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        nextPanel(event.shiftKey ? -1 : 1)
        return
      }
      const run = shortcuts[event.key.toLowerCase()]
      if (!run || !matches(event, event.key.toLowerCase())) return
      event.preventDefault()
      event.stopPropagation()
      run()
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [])
}
