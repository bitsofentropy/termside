import { useEffect, useState } from 'react'
import type { License } from '../../../shared/types'
import { call } from '../lib/api'
import { report } from '../lib/files'
import { useT } from '../lib/i18n'
import { set } from '../lib/store'
import { Modal } from './Modal'

const back = () => set({ dialog: { kind: 'settings' } })

/** Lists the libraries in the app. A click on one shows the text of its license. */
export function LicensesDialog() {
  const t = useT()
  const [licenses, setLicenses] = useState<License[]>()
  useEffect(() => void call('app:licenses').then(setLicenses, report), [])

  return (
    <Modal
      title={t('licenses')}
      tone="wide"
      onClose={back}
      onSubmit={back}
      actions={
        <button type="submit" className="button primary">
          {t('back')}
        </button>
      }
    >
      {licenses && (
        <>
          <p>{t('licensesText', licenses.length)}</p>
          <ul className="licenses">
            {licenses.map(({ name, version, license, text }) => (
              <li key={`${name}@${version}`}>
                <details>
                  <summary>
                    <strong>{name}</strong>
                    <small className="muted">{version}</small>
                    <small className="license-name">{license}</small>
                  </summary>
                  <pre>{text ?? t('noLicenseText')}</pre>
                </details>
              </li>
            ))}
          </ul>
          <p>
            {t('chromiumText')}{' '}
            <button
              type="button"
              className="link-button"
              onClick={() => call('app:openChromiumLicenses').catch(report)}
            >
              {t('chromiumLicenses')}
            </button>
          </p>
        </>
      )}
    </Modal>
  )
}
