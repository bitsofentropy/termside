import { useEffect } from 'react'
import { isDesktop } from '../../../shared/types'
import { closePanel, duplicateActive, editProfile, nextPanel, openLocal } from './actions'
import { get, setFontSize, updateSettings, useStore } from './store'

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

/**
 * The usual keys for the text size are an exception and need no Shift, because shells do not use
 * them. "=" is the key of "+" on many keyboards. Ctrl+_ (undo in shells) is another key.
 */
const zoomStep = (event: KeyboardEvent): number => {
  if (event.altKey || !(isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return 0
  return event.key === '+' || event.key === '=' ? 1 : event.key === '-' ? -1 : 0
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
      // Remote desktops have no text size of their own, so these keys belong to the server.
      const profile = get().sessions[get().activeSession ?? '']?.profile
      const step = profile && isDesktop(profile) ? 0 : zoomStep(event)
      if (step) {
        event.preventDefault()
        event.stopPropagation()
        setFontSize(get().settings.fontSize + step)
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
