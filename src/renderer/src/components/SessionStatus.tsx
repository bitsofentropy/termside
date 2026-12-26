import { RotateCw, Unplug } from 'lucide-react'
import { useT } from '../lib/i18n'
import type { SessionView } from '../lib/store'

/** Tells above a terminal or a remote desktop that it is not connected. */
export function SessionStatus(props: {
  session: SessionView | undefined
  reconnect(): void
  /** Another way to reconnect. */
  hint?: string
}) {
  const t = useT()
  const { session, reconnect, hint } = props
  if (session?.status === 'connecting') {
    return (
      <div className="terminal-connecting">
        <span className="spinner" /> {t('connecting')}
      </div>
    )
  }
  if (session?.status !== 'closed') return null
  return (
    <div className="terminal-closed" role="status">
      <Unplug size={16} />
      <div>
        <strong>{session.error ? t('disconnected') : t('sessionEnded')}</strong>
        {session.error && <span>{session.error}</span>}
      </div>
      <button type="button" className="button primary" onClick={reconnect}>
        <RotateCw size={13} /> {t('reconnect')}
      </button>
      {hint && <small>{hint}</small>}
    </div>
  )
}
