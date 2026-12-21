import type { DockviewPanelApi } from 'dockview-react'
import { useEffect, useState } from 'react'
import { connectSession } from './actions'
import { get } from './store'

/** Whether a tab was visible at least once. Connects its restored session at that moment. */
export function useShown(api: DockviewPanelApi, sessionId: string): boolean {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const check = () => {
      if (api.group.activePanel?.id !== api.id) return
      setShown(true)
      if (get().sessions[sessionId]?.status === 'idle') connectSession(sessionId)
    }
    check()
    const subscription = api.onDidVisibilityChange(check)
    return () => subscription.dispose()
  }, [api, sessionId])
  return shown
}
