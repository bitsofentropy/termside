import { Fingerprint, KeyRound, ShieldAlert, ShieldQuestion } from 'lucide-react'
import { useState } from 'react'
import type { PromptAnswer, PromptRequest } from '../../../shared/types'
import { send } from '../lib/api'
import { useT } from '../lib/i18n'
import { set, useStore } from '../lib/store'
import { Modal } from './Modal'

/** Questions of the main process: host keys, passwords, overwriting files. */
export function Prompts() {
  const prompt = useStore((s) => s.prompts[0])
  return prompt ? <Prompt key={prompt.id} prompt={prompt} /> : null
}

function Prompt({ prompt }: { prompt: PromptRequest }) {
  const t = useT()
  const [values, setValues] = useState<string[]>(() =>
    prompt.kind === 'fields' ? prompt.fields.map(() => '') : [],
  )
  const [save, setSave] = useState(false)

  const answer = (value: PromptAnswer) => {
    send('prompt:answer', prompt.id, value)
    set((s) => ({ prompts: s.prompts.filter((p) => p.id !== prompt.id) }))
  }
  const cancel = () => answer(null)
  const cancelButton = (
    <button type="button" className="button" onClick={cancel}>
      {t('cancel')}
    </button>
  )

  if (prompt.kind === 'hostkey') {
    const changed = !!prompt.previous
    return (
      <Modal
        tone={changed ? 'danger' : undefined}
        title={
          <>
            {changed ? <ShieldAlert size={18} /> : <ShieldQuestion size={18} />}
            {t(changed ? 'hostChanged' : 'hostUnknown')}
          </>
        }
        onClose={cancel}
        onSubmit={() => answer({ values: [] })}
        actions={
          <>
            {cancelButton}
            <button type="submit" className={`button ${changed ? 'danger' : 'primary'}`}>
              {t(changed ? 'trustNew' : 'trust')}
            </button>
          </>
        }
      >
        <p>{t(changed ? 'hostChangedText' : 'hostUnknownText', prompt.title)}</p>
        {prompt.previous && (
          <div className="fingerprint">
            <small>{t('previousKey')}</small>
            <code>{prompt.previous}</code>
          </div>
        )}
        <div className="fingerprint">
          <small>{changed ? `${t('currentKey')} · ${prompt.keyType}` : prompt.keyType}</small>
          <code>{prompt.fingerprint}</code>
        </div>
      </Modal>
    )
  }

  if (prompt.kind === 'overwrite') {
    return (
      <Modal
        title={t('overwriteTitle')}
        onClose={cancel}
        onSubmit={() => answer({ values: [] })}
        actions={
          <>
            {cancelButton}
            <button type="submit" className="button danger">
              {t('overwrite')}
            </button>
          </>
        }
      >
        <p>
          {t('overwriteText', prompt.names.slice(0, 8).join(', ') + (prompt.names.length > 8 ? ' …' : ''))}
        </p>
      </Modal>
    )
  }

  if (prompt.kind === 'touch') {
    return (
      <Modal
        title={
          <>
            <Fingerprint size={18} /> {t('touchKey')}
          </>
        }
        onClose={cancel}
        actions={cancelButton}
      >
        <p>{t('touchKeyText', prompt.title)}</p>
      </Modal>
    )
  }

  const label = (text: string) =>
    text === 'Password' ? t('password') : text === 'Passphrase' ? t('passphrase') : text
  return (
    <Modal
      title={
        <>
          <KeyRound size={17} /> {prompt.title}
        </>
      }
      onClose={cancel}
      onSubmit={() => answer({ values, save })}
      actions={
        <>
          {cancelButton}
          <button type="submit" className="button primary">
            {t('ok')}
          </button>
        </>
      }
    >
      {prompt.text && <p>{prompt.text}</p>}
      {prompt.fields.map((field, i) => (
        <label className="field" key={i}>
          <span>{label(field.label)}</span>
          <input
            type={field.secret ? 'password' : 'text'}
            // biome-ignore lint/a11y/noAutofocus: the dialog only exists to fill in this field
            autoFocus={i === 0}
            value={values[i]}
            onChange={(event) => setValues(values.with(i, event.target.value))}
          />
        </label>
      ))}
      {prompt.canSave && (
        <label className="check">
          <input type="checkbox" checked={save} onChange={(event) => setSave(event.target.checked)} />
          {t('rememberSecret')}
        </label>
      )}
    </Modal>
  )
}
