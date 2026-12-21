import { CircleAlert, Info, X } from 'lucide-react'
import { useT } from '../lib/i18n'
import { dismissToast, useStore } from '../lib/store'

export function Toasts() {
  const t = useT()
  const toasts = useStore((s) => s.toasts)
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.tone}`}>
          {toast.tone === 'error' ? <CircleAlert size={15} /> : <Info size={15} />}
          <span>{toast.text}</span>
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
