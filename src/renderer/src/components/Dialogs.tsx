import { Pencil } from 'lucide-react'
import { useRef, useState } from 'react'
import { COLORS } from '../../../shared/colors'
import { KEYBOARDS } from '../../../shared/keyboards'
import {
  type AuthMethod,
  DEFAULT_PORTS,
  isDesktop,
  type Profile,
  type Protocol,
  protocolOf,
  type SecretsPatch,
} from '../../../shared/types'
import { localProfile, openSession, profileLabel, shellLabel } from '../lib/actions'
import { call } from '../lib/api'
import { report } from '../lib/files'
import { type Language, useT } from '../lib/i18n'
import { parseSkin } from '../lib/skins'
import {
  type Dialog,
  FONT_SIZES,
  type Settings,
  set,
  setFontSize,
  toast,
  updateSettings,
  useStore,
} from '../lib/store'
import { skinFromCurrent, useDark, useSkin } from '../lib/theme'
import { ForwardsDialog } from './ForwardsDialog'
import { ImportDialog } from './ImportDialog'
import { Modal } from './Modal'
import { SkinDialog } from './SkinDialog'
import { UpdateStatus } from './UpdateStatus'

const close = () => set({ dialog: undefined })

export function Dialogs() {
  const dialog = useStore((s) => s.dialog)
  switch (dialog?.kind) {
    case 'profile':
      return <ProfileDialog key={dialog.profile.id} {...dialog} />
    case 'settings':
      return <SettingsDialog />
    case 'skin':
      return <SkinDialog key={dialog.skin.id} {...dialog} />
    case 'import':
      return <ImportDialog initial={dialog.preview} />
    case 'forwards':
      return <ForwardsDialog profile={dialog.profile} />
    case 'confirm':
      return <ConfirmDialog dialog={dialog} />
    case 'input':
      return <InputDialog dialog={dialog} />
    default:
      return null
  }
}

function ConfirmDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'confirm' }> }) {
  const t = useT()
  const finish = (ok: boolean) => {
    close()
    dialog.done(ok)
  }
  return (
    <Modal
      title={dialog.title}
      onClose={() => finish(false)}
      onSubmit={() => finish(true)}
      actions={
        <>
          <button type="button" className="button" onClick={() => finish(false)}>
            {t('cancel')}
          </button>
          <button type="submit" className={`button ${dialog.danger ? 'danger' : 'primary'}`}>
            {dialog.action}
          </button>
        </>
      }
    >
      <p className="pre">{dialog.text}</p>
    </Modal>
  )
}

function InputDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'input' }> }) {
  const t = useT()
  const [value, setValue] = useState(dialog.value)
  const finish = (result: string | null) => {
    close()
    dialog.done(result)
  }
  return (
    <Modal
      title={dialog.title}
      onClose={() => finish(null)}
      onSubmit={() => finish(value.trim())}
      actions={
        <>
          <button type="button" className="button" onClick={() => finish(null)}>
            {t('cancel')}
          </button>
          <button type="submit" className="button primary" disabled={!value.trim()}>
            {dialog.action}
          </button>
        </>
      }
    >
      <input
        className="input"
        // biome-ignore lint/a11y/noAutofocus: the dialog only exists to fill in this field
        autoFocus
        spellCheck={false}
        value={value}
        onFocus={(event) => {
          // Select the name without its extension, as file managers do.
          const dot = value.lastIndexOf('.')
          event.target.setSelectionRange(0, dot > 0 ? dot : value.length)
        }}
        onChange={(event) => setValue(event.target.value)}
      />
    </Modal>
  )
}

export function Choice<T extends string>(props: {
  value: T
  options: [T, string][]
  onChange(value: T): void
}) {
  return (
    <div className="segmented">
      {props.options.map(([value, label]) => (
        <button
          type="button"
          key={value}
          aria-pressed={props.value === value}
          onClick={() => props.onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function SettingsDialog() {
  const t = useT()
  const settings = useStore((s) => s.settings)
  const version = useStore((s) => s.version)
  const update = useStore((s) => s.update)
  const shells = useStore((s) => s.shells)
  const dark = useDark()
  const skin = useSkin()
  const file = useRef<HTMLInputElement>(null)

  const importSkin = async (input: HTMLInputElement) => {
    const chosen = input.files?.[0]
    // Skins are tiny, so do not even read a large file that was chosen by mistake.
    const imported = chosen && chosen.size < 100_000 ? parseSkin(await chosen.text()) : undefined
    input.value = '' // allows to choose the same file again
    if (imported) set({ dialog: { kind: 'skin', skin: imported, isNew: true } })
    else if (chosen) toast(t('notASkin', chosen.name), 'error')
  }
  return (
    <Modal
      title={t('settings')}
      onClose={close}
      onSubmit={close}
      actions={
        <>
          <small className="muted version">Termside {version}</small>
          <button type="submit" className="button primary">
            {t('close')}
          </button>
        </>
      }
    >
      <div className="field">
        <span>{t('theme')}</span>
        <Choice<Settings['theme']>
          value={settings.theme}
          options={[
            ['system', t('themeSystem')],
            ['dark', t('themeDark')],
            ['light', t('themeLight')],
          ]}
          onChange={(theme) => updateSettings({ theme })}
        />
        <div className="skins">
          {settings.skins.map((item) => (
            <div key={item.id} className="skin">
              <button
                type="button"
                className="skin-name"
                aria-pressed={settings.theme === item.id}
                onClick={() => updateSettings({ theme: item.id })}
              >
                <span
                  className="skin-sample"
                  style={{ background: item.colors.panel, borderColor: item.colors.accent }}
                />
                {item.name}
              </button>
              <button
                type="button"
                className="icon-button small"
                title={t('editSkin')}
                onClick={() => set({ dialog: { kind: 'skin', skin: item, isNew: false } })}
              >
                <Pencil size={13} />
              </button>
            </div>
          ))}
          <div className="skin-actions">
            <button
              type="button"
              className="link-button"
              onClick={() =>
                set({
                  dialog: { kind: 'skin', skin: skinFromCurrent(t('mySkin'), dark, skin), isNew: true },
                })
              }
            >
              {t('newSkin')}
            </button>
            <button type="button" className="link-button" onClick={() => file.current?.click()}>
              {t('importSkin')}
            </button>
            <input
              ref={file}
              type="file"
              accept=".json"
              hidden
              onChange={(event) => void importSkin(event.target)}
            />
          </div>
        </div>
      </div>
      <div className="field">
        <span>{t('language')}</span>
        <Choice<Language>
          value={settings.language}
          options={[
            ['en', 'English'],
            ['de', 'Deutsch'],
          ]}
          onChange={(language) => updateSettings({ language })}
        />
      </div>
      <label className="field">
        <span>
          {t('fontSize')}: {settings.fontSize}
        </span>
        <input
          type="range"
          {...FONT_SIZES}
          value={settings.fontSize}
          onChange={(event) => setFontSize(Number(event.target.value))}
        />
      </label>
      {shells.length > 0 && (
        <label className="field">
          <span>{t('defaultShell')}</span>
          <select
            value={localProfile().shell}
            onChange={(event) => updateSettings({ localShell: event.target.value })}
          >
            {shells.map((shell) => (
              <option key={shell} value={shell}>
                {shellLabel(shell)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={settings.restoreTabs}
          onChange={(event) => updateSettings({ restoreTabs: event.target.checked })}
        />
        {t('restoreTabs')}
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={settings.checkUpdates}
          onChange={(event) => updateSettings({ checkUpdates: event.target.checked })}
        />
        {t('checkUpdates')}
      </label>
      {update && (
        <div className="update-status">
          <UpdateStatus />
        </div>
      )}
    </Modal>
  )
}

function ProfileDialog({ profile, isNew }: { profile: Profile; isNew: boolean }) {
  const t = useT()
  const profiles = useStore((s) => s.profiles)
  const canStoreSecrets = useStore((s) => s.canStoreSecrets)
  const [draft, setDraft] = useState(profile)
  const [secrets, setSecrets] = useState<SecretsPatch>({})
  const patch = (value: Partial<Profile>) => setDraft((d) => ({ ...d, ...value }))
  const protocol = protocolOf(draft)
  const desktop = isDesktop(draft)
  const language = useStore((s) => s.settings.language)
  const keyboardNames = new Intl.DisplayNames([language], { type: 'language', languageDisplay: 'standard' })
  const valid =
    draft.host.trim() && (desktop || draft.username.trim()) && draft.port >= 1 && draft.port <= 65535

  const setProtocol = (next: Protocol) => {
    const isDefaultPort = draft.port === DEFAULT_PORTS[protocol]
    patch({
      protocol: next,
      port: isDefaultPort ? DEFAULT_PORTS[next] : draft.port,
      // "root" is only a suggestion for servers with SSH.
      ...(next === 'ssh'
        ? { username: draft.username || 'root' }
        : { username: draft.username === 'root' ? '' : draft.username, auth: 'password' }),
    })
    setSecrets({})
  }

  const save = async (connect: boolean) => {
    if (!valid) return
    const clean = {
      ...draft,
      name: draft.name.trim(),
      group: draft.group.trim(),
      host: draft.host.trim(),
      username: draft.username.trim(),
    }
    try {
      set({ profiles: await call('profiles:save', clean, secrets) })
      close()
      if (connect) openSession(clean)
    } catch (error) {
      report(error)
    }
  }

  const secretField = (key: 'password' | 'passphrase', stored: boolean) => {
    const removed = secrets[key] === null
    return (
      <label className="field">
        <span>
          {t(key)}
          {stored && !removed && (
            <button
              type="button"
              className="link-button"
              onClick={() => setSecrets((s) => ({ ...s, [key]: null }))}
            >
              {t('removeStored')}
            </button>
          )}
        </span>
        <input
          type="password"
          disabled={!canStoreSecrets}
          value={secrets[key] ?? ''}
          placeholder={canStoreSecrets ? t(stored && !removed ? 'stored' : 'askEachTime') : ''}
          onChange={(event) => setSecrets((s) => ({ ...s, [key]: event.target.value || undefined }))}
        />
        {!canStoreSecrets && <small className="muted">{t('noVault')}</small>}
      </label>
    )
  }

  return (
    <Modal
      title={t(isNew ? 'newConnection' : 'editConnection')}
      onClose={close}
      onSubmit={() => save(true)}
      actions={
        <>
          <button type="button" className="button" onClick={close}>
            {t('cancel')}
          </button>
          <button type="button" className="button" disabled={!valid} onClick={() => save(false)}>
            {t('save')}
          </button>
          <button type="submit" className="button primary" disabled={!valid}>
            {t('saveAndConnect')}
          </button>
        </>
      }
    >
      {/* Saved connections keep their protocol, because others may use them as a jump host. */}
      {isNew && (
        <div className="field">
          <span>{t('protocol')}</span>
          <Choice<Protocol>
            value={protocol}
            options={[
              ['ssh', 'SSH'],
              ['rdp', 'RDP'],
              ['vnc', 'VNC'],
            ]}
            onChange={setProtocol}
          />
        </div>
      )}
      <div className="columns wide">
        <label className="field">
          <span>{t('host')}</span>
          <input
            name="host"
            // biome-ignore lint/a11y/noAutofocus: first field of a dialog
            autoFocus
            spellCheck={false}
            value={draft.host}
            onChange={(event) => patch({ host: event.target.value })}
          />
        </label>
        <label className="field">
          <span>{t('port')}</span>
          <input
            name="port"
            type="number"
            min={1}
            max={65535}
            value={draft.port || ''}
            onChange={(event) => patch({ port: Number(event.target.value) })}
          />
        </label>
      </div>
      <label className="field">
        <span>
          {t('user')} {desktop && <em>{t('optional')}</em>}
        </span>
        <input
          name="username"
          spellCheck={false}
          placeholder={protocol === 'rdp' ? t('rdpUser') : protocol === 'vnc' ? t('vncUser') : ''}
          value={draft.username}
          onChange={(event) => patch({ username: event.target.value })}
        />
      </label>
      {!desktop && (
        <div className="field">
          <span>{t('authentication')}</span>
          <Choice<AuthMethod>
            value={draft.auth}
            options={[
              ['password', t('password')],
              ['key', t('privateKey')],
              ['agent', t('agent')],
            ]}
            onChange={(auth) => patch({ auth })}
          />
        </div>
      )}
      {draft.auth === 'password' && secretField('password', !!profile.hasPassword)}
      {draft.auth === 'key' && (
        <>
          <label className="field">
            <span>{t('privateKey')}</span>
            <div className="with-button">
              <input
                name="privateKeyPath"
                spellCheck={false}
                placeholder="~/.ssh/id_ed25519"
                value={draft.privateKeyPath ?? ''}
                onChange={(event) => patch({ privateKeyPath: event.target.value || undefined })}
              />
              <button
                type="button"
                className="button"
                onClick={async () => {
                  const path = await call('app:pickKeyFile')
                  if (path) patch({ privateKeyPath: path })
                }}
              >
                {t('browse')}
              </button>
            </div>
          </label>
          {secretField('passphrase', !!profile.hasPassphrase)}
        </>
      )}
      {protocol === 'vnc' && !draft.jumpHostId && <small className="muted">{t('vncUnencrypted')}</small>}
      {protocol === 'rdp' && (
        <label className="field">
          <span>{t('keyboard')}</span>
          <select
            value={draft.keyboard ?? ''}
            onChange={(event) => patch({ keyboard: event.target.value || undefined })}
          >
            <option value="">{t('automatic')}</option>
            {Object.keys(KEYBOARDS).map((key) => (
              <option key={key} value={key}>
                {keyboardNames.of(key)}
              </option>
            ))}
          </select>
        </label>
      )}
      <hr />
      <div className="columns">
        <label className="field">
          <span>
            {t('name')} <em>{t('optional')}</em>
          </span>
          <input name="name" value={draft.name} onChange={(event) => patch({ name: event.target.value })} />
        </label>
        <label className="field">
          <span>
            {t('group')} <em>{t('optional')}</em>
          </span>
          <input
            name="group"
            list="groups"
            value={draft.group}
            onChange={(event) => patch({ group: event.target.value })}
          />
          <datalist id="groups">
            {[...new Set(profiles.map((p) => p.group).filter(Boolean))].map((group) => (
              <option key={group} value={group} />
            ))}
          </datalist>
        </label>
      </div>
      <div className="columns">
        <label className="field">
          <span>{t('jumpHost')}</span>
          <select
            value={draft.jumpHostId ?? ''}
            onChange={(event) => patch({ jumpHostId: event.target.value || undefined })}
          >
            <option value="">{t('none')}</option>
            {profiles
              .filter((p) => p.id !== draft.id && !isDesktop(p))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {profileLabel(p)}
                </option>
              ))}
          </select>
        </label>
        <div className="field">
          <span>{t('color')}</span>
          <div className="swatches">
            {COLORS.map((color) => (
              <button
                type="button"
                key={color}
                aria-label={color}
                aria-pressed={draft.color === color}
                style={{ background: color }}
                onClick={() => patch({ color })}
              />
            ))}
          </div>
        </div>
      </div>
    </Modal>
  )
}
