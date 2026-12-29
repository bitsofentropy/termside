import { CircleAlert, Download, Info, X } from 'lucide-react'
import { call } from '../lib/api'
import { useT } from '../lib/i18n'
import { dismissToast, updateSettings, useStore } from '../lib/store'
import { UpdateStatus } from './UpdateStatus'

/** Stays until it is closed, and then does not come back for the same version. */
function UpdateToast() {
  const t = useT()
  const update = useStore((s) => s.update)
  const dismissed = useStore((s) => s.settings.dismissedUpdate)
  if (!update || update.version === dismissed) return null
  const loading = update.state === 'loading'
  return (
    <div className="toast update">
      <Download size={15} />
      <UpdateStatus />
      <button
        type="button"
        className="icon-button small"
        title={t(loading ? 'cancel' : 'close')}
        onClick={() =>
          loading ? void call('update:cancel') : updateSettings({ dismissedUpdate: update.version })
        }
      >
        <X size={12} />
      </button>
    </div>
  )
}

export function Toasts() {
  const t = useT()
  const toasts = useStore((s) => s.toasts)
  return (
    <div className="toasts" aria-live="polite">
      <UpdateToast />
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.tone}`}>
          {toast.tone === 'error' ? <CircleAlert size={15} /> : <Info size={15} />}
          <span>{toast.text}</span>
          {toast.action && (
            <button
              type="button"
              className="link-button"
              onClick={() => {
                toast.action?.run()
                dismissToast(toast.id)
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            type="button"
            className="icon-button small"
            title={t('close')}
            onClick={() => dismissToast(toast.id)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  )
}
