import { FileInput, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import type { ImportHost, ImportPreview } from '../../../shared/types'
import { call } from '../lib/api'
import { report } from '../lib/files'
import { type MessageKey, useT } from '../lib/i18n'
import { set, toast } from '../lib/store'
import { Modal } from './Modal'

const close = () => set({ dialog: undefined })

const warnings: Record<NonNullable<ImportHost['warning']>, MessageKey> = {
  proxyCommand: 'warnProxyCommand',
  git: 'warnGit',
  forwards: 'warnForwards',
}

/** Everything that will probably work and does not exist yet. */
const suggested = ({ hosts }: ImportPreview) =>
  hosts.filter((h) => !h.exists && h.warning !== 'proxyCommand' && h.warning !== 'git').map((h) => h.alias)

export function ImportDialog({ initial }: { initial: ImportPreview }) {
  const t = useT()
  const [preview, setPreview] = useState(initial)
  const [selected, setSelected] = useState(() => suggested(initial))
  const [group, setGroup] = useState('')
  const [busy, setBusy] = useState(false)
  const importable = preview.hosts.filter((h) => !h.exists)

  const pick = async () => {
    try {
      const path = await call('app:pickKeyFile')
      if (!path) return
      const next = await call('sshConfig:read', path)
      setPreview(next)
      setSelected(suggested(next))
    } catch (error) {
      report(error)
    }
  }

  const submit = async () => {
    if (!selected.length || busy) return
    setBusy(true)
    try {
      const { profiles, count } = await call('sshConfig:import', preview.path, selected, group.trim())
      set({ profiles, sidebarView: 'connections' })
      close()
      toast(t('imported', count))
    } catch (error) {
      report(error)
      setBusy(false)
    }
  }

  const details = (host: ImportHost) =>
    [
      `${host.username}@${host.host}${host.port === 22 ? '' : `:${host.port}`}`,
      host.jump && `${t('via')} ${host.jump}`,
      host.forwards > 0 && t('forwardCount', host.forwards),
    ]
      .filter(Boolean)
      .join(' · ')

  return (
    <Modal
      title={t('importTitle')}
      onClose={close}
      onSubmit={submit}
      actions={
        <>
          <button type="button" className="button version" onClick={pick}>
            <FileInput size={14} /> {t('otherFile')}
          </button>
          <button type="button" className="button" onClick={close}>
            {t('cancel')}
          </button>
          <button type="submit" className="button primary" disabled={!selected.length || busy}>
            {t('importCount', selected.length)}
          </button>
        </>
      }
    >
      <p>
        {preview.hosts.length ? t('importFrom') : t(preview.found ? 'importEmpty' : 'importMissing')}{' '}
        <code>{preview.path}</code>
      </p>
      {preview.unsupportedMatch && (
        <p className="import-warning">
          <TriangleAlert size={13} /> {t('warnMatch')}
        </p>
      )}
      {preview.hosts.length > 0 && (
        <>
          <label className="check">
            <input
              type="checkbox"
              disabled={!importable.length}
              checked={importable.length > 0 && selected.length === importable.length}
              onChange={(event) => setSelected(event.target.checked ? importable.map((h) => h.alias) : [])}
            />
            {t('selectAll')}
          </label>
          <ul className="import-list">
            {preview.hosts.map((host) => (
              <li key={host.alias}>
                <label className={`import-host ${host.exists ? 'exists' : ''}`}>
                  <input
                    type="checkbox"
                    disabled={host.exists}
                    checked={selected.includes(host.alias)}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selected, host.alias]
                          : selected.filter((alias) => alias !== host.alias),
                      )
                    }
                  />
                  <span className="card-text">
                    <strong>{host.alias}</strong>
                    <small>{details(host)}</small>
                    {host.warning && (
                      <small className="import-warning">
                        <TriangleAlert size={12} /> {t(warnings[host.warning])}
                      </small>
                    )}
                  </span>
                  {host.exists && <small className="muted">{t('alreadySaved')}</small>}
                </label>
              </li>
            ))}
          </ul>
          <label className="field">
            <span>
              {t('group')} <em>{t('optional')}</em>
            </span>
            <input name="importGroup" value={group} onChange={(event) => setGroup(event.target.value)} />
          </label>
        </>
      )}
    </Modal>
  )
}
