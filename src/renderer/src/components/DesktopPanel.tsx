import type { IDockviewPanelProps } from 'dockview-react'
import { useEffect, useRef } from 'react'
import { protocolOf } from '../../../shared/types'
import { type TerminalParams, terminals } from '../lib/actions'
import { call, on } from '../lib/api'
import { type DesktopView, desktopSize, syncClipboard } from '../lib/desktop'
import { report } from '../lib/files'
import { createRdpView } from '../lib/rdp-view'
import { useShown } from '../lib/shown'
import { get, useStore } from '../lib/store'
import type { VncView } from '../lib/vnc-view'
import { SessionStatus } from './SessionStatus'

function createDesktop(host: HTMLElement, sessionId: string, isActive: () => boolean) {
  let view: DesktopView | undefined
  let vnc: VncView | undefined
  let createVncView: typeof import('../lib/vnc-view').createVncView | undefined
  const clipboard = syncClipboard(host, (text) => view?.offerClipboard(text))

  const clear = () => {
    view?.dispose()
    view = vnc = undefined
    clipboard.reset()
  }
  const connect = async () => {
    const session = get().sessions[sessionId]
    if (!session) return
    clear()
    try {
      if (protocolOf(session.profile) === 'rdp') view = createRdpView(host, sessionId)
      // Loaded on demand, because it examines the computer first.
      else ({ createVncView } = await import('../lib/vnc-view'))
      if (!get().sessions[sessionId]) return // closed meanwhile
      await call('desktop:connect', sessionId, session.profile, desktopSize(host))
    } catch (error) {
      report(error)
    }
  }
  /** Not before the desktop is there, because the clipboard is offered as soon as it has the focus. */
  const ready = () => {
    if (isActive()) view?.focus()
    clipboard.update()
  }
  const offs = [
    on('desktop:data', (id, data) => {
      if (id === sessionId) vnc?.receive(data)
    }),
    on('desktop:clipboard', (id, text) => {
      if (id === sessionId) clipboard.receive(text)
    }),
    on('session:state', (id, { status }) => {
      if (id !== sessionId) return
      const profile = get().sessions[sessionId]?.profile
      if (status === 'closed') clear()
      else if (status === 'connected' && profile) {
        if (protocolOf(profile) === 'rdp') return ready()
        if (createVncView) {
          view = vnc = createVncView(host, sessionId, { clipboard: clipboard.receive, ready })
        }
      }
    }),
  ]
  const focus = () => view?.focus()
  terminals.set(sessionId, {
    focus,
    connect: () => void connect(),
    sendCtrlAltDel() {
      view?.sendCtrlAltDel()
      focus()
    },
  })
  return {
    connect,
    focus,
    dispose() {
      for (const off of offs) off()
      clipboard.dispose()
      clear()
      terminals.delete(sessionId)
    },
  }
}

/** The tab of an RDP or a VNC connection. */
export function DesktopPanel({ api, params: { sessionId } }: IDockviewPanelProps<TerminalParams>) {
  const host = useRef<HTMLDivElement>(null)
  const session = useStore((s) => s.sessions[sessionId])
  useShown(api, sessionId)

  useEffect(() => {
    if (!host.current) return
    const desktop = createDesktop(host.current, sessionId, () => api.isActive)
    if (get().sessions[sessionId]?.status === 'connecting') void desktop.connect()
    const subscription = api.onDidActiveChange(({ isActive }) => {
      if (isActive) desktop.focus()
    })
    return () => {
      subscription.dispose()
      desktop.dispose()
    }
  }, [api, sessionId])

  return (
    <div className="desktop-panel">
      <div className="desktop-host" ref={host} data-session={sessionId} />
      <SessionStatus session={session} reconnect={() => terminals.get(sessionId)?.connect()} />
    </div>
  )
}
