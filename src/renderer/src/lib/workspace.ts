import type { DockviewApi, SerializedDockview } from 'dockview-react'
import type { Profile } from '../../../shared/types'
import { type EditorParams, profileLabel } from './actions'
import { get, type SessionView, set } from './store'

const WORKSPACE_KEY = 'workspace'
const SAVE_DELAY = 300

interface Workspace {
  layout: SerializedDockview
  /** Connections of the tabs. They contain no secrets, and may not be saved ones. */
  profiles: Record<string, Profile>
}

function save(api: DockviewApi): void {
  const profiles: Workspace['profiles'] = {}
  for (const panel of api.panels) {
    const { sessionId } = panel.params as EditorParams
    const session = get().sessions[sessionId]
    if (session) profiles[sessionId] = session.profile
  }
  const workspace: Workspace = { layout: api.toJSON(), profiles }
  localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspace))
}

export function rememberWorkspace(api: DockviewApi): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  api.onDidLayoutChange(() => {
    clearTimeout(timer)
    timer = setTimeout(() => save(api), SAVE_DELAY)
  })
  // Opened, closed and chosen tabs are saved at once: the app does not wait for a busy window when
  // it quits, so `pagehide` may never come. The microtask lets the change finish before.
  const saveNow = () => queueMicrotask(() => save(api))
  api.onDidActivePanelChange(saveNow)
  api.onDidAddPanel(saveNow)
  api.onDidRemovePanel(saveNow)
  window.addEventListener('pagehide', () => save(api))
}

export function restoreWorkspace(api: DockviewApi): void {
  const text = localStorage.getItem(WORKSPACE_KEY)
  if (!text || api.panels.length > 0) return
  try {
    const { layout, profiles } = JSON.parse(text) as Workspace
    const sessions: Record<string, SessionView> = {}
    for (const [id, snapshot] of Object.entries(profiles)) {
      // The connection may have been edited since its tab was opened.
      const profile = get().profiles.find((p) => p.id === snapshot.id) ?? snapshot
      // Starting the app must not ask for administrator rights.
      sessions[id] = { id, profile, status: profile.admin ? 'closed' : 'idle', history: [] }
    }
    set({ sessions })
    api.fromJSON(layout)
    for (const panel of api.panels) {
      const { sessionId, path } = panel.params as EditorParams
      const session = sessions[sessionId]
      if (!session) panel.api.close()
      else if (!path) panel.api.setTitle(profileLabel(session.profile))
    }
    const active = api.activePanel
    set({
      activePanel: active?.id,
      activeSession: (active?.params as EditorParams | undefined)?.sessionId,
      ...(active && { sidebarView: 'files' }),
    })
  } catch (error) {
    // A damaged layout must not keep the app from starting.
    console.warn('Could not restore the tabs', error)
    api.clear()
    set({ sessions: {}, activePanel: undefined, activeSession: undefined })
  }
}
