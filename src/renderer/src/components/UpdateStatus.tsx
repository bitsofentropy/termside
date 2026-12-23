import { installUpdate, loadUpdate } from '../lib/actions'
import { useT } from '../lib/i18n'
import { useStore } from '../lib/store'

/** What is known about a new version, and the next step to get it. */
export function UpdateStatus() {
  const t = useT()
  const update = useStore((s) => s.update)
  if (!update) return null
  const { version, state } = update
  if (state === 'loading') return <span>{t('updateLoading', version, update.percent ?? 0)}</span>
  return (
    <>
      <span>{t(state === 'ready' ? 'updateReady' : 'updateAvailable', version)}</span>
      {update.canInstall ? (
        <button
          type="button"
          className="link-button"
          onClick={() => void (state === 'ready' ? installUpdate() : loadUpdate())}
        >
          {t(state === 'ready' ? 'restartNow' : 'installUpdate')}
        </button>
      ) : (
        <a className="link-button" href={update.url} target="_blank" rel="noreferrer">
          {t('downloadUpdate')}
        </a>
      )}
    </>
  )
}
