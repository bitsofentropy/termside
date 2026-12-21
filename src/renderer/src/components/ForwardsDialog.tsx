import { Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import type { Forward, ForwardView, Profile } from '../../../shared/types'
import { profileLabel } from '../lib/actions'
import { call } from '../lib/api'
import { report } from '../lib/files'
import { type MessageKey, useT } from '../lib/i18n'
import { set, useStore } from '../lib/store'
import { Choice } from './Dialogs'
import { Modal } from './Modal'

const emptyDraft = (): Forward => ({
  id: crypto.randomUUID(),
  kind: 'local',
  name: '',
  bindHost: '127.0.0.1',
  bindPort: 0,
  targetHost: 'localhost',
  targetPort: 0,
  enabled: true,
})

const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535
const isLoopback = (host: string) => /^(localhost|127\.[\d.]+|::1)$/.test(host)
const address = (host: string, port: number) =>
  isLoopback(host) ? `localhost:${port}` : `${host.includes(':') ? `[${host}]` : host}:${port}`

const explain: Record<Forward['kind'], MessageKey> = {
  local: 'explainLocal',
  remote: 'explainRemote',
  dynamic: 'explainDynamic',
}

/** Replaces the technical messages that users are most likely to see. */
function useProblemText() {
  const t = useT()
  return (problem: string) => {
    if (/EADDRINUSE/.test(problem)) return t('portInUse')
    if (/listen EACCES/.test(problem)) return t('portForbidden')
    if (/Unable to bind/i.test(problem)) return t('bindRefused')
    return problem
  }
}

function ForwardRow(props: { forward: ForwardView; onToggle(): void; onEdit(): void; onDelete(): void }) {
  const t = useT()
  const problemText = useProblemText()
  const { kind, name, bindHost, bindPort, targetHost, targetPort, enabled, state, problem } = props.forward
  const labels = { local: t('kindLocal'), remote: t('kindRemote'), dynamic: t('kindDynamic') }
  const listen = address(bindHost, bindPort)
  const route = kind === 'dynamic' ? `socks5://${listen}` : `${listen} → ${targetHost}:${targetPort}`
  return (
    <li className="forward">
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={enabled}
        aria-checked={enabled}
        aria-label={`${t('enableForward')}: ${name || route}`}
        onChange={props.onToggle}
      />
      <div className="card-text">
        <strong>{name || route}</strong>
        <small>
          {labels[kind]}
          {name && ` · ${route}`}
          {state === 'active' && <span className="good"> · {t('forwardActive')}</span>}
        </small>
        {problem && (
          <small className="error-text">
            <TriangleAlert size={12} /> {problemText(problem)}
          </small>
        )}
      </div>
      <button type="button" className="icon-button small" title={t('edit')} onClick={props.onEdit}>
        <Pencil size={13} />
      </button>
      <button type="button" className="icon-button small" title={t('delete')} onClick={props.onDelete}>
        <Trash2 size={13} />
      </button>
    </li>
  )
}

export function ForwardsDialog({ profile }: { profile: Profile }) {
  const t = useT()
  const forwards = useStore((s) => s.forwards[profile.id]) ?? []
  const [draft, setDraft] = useState(emptyDraft)
  const patch = (value: Partial<Forward>) => setDraft((d) => ({ ...d, ...value }))
  const editing = forwards.some((f) => f.id === draft.id)
  const hasTarget = draft.kind !== 'dynamic'
  const valid =
    draft.bindHost.trim() &&
    isPort(draft.bindPort) &&
    (!hasTarget || (draft.targetHost.trim() && isPort(draft.targetPort)))

  const save = async (next: Forward[]): Promise<boolean> => {
    try {
      await call('forwards:set', profile.id, next)
      return true
    } catch (error) {
      report(error)
      return false
    }
  }

  const submit = async () => {
    if (!valid) return
    const clean = {
      ...draft,
      name: draft.name.trim(),
      bindHost: draft.bindHost.trim(),
      targetHost: draft.targetHost.trim(),
    }
    const next = editing ? forwards.map((f) => (f.id === clean.id ? clean : f)) : [...forwards, clean]
    if (await save(next)) setDraft({ ...emptyDraft(), kind: draft.kind })
  }

  const portField = (key: 'bindPort' | 'targetPort', label: MessageKey) => (
    <label className="field">
      <span>{t(label)}</span>
      <input
        name={key}
        type="number"
        min={1}
        max={65535}
        value={draft[key] || ''}
        onChange={(event) => patch({ [key]: Number(event.target.value) })}
      />
    </label>
  )
  const textField = (key: 'bindHost' | 'targetHost', label: MessageKey) => (
    <label className="field">
      <span>{t(label)}</span>
      <input
        name={key}
        spellCheck={false}
        value={draft[key]}
        onChange={(event) => patch({ [key]: event.target.value })}
      />
    </label>
  )

  return (
    <Modal
      title={`${t('forwards')} · ${profileLabel(profile)}`}
      onClose={() => set({ dialog: undefined })}
      onSubmit={submit}
      actions={
        <>
          <button type="button" className="button" onClick={() => set({ dialog: undefined })}>
            {t('close')}
          </button>
          <button type="submit" className="button primary" disabled={!valid}>
            {!editing && <Plus size={14} />}
            {t(editing ? 'apply' : 'add')}
          </button>
        </>
      }
    >
      <p>{t('forwardsText')}</p>
      {forwards.length === 0 ? (
        <p className="muted">{t('noForwards')}</p>
      ) : (
        <ul className="forward-list">
          {forwards.map((forward) => (
            <ForwardRow
              key={forward.id}
              forward={forward}
              onToggle={() =>
                save(forwards.map((f) => (f.id === forward.id ? { ...f, enabled: !f.enabled } : f)))
              }
              onEdit={() => setDraft(forward)}
              onDelete={() => save(forwards.filter((f) => f.id !== forward.id))}
            />
          ))}
        </ul>
      )}
      <hr />
      <Choice<Forward['kind']>
        value={draft.kind}
        options={[
          ['local', t('kindLocal')],
          ['remote', t('kindRemote')],
          ['dynamic', t('kindDynamic')],
        ]}
        onChange={(kind) => patch({ kind })}
      />
      <p>{t(explain[draft.kind])}</p>
      <div className="columns">
        {portField('bindPort', draft.kind === 'remote' ? 'listenServer' : 'listenHere')}
        {textField('bindHost', 'bindHost')}
      </div>
      {!isLoopback(draft.bindHost.trim()) && draft.bindHost.trim() && (
        <small className="muted">{t(draft.kind === 'remote' ? 'publicBindServer' : 'publicBind')}</small>
      )}
      {hasTarget && (
        <div className="columns">
          {textField('targetHost', 'target')}
          {portField('targetPort', 'targetPort')}
        </div>
      )}
      <label className="field">
        <span>
          {t('name')} <em>{t('optional')}</em>
        </span>
        <input
          name="forwardName"
          value={draft.name}
          onChange={(event) => patch({ name: event.target.value })}
        />
      </label>
    </Modal>
  )
}
